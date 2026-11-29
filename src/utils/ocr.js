import { createWorker, OEM } from 'tesseract.js';

export const SUPPORTED_OCR_MIME_TYPES = new Set([
  'image/png',
  'image/jpeg',
  'image/jpg',
  'image/webp',
]);

const SUPPORTED_EXT_RE = /\.(png|jpe?g|webp)$/i;
const DEFAULT_MAX_DIMENSION = 1800;

let workerPromise = null;
let activeProgressHandler = null;

/**
 * Checks whether a File/Blob is a supported image format for OCR.
 */
export function isSupportedOcrImage(file) {
  if (!file) return false;
  if (file.type && SUPPORTED_OCR_MIME_TYPES.has(file.type.toLowerCase())) {
    return true;
  }
  if (typeof file.name === 'string' && SUPPORTED_EXT_RE.test(file.name)) {
    return true;
  }
  // Mobile camera captures sometimes omit MIME type or use generic image/*
  return typeof file.type === 'string' && file.type.startsWith('image/');
}

/**
 * Loads a File/Blob into an HTMLImageElement as a fallback when createImageBitmap is unavailable.
 */
function loadHtmlImage(file) {
  return new Promise((resolve, reject) => {
    const url = URL.createObjectURL(file);
    const img = new Image();
    img.onload = () => {
      URL.revokeObjectURL(url);
      resolve(img);
    };
    img.onerror = () => {
      URL.revokeObjectURL(url);
      reject(new Error('Failed to decode the selected image.'));
    };
    img.src = url;
  });
}

/**
 * Pre-processes and downscales large images on an offscreen <canvas> before OCR
 * to keep extraction fast and memory-safe on mobile devices.
 */
export async function preprocessImageForOcr(file, maxDimension = DEFAULT_MAX_DIMENSION) {
  let source = null;
  let isBitmap = false;

  if (typeof createImageBitmap === 'function') {
    try {
      source = await createImageBitmap(file);
      isBitmap = true;
    } catch {
      source = await loadHtmlImage(file);
    }
  } else {
    source = await loadHtmlImage(file);
  }

  try {
    const originalWidth = source.width || source.naturalWidth;
    const originalHeight = source.height || source.naturalHeight;

    if (!originalWidth || !originalHeight) {
      throw new Error('Image has invalid dimensions.');
    }

    const longestSide = Math.max(originalWidth, originalHeight);
    const scale = longestSide > maxDimension ? maxDimension / longestSide : 1;
    const width = Math.max(1, Math.round(originalWidth * scale));
    const height = Math.max(1, Math.round(originalHeight * scale));

    const canvas = document.createElement('canvas');
    canvas.width = width;
    canvas.height = height;

    const ctx = canvas.getContext('2d', { willReadFrequently: false });
    if (!ctx) {
      throw new Error('Canvas 2D context is unavailable in this browser.');
    }

    // Fill white background in case PNG/WebP has transparency so text stays readable
    ctx.fillStyle = '#ffffff';
    ctx.fillRect(0, 0, width, height);
    ctx.imageSmoothingEnabled = true;
    ctx.imageSmoothingQuality = 'high';
    ctx.drawImage(source, 0, 0, width, height);

    const blob = await new Promise((resolve, reject) => {
      canvas.toBlob(
        (result) => {
          if (result) resolve(result);
          else reject(new Error('Failed to prepare image for OCR.'));
        },
        'image/png',
        0.95
      );
    });

    return {
      blob,
      width,
      height,
      originalWidth,
      originalHeight,
      wasDownscaled: scale < 1,
    };
  } finally {
    if (isBitmap && typeof source?.close === 'function') {
      source.close();
    }
  }
}

/**
 * Lazily initializes and reuses a single Tesseract.js worker instance.
 */
async function getOcrWorker() {
  if (!workerPromise) {
    workerPromise = createWorker('eng', OEM.LSTM_ONLY, {
      logger: (message) => {
        if (activeProgressHandler) {
          activeProgressHandler(message);
        }
      },
      errorHandler: (err) => {
        console.warn('[OCR] Worker error:', err);
      },
    }).catch((err) => {
      workerPromise = null;
      throw err;
    });
  }
  return workerPromise;
}

/**
 * Terminates the cached Tesseract.js worker and releases WASM/worker memory.
 */
export async function terminateOcrWorker() {
  activeProgressHandler = null;
  const current = workerPromise;
  workerPromise = null;
  if (!current) return;

  try {
    const worker = await current;
    await worker.terminate();
  } catch {
    // Worker already failed or terminated
  }
}

function mapStatusLabel(status) {
  switch (status) {
    case 'loading tesseract core':
      return 'Loading OCR core...';
    case 'initializing tesseract':
      return 'Initializing OCR engine...';
    case 'loading language traineddata':
      return 'Downloading language model...';
    case 'initializing api':
      return 'Preparing recognizer...';
    case 'recognizing text':
      return 'Extracting text from image...';
    default:
      return 'Processing image...';
  }
}

/**
 * Runs client-side OCR on an image File/Blob and returns extracted text and metadata.
 */
export async function extractTextFromImage(file, { onProgress, maxDimension = DEFAULT_MAX_DIMENSION } = {}) {
  if (!isSupportedOcrImage(file)) {
    throw new Error('Unsupported image format. Please choose a PNG, JPEG, or WebP image.');
  }

  onProgress?.({ progress: 5, statusLabel: 'Optimizing image...' });
  const preprocessed = await preprocessImageForOcr(file, maxDimension);

  onProgress?.({ progress: 12, statusLabel: 'Starting OCR engine...' });

  activeProgressHandler = (message) => {
    if (!message) return;
    const raw = typeof message.progress === 'number' ? message.progress : 0;
    const statusLabel = mapStatusLabel(message.status);

    let pct = 15;
    if (message.status === 'recognizing text') {
      pct = Math.round(25 + raw * 73);
    } else if (message.status === 'loading language traineddata') {
      pct = Math.round(12 + raw * 10);
    } else {
      pct = Math.round(12 + raw * 12);
    }

    onProgress?.({
      progress: Math.min(98, Math.max(12, pct)),
      statusLabel,
    });
  };

  try {
    const worker = await getOcrWorker();
    const result = await worker.recognize(preprocessed.blob);
    const rawText = result?.data?.text || '';
    const text = rawText.replace(/\r\n/g, '\n').trim();

    onProgress?.({ progress: 100, statusLabel: 'Done' });

    return {
      text,
      confidence: typeof result?.data?.confidence === 'number' ? Math.round(result.data.confidence) : null,
      width: preprocessed.width,
      height: preprocessed.height,
      originalWidth: preprocessed.originalWidth,
      originalHeight: preprocessed.originalHeight,
      wasDownscaled: preprocessed.wasDownscaled,
    };
  } finally {
    activeProgressHandler = null;
  }
}
