
import React, { useEffect, useRef } from 'react';

interface VoiceVisualizerProps {
  isActive: boolean;
  isSpeaking: boolean;
}

const VoiceVisualizer: React.FC<VoiceVisualizerProps> = ({ isActive, isSpeaking }) => {
  const bars = Array.from({ length: 24 });
  
  return (
    <div className="flex items-center justify-center h-32 space-x-1">
      {bars.map((_, i) => (
        <div
          key={i}
          className={`w-1.5 rounded-full transition-all duration-300 ease-in-out ${
            isActive 
              ? isSpeaking 
                ? 'bg-purple-500 animate-bounce' 
                : 'bg-blue-400 animate-pulse'
              : 'bg-slate-700 h-2'
          }`}
          style={{
            height: isActive ? `${Math.random() * 80 + 20}%` : '8px',
            animationDelay: `${i * 0.05}s`,
            animationDuration: isSpeaking ? '0.6s' : '1.5s'
          }}
        />
      ))}
    </div>
  );
};

export default VoiceVisualizer;
