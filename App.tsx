
import React, { useState, useRef, useCallback, useEffect } from 'react';
import { GoogleGenAI, LiveSession, LiveServerMessage, Modality } from '@google/genai';
import { createBlob, decode, decodeAudioData } from './utils/audio';

// --- Type Definitions ---
type Transcript = {
  speaker: 'user' | 'model';
  text: string;
};

type Status = 'Idle' | 'Connecting' | 'Listening' | 'Speaking' | 'Error' | 'Disconnected';

// --- Icon Components (defined inside App.tsx to avoid extra files) ---
const MicrophoneIcon: React.FC<{ className?: string }> = ({ className }) => (
  <svg className={className} xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="currentColor">
    <path d="M12 2a3 3 0 0 0-3 3v6a3 3 0 0 0 6 0V5a3 3 0 0 0-3-3zm0 12a5 5 0 0 1-5-5h2a3 3 0 0 0 6 0h2a5 5 0 0 1-5 5z" />
    <path d="M12 14c-3.31 0-6 2.69-6 6h2c0-2.21 1.79-4 4-4s4 1.79 4 4h2c0-3.31-2.69-6-6-6z" />
  </svg>
);

const StopIcon: React.FC<{ className?: string }> = ({ className }) => (
  <svg className={className} xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="currentColor">
    <path d="M6 6h12v12H6z" />
  </svg>
);


// --- Main App Component ---
export default function App() {
  const [isSessionActive, setIsSessionActive] = useState(false);
  const [status, setStatus] = useState<Status>('Idle');
  const [transcripts, setTranscripts] = useState<Transcript[]>([]);
  
  // Refs for managing audio and API state
  const sessionRef = useRef<LiveSession | null>(null);
  const inputAudioContextRef = useRef<AudioContext | null>(null);
  const outputAudioContextRef = useRef<AudioContext | null>(null);
  const scriptProcessorRef = useRef<ScriptProcessorNode | null>(null);
  const microphoneStreamRef = useRef<MediaStream | null>(null);
  
  // Refs for real-time transcription
  const currentInputTranscriptionRef = useRef('');
  const currentOutputTranscriptionRef = useRef('');
  
  // Refs for gapless audio playback
  const nextAudioStartTimeRef = useRef(0);
  const audioPlaybackSourcesRef = useRef(new Set<AudioBufferSourceNode>());
  
  const transcriptsEndRef = useRef<HTMLDivElement | null>(null);

  // --- UI Helper Functions ---
  const getStatusColor = (currentStatus: Status) => {
    switch (currentStatus) {
      case 'Connecting': return 'bg-yellow-500';
      case 'Listening': return 'bg-green-500';
      case 'Speaking': return 'bg-blue-500';
      case 'Error':
      case 'Disconnected': return 'bg-red-500';
      default: return 'bg-gray-500';
    }
  };

  const scrollToBottom = () => {
    transcriptsEndRef.current?.scrollIntoView({ behavior: "smooth" });
  };

  useEffect(scrollToBottom, [transcripts]);
  
  // --- Core API and Audio Logic ---
  const stopSession = useCallback(async () => {
    setStatus('Disconnected');
    
    // Stop microphone
    if (microphoneStreamRef.current) {
      microphoneStreamRef.current.getTracks().forEach(track => track.stop());
      microphoneStreamRef.current = null;
    }
    
    // Disconnect audio processing
    if (scriptProcessorRef.current) {
      scriptProcessorRef.current.disconnect();
      scriptProcessorRef.current = null;
    }
    
    // Close audio contexts
    if (inputAudioContextRef.current && inputAudioContextRef.current.state !== 'closed') {
      await inputAudioContextRef.current.close();
      inputAudioContextRef.current = null;
    }
    if (outputAudioContextRef.current && outputAudioContextRef.current.state !== 'closed') {
        // Stop any currently playing audio sources
        audioPlaybackSourcesRef.current.forEach(source => source.stop());
        audioPlaybackSourcesRef.current.clear();
        await outputAudioContextRef.current.close();
        outputAudioContextRef.current = null;
    }

    // Close Gemini session
    if (sessionRef.current) {
      sessionRef.current.close();
      sessionRef.current = null;
    }
    
    setIsSessionActive(false);
  }, []);

  const startSession = useCallback(async () => {
    if (isSessionActive) return;

    setTranscripts([]);
    setStatus('Connecting');
    setIsSessionActive(true);

    try {
      const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
      microphoneStreamRef.current = stream;

      // Initialize audio contexts
      inputAudioContextRef.current = new (window.AudioContext || (window as any).webkitAudioContext)({ sampleRate: 16000 });
      outputAudioContextRef.current = new (window.AudioContext || (window as any).webkitAudioContext)({ sampleRate: 24000 });
      nextAudioStartTimeRef.current = 0;

      const ai = new GoogleGenAI({ apiKey: process.env.API_KEY as string });
      const sessionPromise = ai.live.connect({
        model: 'gemini-2.5-flash-native-audio-preview-09-2025',
        config: {
          responseModalities: [Modality.AUDIO],
          inputAudioTranscription: {},
          outputAudioTranscription: {},
        },
        callbacks: {
          onopen: () => {
            setStatus('Listening');
            // Stream audio from the microphone to the model
            const source = inputAudioContextRef.current!.createMediaStreamSource(stream);
            const scriptProcessor = inputAudioContextRef.current!.createScriptProcessor(4096, 1, 1);
            scriptProcessorRef.current = scriptProcessor;

            scriptProcessor.onaudioprocess = (audioProcessingEvent) => {
              const inputData = audioProcessingEvent.inputBuffer.getChannelData(0);
              const pcmBlob = createBlob(inputData);
              sessionPromise.then((session) => {
                session.sendRealtimeInput({ media: pcmBlob });
              });
            };
            source.connect(scriptProcessor);
            scriptProcessor.connect(inputAudioContextRef.current!.destination);
          },
          onmessage: async (message: LiveServerMessage) => {
             // Handle audio output
             const base64Audio = message.serverContent?.modelTurn?.parts[0]?.inlineData.data;
             if (base64Audio && outputAudioContextRef.current) {
                setStatus('Speaking');
                const audioBuffer = await decodeAudioData(decode(base64Audio), outputAudioContextRef.current, 24000, 1);
                nextAudioStartTimeRef.current = Math.max(nextAudioStartTimeRef.current, outputAudioContextRef.current.currentTime);
                
                const source = outputAudioContextRef.current.createBufferSource();
                source.buffer = audioBuffer;
                source.connect(outputAudioContextRef.current.destination);
                
                source.onended = () => {
                    audioPlaybackSourcesRef.current.delete(source);
                    if (audioPlaybackSourcesRef.current.size === 0) {
                        setStatus('Listening');
                    }
                };
                
                source.start(nextAudioStartTimeRef.current);
                nextAudioStartTimeRef.current += audioBuffer.duration;
                audioPlaybackSourcesRef.current.add(source);
             }
            
            // Handle transcriptions
            if (message.serverContent?.inputTranscription) {
              currentInputTranscriptionRef.current += message.serverContent.inputTranscription.text;
            }
            if (message.serverContent?.outputTranscription) {
              currentOutputTranscriptionRef.current += message.serverContent.outputTranscription.text;
            }

            // A turn is complete, add finalized transcripts to state
            if (message.serverContent?.turnComplete) {
              const finalInput = currentInputTranscriptionRef.current.trim();
              const finalOutput = currentOutputTranscriptionRef.current.trim();
              
              setTranscripts(prev => {
                const newTranscripts = [...prev];
                if (finalInput) newTranscripts.push({ speaker: 'user', text: finalInput });
                if (finalOutput) newTranscripts.push({ speaker: 'model', text: finalOutput });
                return newTranscripts;
              });

              // Reset for next turn
              currentInputTranscriptionRef.current = '';
              currentOutputTranscriptionRef.current = '';
            }
          },
          onerror: (e: ErrorEvent) => {
            console.error('API Error:', e);
            setStatus('Error');
            stopSession();
          },
          onclose: (e: CloseEvent) => {
             // This can be triggered by stopSession, so check status
            if (status !== 'Disconnected' && status !== 'Error') {
              console.log('Session closed unexpectedly.');
              setStatus('Disconnected');
              stopSession();
            }
          },
        },
      });

      sessionRef.current = await sessionPromise;
      
    } catch (error) {
      console.error('Failed to start session:', error);
      setStatus('Error');
      await stopSession();
    }
  }, [isSessionActive, stopSession, status]);
  
  // Cleanup on component unmount
  useEffect(() => {
    return () => {
      if (isSessionActive) {
        stopSession();
      }
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [isSessionActive, stopSession]);

  return (
    <div className="flex flex-col h-screen bg-gray-900 text-gray-100 font-sans">
      <header className="p-4 text-center border-b border-gray-700">
        <h1 className="text-2xl font-bold text-cyan-400">Ride Booking System</h1>
      </header>

      <main className="flex-1 flex flex-col p-4 overflow-hidden">
        {/* Status Indicator */}
        <div className="flex items-center justify-center mb-4 space-x-3">
          <span className={`w-4 h-4 rounded-full ${getStatusColor(status)} animate-pulse`}></span>
          <p className="text-lg font-medium text-gray-300">{status}</p>
        </div>

        {/* Transcripts */}
        <div className="flex-1 bg-gray-800 rounded-lg p-4 overflow-y-auto shadow-inner">
          {transcripts.length === 0 ? (
            <div className="flex items-center justify-center h-full text-gray-500">
              <p>Press "Start Conversation" to begin.</p>
            </div>
          ) : (
            <div className="space-y-4">
              {transcripts.map((t, i) => (
                <div key={i} className={`flex flex-col ${t.speaker === 'user' ? 'items-end' : 'items-start'}`}>
                  <div className={`max-w-xl p-3 rounded-xl ${
                    t.speaker === 'user' 
                      ? 'bg-blue-600 rounded-br-none' 
                      : 'bg-gray-700 rounded-bl-none'
                  }`}>
                    <p className="text-white">{t.text}</p>
                  </div>
                  <span className="text-xs text-gray-500 mt-1 capitalize">{t.speaker}</span>
                </div>
              ))}
              <div ref={transcriptsEndRef} />
            </div>
          )}
        </div>
      </main>

      {/* Controls */}
      <footer className="p-4 flex justify-center items-center border-t border-gray-700">
        <button
          onClick={isSessionActive ? stopSession : startSession}
          className={`flex items-center justify-center w-20 h-20 rounded-full text-white transition-all duration-300 ease-in-out focus:outline-none focus:ring-4 focus:ring-opacity-50
            ${isSessionActive ? 'bg-red-600 hover:bg-red-700 focus:ring-red-400' : 'bg-green-600 hover:bg-green-700 focus:ring-green-400'}
            shadow-lg transform hover:scale-105`}
          aria-label={isSessionActive ? "Stop Conversation" : "Start Conversation"}
        >
          {isSessionActive ? (
            <StopIcon className="w-8 h-8" />
          ) : (
            <MicrophoneIcon className="w-8 h-8" />
          )}
        </button>
      </footer>
    </div>
  );
}
