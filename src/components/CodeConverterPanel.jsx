import React, { useState } from 'react';
import {
  AlertCircle,
  AlertTriangle,
  ArrowLeftRight,
  Check,
  Code2,
  Copy,
  Download,
  Loader2,
  Send,
  Sparkles,
  Trash2,
} from 'lucide-react';
import {
  MAX_CODE_CHARS,
  SUPPORTED_LANGUAGES,
  getExtensionForLanguage,
  getLanguageLabel,
} from '../utils/codeLanguages';
import { triggerDownload } from '../utils/zip';

function buildDownloadFilename(sourceFilename, targetLang) {
  const ext = getExtensionForLanguage(targetLang);
  if (!sourceFilename) {
    return `converted-code.${ext}`;
  }
  const base = sourceFilename.replace(/\.[^/.]+$/, '').trim() || 'converted-code';
  return `${base}.${ext}`;
}

export default function CodeConverterPanel({
  initialPayload = null,
  peersCount = 0,
  onSendFile,
  onToast,
}) {
  const initialSource = initialPayload?.sourceLang || 'auto';
  const initialTarget = initialSource !== 'auto' && initialSource === 'typescript'
    ? 'javascript'
    : 'typescript';

  const [sourceCode, setSourceCode] = useState(() => initialPayload?.code || '');
  const [sourceLang, setSourceLang] = useState(initialSource);
  const [targetLang, setTargetLang] = useState(initialTarget);
  const [sourceFilename, setSourceFilename] = useState(() => initialPayload?.filename || '');

  const [convertedCode, setConvertedCode] = useState('');
  const [detectedLang, setDetectedLang] = useState('');
  const [warnings, setWarnings] = useState([]);
  const [isLoading, setIsLoading] = useState(false);
  const [error, setError] = useState('');
  const [copiedOutput, setCopiedOutput] = useState(false);

  const charCount = sourceCode.length;
  const isOverLimit = charCount > MAX_CODE_CHARS;
  const isSameManualLang = sourceLang !== 'auto' && sourceLang === targetLang;

  const handleSourceLangChange = (nextSource) => {
    setSourceLang(nextSource);
    setError('');
    if (nextSource !== 'auto' && nextSource === targetLang) {
      const fallback = SUPPORTED_LANGUAGES.find((l) => l.id !== nextSource)?.id || 'python';
      setTargetLang(fallback);
    }
  };

  const handleSwapLanguages = () => {
    const effectiveSource = sourceLang !== 'auto' ? sourceLang : detectedLang;
    if (!effectiveSource || effectiveSource === targetLang) return;
    const isValidTarget = SUPPORTED_LANGUAGES.some((l) => l.id === effectiveSource);
    if (!isValidTarget) return;

    const prevTarget = targetLang;
    setSourceLang(prevTarget);
    setTargetLang(effectiveSource);
    if (convertedCode) {
      setSourceCode(convertedCode);
      setConvertedCode('');
      setDetectedLang('');
      setWarnings([]);
    }
    setError('');
  };

  const handlePasteClipboard = async () => {
    try {
      const clipText = await navigator.clipboard.readText();
      if (clipText) {
        setSourceCode(clipText);
        setSourceFilename('');
        setError('');
      }
    } catch {
      // Clipboard read permission denied
    }
  };

  const handleClear = () => {
    setSourceCode('');
    setSourceFilename('');
    setConvertedCode('');
    setDetectedLang('');
    setWarnings([]);
    setError('');
  };

  const handleConvert = async () => {
    setError('');
    setWarnings([]);

    if (!sourceCode.trim()) {
      setError('Please paste or load some source code first.');
      return;
    }
    if (isOverLimit) {
      setError(`Code exceeds the ${MAX_CODE_CHARS.toLocaleString()} character limit.`);
      return;
    }
    if (isSameManualLang) {
      setError('Source and target languages must be different.');
      return;
    }

    setIsLoading(true);
    try {
      const response = await fetch('/api/convert', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          code: sourceCode,
          sourceLang,
          targetLang,
        }),
      });

      let data = null;
      try {
        data = await response.json();
      } catch {
        data = null;
      }

      if (!response.ok) {
        setConvertedCode('');
        setDetectedLang('');
        setError(data?.error || `Conversion failed (HTTP ${response.status}).`);
        return;
      }

      setConvertedCode(data.code || '');
      setDetectedLang(data.detectedLang || '');
      setWarnings(Array.isArray(data.warnings) ? data.warnings : []);
    } catch {
      setConvertedCode('');
      setDetectedLang('');
      setError('Network error while contacting the conversion service. Please try again.');
    } finally {
      setIsLoading(false);
    }
  };

  const handleCopyOutput = async () => {
    if (!convertedCode) return;
    try {
      await navigator.clipboard.writeText(convertedCode);
      setCopiedOutput(true);
      setTimeout(() => setCopiedOutput(false), 2000);
    } catch {
      setError('Could not copy to clipboard.');
    }
  };

  const handleDownloadOutput = () => {
    if (!convertedCode) return;
    const filename = buildDownloadFilename(sourceFilename, targetLang);
    const blob = new Blob([convertedCode], { type: 'text/plain;charset=utf-8' });
    triggerDownload(blob, filename);
  };

  const handleSendToDevice = async () => {
    if (!convertedCode) return;
    if (peersCount === 0) {
      setError('No other device is connected in this room yet. Pair another device first to send.');
      return;
    }
    const filename = buildDownloadFilename(sourceFilename, targetLang);
    const file = new File([convertedCode], filename, { type: 'text/plain;charset=utf-8' });
    await onSendFile?.([file]);
    onToast?.(`Sent ${filename} to connected device${peersCount > 1 ? 's' : ''}`);
  };

  const canSwap = (sourceLang !== 'auto' || Boolean(detectedLang)) &&
    SUPPORTED_LANGUAGES.some((l) => l.id === (sourceLang !== 'auto' ? sourceLang : detectedLang)) &&
    (sourceLang !== 'auto' ? sourceLang : detectedLang) !== targetLang;

  return (
    <div className="bg-white/90 dark:bg-zinc-900/90 backdrop-blur-xl border border-zinc-200/80 dark:border-zinc-800/80 rounded-2xl p-4 sm:p-5 shadow-sm space-y-4">
      {/* Header + Notice */}
      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2.5 border-b border-zinc-100 dark:border-zinc-800/60 pb-3">
        <div className="flex items-center gap-2.5">
          <div className="w-8 h-8 rounded-xl bg-zinc-900 dark:bg-zinc-100 text-white dark:text-zinc-900 flex items-center justify-center shrink-0">
            <Code2 className="w-4 h-4" />
          </div>
          <div>
            <h3 className="text-sm font-semibold text-zinc-900 dark:text-zinc-100">
              Code Converter
            </h3>
            <p className="text-[11px] text-zinc-500 dark:text-zinc-400">
              Code is sent to an external AI service. Review output before use.
            </p>
          </div>
        </div>

        {sourceFilename && (
          <span className="inline-flex items-center gap-1.5 self-start sm:self-auto px-2.5 py-1 rounded-lg bg-zinc-100 dark:bg-zinc-800/80 border border-zinc-200/70 dark:border-zinc-700/70 text-[11px] font-mono text-zinc-600 dark:text-zinc-300">
            Loaded: {sourceFilename}
          </span>
        )}
      </div>

      {/* Controls Bar: Source Lang, Swap, Target Lang, Convert Button */}
      <div className="flex flex-col sm:flex-row items-stretch sm:items-end gap-2.5">
        <div className="flex-1 grid grid-cols-[1fr_auto_1fr] items-end gap-2">
          <div className="space-y-1">
            <label
              htmlFor="converter-source-lang"
              className="block text-[10px] font-semibold uppercase tracking-wider text-zinc-400 px-0.5"
            >
              Source Language
            </label>
            <select
              id="converter-source-lang"
              value={sourceLang}
              onChange={(e) => handleSourceLangChange(e.target.value)}
              disabled={isLoading}
              className="w-full h-10 rounded-xl border border-zinc-200 dark:border-zinc-800 bg-zinc-50 dark:bg-zinc-950 px-3 text-xs font-medium text-zinc-900 dark:text-zinc-100 focus:outline-none focus:ring-2 focus:ring-zinc-900/10 dark:focus:ring-zinc-100/10 focus:border-zinc-400 dark:focus:border-zinc-600"
            >
              <option value="auto">Auto-detect</option>
              {SUPPORTED_LANGUAGES.map((lang) => (
                <option key={lang.id} value={lang.id}>
                  {lang.label}
                </option>
              ))}
            </select>
          </div>

          <button
            type="button"
            onClick={handleSwapLanguages}
            disabled={!canSwap || isLoading}
            title="Swap languages"
            aria-label="Swap source and target languages"
            className="h-10 w-10 rounded-xl border border-zinc-200 dark:border-zinc-800 bg-zinc-50 dark:bg-zinc-950 hover:bg-zinc-100 dark:hover:bg-zinc-800 text-zinc-600 dark:text-zinc-300 disabled:opacity-40 flex items-center justify-center transition-colors"
          >
            <ArrowLeftRight className="w-3.5 h-3.5" />
          </button>

          <div className="space-y-1">
            <label
              htmlFor="converter-target-lang"
              className="block text-[10px] font-semibold uppercase tracking-wider text-zinc-400 px-0.5"
            >
              Target Language
            </label>
            <select
              id="converter-target-lang"
              value={targetLang}
              onChange={(e) => {
                setTargetLang(e.target.value);
                setError('');
              }}
              disabled={isLoading}
              className="w-full h-10 rounded-xl border border-zinc-200 dark:border-zinc-800 bg-zinc-50 dark:bg-zinc-950 px-3 text-xs font-medium text-zinc-900 dark:text-zinc-100 focus:outline-none focus:ring-2 focus:ring-zinc-900/10 dark:focus:ring-zinc-100/10 focus:border-zinc-400 dark:focus:border-zinc-600"
            >
              {SUPPORTED_LANGUAGES.map((lang) => (
                <option
                  key={lang.id}
                  value={lang.id}
                  disabled={sourceLang !== 'auto' && lang.id === sourceLang}
                >
                  {lang.label} (.{lang.ext})
                </option>
              ))}
            </select>
          </div>
        </div>

        <button
          type="button"
          onClick={handleConvert}
          disabled={isLoading || !sourceCode.trim() || isOverLimit || isSameManualLang}
          className="h-10 px-4 rounded-xl bg-zinc-900 text-white dark:bg-zinc-100 dark:text-zinc-900 text-xs font-semibold hover:opacity-90 disabled:opacity-40 transition-opacity flex items-center justify-center gap-1.5 shrink-0"
        >
          {isLoading ? (
            <>
              <Loader2 className="w-3.5 h-3.5 animate-spin" />
              <span>Converting...</span>
            </>
          ) : (
            <>
              <Sparkles className="w-3.5 h-3.5" />
              <span>Convert Code</span>
            </>
          )}
        </button>
      </div>

      {/* Error State */}
      {error && (
        <div
          role="alert"
          className="rounded-xl border border-rose-200/80 dark:border-rose-900/60 bg-rose-50/80 dark:bg-rose-950/30 p-3 text-xs text-rose-700 dark:text-rose-300 flex items-start gap-2"
        >
          <AlertCircle className="w-4 h-4 shrink-0 mt-0.5" />
          <span className="leading-relaxed">{error}</span>
        </div>
      )}

      {/* Warnings List */}
      {warnings.length > 0 && (
        <div className="rounded-xl border border-amber-200/80 dark:border-amber-900/60 bg-amber-50/80 dark:bg-amber-950/30 p-3 text-xs text-amber-800 dark:text-amber-300 space-y-1.5">
          <div className="flex items-center gap-1.5 font-semibold">
            <AlertTriangle className="w-3.5 h-3.5 shrink-0" />
            <span>Conversion Warnings ({warnings.length})</span>
          </div>
          <ul className="list-disc pl-5 space-y-0.5 text-[11px] leading-relaxed">
            {warnings.map((warning, idx) => (
              <li key={idx}>{warning}</li>
            ))}
          </ul>
        </div>
      )}

      {/* Side-by-side on desktop, stacked on mobile */}
      <div className="grid grid-cols-1 md:grid-cols-2 gap-3.5">
        {/* Source Input Pane */}
        <div className="flex flex-col space-y-2">
          <div className="flex items-center justify-between px-0.5">
            <span className="text-[11px] font-semibold uppercase tracking-wider text-zinc-500 dark:text-zinc-400">
              Source Code
            </span>
            <div className="flex items-center gap-1.5">
              <button
                type="button"
                onClick={handlePasteClipboard}
                className="px-2 py-0.5 rounded-md text-[11px] font-medium text-zinc-600 dark:text-zinc-300 hover:bg-zinc-100 dark:hover:bg-zinc-800 transition-colors"
              >
                Paste
              </button>
              {sourceCode && (
                <button
                  type="button"
                  onClick={handleClear}
                  className="inline-flex items-center gap-1 px-2 py-0.5 rounded-md text-[11px] font-medium text-rose-500 hover:bg-rose-50 dark:hover:bg-rose-950/40 transition-colors"
                >
                  <Trash2 className="w-3 h-3" />
                  <span>Clear</span>
                </button>
              )}
            </div>
          </div>

          <textarea
            value={sourceCode}
            onChange={(e) => {
              setSourceCode(e.target.value);
              if (error) setError('');
            }}
            placeholder="Paste code here or click Convert on any received message, notepad text, or code file..."
            rows={13}
            spellCheck={false}
            className="w-full min-h-[260px] rounded-xl border border-zinc-200 dark:border-zinc-800 bg-zinc-50 dark:bg-zinc-950 p-3 font-mono text-xs text-zinc-900 dark:text-zinc-100 placeholder:text-zinc-400 focus:outline-none focus:ring-2 focus:ring-zinc-900/10 dark:focus:ring-zinc-100/10 focus:border-zinc-400 dark:focus:border-zinc-600 resize-y leading-relaxed"
          />

          <div className="flex items-center justify-between text-[11px] font-mono px-0.5">
            <span className={isOverLimit ? 'text-rose-500 font-semibold' : 'text-zinc-400'}>
              {charCount.toLocaleString()} / {MAX_CODE_CHARS.toLocaleString()} chars
            </span>
            {detectedLang && (
              <span className="text-zinc-500 dark:text-zinc-400">
                Detected: {getLanguageLabel(detectedLang)}
              </span>
            )}
          </div>
        </div>

        {/* Converted Output Pane (strictly rendered as plain text, never HTML) */}
        <div className="flex flex-col space-y-2">
          <div className="flex flex-wrap items-center justify-between gap-2 px-0.5">
            <span className="text-[11px] font-semibold uppercase tracking-wider text-zinc-500 dark:text-zinc-400">
              {getLanguageLabel(targetLang)} Output
            </span>

            <div className="flex items-center gap-1">
              <button
                type="button"
                onClick={handleCopyOutput}
                disabled={!convertedCode}
                title="Copy converted code"
                className="inline-flex items-center gap-1 px-2 py-1 rounded-lg text-[11px] font-medium border border-zinc-200/80 dark:border-zinc-700/80 text-zinc-700 dark:text-zinc-200 hover:bg-zinc-100 dark:hover:bg-zinc-800 disabled:opacity-40 transition-colors"
              >
                {copiedOutput ? (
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
                onClick={handleDownloadOutput}
                disabled={!convertedCode}
                title={`Download as .${getExtensionForLanguage(targetLang)}`}
                className="inline-flex items-center gap-1 px-2 py-1 rounded-lg text-[11px] font-medium border border-zinc-200/80 dark:border-zinc-700/80 text-zinc-700 dark:text-zinc-200 hover:bg-zinc-100 dark:hover:bg-zinc-800 disabled:opacity-40 transition-colors"
              >
                <Download className="w-3 h-3" />
                <span>.{getExtensionForLanguage(targetLang)}</span>
              </button>

              <button
                type="button"
                onClick={handleSendToDevice}
                disabled={!convertedCode}
                title="Send converted file to connected device"
                className="inline-flex items-center gap-1 px-2.5 py-1 rounded-lg text-[11px] font-medium bg-zinc-900 text-white dark:bg-zinc-100 dark:text-zinc-900 hover:opacity-90 disabled:opacity-40 transition-opacity"
              >
                <Send className="w-3 h-3" />
                <span>Send to device</span>
              </button>
            </div>
          </div>

          <div className="w-full flex-1 min-h-[260px] max-h-[420px] overflow-auto rounded-xl border border-zinc-200 dark:border-zinc-800 bg-zinc-50 dark:bg-zinc-950 p-3">
            {isLoading ? (
              <div className="h-full min-h-[230px] flex flex-col items-center justify-center text-zinc-400 text-xs gap-2">
                <Loader2 className="w-5 h-5 animate-spin" />
                <span>Converting to {getLanguageLabel(targetLang)}...</span>
              </div>
            ) : convertedCode ? (
              <pre className="m-0 font-mono text-xs text-zinc-900 dark:text-zinc-100 whitespace-pre leading-relaxed">
                <code>{convertedCode}</code>
              </pre>
            ) : (
              <div className="h-full min-h-[230px] flex flex-col items-center justify-center text-center text-zinc-400 text-xs space-y-1 px-4">
                <Code2 className="w-6 h-6 opacity-40 mb-1" />
                <p className="font-medium text-zinc-500 dark:text-zinc-400">
                  Converted code will appear here
                </p>
                <p>Select target language and click Convert Code.</p>
              </div>
            )}
          </div>

          <div className="flex items-center justify-between text-[11px] font-mono text-zinc-400 px-0.5">
            <span>{convertedCode ? `${convertedCode.length.toLocaleString()} chars` : 'Ready'}</span>
            <span>Plain text output</span>
          </div>
        </div>
      </div>
    </div>
  );
}
