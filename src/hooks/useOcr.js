import { useState, useRef, useEffect, useCallback } from 'react';
import { extractTextFromImage, isSupportedOcrImage, terminateOcrWorker } from '../utils/ocr';

/**
 * Manages client-side Photo-to-Text (OCR) state, preview lifecycle, and worker cleanup.
 */
export function useOcr() {
  const [status, setStatus] = useState('idle'); // 'idle' | 'processing' | 'done' | 'empty' | 'error'
  const [progress, setProgress] = useState(0);
  const [statusLabel, setStatusLabel] = useState('');
  const [previewUrl, setPreviewUrl] = useState('');
  const [extractedText, setExtractedText] = useState('');
  const [error, setError] = useState('');
  const [imageMeta, setImageMeta] = useState(null);

  const runIdRef = useRef(0);
  const previewUrlRef = useRef('');

  const revokePreview = useCallback(() => {
    if (previewUrlRef.current) {
      URL.revokeObjectURL(previewUrlRef.current);
      previewUrlRef.current = '';
    }
  }, []);

  const reset = useCallback(() => {
    runIdRef.current += 1;
    revokePreview();
    setPreviewUrl('');
    setStatus('idle');
    setProgress(0);
    setStatusLabel('');
    setExtractedText('');
    setError('');
    setImageMeta(null);
  }, [revokePreview]);

  const processImage = useCallback(
    async (file) => {
      if (!file) return;

      if (!isSupportedOcrImage(file)) {
        setStatus('error');
        setError('Please select a PNG, JPEG, or WebP image.');
        return;
      }

      const currentRunId = ++runIdRef.current;

      revokePreview();
      const nextPreviewUrl = URL.createObjectURL(file);
      previewUrlRef.current = nextPreviewUrl;

      setPreviewUrl(nextPreviewUrl);
      setStatus('processing');
      setProgress(5);
      setStatusLabel('Optimizing image...');
      setExtractedText('');
      setError('');
      setImageMeta({ name: file.name || 'photo.jpg' });

      try {
        const result = await extractTextFromImage(file, {
          onProgress: ({ progress: pct, statusLabel: label }) => {
            if (runIdRef.current !== currentRunId) return;
            setProgress(pct);
            if (label) setStatusLabel(label);
          },
        });

        if (runIdRef.current !== currentRunId) return;

        setImageMeta({
          name: file.name || 'photo.jpg',
          width: result.width,
          height: result.height,
          originalWidth: result.originalWidth,
          originalHeight: result.originalHeight,
          wasDownscaled: result.wasDownscaled,
          confidence: result.confidence,
        });

        if (!result.text) {
          setStatus('empty');
          setProgress(100);
          setStatusLabel('No text detected');
        } else {
          setExtractedText(result.text);
          setStatus('done');
          setProgress(100);
          setStatusLabel('Text extracted');
        }
      } catch (err) {
        if (runIdRef.current !== currentRunId) return;
        setStatus('error');
        setProgress(0);
        setStatusLabel('');
        setError(err?.message || 'Could not extract text from this image. Please try again.');
      }
    },
    [revokePreview]
  );

  // Clean up object URLs and terminate Tesseract worker on unmount
  useEffect(() => {
    return () => {
      runIdRef.current += 1;
      if (previewUrlRef.current) {
        URL.revokeObjectURL(previewUrlRef.current);
        previewUrlRef.current = '';
      }
      terminateOcrWorker();
    };
  }, []);

  return {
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
  };
}
