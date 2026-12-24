/**
 * तरंग WebRTC File Transfer Protocol (v1)
 *
 * Control messages (JSON strings on ordered RTCDataChannel):
 *   offer, accept, reject, file-start, file-end, ack-complete, cancel, error, pause, resume
 *
 * Binary data frames:
 *   [1 byte idLen][idLen bytes UTF-8 fileId][4 bytes Uint32BE chunkIndex][payload bytes]
 *   Total wire frame length is capped at min(64 KB, pc.sctp.maxMessageSize).
 */

export const PROTOCOL_VERSION = 1;

export const MAX_WIRE_CHUNK_BYTES = 64 * 1024; // 65,536 bytes including binary header
export const MIN_CHUNK_PAYLOAD_BYTES = 1024;
export const RELAY_CHUNK_BYTES = 64 * 1024; // Fallback Socket.IO chunk size

export const SENDER_HIGH_WATER_BYTES = 4 * 1024 * 1024; // Stop sending above 4 MB
export const SENDER_LOW_WATER_BYTES = 1 * 1024 * 1024;  // Resume at bufferedAmountLowThreshold = 1 MB

export const MEMORY_FALLBACK_LIMIT_BYTES = 200 * 1024 * 1024; // 200 MB hard cap in RAM
export const STORAGE_HEADROOM_BYTES = 5 * 1024 * 1024;        // Keep 5 MB margin on quota estimate

export const RECEIVER_MAX_PENDING_WRITES = 32; // ~2 MB queued writes -> ask sender to pause
export const RECEIVER_LOW_PENDING_WRITES = 8;  // ~512 KB queued writes -> ask sender to resume

export const UI_THROTTLE_MS = 250; // ~4 UI updates per second

export const CONTROL_TYPES = Object.freeze({
  OFFER: 'offer',
  ACCEPT: 'accept',
  REJECT: 'reject',
  FILE_START: 'file-start',
  FILE_END: 'file-end',
  ACK_COMPLETE: 'ack-complete',
  CANCEL: 'cancel',
  ERROR: 'error',
  PAUSE: 'pause',
  RESUME: 'resume',
});

export const TRANSFER_STATES = Object.freeze({
  WAITING: 'waiting',
  SENDING: 'sending',
  SAVING: 'saving',
  DONE: 'done',
  CANCELLED: 'cancelled',
  FAILED: 'failed',
});

const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder('utf-8', { fatal: false });

const INVALID_FILENAME_CHARS_RE = /[<>:"/\\|?*]/g;
const WINDOWS_RESERVED_RE = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(\..*)?$/i;

function stripControlChars(str) {
  let out = '';
  for (let i = 0; i < str.length; i += 1) {
    const code = str.charCodeAt(i);
    if (code >= 0x20 && code !== 0x7f) {
      out += str[i];
    }
  }
  return out;
}

/**
 * Generates a compact ASCII fileId (<= 28 bytes) so binary header overhead stays small.
 */
export function createFileId() {
  const ts = Date.now().toString(36);
  const rand = Math.random().toString(36).slice(2, 10);
  return `f_${ts}_${rand}`;
}

/**
 * Computes binary header byte length and max chunk payload size so:
 *   headerLen + payloadSize <= min(64 KB, sctpMaxMessageSize)
 */
export function computeChunkSizing(fileId, sctpMaxMessageSize) {
  const idBytes = textEncoder.encode(String(fileId));
  if (idBytes.length === 0 || idBytes.length > 255) {
    throw new Error('Invalid fileId length for binary framing');
  }
  const headerLen = 1 + idBytes.length + 4;
  const sctpCap = Number.isFinite(sctpMaxMessageSize) && sctpMaxMessageSize > 0
    ? sctpMaxMessageSize
    : MAX_WIRE_CHUNK_BYTES;
  const maxWireBytes = Math.min(MAX_WIRE_CHUNK_BYTES, sctpCap);
  const payloadSize = Math.max(MIN_CHUNK_PAYLOAD_BYTES, maxWireBytes - headerLen);
  return { idBytes, headerLen, maxWireBytes, payloadSize };
}

/**
 * Encodes one binary chunk frame:
 *   [1B idLen][fileId UTF-8][4B Uint32BE chunkIndex][payload]
 */
export function encodeChunkFrame(idBytes, chunkIndex, payloadBuffer) {
  const payloadBytes = new Uint8Array(payloadBuffer);
  const headerLen = 1 + idBytes.length + 4;
  const frame = new Uint8Array(headerLen + payloadBytes.byteLength);
  const view = new DataView(frame.buffer);

  view.setUint8(0, idBytes.length);
  frame.set(idBytes, 1);
  view.setUint32(1 + idBytes.length, chunkIndex, false);
  frame.set(payloadBytes, headerLen);
  return frame.buffer;
}

/**
 * Decodes one binary chunk frame; throws if malformed or truncated.
 */
export function decodeChunkFrame(rawBuffer) {
  if (!(rawBuffer instanceof ArrayBuffer)) {
    throw new Error('Expected ArrayBuffer binary frame');
  }
  if (rawBuffer.byteLength < 6) {
    throw new Error('Malformed binary frame: too short');
  }
  const view = new DataView(rawBuffer);
  const idLen = view.getUint8(0);
  const headerLen = 1 + idLen + 4;
  if (idLen === 0 || rawBuffer.byteLength < headerLen) {
    throw new Error('Malformed binary frame: invalid fileId header');
  }
  const fileId = textDecoder.decode(new Uint8Array(rawBuffer, 1, idLen));
  const chunkIndex = view.getUint32(1 + idLen, false);
  const chunkData = rawBuffer.slice(headerLen);
  return { fileId, chunkIndex, chunkData };
}

/**
 * Sanitizes a single filename segment while preserving Unicode/Hindi characters
 * and truncating overly long names without losing the file extension.
 */
export function sanitizeFilename(rawName, fallback = 'file', maxChars = 180) {
  let cleaned = stripControlChars(String(rawName || ''))
    .replace(INVALID_FILENAME_CHARS_RE, '_')
    .trim()
    .replace(/^\.+$/, '');

  if (!cleaned || cleaned === '.' || cleaned === '..') {
    cleaned = fallback;
  }

  // Avoid trailing dots/spaces (Windows compatibility)
  cleaned = cleaned.replace(/[. ]+$/, '') || fallback;

  if (WINDOWS_RESERVED_RE.test(cleaned)) {
    cleaned = `_${cleaned}`;
  }

  if (cleaned.length > maxChars) {
    const dotIdx = cleaned.lastIndexOf('.');
    const hasExt = dotIdx > 0 && cleaned.length - dotIdx <= 20;
    if (hasExt) {
      const ext = cleaned.slice(dotIdx);
      const stemMax = Math.max(1, maxChars - ext.length);
      cleaned = `${cleaned.slice(0, stemMax)}${ext}`;
    } else {
      cleaned = cleaned.slice(0, maxChars);
    }
  }

  return cleaned || fallback;
}

/**
 * Sanitizes a relative path, stripping path traversal (".."), drive letters,
 * leading slashes, and empty segments while keeping Unicode/Hindi names intact.
 */
export function sanitizeRelativePath(rawPath, fallbackName = 'file') {
  const safeName = sanitizeFilename(fallbackName, 'file');
  const raw = String(rawPath || '').replace(/\\/g, '/').replace(/^[a-zA-Z]:/, '');
  const parts = raw
    .split('/')
    .map((seg) => seg.trim())
    .filter((seg) => seg && seg !== '.' && seg !== '..')
    .map((seg, idx, arr) => sanitizeFilename(seg, idx === arr.length - 1 ? safeName : 'folder', 120));

  if (parts.length === 0) {
    return {
      name: safeName,
      segments: [safeName],
      relativePath: safeName,
    };
  }

  const finalName = parts[parts.length - 1] || safeName;
  return {
    name: finalName,
    segments: parts,
    relativePath: parts.join('/'),
  };
}

/**
 * Appends " (1)", " (2)", etc. before extension if filename already exists in a Set.
 */
export function makeUniqueFilename(name, existingNamesSet) {
  if (!existingNamesSet || !existingNamesSet.has(name)) {
    existingNamesSet?.add(name);
    return name;
  }

  const dotIdx = name.lastIndexOf('.');
  const hasExt = dotIdx > 0 && name.length - dotIdx <= 20;
  const stem = hasExt ? name.slice(0, dotIdx) : name;
  const ext = hasExt ? name.slice(dotIdx) : '';

  let counter = 1;
  while (counter < 100000) {
    const candidate = `${stem} (${counter})${ext}`;
    if (!existingNamesSet.has(candidate)) {
      existingNamesSet.add(candidate);
      return candidate;
    }
    counter += 1;
  }
  const fallback = `${stem}_${Date.now()}${ext}`;
  existingNamesSet.add(fallback);
  return fallback;
}

export function validateIncomingFileMeta(meta) {
  if (!meta || typeof meta !== 'object') {
    return { valid: false, reason: 'Invalid file metadata payload.' };
  }
  if (meta.protocolVersion !== PROTOCOL_VERSION) {
    return {
      valid: false,
      reason: `Protocol version mismatch (peer v${meta.protocolVersion ?? 'legacy'}, expected v${PROTOCOL_VERSION}). Please refresh both devices.`,
    };
  }
  if (typeof meta.fileId !== 'string' || meta.fileId.length === 0 || meta.fileId.length > 200) {
    return { valid: false, reason: 'Invalid file identifier.' };
  }
  if (!Number.isSafeInteger(meta.size) || meta.size < 0) {
    return { valid: false, reason: 'Invalid file size.' };
  }
  if (!Number.isSafeInteger(meta.chunkSize) || meta.chunkSize <= 0 || meta.chunkSize > MAX_WIRE_CHUNK_BYTES) {
    return { valid: false, reason: 'Invalid chunk size.' };
  }
  const expectedTotalChunks = meta.size === 0 ? 0 : Math.ceil(meta.size / meta.chunkSize);
  if (!Number.isSafeInteger(meta.totalChunks) || meta.totalChunks !== expectedTotalChunks) {
    return { valid: false, reason: 'Chunk count does not match file size.' };
  }
  return { valid: true };
}
