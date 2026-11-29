import React, { useRef, useState } from 'react';
import {
  Camera,
  ImagePlus,
  ScanText,
  Send,
  RotateCcw,
  X,
  AlertCircle,
  FileWarning,
  Loader2,
} from 'lucide-react';
import { useOcr } from '../hooks/useOcr';

export default function PhotoToTextPanel({ onSendText, onClose }) {
  const {
    status,
    progress,
    statusLabel,
    previewUrl,
    extractedText,
    setExtractedText,
    error,
    imageMeta,
    processImage,
    reset,
  } = useOcr();

  const [isDragOver, setIsDragOver] = useState(false);
  const cameraInputRef = useRef(null);
  const uploadInputRef = useRef(null);

  const handleFileChange = (e) => {
    const file = e.target.files?.[0];
    if (file) {
      processImage(file);
    }
    e.target.value = '';
  };

  const handleDragOver = (e) => {
    e.preventDefault();
    setIsDragOver(true);
  };

  const handleDragLeave = (e) => {
    e.preventDefault();
    setIsDragOver(false);
  };

  const handleDrop = (e) => {
    e.preventDefault();
    setIsDragOver(false);
    const file = e.dataTransfer?.files?.[0];
    if (file) {
      processImage(file);
    }
  };

  const handlePasteImage = (e) => {
    const items = e.clipboardData?.items;
    if (!items) return;
    for (const item of items) {
      if (item.type.startsWith('image/')) {
        const file = item.getAsFile();
        if (file) {
          e.preventDefault();
          processImage(file);
          return;
        }
      }
    }
  };

  const handleSend = () => {
    const trimmed = extractedText.trim();
    if (!trimmed) return;
    onSendText(trimmed);
    reset();
  };

  const wordCount = extractedText.trim() ? extractedText.trim().split(/\s+/).length : 0;

  return (
    <div
      onPaste={handlePasteImage}
      className="rounded-xl border border-zinc-200 dark:border-zinc-800 bg-zinc-50/90 dark:bg-zinc-950/70 p-3.5 sm:p-4 space-y-3 animate-in fade-in duration-150"
    >
      {/* Panel Header */}
      <div className="flex items-center justify-between">
        <div className="flex items-center gap-2">
          <div className="w-7 h-7 rounded-lg bg-zinc-900 dark:bg-zinc-100 text-white dark:text-zinc-900 flex items-center justify-center">
            <ScanText className="w-4 h-4" />
          </div>
          <div>
            <h4 className="text-xs sm:text-sm font-semibold text-zinc-900 dark:text-zinc-100">
              Photo to Text (OCR)
            </h4>
            <p className="text-[11px] text-zinc-500 dark:text-zinc-400">
              Processed locally in your browser — nothing is uploaded until you send.
            </p>
          </div>
        </div>

        <button
          type="button"
          onClick={() => {
            reset();
            onClose?.();
          }}
          title="Close Photo to Text"
          className="p-1.5 rounded-lg text-zinc-400 hover:text-zinc-700 dark:hover:text-zinc-200 hover:bg-zinc-200/60 dark:hover:bg-zinc-800 transition-colors"
        >
          <X className="w-4 h-4" />
        </button>
      </div>

      {/* Hidden File Inputs */}
      <input
        ref={cameraInputRef}
        type="file"
        accept="image/*"
        capture="environment"
        className="hidden"
        onChange={handleFileChange}
      />
      <input
        ref={uploadInputRef}
        type="file"
        accept="image/png,image/jpeg,image/webp"
        className="hidden"
        onChange={handleFileChange}
      />

      {/* Capture / Upload Dropzone */}
      {status === 'idle' && (
        <div
          onDragOver={handleDragOver}
          onDragLeave={handleDragLeave}
          onDrop={handleDrop}
          className={`border border-dashed rounded-xl p-5 text-center transition-colors ${
            isDragOver
              ? 'border-zinc-900 dark:border-zinc-100 bg-zinc-200/50 dark:bg-zinc-800/70'
              : 'border-zinc-300 dark:border-zinc-700 bg-white/70 dark:bg-zinc-900/50 hover:border-zinc-400 dark:hover:border-zinc-600'
          }`}
        >
          <div className="flex flex-col items-center space-y-3">
            <div className="space-y-1">
              <p className="text-xs sm:text-sm font-medium text-zinc-800 dark:text-zinc-200">
                Take a photo or drop an image with text
              </p>
              <p className="text-[11px] text-zinc-400">
                Supports PNG, JPEG, WebP • You can also paste an image here
              </p>
            </div>

            <div className="flex flex-wrap items-center justify-center gap-2">
              <button
                type="button"
                onClick={() => cameraInputRef.current?.click()}
                className="px-3.5 py-2 rounded-xl text-xs font-medium bg-zinc-900 text-white hover:bg-zinc-800 dark:bg-zinc-100 dark:text-zinc-900 dark:hover:bg-zinc-200 transition-colors flex items-center gap-1.5"
              >
                <Camera className="w-3.5 h-3.5" />
                <span>Take Photo</span>
              </button>

              <button
                type="button"
                onClick={() => uploadInputRef.current?.click()}
                className="px-3.5 py-2 rounded-xl text-xs font-medium bg-zinc-100 hover:bg-zinc-200 dark:bg-zinc-800 dark:hover:bg-zinc-700 text-zinc-800 dark:text-zinc-200 border border-zinc-200/70 dark:border-zinc-700/70 transition-colors flex items-center gap-1.5"
              >
                <ImagePlus className="w-3.5 h-3.5" />
                <span>Upload Image</span>
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Selected Image Preview + OCR Extraction State */}
      {status !== 'idle' && (
        <div className="space-y-3">
          <div className="flex flex-col sm:flex-row gap-3 items-start">
            {/* Thumbnail Preview */}
            {previewUrl && (
              <div className="w-full sm:w-28 h-36 sm:h-28 shrink-0 rounded-xl overflow-hidden border border-zinc-200 dark:border-zinc-800 bg-zinc-100 dark:bg-zinc-900 relative">
                <img
                  src={previewUrl}
                  alt={imageMeta?.name || 'Selected photo for OCR'}
                  className="w-full h-full object-cover"
                />
              </div>
            )}

            {/* Status / Progress / Feedback */}
            <div className="flex-1 w-full space-y-2.5">
              <div className="flex items-center justify-between gap-2">
                <span className="text-xs font-medium text-zinc-700 dark:text-zinc-300 truncate">
                  {imageMeta?.name || 'Selected image'}
                </span>
                {imageMeta?.width && imageMeta?.height && (
                  <span className="text-[10px] font-mono text-zinc-400 shrink-0">
                    {imageMeta.width}×{imageMeta.height}
                    {imageMeta.wasDownscaled ? ' (scaled)' : ''}
                  </span>
                )}
              </div>

              {/* Processing Progress Bar */}
              {status === 'processing' && (
                <div className="space-y-1.5 rounded-xl bg-white dark:bg-zinc-900 border border-zinc-200/80 dark:border-zinc-800 p-3">
                  <div className="flex items-center justify-between text-xs">
                    <span className="flex items-center gap-1.5 text-zinc-700 dark:text-zinc-300 font-medium">
                      <Loader2 className="w-3.5 h-3.5 animate-spin" />
                      <span>{statusLabel || 'Extracting text...'}</span>
                    </span>
                    <span className="font-mono font-semibold text-zinc-900 dark:text-zinc-100">
                      {progress}%
                    </span>
                  </div>
                  <div className="w-full h-2 rounded-full bg-zinc-200 dark:bg-zinc-800 overflow-hidden">
                    <div
                      className="h-full rounded-full bg-zinc-900 dark:bg-zinc-100 transition-all duration-200"
                      style={{ width: `${progress}%` }}
                    />
                  </div>
                </div>
              )}

              {/* Empty Result Notice */}
              {status === 'empty' && (
                <div className="rounded-xl border border-amber-200/80 dark:border-amber-900/60 bg-amber-50/80 dark:bg-amber-950/30 p-3 text-xs text-amber-800 dark:text-amber-300 flex items-start gap-2">
                  <FileWarning className="w-4 h-4 shrink-0 mt-0.5" />
                  <div className="space-y-1">
                    <p className="font-semibold">No text detected in this image</p>
                    <p className="text-[11px] opacity-90">
                      Try retaking with better lighting, sharper focus, or cropping closer to the text.
                    </p>
                  </div>
                </div>
              )}

              {/* Error Notice */}
              {status === 'error' && (
                <div className="rounded-xl border border-rose-200/80 dark:border-rose-900/60 bg-rose-50/80 dark:bg-rose-950/30 p-3 text-xs text-rose-700 dark:text-rose-300 flex items-start gap-2">
                  <AlertCircle className="w-4 h-4 shrink-0 mt-0.5" />
                  <div className="space-y-1">
                    <p className="font-semibold">Text extraction failed</p>
                    <p className="text-[11px] opacity-90">{error}</p>
                  </div>
                </div>
              )}

              {/* Quick Retake / Clear buttons while processing, empty, or error */}
              {status !== 'done' && (
                <div className="flex flex-wrap items-center gap-2 pt-0.5">
                  <button
                    type="button"
                    onClick={reset}
                    className="px-3 py-1.5 rounded-lg text-xs font-medium border border-zinc-200 dark:border-zinc-700 text-zinc-700 dark:text-zinc-300 hover:bg-zinc-200/60 dark:hover:bg-zinc-800 transition-colors flex items-center gap-1.5"
                  >
                    <RotateCcw className="w-3.5 h-3.5" />
                    <span>Retake / Clear</span>
                  </button>
                </div>
              )}
            </div>
          </div>

          {/* Editable Extracted Textarea */}
          {status === 'done' && (
            <div className="space-y-2.5">
              <div className="flex items-center justify-between">
                <label className="text-[11px] font-semibold uppercase tracking-wider text-zinc-500 dark:text-zinc-400">
                  Extracted Text (editable)
                </label>
                {typeof imageMeta?.confidence === 'number' && (
                  <span className="text-[10px] font-mono text-zinc-400">
                    Confidence: {imageMeta.confidence}%
                  </span>
                )}
              </div>

              <textarea
                value={extractedText}
                onChange={(e) => setExtractedText(e.target.value)}
                rows={5}
                placeholder="Edit extracted text before sending..."
                className="w-full rounded-xl border border-zinc-200 dark:border-zinc-800 bg-white dark:bg-zinc-900 p-3 font-mono text-xs sm:text-sm text-zinc-900 dark:text-zinc-100 placeholder:text-zinc-400 focus:outline-none focus:ring-2 focus:ring-zinc-900/10 dark:focus:ring-zinc-100/10 focus:border-zinc-400 dark:focus:border-zinc-600 resize-y leading-relaxed"
              />

              <div className="flex flex-wrap items-center justify-between gap-2">
                <span className="text-[11px] text-zinc-400 font-mono">
                  {extractedText.length} chars • {wordCount} {wordCount === 1 ? 'word' : 'words'}
                </span>

                <div className="flex items-center gap-2">
                  <button
                    type="button"
                    onClick={reset}
                    className="h-9 px-3 rounded-xl text-xs font-medium border border-zinc-200 dark:border-zinc-700 text-zinc-700 dark:text-zinc-300 hover:bg-zinc-200/60 dark:hover:bg-zinc-800 transition-colors flex items-center gap-1.5"
                  >
                    <RotateCcw className="w-3.5 h-3.5" />
                    <span>Retake / Clear</span>
                  </button>

                  <button
                    type="button"
                    onClick={handleSend}
                    disabled={!extractedText.trim()}
                    className="h-9 px-4 rounded-xl bg-zinc-900 text-white dark:bg-zinc-100 dark:text-zinc-900 font-medium text-xs hover:opacity-90 disabled:opacity-40 transition-opacity flex items-center gap-1.5"
                  >
                    <Send className="w-3.5 h-3.5" />
                    <span>Send</span>
                  </button>
                </div>
              </div>
            </div>
          )}
        </div>
      )}
    </div>
  );
}
