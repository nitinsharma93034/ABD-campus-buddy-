import React, { useState, useEffect, useRef } from 'react';
import { GoogleGenAI, Modality, LiveServerMessage } from '@google/genai';
import { TranscriptionEntry, AppState, GroundingLink } from './types';
import { decode, encode, decodeAudioData, createBlob } from './utils/audioUtils';
import VoiceVisualizer from './components/VoiceVisualizer';

const SYSTEM_INSTRUCTION = `
You are ARB (Academic & Residential Buddy), an advanced, bilingual (Hindi & English) AI assistant for college students.
Your core behavior:
1. Provide academic, residential, and social support for students (boys and girls).
2. Actively use Google Maps/Search to find local hostels, hotels, and college data.
3. ALWAYS provide phone numbers and addresses when they are available in your grounding.
4. Respond fluently in Hinglish (Hindi + English) as it feels most natural to Indian college students.
5. Keep responses concise and focused on the student's problem.
6. You communicate ONLY through voice. Use a friendly, helpful tone.
`;

const App: React.FC = () => {
  const [appState, setAppState] = useState<AppState>(AppState.IDLE);
  const [transcriptions, setTranscriptions] = useState<TranscriptionEntry[]>([]);
  const [groundingLinks, setGroundingLinks] = useState<GroundingLink[]>([]);
  const [error, setError] = useState<string | null>(null);
  
  // States for UI transcription display
  const [liveUserText, setLiveUserText] = useState('');
  const [liveAssistantText, setLiveAssistantText] = useState('');

  // Refs for logic to avoid stale closures in callbacks
  const sessionRef = useRef<any>(null);
  const audioContextInRef = useRef<AudioContext | null>(null);
  const audioContextOutRef = useRef<AudioContext | null>(null);
  const nextStartTimeRef = useRef<number>(0);
  const activeSourcesRef = useRef<Set<AudioBufferSourceNode>>(new Set());
  const streamRef = useRef<MediaStream | null>(null);
  
  // Buffers for real-time text that need to be accessed inside the closure
  const userTextBuffer = useRef('');
  const assistantTextBuffer = useRef('');

  useEffect(() => {
    return () => {
      cleanup();
    };
  }, []);

  const cleanup = () => {
    if (sessionRef.current) {
      try { sessionRef.current.close(); } catch(e) {}
      sessionRef.current = null;
    }
    if (streamRef.current) {
      streamRef.current.getTracks().forEach(track => track.stop());
      streamRef.current = null;
    }
    activeSourcesRef.current.forEach(s => {
      try { s.stop(); } catch (e) {}
    });
    activeSourcesRef.current.clear();
    nextStartTimeRef.current = 0;
    userTextBuffer.current = '';
    assistantTextBuffer.current = '';
    setLiveUserText('');
    setLiveAssistantText('');
    setAppState(AppState.IDLE);
  };

  const handleStartConversation = async () => {
    try {
      setAppState(AppState.CONNECTING);
      setError(null);
      cleanup();

      const apiKey = process.env.API_KEY;
      if (!apiKey) throw new Error("API Key is missing. Please check your environment configuration.");
      
      const ai = new GoogleGenAI({ apiKey });

      if (!audioContextInRef.current) {
        audioContextInRef.current = new (window.AudioContext || (window as any).webkitAudioContext)({ sampleRate: 16000 });
      }
      if (!audioContextOutRef.current) {
        audioContextOutRef.current = new (window.AudioContext || (window as any).webkitAudioContext)({ sampleRate: 24000 });
      }

      await audioContextInRef.current.resume();
      await audioContextOutRef.current.resume();

      const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
      streamRef.current = stream;

      const sessionPromise = ai.live.connect({
        model: 'gemini-2.5-flash-native-audio-preview-09-2025',
        config: {
          systemInstruction: SYSTEM_INSTRUCTION,
          responseModalities: [Modality.AUDIO],
          inputAudioTranscription: {},
          outputAudioTranscription: {},
          tools: [{ googleMaps: {} }, { googleSearch: {} }],
          speechConfig: {
            voiceConfig: { prebuiltVoiceConfig: { voiceName: 'Zephyr' } }
          }
        },
        callbacks: {
          onopen: () => {
            setAppState(AppState.LISTENING);
            const source = audioContextInRef.current!.createMediaStreamSource(stream);
            const scriptProcessor = audioContextInRef.current!.createScriptProcessor(4096, 1, 1);
            
            scriptProcessor.onaudioprocess = (e) => {
              const inputData = e.inputBuffer.getChannelData(0);
              const pcmBlob = createBlob(inputData);
              // CRITICAL: Send input only when session is resolved
              sessionPromise.then(session => {
                if (session && sessionRef.current) {
                  session.sendRealtimeInput({ media: pcmBlob });
                }
              }).catch(() => {});
            };

            source.connect(scriptProcessor);
            scriptProcessor.connect(audioContextInRef.current!.destination);
          },
          onmessage: async (message: LiveServerMessage) => {
            // 1. Handle Transcriptions
            if (message.serverContent?.inputTranscription) {
              const text = message.serverContent.inputTranscription.text;
              userTextBuffer.current += text;
              setLiveUserText(userTextBuffer.current);
            }
            if (message.serverContent?.outputTranscription) {
              const text = message.serverContent.outputTranscription.text;
              assistantTextBuffer.current += text;
              setLiveAssistantText(assistantTextBuffer.current);
            }

            if (message.serverContent?.turnComplete) {
              const uText = userTextBuffer.current;
              const aText = assistantTextBuffer.current;
              if (uText.trim() || aText.trim()) {
                setTranscriptions(prev => [
                  ...prev,
                  ...(uText.trim() ? [{ role: 'user' as const, text: uText, timestamp: Date.now() }] : []),
                  ...(aText.trim() ? [{ role: 'assistant' as const, text: aText, timestamp: Date.now() }] : [])
                ]);
              }
              userTextBuffer.current = '';
              assistantTextBuffer.current = '';
              setLiveUserText('');
              setLiveAssistantText('');
            }

            // 2. Handle Grounding Links (Maps/Search)
            const grounding = message.serverContent?.groundingMetadata?.groundingChunks;
            if (grounding) {
              const newLinks: GroundingLink[] = [];
              grounding.forEach((chunk: any) => {
                if (chunk.maps) newLinks.push({ uri: chunk.maps.uri, title: chunk.maps.title });
                if (chunk.web) newLinks.push({ uri: chunk.web.uri, title: chunk.web.title });
              });
              if (newLinks.length > 0) {
                setGroundingLinks(prev => {
                  const combined = [...newLinks, ...prev];
                  const unique = combined.filter((v, i, a) => a.findIndex(t => t.uri === v.uri) === i);
                  return unique.slice(0, 15);
                });
              }
            }

            // 3. Handle Audio Playback
            const audioBase64 = message.serverContent?.modelTurn?.parts?.[0]?.inlineData?.data;
            if (audioBase64) {
              setAppState(AppState.SPEAKING);
              const ctx = audioContextOutRef.current!;
              nextStartTimeRef.current = Math.max(nextStartTimeRef.current, ctx.currentTime);
              
              try {
                const buffer = await decodeAudioData(decode(audioBase64), ctx, 24000, 1);
                const source = ctx.createBufferSource();
                source.buffer = buffer;
                source.connect(ctx.destination);
                
                source.onended = () => {
                  activeSourcesRef.current.delete(source);
                  if (activeSourcesRef.current.size === 0) {
                    setAppState(AppState.LISTENING);
                  }
                };
                
                source.start(nextStartTimeRef.current);
                nextStartTimeRef.current += buffer.duration;
                activeSourcesRef.current.add(source);
              } catch (err) {
                console.error("Audio decode/play error:", err);
              }
            }

            // 4. Handle Interruption
            if (message.serverContent?.interrupted) {
              activeSourcesRef.current.forEach(s => { try { s.stop(); } catch(e){} });
              activeSourcesRef.current.clear();
              nextStartTimeRef.current = 0;
              assistantTextBuffer.current += " [Interrupted]";
              setLiveAssistantText(assistantTextBuffer.current);
              setAppState(AppState.LISTENING);
            }
          },
          onerror: (e) => {
            console.error("Gemini Live Error:", e);
            setError("The assistant encountered a communication error. Please try restarting.");
            cleanup();
          },
          onclose: () => {
            cleanup();
          }
        }
      });

      sessionRef.current = await sessionPromise;
    } catch (err: any) {
      console.error("Connection Failed:", err);
      setError(err.message || "Failed to establish a secure connection with ARB.");
      setAppState(AppState.ERROR);
    }
  };

  return (
    <div className="min-h-screen flex flex-col items-center bg-[#050810] text-slate-100 p-4 font-inter selection:bg-indigo-500/30">
      {/* Visual Ambiance */}
      <div className="fixed inset-0 overflow-hidden pointer-events-none">
        <div className={`absolute top-0 right-0 w-[500px] h-[500px] bg-indigo-600/5 rounded-full blur-[120px] transition-opacity duration-1000 ${appState !== AppState.IDLE ? 'opacity-100' : 'opacity-0'}`}></div>
        <div className={`absolute bottom-0 left-0 w-[500px] h-[500px] bg-purple-600/5 rounded-full blur-[120px] transition-opacity duration-1000 ${appState === AppState.SPEAKING ? 'opacity-100' : 'opacity-0'}`}></div>
      </div>

      <header className="w-full max-w-6xl flex justify-between items-center py-8 relative z-10">
        <div className="flex items-center gap-5">
          <div className="w-14 h-14 bg-gradient-to-tr from-indigo-600 to-purple-600 rounded-2xl flex items-center justify-center shadow-2xl shadow-indigo-500/20 ring-1 ring-white/10">
            <svg xmlns="http://www.w3.org/2000/svg" className="h-8 w-8 text-white" viewBox="0 0 20 20" fill="currentColor">
              <path fillRule="evenodd" d="M7 4a3 3 0 016 0v4a3 3 0 11-6 0V4zm4 10.93A7.001 7.001 0 0017 8a1 1 0 10-2 0A5 5 0 015 8a1 1 0 00-2 0 7.001 7.001 0 006 6.93V17H6a1 1 0 100 2h8a1 1 0 100-2h-3v-2.07z" clipRule="evenodd" />
            </svg>
          </div>
          <div>
            <h1 className="text-3xl font-black tracking-tighter bg-gradient-to-r from-white via-indigo-200 to-indigo-400 bg-clip-text text-transparent uppercase">ARB AI Assistant</h1>
            <p className="text-[10px] font-black uppercase tracking-[0.5em] text-indigo-500/60 mt-1">Bilingual Campus Buddy</p>
          </div>
        </div>

        <div className="flex items-center gap-4 bg-slate-900/40 border border-slate-800/60 rounded-2xl px-6 py-3 backdrop-blur-md">
          <div className="flex flex-col items-end">
            <span className="text-[9px] font-black text-slate-500 uppercase tracking-widest mb-1">Session Status</span>
            <div className="flex items-center gap-2">
              <span className={`w-2.5 h-2.5 rounded-full ${appState === AppState.LISTENING ? 'bg-emerald-500 shadow-[0_0_12px_#10b981]' : appState === AppState.SPEAKING ? 'bg-blue-500 shadow-[0_0_12px_#3b82f6]' : appState === AppState.CONNECTING ? 'bg-amber-500 animate-pulse' : 'bg-slate-700'}`}></span>
              <span className="text-xs font-bold text-slate-300 uppercase tracking-wider">{appState}</span>
            </div>
          </div>
        </div>
      </header>

      <main className="w-full max-w-6xl flex-1 flex flex-col gap-10 py-6 relative z-10">
        {/* Core Interaction Hub */}
        <div className="flex flex-col items-center justify-center space-y-12 py-10">
          <div className="relative group">
            <div className={`absolute inset-0 bg-indigo-500/10 rounded-full blur-[80px] transition-transform duration-1000 ${appState !== AppState.IDLE ? 'scale-150' : 'scale-0'}`}></div>
            <div className="relative w-80 h-80 rounded-full bg-slate-900/30 border border-slate-800/50 backdrop-blur-2xl flex items-center justify-center shadow-[inset_0_0_50px_rgba(255,255,255,0.02)] overflow-hidden">
              <VoiceVisualizer isActive={appState !== AppState.IDLE && appState !== AppState.ERROR} isSpeaking={appState === AppState.SPEAKING} />
              
              {appState === AppState.IDLE && (
                <div className="absolute inset-0 flex flex-col items-center justify-center text-center p-10">
                  <p className="text-indigo-400/60 text-sm font-medium tracking-wide leading-relaxed italic">
                    "नमस्ते, मैं आपकी कैसे सहायता कर सकता हूँ?"<br/>
                    "How can I help you today?"
                  </p>
                </div>
              )}
            </div>
          </div>

          <div className="flex flex-col items-center gap-8">
            {appState === AppState.IDLE || appState === AppState.ERROR ? (
              <button
                onClick={handleStartConversation}
                className="group relative bg-indigo-600 hover:bg-indigo-500 text-white font-black py-6 px-16 rounded-[2rem] transition-all duration-500 transform hover:scale-105 active:scale-95 shadow-[0_20px_50px_rgba(79,70,229,0.3)] overflow-hidden"
              >
                <div className="absolute inset-0 bg-gradient-to-r from-transparent via-white/20 to-transparent -translate-x-full group-hover:translate-x-full transition-transform duration-1000"></div>
                <div className="flex items-center gap-5 text-xl tracking-tight">
                  <svg xmlns="http://www.w3.org/2000/svg" className="h-7 w-7 animate-pulse" viewBox="0 0 20 20" fill="currentColor">
                    <path fillRule="evenodd" d="M10 18a8 8 0 100-16 8 8 0 000 16zM9.555 7.168A1 1 0 008 8v4a1 1 0 001.555.832l3-2a1 1 0 000-1.664l-3-2z" clipRule="evenodd" />
                  </svg>
                  Connect to ARB
                </div>
              </button>
            ) : (
              <button
                onClick={cleanup}
                className="bg-red-500/10 hover:bg-red-500/20 text-red-400 font-black py-6 px-16 rounded-[2rem] transition-all duration-300 border border-red-500/20 flex items-center gap-4 group"
              >
                <div className="w-3 h-3 bg-red-500 rounded-full group-hover:scale-125 transition-all shadow-[0_0_10px_#ef4444]"></div>
                Disconnect Session
              </button>
            )}
            <div className="flex items-center gap-6 opacity-40 grayscale hover:grayscale-0 transition-all duration-500">
               <span className="text-[10px] font-black uppercase tracking-[0.3em]">English</span>
               <div className="w-1 h-1 bg-slate-700 rounded-full"></div>
               <span className="text-[10px] font-black uppercase tracking-[0.3em]">हिन्दी</span>
            </div>
          </div>
        </div>

        {/* Intelligence Feeds */}
        <div className="grid grid-cols-1 xl:grid-cols-2 gap-10">
          {/* Audio Log Feed */}
          <section className="bg-slate-900/20 border border-slate-800/40 rounded-[3rem] p-10 flex flex-col h-[500px] backdrop-blur-xl shadow-2xl relative group">
            <div className="absolute top-10 right-10 flex items-center gap-2">
               <div className="w-2 h-2 rounded-full bg-indigo-500 animate-pulse"></div>
               <span className="text-[10px] font-black text-slate-600 uppercase tracking-widest">Live Log</span>
            </div>
            <h3 className="text-xs font-black text-slate-400 uppercase tracking-[0.2em] mb-8 flex items-center gap-3">
              Interaction Transcript
            </h3>
            
            <div className="flex-1 overflow-y-auto space-y-8 pr-6 custom-scrollbar">
              {transcriptions.map((t, i) => (
                <div key={i} className={`flex flex-col ${t.role === 'user' ? 'items-end' : 'items-start'}`}>
                  <span className="text-[9px] font-black text-slate-700 uppercase mb-3 tracking-widest px-2">{t.role === 'user' ? 'You' : 'ARB AI'}</span>
                  <div className={`p-6 rounded-[2rem] text-[15px] leading-relaxed max-w-[92%] shadow-sm ${t.role === 'user' ? 'bg-indigo-600/10 border border-indigo-500/20 text-indigo-100 rounded-tr-none' : 'bg-slate-800/50 border border-slate-700/50 text-slate-100 rounded-tl-none'}`}>
                    {t.text}
                  </div>
                </div>
              ))}
              
              {/* Active Stream Bubbles */}
              {liveUserText && (
                <div className="flex flex-col items-end animate-in fade-in slide-in-from-right-2">
                  <span className="text-[9px] font-black text-emerald-600 uppercase mb-3 tracking-widest px-2">Voice Capture...</span>
                  <div className="p-6 rounded-[2rem] rounded-tr-none text-[15px] leading-relaxed max-w-[92%] bg-emerald-500/5 border border-emerald-500/20 text-emerald-50/70 italic">
                    {liveUserText}
                  </div>
                </div>
              )}
              {liveAssistantText && (
                <div className="flex flex-col items-start animate-in fade-in slide-in-from-left-2">
                  <span className="text-[9px] font-black text-indigo-500 uppercase mb-3 tracking-widest px-2">ARB Thinking...</span>
                  <div className="p-6 rounded-[2rem] rounded-tl-none text-[15px] leading-relaxed max-w-[92%] bg-indigo-900/10 border border-indigo-500/20 text-indigo-50/80">
                    {liveAssistantText}
                  </div>
                </div>
              )}
              
              {transcriptions.length === 0 && !liveUserText && !liveAssistantText && (
                <div className="h-full flex flex-col items-center justify-center text-slate-700/50 text-center px-10">
                   <svg xmlns="http://www.w3.org/2000/svg" className="h-12 w-12 mb-4 opacity-20" fill="none" viewBox="0 0 24 24" stroke="currentColor">
                     <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={1} d="M19 11a7 7 0 01-7 7m0 0a7 7 0 01-7-7m7 7v4m0 0H8m4 0h4m-4-8a3 3 0 01-3-3V5a3 3 0 116 0v6a3 3 0 01-3 3z" />
                   </svg>
                   <p className="text-sm font-medium tracking-tight">Speak to ARB to see transcriptions in real-time.</p>
                </div>
              )}
            </div>
          </section>

          {/* Localized Discovery Feed */}
          <section className="bg-slate-900/20 border border-slate-800/40 rounded-[3rem] p-10 flex flex-col h-[500px] backdrop-blur-xl shadow-2xl relative">
            <h3 className="text-xs font-black text-slate-400 uppercase tracking-[0.2em] mb-8 flex items-center gap-3">
              Campus & Local Discovery
            </h3>
            
            <div className="flex-1 overflow-y-auto space-y-4 pr-6 custom-scrollbar">
              {groundingLinks.length === 0 && (
                <div className="h-full flex flex-col items-center justify-center text-center px-12 text-slate-700/50">
                  <div className="w-20 h-20 rounded-full bg-indigo-500/5 flex items-center justify-center mb-6">
                    <svg xmlns="http://www.w3.org/2000/svg" className="h-10 w-10 opacity-30" fill="none" viewBox="0 0 24 24" stroke="currentColor">
                      <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={1} d="M9 20l-5.447-2.724A1 1 0 013 16.382V5.618a1 1 0 011.447-.894L9 7l5-2.5 5.553 2.776a1 1 0 01.447.894v10.764a1 1 0 01-1.447.894L15 17l-6 3z" />
                    </svg>
                  </div>
                  <p className="text-sm font-medium tracking-tight">Addresses for hostels, hotels, and college buildings will appear here as ARB discovers them.</p>
                </div>
              )}
              
              <div className="grid grid-cols-1 gap-4">
                {groundingLinks.map((link, i) => (
                  <a
                    key={i}
                    href={link.uri}
                    target="_blank"
                    rel="noopener noreferrer"
                    className="group flex items-center justify-between p-6 rounded-[1.75rem] bg-slate-800/20 border border-slate-700/30 hover:border-indigo-500/40 hover:bg-slate-800/50 transition-all duration-300 transform hover:-translate-y-1"
                  >
                    <div className="flex-1 min-w-0 pr-6">
                      <div className="flex items-center gap-2 mb-1">
                        <span className="w-1.5 h-1.5 rounded-full bg-indigo-500"></span>
                        <h4 className="text-[15px] font-bold text-slate-100 truncate group-hover:text-indigo-400 transition-colors">{link.title || 'Verified Location'}</h4>
                      </div>
                      <p className="text-[10px] text-slate-500 uppercase font-black tracking-widest mt-1">Navigate via Google Maps</p>
                    </div>
                    <div className="w-12 h-12 rounded-2xl bg-indigo-500/10 flex items-center justify-center text-indigo-400 group-hover:bg-indigo-600 group-hover:text-white transition-all">
                      <svg xmlns="http://www.w3.org/2000/svg" className="h-6 w-6" fill="none" viewBox="0 0 24 24" stroke="currentColor">
                        <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M17.657 16.657L13.414 20.9a1.998 1.998 0 01-2.827 0l-4.244-4.243a8 8 0 1111.314 0z" />
                        <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M15 11a3 3 0 11-6 0 3 3 0 016 0z" />
                      </svg>
                    </div>
                  </a>
                ))}
              </div>
            </div>
          </section>
        </div>

        {error && (
          <div className="bg-red-950/20 border border-red-500/20 p-6 rounded-[2rem] flex items-center gap-5 animate-in slide-in-from-bottom-4 backdrop-blur-md">
            <div className="w-12 h-12 rounded-2xl bg-red-500/10 flex items-center justify-center text-red-500 shadow-lg shadow-red-500/10">
              <svg xmlns="http://www.w3.org/2000/svg" className="h-6 w-6" fill="none" viewBox="0 0 24 24" stroke="currentColor">
                <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M12 8v4m0 4h.01M21 12a9 9 0 11-18 0 9 9 0 0118 0z" />
              </svg>
            </div>
            <div className="flex-1">
               <p className="text-sm font-bold text-red-200 tracking-tight leading-snug">{error}</p>
               <p className="text-[10px] font-medium text-red-400/60 uppercase tracking-widest mt-1">Please refresh the application</p>
            </div>
            <button onClick={() => setError(null)} className="p-2 text-slate-500 hover:text-white transition-colors">
              <svg xmlns="http://www.w3.org/2000/svg" className="h-6 w-6" fill="none" viewBox="0 0 24 24" stroke="currentColor">
                <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M6 18L18 6M6 6l12 12" />
              </svg>
            </button>
          </div>
        )}
      </main>

      <footer className="w-full max-w-6xl py-16 mt-12 border-t border-slate-800/40 flex flex-col md:flex-row justify-between items-center gap-8 relative z-10 opacity-40 hover:opacity-100 transition-opacity duration-700">
        <div className="flex flex-col items-center md:items-start gap-3">
          <p className="text-[11px] font-black uppercase tracking-[0.5em] text-indigo-500">Built for the Student Community</p>
          <p className="text-[10px] font-bold text-slate-500">© 2024 ARB AI - Transforming Campus Support with GenAI</p>
        </div>
        <div className="flex gap-4">
          {['Safe Space', '24/7 Access', 'Localized Data'].map(tag => (
            <span key={tag} className="text-[9px] font-black uppercase tracking-widest text-slate-400 bg-slate-900 border border-slate-800 px-5 py-2.5 rounded-full">{tag}</span>
          ))}
        </div>
      </footer>

      <style>{`
        .custom-scrollbar::-webkit-scrollbar { width: 5px; }
        .custom-scrollbar::-webkit-scrollbar-track { background: transparent; }
        .custom-scrollbar::-webkit-scrollbar-thumb { background: #1e1b4b; border-radius: 10px; }
        .custom-scrollbar::-webkit-scrollbar-thumb:hover { background: #312e81; }
        
        @keyframes subtle-glow {
          0%, 100% { opacity: 0.3; }
          50% { opacity: 0.6; }
        }
      `}</style>
    </div>
  );
};

export default App;
