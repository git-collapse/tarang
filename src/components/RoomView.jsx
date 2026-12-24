import React, { useState, useRef, useEffect } from 'react';
import {
  QrCode, Copy, Check, LogOut, Laptop, Smartphone, UploadCloud,
  File, Folder, Image as ImageIcon, MessageSquare, Download, Archive,
  X, ExternalLink, RefreshCw, Send, ScanText, Code2,
  Video, VideoOff, Mic, MicOff, ScreenShare, PhoneOff, Zap, Cloud, Loader2, Lock
} from 'lucide-react';
import { formatBytes, formatSpeed, formatTimeRemaining } from '../utils/device';
import { triggerDownload } from '../utils/zip';
import { inferLanguageFromFilename, isConvertibleFile } from '../utils/codeLanguages';
import PhotoToTextPanel from './PhotoToTextPanel';
import CodeConverterPanel from './CodeConverterPanel';

// Binds a MediaStream to a <video> element (streams can't be passed via src)
function VideoTile({ stream, muted = false, mirror = false, label }) {
  const videoRef = useRef(null);

  useEffect(() => {
    if (videoRef.current) {
      if (stream) {
        videoRef.current.srcObject = stream;
        videoRef.current.play().catch(() => {});
      } else {
        videoRef.current.srcObject = null;
      }
    }
    return () => {
      if (videoRef.current) {
        videoRef.current.srcObject = null;
      }
    };
  }, [stream]);

  return (
    <div className="relative rounded-xl overflow-hidden bg-zinc-900 border border-zinc-200/60 dark:border-zinc-700/60 aspect-video">
      <video
        ref={videoRef}
        autoPlay
        playsInline
        muted={muted}
        className={`w-full h-full object-cover ${mirror ? 'scale-x-[-1]' : ''}`}
      />
      {label && (
        <span className="absolute bottom-1.5 left-1.5 px-1.5 py-0.5 rounded-md text-[10px] font-medium bg-black/60 text-white">
          {label}
        </span>
      )}
    </div>
  );
}

export default function RoomView({
  roomCode,
  peers,
  deviceInfo,
  onLeaveRoom,
  onNewRoomCode,
  onOpenQR,
  onSendFiles,
  onDownloadAllZip,
  activeTransfers,
  receivedFiles,
  onCancelTransfer,
  onClearFinishedTransfers,
  syncedText,
  onTextChange,
  messages = [],
  onSendMessage,
  incomingNotification = null,
  onDismissNotification,
  isDirectP2P,
  connectionMode = 'idle',
  isPinProtected = false,
  roomPin = '',
  onSetPin,
  localStream = null,
  remoteStreams = [],
  micEnabled = true,
  cameraEnabled = true,
  isScreenSharing = false,
  onStartCamera,
  onStartScreenShare,
  onEndCall,
  onToggleMic,
  onToggleCamera,
  autoDownload = true,
  onToggleAutoDownload,
  saveDirectoryName = '',
  onSelectSaveDirectory,
  onClearSaveDirectory,
}) {
  const [activeTab, setActiveTab] = useState('text'); // default to 'text' for proper texting or 'files'
  const [copiedCode, setCopiedCode] = useState(false);
  const [copiedText, setCopiedText] = useState(false);
  const [copiedMsgId, setCopiedMsgId] = useState(null);
  const [isDragOver, setIsDragOver] = useState(false);
  const [selectedImagePreview, setSelectedImagePreview] = useState(null);

  // In-room PIN editor
  const [showPinEditor, setShowPinEditor] = useState(false);
  const [pinDraft, setPinDraft] = useState(roomPin || '');
  
  // Message input state
  const [messageInput, setMessageInput] = useState('');
  const [textMode, setTextMode] = useState('scratchpad'); // default to 'scratchpad' (Live Synced Notepad)
  const [showOcrPanel, setShowOcrPanel] = useState(false);
  const [converterSeed, setConverterSeed] = useState(null);
  const converterSeedIdRef = useRef(0);
  const [actionToast, setActionToast] = useState(null);
  const [copiedNotifId, setCopiedNotifId] = useState(null);
  const messagesEndRef = useRef(null);
  const actionToastTimerRef = useRef(null);

  const fileInputRef = useRef(null);
  const folderInputRef = useRef(null);

  const displayCode = roomCode && roomCode.length === 6 
    ? `${roomCode.slice(0, 3)} ${roomCode.slice(3)}` 
    : roomCode;

  // Auto-scroll message feed
  useEffect(() => {
    if (activeTab === 'text' && textMode === 'chat') {
      messagesEndRef.current?.scrollIntoView({ behavior: 'smooth' });
    }
  }, [messages, activeTab, textMode]);

  const handleCopyRoomCode = () => {
    navigator.clipboard.writeText(displayCode.replace(/\s+/g, ''));
    setCopiedCode(true);
    setTimeout(() => setCopiedCode(false), 2000);
  };

  const handleCopyText = () => {
    navigator.clipboard.writeText(syncedText);
    setCopiedText(true);
    setTimeout(() => setCopiedText(false), 2000);
  };

  const handleCopyMessage = (text, id) => {
    navigator.clipboard.writeText(text);
    setCopiedMsgId(id);
    setTimeout(() => setCopiedMsgId(null), 2000);
  };

  const handleSendMessageSubmit = (e) => {
    e?.preventDefault();
    const trimmed = messageInput.trim();
    if (!trimmed) return;
    onSendMessage(trimmed);
    setMessageInput('');
  };

  const showActionToast = (message) => {
    if (actionToastTimerRef.current) {
      clearTimeout(actionToastTimerRef.current);
    }
    setActionToast(message);
    actionToastTimerRef.current = setTimeout(() => {
      setActionToast(null);
    }, 3000);
  };

  const handleOpenConverterWithText = (code, sourceLang = 'auto', filename = '') => {
    converterSeedIdRef.current += 1;
    setConverterSeed({
      code: code || '',
      sourceLang,
      filename,
      key: converterSeedIdRef.current,
    });
    setActiveTab('convert');
  };

  const handleConvertReceivedFile = async (file) => {
    if (!file?.blob) return;
    try {
      const text = await file.blob.text();
      const guessedLang = inferLanguageFromFilename(file.name);
      handleOpenConverterWithText(text, guessedLang, file.name);
    } catch {
      showActionToast('Could not read file contents for conversion.');
    }
  };

  const handleSendOcrText = (text) => {
    const trimmed = text.trim();
    if (!trimmed) return;
    onSendMessage(trimmed, { source: 'ocr', type: 'text' });
    setShowOcrPanel(false);
    setActiveTab('text');
    setTextMode('chat');
    showActionToast('Extracted text sent to room');
  };

  const handleDownloadMessageTxt = (msg) => {
    const stamp = new Date(msg.timestamp || Date.now())
      .toISOString()
      .slice(0, 19)
      .replace(/[:T]/g, '-');
    const prefix = msg.source === 'ocr' ? 'ocr-text' : 'message';
    const blob = new Blob([msg.text], { type: 'text/plain;charset=utf-8' });
    triggerDownload(blob, `${prefix}-${stamp}.txt`);
  };

  const showIncomingBanner =
    incomingNotification && !(activeTab === 'text' && textMode === 'chat');

  const handleQuickPaste = async () => {
    try {
      const clipText = await navigator.clipboard.readText();
      if (clipText) {
        setMessageInput(clipText);
      }
    } catch {}
  };

  // Drag and drop handlers
  const handleDragOver = (e) => {
    e.preventDefault();
    setIsDragOver(true);
  };

  const handleDragLeave = (e) => {
    e.preventDefault();
    setIsDragOver(false);
  };

  const handleDrop = async (e) => {
    e.preventDefault();
    setIsDragOver(false);

    const items = e.dataTransfer.items;
    if (items && items.length > 0) {
      const files = [];
      const queue = [];

      for (let i = 0; i < items.length; i++) {
        const item = items[i];
        if (item.webkitGetAsEntry) {
          const entry = item.webkitGetAsEntry();
          if (entry) queue.push(entry);
        } else {
          const file = item.getAsFile();
          if (file) files.push(file);
        }
      }

      if (queue.length > 0) {
        const readEntries = async (entry, path = '') => {
          if (entry.isFile) {
            return new Promise((resolve) => {
              entry.file((file) => {
                file.customPath = path ? `${path}/${file.name}` : file.name;
                files.push(file);
                resolve();
              });
            });
          } else if (entry.isDirectory) {
            const dirReader = entry.createReader();
            const entries = await new Promise((resolve) => {
              dirReader.readEntries((results) => resolve(results));
            });
            const subPromises = entries.map((subEntry) =>
              readEntries(subEntry, path ? `${path}/${entry.name}` : entry.name)
            );
            await Promise.all(subPromises);
          }
        };

        for (const entry of queue) {
          await readEntries(entry);
        }
      }

      if (files.length > 0) {
        onSendFiles(files);
      }
    } else if (e.dataTransfer.files?.length > 0) {
      onSendFiles(Array.from(e.dataTransfer.files));
    }
  };

  const handleFileInputChange = (e) => {
    if (e.target.files && e.target.files.length > 0) {
      onSendFiles(Array.from(e.target.files));
      e.target.value = '';
    }
  };

  const receivedImages = receivedFiles.filter((f) => f.mimeType?.startsWith('image/'));

  // Helper to render URLs as clickable links
  const renderMessageContent = (text) => {
    const urlRegex = /(https?:\/\/[^\s]+)/g;
    const parts = text.split(urlRegex);
    return parts.map((part, i) => {
      if (part.match(urlRegex)) {
        return (
          <a
            key={i}
            href={part}
            target="_blank"
            rel="noopener noreferrer"
            className="underline underline-offset-2 break-all text-blue-600 dark:text-blue-400 hover:opacity-80"
          >
            {part}
          </a>
        );
      }
      return <span key={i}>{part}</span>;
    });
  };

  return (
    <div className={`w-full ${activeTab === 'convert' ? 'max-w-5xl' : 'max-w-3xl'} mx-auto px-4 py-1 z-10 animate-in fade-in duration-200 transition-[max-width]`}>
      
      {/* Top Room Bar */}
      <div className="bg-white/90 dark:bg-zinc-900/90 backdrop-blur-xl border border-zinc-200/80 dark:border-zinc-800/80 rounded-2xl p-4 sm:p-5 shadow-sm mb-4 flex flex-wrap items-center justify-between gap-3">
        <div className="flex items-center gap-3">
          <div className="flex flex-col">
            <span className="text-[10px] text-zinc-400 font-medium uppercase tracking-wider">Room Code</span>
            <div className="flex items-center gap-2">
              <span className="text-2xl font-bold font-mono tracking-wider text-zinc-900 dark:text-zinc-50">
                {displayCode}
              </span>
              <button
                onClick={handleCopyRoomCode}
                title="Copy Room Code"
                className="p-1.5 rounded-lg text-zinc-400 hover:text-zinc-800 dark:hover:text-zinc-200 hover:bg-zinc-100 dark:hover:bg-zinc-800 transition-colors"
              >
                {copiedCode ? <Check className="w-4 h-4 text-emerald-500" /> : <Copy className="w-4 h-4" />}
              </button>
            </div>
          </div>

          <div className="h-7 w-px bg-zinc-200 dark:bg-zinc-800 mx-1 hidden sm:block" />

          {/* Status badge */}
          <div className="hidden sm:flex items-center gap-2 px-2.5 py-1 rounded-full text-xs font-medium bg-zinc-100 dark:bg-zinc-800/80 text-zinc-600 dark:text-zinc-300 border border-zinc-200/60 dark:border-zinc-700/60">
            <span className={`w-2 h-2 rounded-full ${peers.length > 0 ? 'bg-emerald-500' : 'bg-amber-500'}`} />
            <span>
              {peers.length > 0 ? `${peers.length} Device${peers.length > 1 ? 's' : ''} Connected` : 'Waiting for device...'}
            </span>
          </div>

          {/* Connection mode badge: Direct P2P vs Relayed (TURN / server fallback) */}
          {peers.length > 0 && (
            <div
              title={
                connectionMode === 'direct'
                  ? 'Direct peer-to-peer connection (fastest, nothing passes through a relay)'
                  : connectionMode === 'relayed' || connectionMode === 'relay'
                  ? 'Direct connection blocked by your network — transferring via TURN/server relay'
                  : 'Establishing the best connection…'
              }
              className={`flex items-center gap-1.5 px-2.5 py-1 rounded-full text-xs font-medium border ${
                connectionMode === 'direct'
                  ? 'bg-emerald-50 dark:bg-emerald-950/40 text-emerald-700 dark:text-emerald-400 border-emerald-200/60 dark:border-emerald-900/50'
                  : connectionMode === 'relayed' || connectionMode === 'relay'
                  ? 'bg-amber-50 dark:bg-amber-950/40 text-amber-700 dark:text-amber-400 border-amber-200/60 dark:border-amber-900/50'
                  : 'bg-zinc-100 dark:bg-zinc-800/80 text-zinc-500 border-zinc-200/60 dark:border-zinc-700/60'
              }`}
            >
              {connectionMode === 'direct' ? (
                <><Zap className="w-3 h-3" /><span>Direct</span></>
              ) : connectionMode === 'relayed' || connectionMode === 'relay' ? (
                <><Cloud className="w-3 h-3" /><span>Relayed</span></>
              ) : (
                <><Loader2 className="w-3 h-3 animate-spin" /><span>Connecting</span></>
              )}
            </div>
          )}

          {/* PIN-protected indicator */}
          {isPinProtected && (
            <div
              title="This room is PIN-protected — content is encrypted with your secret PIN"
              className="hidden sm:flex items-center gap-1.5 px-2.5 py-1 rounded-full text-xs font-medium bg-zinc-100 dark:bg-zinc-800/80 text-zinc-600 dark:text-zinc-300 border border-zinc-200/60 dark:border-zinc-700/60"
            >
              <Lock className="w-3 h-3" />
              <span>PIN</span>
            </div>
          )}
        </div>

        {/* Action Buttons */}
        <div className="flex items-center gap-1.5">
          {onNewRoomCode && (
            <button
              onClick={onNewRoomCode}
              title="Generate a new room code"
              className="p-2 sm:px-3 sm:py-1.5 rounded-xl text-xs font-medium text-zinc-600 dark:text-zinc-400 hover:text-zinc-900 dark:hover:text-zinc-100 hover:bg-zinc-100 dark:hover:bg-zinc-800 border border-zinc-200/60 dark:border-zinc-800 transition-colors flex items-center gap-1.5"
            >
              <RefreshCw className="w-3.5 h-3.5" />
              <span className="hidden sm:inline">New Code</span>
            </button>
          )}

          <button
            onClick={() => {
              setPinDraft(roomPin || '');
              setShowPinEditor((v) => !v);
            }}
            title={isPinProtected ? 'Change or remove room PIN' : 'Secure this room with a PIN'}
            className={`p-2 sm:px-3 sm:py-1.5 rounded-xl text-xs font-medium border transition-colors flex items-center gap-1.5 ${
              isPinProtected
                ? 'text-emerald-700 dark:text-emerald-400 border-emerald-200/60 dark:border-emerald-900/50 bg-emerald-50 dark:bg-emerald-950/40'
                : 'text-zinc-600 dark:text-zinc-400 hover:text-zinc-900 dark:hover:text-zinc-100 hover:bg-zinc-100 dark:hover:bg-zinc-800 border-zinc-200/60 dark:border-zinc-800'
            }`}
          >
            <Lock className="w-3.5 h-3.5" />
            <span className="hidden sm:inline">{isPinProtected ? 'PIN On' : 'Set PIN'}</span>
          </button>

          <button
            onClick={onOpenQR}
            className="p-2 sm:px-3 sm:py-1.5 rounded-xl text-xs font-medium text-zinc-600 dark:text-zinc-400 hover:text-zinc-900 dark:hover:text-zinc-100 hover:bg-zinc-100 dark:hover:bg-zinc-800 border border-zinc-200/60 dark:border-zinc-800 transition-colors flex items-center gap-1.5"
          >
            <QrCode className="w-3.5 h-3.5" />
            <span className="hidden sm:inline">QR Code</span>
          </button>

          <button
            onClick={onLeaveRoom}
            className="p-2 sm:px-3 sm:py-1.5 rounded-xl text-xs font-medium text-rose-600 dark:text-rose-400 hover:bg-rose-50 dark:hover:bg-rose-950/40 border border-rose-200/60 dark:border-rose-900/40 transition-colors flex items-center gap-1.5"
          >
            <LogOut className="w-3.5 h-3.5" />
            <span className="hidden sm:inline">Leave</span>
          </button>
        </div>
      </div>

      {/* In-room PIN editor */}
      {showPinEditor && (
        <div className="bg-white/90 dark:bg-zinc-900/90 backdrop-blur-xl border border-zinc-200/80 dark:border-zinc-800/80 rounded-2xl p-4 shadow-sm mb-4 animate-in fade-in slide-in-from-top-1 duration-200">
          <div className="flex items-center gap-1.5 mb-2">
            <Lock className="w-3.5 h-3.5 text-zinc-500" />
            <span className="text-xs font-semibold text-zinc-800 dark:text-zinc-100">Room PIN</span>
          </div>
          <div className="flex items-center gap-2">
            <input
              type="password"
              value={pinDraft}
              onChange={(e) => setPinDraft(e.target.value)}
              placeholder="Enter a PIN to lock this room (blank = no PIN)"
              className="flex-1 h-10 rounded-xl border border-zinc-200 dark:border-zinc-800 bg-zinc-50 dark:bg-zinc-950 px-3 text-xs text-zinc-900 dark:text-zinc-100 placeholder:text-zinc-400 focus:outline-none focus:ring-2 focus:ring-zinc-900/10 dark:focus:ring-zinc-100/10 focus:border-zinc-400 dark:focus:border-zinc-600"
            />
            <button
              onClick={() => {
                onSetPin?.(pinDraft);
                setShowPinEditor(false);
              }}
              className="h-10 px-4 rounded-xl bg-zinc-900 text-white dark:bg-zinc-100 dark:text-zinc-900 text-xs font-medium hover:opacity-90 transition-opacity"
            >
              {pinDraft.trim() ? 'Lock' : 'Clear'}
            </button>
          </div>
          <p className="text-[10px] text-zinc-400 mt-2">
            The PIN never leaves your device — it encrypts chat, notes & relayed files.
            Enter the <strong>same PIN on both devices</strong> for them to understand each other.
          </p>
        </div>
      )}

      {/* Connected Peers Strip */}
      <div className="mb-4 flex items-center gap-2 overflow-x-auto text-xs px-1">
        <div className="flex items-center gap-1.5 px-2.5 py-1 rounded-lg bg-zinc-100 dark:bg-zinc-800/80 text-zinc-700 dark:text-zinc-300 border border-zinc-200/60 dark:border-zinc-700/60">
          {deviceInfo?.isMobile ? <Smartphone className="w-3.5 h-3.5 text-zinc-400" /> : <Laptop className="w-3.5 h-3.5 text-zinc-400" />}
          <span>{deviceInfo?.deviceName} (You)</span>
        </div>

        {peers.map((peer) => (
          <div
            key={peer.id}
            className="flex items-center gap-1.5 px-2.5 py-1 rounded-lg bg-zinc-900 text-white dark:bg-zinc-100 dark:text-zinc-900 font-medium animate-in fade-in"
          >
            {peer.isMobile ? <Smartphone className="w-3.5 h-3.5 opacity-80" /> : <Laptop className="w-3.5 h-3.5 opacity-80" />}
            <span>{peer.deviceName || 'Peer Device'}</span>
            <span className="w-1.5 h-1.5 rounded-full bg-emerald-400" />
          </div>
        ))}

        {peers.length === 0 && (
          <span className="text-zinc-400 italic text-[11px] ml-1">
            Scan QR or enter this code on your other device to connect.
          </span>
        )}
      </div>

      {/* Toast Feedback & Incoming OCR / Message Banner */}
      {(actionToast || showIncomingBanner) && (
        <div className="mb-4 space-y-2 animate-in fade-in duration-150">
          {actionToast && (
            <div className="flex items-center justify-between gap-2 px-3.5 py-2.5 rounded-xl bg-emerald-50 dark:bg-emerald-950/50 border border-emerald-200/80 dark:border-emerald-900/60 text-xs text-emerald-800 dark:text-emerald-300">
              <span className="flex items-center gap-2 font-medium">
                <Check className="w-3.5 h-3.5 text-emerald-600 dark:text-emerald-400" />
                <span>{actionToast}</span>
              </span>
              <button
                type="button"
                onClick={() => setActionToast(null)}
                className="p-0.5 rounded hover:bg-emerald-200/50 dark:hover:bg-emerald-900/50"
              >
                <X className="w-3.5 h-3.5" />
              </button>
            </div>
          )}

          {showIncomingBanner && (
            <div className="flex flex-wrap items-center justify-between gap-2 px-3.5 py-2.5 rounded-xl bg-white/95 dark:bg-zinc-900/95 border border-zinc-200 dark:border-zinc-700 shadow-sm text-xs">
              <div className="flex items-center gap-2 min-w-0 flex-1">
                {incomingNotification.source === 'ocr' ? (
                  <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-md text-[10px] font-medium bg-emerald-50 dark:bg-emerald-950/60 text-emerald-700 dark:text-emerald-400 border border-emerald-200/60 dark:border-emerald-800/60 shrink-0">
                    <ScanText className="w-3 h-3" />
                    <span>Extracted from photo</span>
                  </span>
                ) : (
                  <MessageSquare className="w-3.5 h-3.5 text-zinc-400 shrink-0" />
                )}
                <span className="truncate text-zinc-700 dark:text-zinc-200 font-medium">
                  {incomingNotification.text}
                </span>
              </div>

              <div className="flex items-center gap-1.5 shrink-0">
                <button
                  type="button"
                  onClick={() => {
                    navigator.clipboard.writeText(incomingNotification.text);
                    setCopiedNotifId(incomingNotification.id);
                    setTimeout(() => setCopiedNotifId(null), 2000);
                  }}
                  className="px-2.5 py-1 rounded-lg bg-zinc-100 hover:bg-zinc-200 dark:bg-zinc-800 dark:hover:bg-zinc-700 text-zinc-800 dark:text-zinc-200 font-medium flex items-center gap-1 transition-colors"
                >
                  {copiedNotifId === incomingNotification.id ? (
                    <>
                      <Check className="w-3 h-3 text-emerald-500" />
                      <span>Copied</span>
                    </>
                  ) : (
                    <>
                      <Copy className="w-3 h-3" />
                      <span>Copy</span>
                    </>
                  )}
                </button>
                <button
                  type="button"
                  onClick={() => {
                    setActiveTab('text');
                    setTextMode('chat');
                    onDismissNotification?.();
                  }}
                  className="px-2.5 py-1 rounded-lg bg-zinc-900 text-white dark:bg-zinc-100 dark:text-zinc-900 font-medium hover:opacity-90 transition-opacity"
                >
                  View
                </button>
                <button
                  type="button"
                  onClick={() => onDismissNotification?.()}
                  className="p-1 rounded-lg text-zinc-400 hover:text-zinc-700 dark:hover:text-zinc-200"
                  title="Dismiss"
                >
                  <X className="w-3.5 h-3.5" />
                </button>
              </div>
            </div>
          )}
        </div>
      )}

      {/* Minimal Tabs Navigation */}
      <div className="flex items-center gap-1 mb-4 border-b border-zinc-200 dark:border-zinc-800 pb-2 overflow-x-auto">
        <button
          onClick={() => setActiveTab('text')}
          className={`flex items-center gap-2 px-3.5 py-1.5 rounded-lg text-xs font-medium transition-all shrink-0 ${
            activeTab === 'text'
              ? 'bg-zinc-900 text-white dark:bg-zinc-100 dark:text-zinc-900 shadow-sm'
              : 'text-zinc-500 hover:text-zinc-900 dark:hover:text-zinc-100'
          }`}
        >
          <MessageSquare className="w-3.5 h-3.5" />
          <span>Text & Messages</span>
          {messages.length > 0 && (
            <span className="px-1.5 py-0.2 rounded-full text-[10px] bg-zinc-700 text-zinc-200 dark:bg-zinc-300 dark:text-zinc-800">
              {messages.length}
            </span>
          )}
        </button>

        <button
          onClick={() => setActiveTab('files')}
          className={`flex items-center gap-2 px-3.5 py-1.5 rounded-lg text-xs font-medium transition-all shrink-0 ${
            activeTab === 'files'
              ? 'bg-zinc-900 text-white dark:bg-zinc-100 dark:text-zinc-900 shadow-sm'
              : 'text-zinc-500 hover:text-zinc-900 dark:hover:text-zinc-100'
          }`}
        >
          <File className="w-3.5 h-3.5" />
          <span>Files & Folders</span>
          {receivedFiles.length > 0 && (
            <span className="px-1.5 py-0.2 rounded-full text-[10px] bg-zinc-700 text-zinc-200 dark:bg-zinc-300 dark:text-zinc-800">
              {receivedFiles.length}
            </span>
          )}
        </button>

        <button
          onClick={() => setActiveTab('images')}
          className={`flex items-center gap-2 px-3.5 py-1.5 rounded-lg text-xs font-medium transition-all shrink-0 ${
            activeTab === 'images'
              ? 'bg-zinc-900 text-white dark:bg-zinc-100 dark:text-zinc-900 shadow-sm'
              : 'text-zinc-500 hover:text-zinc-900 dark:hover:text-zinc-100'
          }`}
        >
          <ImageIcon className="w-3.5 h-3.5" />
          <span>Photos</span>
          {receivedImages.length > 0 && (
            <span className="px-1.5 py-0.2 rounded-full text-[10px] bg-zinc-700 text-zinc-200 dark:bg-zinc-300 dark:text-zinc-800">
              {receivedImages.length}
            </span>
          )}
        </button>

        <button
          onClick={() => setActiveTab('convert')}
          className={`flex items-center gap-2 px-3.5 py-1.5 rounded-lg text-xs font-medium transition-all shrink-0 ${
            activeTab === 'convert'
              ? 'bg-zinc-900 text-white dark:bg-zinc-100 dark:text-zinc-900 shadow-sm'
              : 'text-zinc-500 hover:text-zinc-900 dark:hover:text-zinc-100'
          }`}
        >
          <Code2 className="w-3.5 h-3.5" />
          <span>Code Converter</span>
        </button>

        <button
          onClick={() => setActiveTab('live')}
          className={`flex items-center gap-2 px-3.5 py-1.5 rounded-lg text-xs font-medium transition-all shrink-0 ${
            activeTab === 'live'
              ? 'bg-zinc-900 text-white dark:bg-zinc-100 dark:text-zinc-900 shadow-sm'
              : 'text-zinc-500 hover:text-zinc-900 dark:hover:text-zinc-100'
          }`}
        >
          <Video className="w-3.5 h-3.5" />
          <span>Live</span>
          {(localStream || remoteStreams.length > 0) && (
            <span className="w-1.5 h-1.5 rounded-full bg-rose-500 animate-pulse" />
          )}
        </button>
      </div>

      {/* TAB 1: PROPER TEXTING & MESSAGING */}
      {activeTab === 'text' && (
        <div className="bg-white/90 dark:bg-zinc-900/90 backdrop-blur-xl border border-zinc-200/80 dark:border-zinc-800/80 rounded-2xl p-4 sm:p-5 shadow-sm space-y-4">
          
          {/* Header & Sub-mode toggle: Chat vs Live Notepad + Photo-to-Text */}
          <div className="flex flex-wrap items-center justify-between gap-2 border-b border-zinc-100 dark:border-zinc-800/60 pb-3">
            <div className="flex flex-wrap items-center gap-1.5">
              <div className="flex items-center gap-1.5 p-1 bg-zinc-100 dark:bg-zinc-800/60 rounded-xl text-xs">
                <button
                  onClick={() => setTextMode('scratchpad')}
                  className={`px-3 py-1 rounded-lg font-medium transition-all ${
                    textMode === 'scratchpad'
                      ? 'bg-white dark:bg-zinc-900 text-zinc-900 dark:text-zinc-100 shadow-xs'
                      : 'text-zinc-500 hover:text-zinc-800 dark:hover:text-zinc-200'
                  }`}
                >
                  Live Synced Notepad
                </button>
                <button
                  onClick={() => setTextMode('chat')}
                  className={`px-3 py-1 rounded-lg font-medium transition-all flex items-center gap-1.5 ${
                    textMode === 'chat'
                      ? 'bg-white dark:bg-zinc-900 text-zinc-900 dark:text-zinc-100 shadow-xs'
                      : 'text-zinc-500 hover:text-zinc-800 dark:hover:text-zinc-200'
                  }`}
                >
                  <span>Instant Messages</span>
                  {showIncomingBanner && (
                    <span className="w-1.5 h-1.5 rounded-full bg-emerald-500 animate-pulse" />
                  )}
                </button>
              </div>

              <button
                type="button"
                onClick={() => setShowOcrPanel((prev) => !prev)}
                className={`flex items-center gap-1.5 px-3 py-1.5 rounded-xl text-xs font-medium border transition-colors ${
                  showOcrPanel
                    ? 'bg-zinc-900 text-white border-zinc-900 dark:bg-zinc-100 dark:text-zinc-900 dark:border-zinc-100'
                    : 'bg-zinc-100/80 hover:bg-zinc-200/80 dark:bg-zinc-800/80 dark:hover:bg-zinc-700/80 text-zinc-700 dark:text-zinc-200 border-zinc-200/70 dark:border-zinc-700/70'
                }`}
              >
                <ScanText className="w-3.5 h-3.5" />
                <span>Scan Text</span>
              </button>
            </div>

            {textMode === 'scratchpad' ? (
              <div className="flex items-center gap-1.5">
                <button
                  type="button"
                  onClick={() => handleOpenConverterWithText(syncedText, 'auto')}
                  disabled={!syncedText.trim()}
                  title="Convert notepad code"
                  className="flex items-center gap-1 px-2.5 py-1 rounded-lg text-xs font-medium text-zinc-600 dark:text-zinc-400 hover:text-zinc-900 dark:hover:text-zinc-100 hover:bg-zinc-100 dark:hover:bg-zinc-800 disabled:opacity-40 transition-colors"
                >
                  <Code2 className="w-3.5 h-3.5" />
                  <span>Convert</span>
                </button>
                <button
                  onClick={handleCopyText}
                  className="flex items-center gap-1 px-2.5 py-1 rounded-lg text-xs font-medium text-zinc-600 dark:text-zinc-400 hover:text-zinc-900 dark:hover:text-zinc-100 hover:bg-zinc-100 dark:hover:bg-zinc-800 transition-colors"
                >
                  {copiedText ? <Check className="w-3.5 h-3.5 text-emerald-500" /> : <Copy className="w-3.5 h-3.5" />}
                  <span>{copiedText ? 'Copied' : 'Copy All'}</span>
                </button>
              </div>
            ) : (
              <span className="text-[11px] text-zinc-400">
                {messages.length} message{messages.length === 1 ? '' : 's'}
              </span>
            )}
          </div>

          {/* Photo-to-Text (OCR) Sender Panel */}
          {showOcrPanel && (
            <PhotoToTextPanel
              onSendText={handleSendOcrText}
              onClose={() => setShowOcrPanel(false)}
            />
          )}

          {/* Sub-mode A: Instant Messages / Snippets Feed */}
          {textMode === 'chat' && (
            <div className="space-y-4">
              {/* Message Feed Container */}
              <div className="min-h-[260px] max-h-[380px] overflow-y-auto space-y-2.5 pr-1">
                {messages.length === 0 ? (
                  <div className="flex flex-col items-center justify-center py-14 text-center text-zinc-400 text-xs space-y-1">
                    <MessageSquare className="w-6 h-6 opacity-40 mb-1" />
                    <p className="font-medium text-zinc-500 dark:text-zinc-400">No messages yet</p>
                    <p>Type below or paste text to share instantly between devices.</p>
                  </div>
                ) : (
                  messages.map((msg) => {
                    const isMe = msg.senderId === deviceInfo?.id || msg.isMe;
                    const isOcr = msg.source === 'ocr';
                    return (
                      <div
                        key={msg.id}
                        className={`flex flex-col ${isMe ? 'items-end' : 'items-start'} group`}
                      >
                        <div className="flex flex-wrap items-center gap-2 mb-1 px-1">
                          <span className="text-[10px] text-zinc-400">
                            {isMe ? 'You' : msg.senderName || 'Peer'}
                          </span>
                          <span className="text-[9px] text-zinc-400">
                            {new Date(msg.timestamp).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}
                          </span>
                          {isOcr && (
                            <span className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded-md text-[10px] font-medium bg-emerald-50 dark:bg-emerald-950/50 text-emerald-700 dark:text-emerald-400 border border-emerald-200/60 dark:border-emerald-800/50">
                              <ScanText className="w-2.5 h-2.5" />
                              <span>Extracted from photo</span>
                            </span>
                          )}
                        </div>

                        <div className={`flex flex-col ${isMe ? 'items-end' : 'items-start'} gap-1 max-w-[90%] sm:max-w-[78%]`}>
                          <div
                            className={`p-3 rounded-2xl text-xs sm:text-sm leading-relaxed whitespace-pre-wrap break-words ${
                              isMe
                                ? 'bg-zinc-900 text-zinc-100 dark:bg-zinc-100 dark:text-zinc-900 rounded-tr-sm'
                                : 'bg-zinc-100 dark:bg-zinc-800 text-zinc-900 dark:text-zinc-100 rounded-tl-sm border border-zinc-200/60 dark:border-zinc-700/60'
                            }`}
                          >
                            {renderMessageContent(msg.text)}
                          </div>

                          {/* Copy & Download (.txt) Actions */}
                          <div className="flex items-center gap-1 px-1">
                            <button
                              type="button"
                              onClick={() => handleCopyMessage(msg.text, msg.id)}
                              title="Copy to clipboard"
                              className="inline-flex items-center gap-1 px-2 py-1 rounded-lg text-[11px] font-medium text-zinc-500 hover:text-zinc-900 dark:text-zinc-400 dark:hover:text-zinc-100 hover:bg-zinc-100 dark:hover:bg-zinc-800 transition-colors"
                            >
                              {copiedMsgId === msg.id ? (
                                <>
                                  <Check className="w-3 h-3 text-emerald-500" />
                                  <span className="text-emerald-600 dark:text-emerald-400">Copied</span>
                                </>
                              ) : (
                                <>
                                  <Copy className="w-3 h-3" />
                                  <span>Copy</span>
                                </>
                              )}
                            </button>

                            <button
                              type="button"
                              onClick={() => handleDownloadMessageTxt(msg)}
                              title="Download as .txt"
                              className="inline-flex items-center gap-1 px-2 py-1 rounded-lg text-[11px] font-medium text-zinc-500 hover:text-zinc-900 dark:text-zinc-400 dark:hover:text-zinc-100 hover:bg-zinc-100 dark:hover:bg-zinc-800 transition-colors"
                            >
                              <Download className="w-3 h-3" />
                              <span>.txt</span>
                            </button>

                            <button
                              type="button"
                              onClick={() => handleOpenConverterWithText(msg.text, 'auto')}
                              title="Open in Code Converter"
                              className="inline-flex items-center gap-1 px-2 py-1 rounded-lg text-[11px] font-medium text-zinc-500 hover:text-zinc-900 dark:text-zinc-400 dark:hover:text-zinc-100 hover:bg-zinc-100 dark:hover:bg-zinc-800 transition-colors"
                            >
                              <Code2 className="w-3 h-3" />
                              <span>Convert</span>
                            </button>
                          </div>
                        </div>
                      </div>
                    );
                  })
                )}
                <div ref={messagesEndRef} />
              </div>

              {/* Message Input Box */}
              <form onSubmit={handleSendMessageSubmit} className="pt-2 flex items-center gap-2">
                <div className="relative flex-1">
                  <input
                    type="text"
                    value={messageInput}
                    onChange={(e) => setMessageInput(e.target.value)}
                    placeholder="Type a message, note, or link..."
                    className="w-full h-11 rounded-xl border border-zinc-200 dark:border-zinc-800 bg-zinc-50 dark:bg-zinc-950 px-3.5 text-xs sm:text-sm text-zinc-900 dark:text-zinc-100 placeholder:text-zinc-400 focus:outline-none focus:ring-2 focus:ring-zinc-900/10 dark:focus:ring-zinc-100/10 focus:border-zinc-400 dark:focus:border-zinc-600 transition-all pr-16"
                  />
                  {!messageInput && (
                    <button
                      type="button"
                      onClick={handleQuickPaste}
                      className="absolute right-2 top-1/2 -translate-y-1/2 px-2 py-0.5 rounded text-[11px] font-medium text-zinc-400 hover:text-zinc-700 dark:hover:text-zinc-200"
                    >
                      Paste
                    </button>
                  )}
                </div>

                <button
                  type="button"
                  onClick={() => setShowOcrPanel((prev) => !prev)}
                  title="Photo to Text (OCR)"
                  className={`h-11 px-3 rounded-xl border text-xs sm:text-sm font-medium transition-colors flex items-center gap-1.5 shrink-0 ${
                    showOcrPanel
                      ? 'bg-zinc-900 text-white border-zinc-900 dark:bg-zinc-100 dark:text-zinc-900 dark:border-zinc-100'
                      : 'border-zinc-200 dark:border-zinc-800 bg-zinc-50 dark:bg-zinc-950 text-zinc-700 dark:text-zinc-200 hover:bg-zinc-100 dark:hover:bg-zinc-800'
                  }`}
                >
                  <ScanText className="w-4 h-4" />
                  <span className="hidden sm:inline">Scan</span>
                </button>

                <button
                  type="submit"
                  disabled={!messageInput.trim()}
                  className="h-11 px-4 rounded-xl bg-zinc-900 text-white dark:bg-zinc-100 dark:text-zinc-900 font-medium text-xs sm:text-sm hover:opacity-90 disabled:opacity-40 transition-opacity flex items-center gap-1.5"
                >
                  <Send className="w-3.5 h-3.5" />
                  <span className="hidden sm:inline">Send</span>
                </button>
              </form>
            </div>
          )}

          {/* Sub-mode B: Live Collaborative Scratchpad (Tarang Notepad) */}
          {textMode === 'scratchpad' && (
            <div className="space-y-3">
              <textarea
                value={syncedText}
                onChange={(e) => onTextChange(e.target.value)}
                placeholder="Type or paste notes, code snippets, or text here to sync live across devices..."
                rows={9}
                className="w-full rounded-xl border border-zinc-200 dark:border-zinc-800 bg-zinc-50 dark:bg-zinc-950 p-3.5 font-mono text-xs sm:text-sm text-zinc-900 dark:text-zinc-100 placeholder:text-zinc-400 focus:outline-none focus:ring-2 focus:ring-zinc-900/10 dark:focus:ring-zinc-100/10 focus:border-zinc-400 dark:focus:border-zinc-600 resize-y leading-relaxed"
              />

              <div className="flex items-center justify-between text-[11px] text-zinc-400 font-mono">
                <span>{syncedText.length} characters • {syncedText.trim() ? syncedText.trim().split(/\s+/).length : 0} words</span>
                {syncedText && (
                  <button
                    onClick={() => onTextChange('')}
                    className="text-rose-500 hover:underline"
                  >
                    Clear Note
                  </button>
                )}
              </div>
            </div>
          )}

        </div>
      )}

      {/* TAB 2: FILES & FOLDERS */}
      {activeTab === 'files' && (
        <div className="space-y-4">
          {/* Dropzone */}
          <div
            onDragOver={handleDragOver}
            onDragLeave={handleDragLeave}
            onDrop={handleDrop}
            className={`border border-dashed rounded-2xl p-7 sm:p-9 text-center transition-all duration-200 ${
              isDragOver
                ? 'border-zinc-900 dark:border-zinc-100 bg-zinc-100/60 dark:bg-zinc-800/60'
                : 'border-zinc-300 dark:border-zinc-800 bg-white/60 dark:bg-zinc-900/60 hover:border-zinc-400 dark:hover:border-zinc-700'
            }`}
          >
            <div className="flex flex-col items-center justify-center space-y-3 max-w-sm mx-auto">
              <UploadCloud className="w-8 h-8 text-zinc-400" />
              <div>
                <p className="font-semibold text-sm sm:text-base text-zinc-900 dark:text-zinc-100">
                  Drag and drop files or folders
                </p>
                <p className="text-xs text-zinc-400 mt-0.5">
                  Direct peer transfer with no file size limit
                </p>
              </div>

              {/* Upload buttons */}
              <div className="flex items-center justify-center gap-2 pt-1">
                <button
                  type="button"
                  onClick={() => fileInputRef.current?.click()}
                  className="px-3.5 py-1.5 rounded-lg text-xs font-medium bg-zinc-900 text-white hover:bg-zinc-800 dark:bg-zinc-100 dark:text-zinc-900 dark:hover:bg-zinc-200 transition-colors flex items-center gap-1.5"
                >
                  <File className="w-3.5 h-3.5" />
                  <span>Select Files</span>
                </button>

                <button
                  type="button"
                  onClick={() => folderInputRef.current?.click()}
                  className="px-3.5 py-1.5 rounded-lg text-xs font-medium bg-zinc-100 hover:bg-zinc-200 dark:bg-zinc-800 dark:hover:bg-zinc-700 text-zinc-800 dark:text-zinc-200 transition-colors flex items-center gap-1.5 border border-zinc-200/60 dark:border-zinc-700/60"
                >
                  <Folder className="w-3.5 h-3.5" />
                  <span>Select Folder</span>
                </button>
              </div>

              <input
                ref={fileInputRef}
                type="file"
                multiple
                className="hidden"
                onChange={handleFileInputChange}
              />
              <input
                ref={folderInputRef}
                type="file"
                webkitdirectory="true"
                directory="true"
                multiple
                className="hidden"
                onChange={handleFileInputChange}
              />
            </div>
          </div>

          {/* Active & Queued Transfers (Overall + Per-File) */}
          {activeTransfers.length > 0 && (() => {
            const totalBatchBytes = activeTransfers.reduce((acc, t) => acc + (t.totalBytes ?? t.size ?? 0), 0);
            const transferredBatchBytes = activeTransfers.reduce((acc, t) => {
              if (t.state === 'done') return acc + (t.totalBytes ?? t.size ?? 0);
              return acc + Math.min(t.bytesTransferred || 0, t.totalBytes ?? t.size ?? 0);
            }, 0);
            const overallProgress = totalBatchBytes > 0
              ? Math.min(100, Math.round((transferredBatchBytes / totalBatchBytes) * 100))
              : activeTransfers.every((t) => t.state === 'done') ? 100 : 0;
            const activeItem = activeTransfers.find((t) => t.state === 'sending' || t.state === 'saving');
            const activeSpeed = activeItem?.speed || 0;
            const remainingBatchBytes = Math.max(0, totalBatchBytes - transferredBatchBytes);
            const overallEta = activeSpeed > 0 ? remainingBatchBytes / activeSpeed : 0;
            const hasFinished = activeTransfers.some((t) => ['done', 'cancelled', 'failed'].includes(t.state));
            const inFlightCount = activeTransfers.filter((t) => ['waiting', 'sending', 'saving'].includes(t.state)).length;

            const stateBadgeClass = (state) => {
              switch (state) {
                case 'done':
                  return 'bg-emerald-50 dark:bg-emerald-950/50 text-emerald-700 dark:text-emerald-400 border-emerald-200/70 dark:border-emerald-900/50';
                case 'cancelled':
                  return 'bg-zinc-100 dark:bg-zinc-800 text-zinc-500 dark:text-zinc-400 border-zinc-200 dark:border-zinc-700';
                case 'failed':
                  return 'bg-rose-50 dark:bg-rose-950/50 text-rose-600 dark:text-rose-400 border-rose-200/70 dark:border-rose-900/50';
                case 'saving':
                  return 'bg-blue-50 dark:bg-blue-950/50 text-blue-700 dark:text-blue-400 border-blue-200/70 dark:border-blue-900/50';
                case 'sending':
                  return 'bg-zinc-900 text-white dark:bg-zinc-100 dark:text-zinc-900 border-transparent';
                default:
                  return 'bg-amber-50 dark:bg-amber-950/40 text-amber-700 dark:text-amber-400 border-amber-200/70 dark:border-amber-900/50';
              }
            };

            return (
              <div className="bg-white/90 dark:bg-zinc-900/90 border border-zinc-200/80 dark:border-zinc-800/80 rounded-2xl p-4 shadow-xs space-y-3">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="flex items-center gap-2">
                    <h4 className="text-[11px] font-semibold uppercase tracking-wider text-zinc-400">
                      Transfers ({activeTransfers.length})
                    </h4>
                    {inFlightCount > 0 && (
                      <span className="text-[10px] font-mono text-zinc-500 dark:text-zinc-400">
                        {inFlightCount} active
                      </span>
                    )}
                  </div>
                  <div className="flex items-center gap-2.5 text-[11px] text-zinc-400 font-mono">
                    {activeSpeed > 0 && <span>{formatSpeed(activeSpeed)}</span>}
                    {overallEta > 0 && <span>{formatTimeRemaining(overallEta)}</span>}
                    {hasFinished && onClearFinishedTransfers && (
                      <button
                        type="button"
                        onClick={onClearFinishedTransfers}
                        className="font-sans text-[11px] font-medium text-zinc-500 hover:text-zinc-900 dark:hover:text-zinc-100"
                      >
                        Clear finished
                      </button>
                    )}
                  </div>
                </div>

                {/* Overall progress bar across batch */}
                {activeTransfers.length > 1 && (
                  <div className="space-y-1 pb-1 border-b border-zinc-100 dark:border-zinc-800/80">
                    <div className="w-full bg-zinc-200 dark:bg-zinc-800 h-2 rounded-full overflow-hidden">
                      <div
                        className="bg-zinc-900 dark:bg-zinc-100 h-full rounded-full transition-all duration-200"
                        style={{ width: `${overallProgress}%` }}
                      />
                    </div>
                    <div className="flex items-center justify-between text-[10px] text-zinc-400 font-mono">
                      <span>Overall: {formatBytes(transferredBatchBytes)} / {formatBytes(totalBatchBytes)}</span>
                      <span>{overallProgress}%</span>
                    </div>
                  </div>
                )}

                <div className="space-y-2 max-h-[340px] overflow-y-auto pr-0.5">
                  {activeTransfers.map((item) => {
                    const st = item.state || 'waiting';
                    const isTerminal = ['done', 'cancelled', 'failed'].includes(st);
                    const total = item.totalBytes ?? item.size ?? 0;
                    const doneBytes = st === 'done' ? total : (item.bytesTransferred || 0);
                    const pct = item.progress ?? (total === 0 ? (st === 'done' ? 100 : 0) : Math.min(100, Math.round((doneBytes / total) * 100)));

                    return (
                      <div
                        key={item.fileId}
                        className="p-3 rounded-xl bg-zinc-50 dark:bg-zinc-800/60 border border-zinc-200/60 dark:border-zinc-700/60 space-y-1.5"
                      >
                        <div className="flex items-center justify-between text-xs gap-2">
                          <div className="flex items-center gap-2 min-w-0">
                            <span className={`px-1.5 py-0.5 rounded-md text-[10px] font-medium border shrink-0 ${stateBadgeClass(st)}`}>
                              {st}
                            </span>
                            <span className="text-[10px] font-mono text-zinc-400 shrink-0">
                              {item.isSending ? '↑' : '↓'}
                            </span>
                            <span className="font-medium text-zinc-900 dark:text-zinc-100 truncate">
                              {item.name}
                            </span>
                          </div>
                          <div className="flex items-center gap-2 shrink-0 text-zinc-400 text-[11px]">
                            {!isTerminal && item.speed > 0 && <span>{formatSpeed(item.speed)}</span>}
                            {!isTerminal && item.eta > 0 && <span>{formatTimeRemaining(item.eta)}</span>}
                            <button
                              type="button"
                              onClick={() => onCancelTransfer(item.fileId)}
                              title={isTerminal ? 'Dismiss' : 'Cancel transfer'}
                              className="hover:text-rose-500 p-0.5"
                            >
                              <X className="w-3.5 h-3.5" />
                            </button>
                          </div>
                        </div>

                        <div className="w-full bg-zinc-200 dark:bg-zinc-700 h-1.5 rounded-full overflow-hidden">
                          <div
                            className={`h-full rounded-full transition-all duration-200 ${
                              st === 'failed'
                                ? 'bg-rose-500'
                                : st === 'done'
                                ? 'bg-emerald-500'
                                : 'bg-zinc-900 dark:bg-zinc-100'
                            }`}
                            style={{ width: `${pct}%` }}
                          />
                        </div>

                        <div className="flex items-center justify-between text-[10px] text-zinc-400 font-mono">
                          <span>{formatBytes(doneBytes)} / {formatBytes(total)}</span>
                          <span>{pct}%</span>
                        </div>

                        {st === 'failed' && item.error && (
                          <p className="text-[11px] text-rose-500 break-words">
                            {item.error}
                          </p>
                        )}
                      </div>
                    );
                  })}
                </div>
              </div>
            );
          })()}

          {/* Received Files List */}
          <div className="bg-white/90 dark:bg-zinc-900/90 border border-zinc-200/80 dark:border-zinc-800/80 rounded-2xl p-4 sm:p-5 shadow-xs space-y-3">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="flex flex-wrap items-center gap-2">
                <h4 className="text-[11px] font-semibold uppercase tracking-wider text-zinc-400">
                  Received Files ({receivedFiles.length})
                </h4>
                {onToggleAutoDownload && (
                  <button
                    type="button"
                    onClick={onToggleAutoDownload}
                    title="When enabled, incoming files automatically save straight into your system without download dialogs"
                    className={`inline-flex items-center gap-1.5 px-2 py-0.5 rounded-full text-[10px] font-medium border transition-colors ${
                      autoDownload
                        ? 'bg-emerald-50 dark:bg-emerald-950/40 text-emerald-700 dark:text-emerald-400 border-emerald-200/60 dark:border-emerald-900/50'
                        : 'bg-zinc-100 dark:bg-zinc-800 text-zinc-500 border-zinc-200 dark:border-zinc-700'
                    }`}
                  >
                    <span className={`w-1.5 h-1.5 rounded-full ${autoDownload ? 'bg-emerald-500 animate-pulse' : 'bg-zinc-400'}`} />
                    <span>Auto-Save {autoDownload ? 'ON' : 'OFF'}</span>
                  </button>
                )}
                {/* Pick destination folder button (File System Access API) */}
                {onSelectSaveDirectory && (
                  <div className="inline-flex items-center gap-1 text-[10px]">
                    {saveDirectoryName ? (
                      <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full bg-blue-50 dark:bg-blue-950/40 text-blue-700 dark:text-blue-300 border border-blue-200/60 dark:border-blue-900/50">
                        <Folder className="w-2.5 h-2.5" />
                        <span className="max-w-[120px] truncate">{saveDirectoryName}</span>
                        <button
                          type="button"
                          onClick={onClearSaveDirectory}
                          className="hover:text-rose-500 ml-0.5"
                          title="Reset to default Downloads"
                        >
                          <X className="w-2.5 h-2.5" />
                        </button>
                      </span>
                    ) : (
                      <button
                        type="button"
                        onClick={onSelectSaveDirectory}
                        title="Pick a folder on your system so received files go directly into it with 0 clicks and no download prompt"
                        className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full bg-zinc-100 hover:bg-zinc-200 dark:bg-zinc-800 dark:hover:bg-zinc-700 text-zinc-600 dark:text-zinc-300 border border-zinc-200/60 dark:border-zinc-700/60 transition-colors"
                      >
                        <Folder className="w-2.5 h-2.5" />
                        <span>Choose Save Folder</span>
                      </button>
                    )}
                  </div>
                )}
              </div>
              {receivedFiles.filter((f) => Boolean(f.blob)).length > 1 && (
                <button
                  onClick={onDownloadAllZip}
                  className="flex items-center gap-1.5 px-2.5 py-1 rounded-lg text-xs font-medium bg-zinc-900 text-white dark:bg-zinc-100 dark:text-zinc-900 transition-opacity hover:opacity-90"
                >
                  <Archive className="w-3.5 h-3.5" />
                  <span>Download All (.zip)</span>
                </button>
              )}
            </div>

            {receivedFiles.length === 0 ? (
              <div className="text-center py-8 text-zinc-400 text-xs">
                No files received yet.
              </div>
            ) : (
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
                {receivedFiles.map((file) => (
                  <div
                    key={file.fileId}
                    className="flex items-center justify-between p-2.5 rounded-xl bg-zinc-50 dark:bg-zinc-800/60 border border-zinc-200/60 dark:border-zinc-700/60"
                  >
                    <div className="flex items-center gap-2.5 overflow-hidden pr-2">
                      {file.previewUrl ? (
                        <img
                          src={file.previewUrl}
                          alt={file.name}
                          onClick={() => setSelectedImagePreview(file.previewUrl)}
                          className="w-9 h-9 object-cover rounded-lg cursor-pointer border border-zinc-200 dark:border-zinc-700"
                        />
                      ) : (
                        <div className="w-9 h-9 rounded-lg bg-zinc-200 dark:bg-zinc-700 flex items-center justify-center text-zinc-500 shrink-0">
                          <File className="w-4 h-4" />
                        </div>
                      )}

                      <div className="overflow-hidden">
                        <p className="text-xs font-medium text-zinc-900 dark:text-zinc-100 truncate">
                          {file.name}
                        </p>
                        <p className="text-[10px] text-zinc-400 font-mono">
                          {formatBytes(file.size)}
                        </p>
                      </div>
                    </div>

                    <div className="flex items-center gap-1 shrink-0">
                      {isConvertibleFile(file) && file.blob && (
                        <button
                          type="button"
                          onClick={() => handleConvertReceivedFile(file)}
                          className="inline-flex items-center gap-1 px-2 py-1 rounded-lg bg-zinc-200/70 hover:bg-zinc-300 dark:bg-zinc-700 dark:hover:bg-zinc-600 text-zinc-700 dark:text-zinc-200 text-[11px] font-medium transition-colors"
                          title="Convert code file"
                        >
                          <Code2 className="w-3 h-3" />
                          <span>Convert</span>
                        </button>
                      )}
                      {file.blob ? (
                        <button
                          onClick={() => {
                            triggerDownload(file.blob, file.name);
                            if (file.cleanupTempFile) {
                              setTimeout(() => file.cleanupTempFile?.(), 15000);
                            }
                          }}
                          className="p-1.5 rounded-lg bg-zinc-200/70 hover:bg-zinc-300 dark:bg-zinc-700 dark:hover:bg-zinc-600 text-zinc-700 dark:text-zinc-200 transition-colors"
                          title="Download"
                        >
                          <Download className="w-3.5 h-3.5" />
                        </button>
                      ) : (
                        <span className="px-2 py-1 rounded-md text-[10px] font-medium bg-emerald-50 dark:bg-emerald-950/40 text-emerald-700 dark:text-emerald-400 border border-emerald-200/60 dark:border-emerald-900/50">
                          Saved
                        </span>
                      )}
                    </div>
                  </div>
                ))}
              </div>
            )}
          </div>
        </div>
      )}

      {/* TAB 3: PHOTOS */}
      {activeTab === 'images' && (
        <div className="bg-white/90 dark:bg-zinc-900/90 border border-zinc-200/80 dark:border-zinc-800/80 rounded-2xl p-4 sm:p-5 shadow-xs space-y-3">
          <div className="flex items-center justify-between">
            <h4 className="text-xs font-semibold uppercase tracking-wider text-zinc-400">
              Shared Photos ({receivedImages.length})
            </h4>
          </div>

          {receivedImages.length === 0 ? (
            <div className="text-center py-10 text-zinc-400 text-xs">
              No photos shared yet. Send images in Files tab to view them here.
            </div>
          ) : (
            <div className="grid grid-cols-2 sm:grid-cols-3 md:grid-cols-4 gap-2.5">
              {receivedImages.map((img) => (
                <div
                  key={img.fileId}
                  className="relative group rounded-xl overflow-hidden aspect-square border border-zinc-200 dark:border-zinc-700 bg-zinc-100 dark:bg-zinc-800"
                >
                  <img
                    src={img.previewUrl}
                    alt={img.name}
                    className="w-full h-full object-cover cursor-pointer hover:scale-105 transition-transform duration-200"
                    onClick={() => setSelectedImagePreview(img.previewUrl)}
                  />
                  <div className="absolute inset-0 bg-black/40 opacity-0 group-hover:opacity-100 transition-opacity flex items-center justify-center gap-1.5">
                    <button
                      onClick={() => triggerDownload(img.blob, img.name)}
                      className="p-2 rounded-full bg-white text-zinc-900 shadow-sm"
                      title="Download"
                    >
                      <Download className="w-3.5 h-3.5" />
                    </button>
                    <button
                      onClick={() => setSelectedImagePreview(img.previewUrl)}
                      className="p-2 rounded-full bg-white text-zinc-900 shadow-sm"
                      title="View"
                    >
                      <ExternalLink className="w-3.5 h-3.5" />
                    </button>
                  </div>
                </div>
              ))}
            </div>
          )}
        </div>
      )}

      {/* TAB 4: CODE CONVERTER (kept mounted while in room so tab switches preserve output) */}
      <div className={activeTab === 'convert' ? 'block' : 'hidden'}>
        <CodeConverterPanel
          key={converterSeed?.key ?? 0}
          initialPayload={converterSeed}
          peersCount={peers.length}
          onSendFile={onSendFiles}
          onToast={showActionToast}
        />
      </div>

      {/* TAB 5: LIVE CALL / SCREEN SHARE */}
      {activeTab === 'live' && (
        <div className="bg-white/90 dark:bg-zinc-900/90 border border-zinc-200/80 dark:border-zinc-800/80 rounded-2xl p-4 sm:p-5 shadow-xs space-y-4">
          <div className="flex items-center justify-between border-b border-zinc-100 dark:border-zinc-800/60 pb-3">
            <h4 className="text-[11px] font-semibold uppercase tracking-wider text-zinc-400">
              Live Video & Screen Share
            </h4>
            {(localStream || remoteStreams.length > 0) && (
              <span className="flex items-center gap-1.5 text-[11px] font-medium text-rose-500">
                <span className="w-1.5 h-1.5 rounded-full bg-rose-500 animate-pulse" /> Live
              </span>
            )}
          </div>

          {/* Video grid */}
          {localStream || remoteStreams.length > 0 ? (
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
              {remoteStreams.map((r) => (
                <VideoTile key={r.peerId} stream={r.stream} label="Peer" />
              ))}
              {localStream && (
                <VideoTile
                  stream={localStream}
                  muted
                  mirror={!isScreenSharing}
                  label={isScreenSharing ? 'Your screen' : 'You'}
                />
              )}
            </div>
          ) : (
            <div className="flex flex-col items-center justify-center py-12 text-center text-zinc-400 text-xs space-y-4">
              <div className="flex flex-col items-center gap-1">
                <Video className="w-7 h-7 opacity-40" />
                <p className="font-medium text-zinc-500 dark:text-zinc-400">No live session yet</p>
                <p>Start your camera or share your screen with the connected device.</p>
              </div>
              <div className="flex items-center gap-2">
                <button
                  onClick={onStartCamera}
                  className="px-3.5 py-2 rounded-xl text-xs font-medium bg-zinc-900 text-white hover:bg-zinc-800 dark:bg-zinc-100 dark:text-zinc-900 dark:hover:bg-zinc-200 transition-colors flex items-center gap-1.5"
                >
                  <Video className="w-3.5 h-3.5" />
                  <span>Start Camera</span>
                </button>
                <button
                  onClick={onStartScreenShare}
                  className="px-3.5 py-2 rounded-xl text-xs font-medium bg-zinc-100 hover:bg-zinc-200 dark:bg-zinc-800 dark:hover:bg-zinc-700 text-zinc-800 dark:text-zinc-200 border border-zinc-200/60 dark:border-zinc-700/60 transition-colors flex items-center gap-1.5"
                >
                  <ScreenShare className="w-3.5 h-3.5" />
                  <span>Share Screen</span>
                </button>
              </div>
            </div>
          )}

          {/* Call controls */}
          {localStream && (
            <div className="flex items-center justify-center gap-2 pt-1">
              {!isScreenSharing && (
                <>
                  <button
                    onClick={onToggleMic}
                    title={micEnabled ? 'Mute microphone' : 'Unmute microphone'}
                    className={`p-2.5 rounded-full border transition-colors ${
                      micEnabled
                        ? 'bg-zinc-100 dark:bg-zinc-800 text-zinc-700 dark:text-zinc-200 border-zinc-200/60 dark:border-zinc-700/60'
                        : 'bg-rose-50 dark:bg-rose-950/40 text-rose-600 dark:text-rose-400 border-rose-200/60 dark:border-rose-900/50'
                    }`}
                  >
                    {micEnabled ? <Mic className="w-4 h-4" /> : <MicOff className="w-4 h-4" />}
                  </button>
                  <button
                    onClick={onToggleCamera}
                    title={cameraEnabled ? 'Turn camera off' : 'Turn camera on'}
                    className={`p-2.5 rounded-full border transition-colors ${
                      cameraEnabled
                        ? 'bg-zinc-100 dark:bg-zinc-800 text-zinc-700 dark:text-zinc-200 border-zinc-200/60 dark:border-zinc-700/60'
                        : 'bg-rose-50 dark:bg-rose-950/40 text-rose-600 dark:text-rose-400 border-rose-200/60 dark:border-rose-900/50'
                    }`}
                  >
                    {cameraEnabled ? <Video className="w-4 h-4" /> : <VideoOff className="w-4 h-4" />}
                  </button>
                </>
              )}
              <button
                onClick={onEndCall}
                title="End session"
                className="p-2.5 rounded-full bg-rose-600 text-white hover:bg-rose-700 transition-colors"
              >
                <PhoneOff className="w-4 h-4" />
              </button>
            </div>
          )}
        </div>
      )}

      {/* Lightbox Modal */}
      {selectedImagePreview && (
        <div
          onClick={() => setSelectedImagePreview(null)}
          className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-black/80 backdrop-blur-sm animate-in fade-in"
        >
          <div className="relative max-w-4xl max-h-[90vh]">
            <button
              onClick={() => setSelectedImagePreview(null)}
              className="absolute -top-9 right-0 p-1 text-white hover:text-zinc-300"
            >
              <X className="w-5 h-5" />
            </button>
            <img
              src={selectedImagePreview}
              alt="Fullscreen preview"
              className="max-w-full max-h-[85vh] rounded-xl object-contain"
            />
          </div>
        </div>
      )}

    </div>
  );
}
