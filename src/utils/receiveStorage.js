import {
  MEMORY_FALLBACK_LIMIT_BYTES,
  RECEIVER_LOW_PENDING_WRITES,
  RECEIVER_MAX_PENDING_WRITES,
  STORAGE_HEADROOM_BYTES,
  makeUniqueFilename,
  sanitizeFilename,
  sanitizeRelativePath,
} from './transferProtocol.js';
import { formatBytes } from './device.js';

const OPFS_TEMP_PREFIX = 'tarang-tmp-';

async function getOpfsRoot() {
  if (typeof navigator === 'undefined' || typeof navigator.storage?.getDirectory !== 'function') {
    return null;
  }
  try {
    return await navigator.storage.getDirectory();
  } catch {
    return null;
  }
}

/**
 * Deletes any leftover OPFS temp files from a crashed, refreshed, or closed tab.
 */
export async function sweepOrphanedOpfsTempFiles() {
  const root = await getOpfsRoot();
  if (!root || typeof root.entries !== 'function') return 0;

  let removed = 0;
  try {
    const toDelete = [];
    for await (const [name] of root.entries()) {
      if (name.startsWith(OPFS_TEMP_PREFIX)) {
        toDelete.push(name);
      }
    }
    for (const name of toDelete) {
      try {
        await root.removeEntry(name);
        removed += 1;
      } catch {
        // Ignore locked/in-use entries
      }
    }
  } catch {
    // Ignore unsupported OPFS iteration
  }
  return removed;
}

async function fileExistsInDirectory(dirHandle, name) {
  try {
    await dirHandle.getFileHandle(name, { create: false });
    return true;
  } catch {
    return false;
  }
}

async function makeUniqueDirectoryFilename(dirHandle, desiredName, sessionUsedSet) {
  const baseName = sanitizeFilename(desiredName, 'file');
  const dotIdx = baseName.lastIndexOf('.');
  const hasExt = dotIdx > 0 && baseName.length - dotIdx <= 20;
  const stem = hasExt ? baseName.slice(0, dotIdx) : baseName;
  const ext = hasExt ? baseName.slice(dotIdx) : '';

  let candidate = baseName;
  let counter = 1;
  while (counter < 10000) {
    const inSession = sessionUsedSet?.has(candidate);
    const onDisk = await fileExistsInDirectory(dirHandle, candidate);
    if (!inSession && !onDisk) {
      sessionUsedSet?.add(candidate);
      return candidate;
    }
    candidate = `${stem} (${counter})${ext}`;
    counter += 1;
  }
  const fallback = `${stem}_${Date.now()}${ext}`;
  sessionUsedSet?.add(fallback);
  return fallback;
}

async function resolveDirectoryForSegments(rootDir, folderSegments, sessionUsedPaths, fileName) {
  let currentDir = rootDir;
  let usedFlatFallback = false;

  for (const segment of folderSegments) {
    try {
      currentDir = await currentDir.getDirectoryHandle(segment, { create: true });
    } catch {
      usedFlatFallback = true;
      break;
    }
  }

  if (usedFlatFallback) {
    const flattened = sanitizeFilename([...folderSegments, fileName].join('_'), fileName);
    const uniqueFlat = await makeUniqueDirectoryFilename(rootDir, flattened, sessionUsedPaths);
    return {
      dir: rootDir,
      fileName: uniqueFlat,
      relativePath: uniqueFlat,
    };
  }

  const folderPrefix = folderSegments.length > 0 ? `${folderSegments.join('/')}/` : '';
  const uniqueName = await makeUniqueDirectoryFilename(currentDir, fileName, null);
  const candidateRel = `${folderPrefix}${uniqueName}`;
  if (sessionUsedPaths?.has(candidateRel)) {
    const altName = makeUniqueFilename(uniqueName, sessionUsedPaths);
    return {
      dir: currentDir,
      fileName: altName,
      relativePath: `${folderPrefix}${altName}`,
    };
  }
  sessionUsedPaths?.add(candidateRel);
  return {
    dir: currentDir,
    fileName: uniqueName,
    relativePath: candidateRel,
  };
}

function mapStorageError(err, fallbackMsg) {
  const name = err?.name || '';
  if (name === 'QuotaExceededError') {
    return 'Storage full: not enough free disk or browser storage space.';
  }
  if (name === 'NotAllowedError' || name === 'SecurityError') {
    return 'Storage permission denied by the browser.';
  }
  return err?.message || fallbackMsg;
}

/**
 * Checks storage availability and creates an ordered chunk writer for an incoming file.
 * Priority:
 *   1. File System Access API (when saveDirectoryHandle is granted from a user click)
 *   2. Origin Private File System (OPFS) temp file
 *   3. In-memory buffer (strictly capped at 200 MB)
 *
 * Returns { ok: true, writer } or { ok: false, reason }.
 */
export async function createReceiveWriter({
  fileId,
  name,
  relativePath,
  size,
  mimeType,
  saveDirectoryHandle = null,
  sessionUsedNames = new Set(),
  onBackpressureChange,
  onWriteError: optionsOnWriteError,
}) {
  const sanitized = sanitizeRelativePath(relativePath || name, name);
  const folderSegments = sanitized.segments.slice(0, -1);
  const baseName = sanitized.name;

  // 1. Try File System Access API if user picked a destination folder
  if (saveDirectoryHandle) {
    try {
      let permitted = true;
      if (typeof saveDirectoryHandle.queryPermission === 'function') {
        const state = await saveDirectoryHandle.queryPermission({ mode: 'readwrite' });
        permitted = state === 'granted';
      }
      if (permitted) {
        const resolved = await resolveDirectoryForSegments(
          saveDirectoryHandle,
          folderSegments,
          sessionUsedNames,
          baseName
        );
        const fileHandle = await resolved.dir.getFileHandle(resolved.fileName, { create: true });
        if (typeof fileHandle.createWritable === 'function') {
          const writable = await fileHandle.createWritable();
          return {
            ok: true,
            writer: createWritableStreamWriter({
              mode: 'fsa',
              fileId,
              finalName: resolved.fileName,
              finalRelativePath: resolved.relativePath,
              writable,
              onBackpressureChange,
              onWriteError: optionsOnWriteError,
              onAbortCleanup: async () => {
                // Best-effort removal of incomplete partial file from chosen folder
                try {
                  await resolved.dir.removeEntry(resolved.fileName);
                } catch {}
              },
              onFinalizeResult: () => ({
                mode: 'fsa',
                savedToDisk: true,
                name: resolved.fileName,
                relativePath: resolved.relativePath,
                size,
                mimeType,
                blob: null,
              }),
            }),
          };
        }
      }
    } catch (err) {
      if (err?.name === 'NotAllowedError' || err?.name === 'QuotaExceededError') {
        return { ok: false, reason: mapStorageError(err, 'Cannot write to chosen save folder.') };
      }
      // Otherwise fall through to OPFS / memory
    }
  }

  // Check available origin storage estimate for OPFS / Memory
  let estimatedAvailable = null;
  if (typeof navigator !== 'undefined' && typeof navigator.storage?.estimate === 'function') {
    try {
      const est = await navigator.storage.estimate();
      if (Number.isFinite(est?.quota) && Number.isFinite(est?.usage)) {
        estimatedAvailable = Math.max(0, est.quota - est.usage);
      }
    } catch {
      // Ignore estimate failures
    }
  }

  // 2. Try OPFS temp file streaming
  const opfsRoot = await getOpfsRoot();
  if (opfsRoot) {
    if (estimatedAvailable !== null && size > 0 && estimatedAvailable < size + STORAGE_HEADROOM_BYTES) {
      return {
        ok: false,
        reason: `Insufficient browser storage (${formatBytes(estimatedAvailable)} free, need ${formatBytes(size)}).`,
      };
    }

    const tempName = `${OPFS_TEMP_PREFIX}${sanitizeFilename(fileId, 'file', 80)}`;
    try {
      const tempHandle = await opfsRoot.getFileHandle(tempName, { create: true });
      if (typeof tempHandle.createWritable === 'function') {
        const writable = await tempHandle.createWritable();
        const uniqueDownloadName = makeUniqueFilename(baseName, sessionUsedNames);
        const uniqueRelPath = sanitized.relativePath === baseName
          ? uniqueDownloadName
          : `${sanitized.segments.slice(0, -1).join('/')}/${uniqueDownloadName}`;

        const deleteOpfsTemp = async () => {
          try {
            await opfsRoot.removeEntry(tempName);
          } catch {}
        };

        return {
          ok: true,
          writer: createWritableStreamWriter({
            mode: 'opfs',
            fileId,
            finalName: uniqueDownloadName,
            finalRelativePath: uniqueRelPath,
            writable,
            onBackpressureChange,
            onWriteError: optionsOnWriteError,
            onAbortCleanup: deleteOpfsTemp,
            onFinalizeResult: async () => {
              const diskFile = await tempHandle.getFile();
              return {
                mode: 'opfs',
                savedToDisk: false,
                name: uniqueDownloadName,
                relativePath: uniqueRelPath,
                size,
                mimeType,
                blob: diskFile, // Disk-backed File handle (not loaded into JS RAM)
                cleanupTempFile: deleteOpfsTemp,
              };
            },
          }),
        };
      } else {
        // Browser supports OPFS directory but not createWritable (e.g. Safari main thread)
        try {
          await opfsRoot.removeEntry(tempName);
        } catch {}
      }
    } catch (err) {
      try {
        await opfsRoot.removeEntry(tempName);
      } catch {}
      if (err?.name === 'QuotaExceededError') {
        return { ok: false, reason: mapStorageError(err, 'Browser storage is full.') };
      }
      // Fall through to 200 MB memory fallback if OPFS createWritable isn't usable
    }
  }

  // 3. Memory fallback (strictly capped at 200 MB)
  if (size > MEMORY_FALLBACK_LIMIT_BYTES) {
    return {
      ok: false,
      reason: `File (${formatBytes(size)}) exceeds the 200 MB in-memory limit because disk streaming is unavailable. Choose a Save Folder or use Chrome/Edge/Firefox.`,
    };
  }

  if (estimatedAvailable !== null && size > 0 && estimatedAvailable < size) {
    return {
      ok: false,
      reason: `Not enough available browser memory/storage for ${formatBytes(size)}.`,
    };
  }

  const uniqueMemName = makeUniqueFilename(baseName, sessionUsedNames);
  const uniqueMemRel = sanitized.relativePath === baseName
    ? uniqueMemName
    : `${sanitized.segments.slice(0, -1).join('/')}/${uniqueMemName}`;

  return {
    ok: true,
    writer: createMemoryWriter({
      finalName: uniqueMemName,
      finalRelativePath: uniqueMemRel,
      size,
      mimeType,
      onBackpressureChange,
    }),
  };
}

function createWritableStreamWriter({
  mode,
  finalName,
  finalRelativePath,
  writable,
  onBackpressureChange,
  onWriteError,
  onAbortCleanup,
  onFinalizeResult,
}) {
  let writeChain = Promise.resolve();
  let pendingWrites = 0;
  let pausedByBackpressure = false;
  let closedOrAborted = false;
  let writeError = null;

  function updateBackpressure() {
    if (!onBackpressureChange || closedOrAborted) return;
    if (!pausedByBackpressure && pendingWrites >= RECEIVER_MAX_PENDING_WRITES) {
      pausedByBackpressure = true;
      onBackpressureChange(true);
    } else if (pausedByBackpressure && pendingWrites <= RECEIVER_LOW_PENDING_WRITES) {
      pausedByBackpressure = false;
      onBackpressureChange(false);
    }
  }

  return {
    mode,
    name: finalName,
    relativePath: finalRelativePath,
    enqueueChunk(arrayBuffer) {
      if (closedOrAborted || writeError) return;
      pendingWrites += 1;
      updateBackpressure();

      writeChain = writeChain.then(async () => {
        if (closedOrAborted || writeError) return;
        try {
          if (arrayBuffer.byteLength > 0) {
            await writable.write(arrayBuffer);
          }
        } catch (err) {
          if (!writeError) {
            writeError = new Error(mapStorageError(err, 'Disk write failed.'));
            onWriteError?.(writeError);
          }
        } finally {
          pendingWrites = Math.max(0, pendingWrites - 1);
          updateBackpressure();
        }
      });
    },
    async finish() {
      await writeChain;
      if (writeError) throw writeError;
      if (closedOrAborted) throw new Error('Transfer aborted before save completed.');
      closedOrAborted = true;
      try {
        await writable.close();
      } catch (err) {
        throw new Error(mapStorageError(err, 'Failed to finalize saved file.'));
      }
      return await onFinalizeResult();
    },
    async abort() {
      if (closedOrAborted) return;
      closedOrAborted = true;
      try {
        await writeChain.catch(() => {});
      } catch {}
      try {
        if (typeof writable.abort === 'function') {
          await writable.abort();
        } else {
          await writable.close();
        }
      } catch {}
      if (onAbortCleanup) {
        await onAbortCleanup();
      }
    },
  };
}

function createMemoryWriter({
  finalName,
  finalRelativePath,
  size,
  mimeType,
  onBackpressureChange,
}) {
  let writeChain = Promise.resolve();
  const chunks = [];
  let closedOrAborted = false;

  return {
    mode: 'memory',
    name: finalName,
    relativePath: finalRelativePath,
    enqueueChunk(arrayBuffer) {
      if (closedOrAborted) return;
      writeChain = writeChain.then(() => {
        if (closedOrAborted) return;
        if (arrayBuffer.byteLength > 0) {
          chunks.push(arrayBuffer);
        }
      });
    },
    async finish() {
      await writeChain;
      if (closedOrAborted) throw new Error('Transfer aborted.');
      closedOrAborted = true;
      const blob = new Blob(chunks, { type: mimeType || 'application/octet-stream' });
      chunks.length = 0;
      onBackpressureChange?.(false);
      return {
        mode: 'memory',
        savedToDisk: false,
        name: finalName,
        relativePath: finalRelativePath,
        size,
        mimeType,
        blob,
      };
    },
    async abort() {
      closedOrAborted = true;
      chunks.length = 0;
      try {
        await writeChain.catch(() => {});
      } catch {}
    },
  };
}
