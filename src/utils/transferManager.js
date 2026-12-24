/**
 * तरंग Transfer Manager
 * Handles WebRTC P2P DataChannels (chunked streaming + backpressure) with Socket.IO signaling and fallback relay.
 */

import { encryptString, decryptString, encryptBytes, decryptBytes } from './crypto';
import {
  CONTROL_TYPES,
  PROTOCOL_VERSION,
  RELAY_CHUNK_BYTES,
  SENDER_HIGH_WATER_BYTES,
  SENDER_LOW_WATER_BYTES,
  TRANSFER_STATES,
  UI_THROTTLE_MS,
  computeChunkSizing,
  createFileId,
  decodeChunkFrame,
  encodeChunkFrame,
  sanitizeRelativePath,
  validateIncomingFileMeta,
} from './transferProtocol';
import { createReceiveWriter, sweepOrphanedOpfsTempFiles } from './receiveStorage';

const HANDSHAKE_TIMEOUT_MS = 30_000;

// STUN-only frontend fallback; TURN credentials are issued dynamically from
// /api/ice-servers and never hardcoded in client code.
export const DEFAULT_ICE_SERVERS = [
  { urls: 'stun:stun.l.google.com:19302' },
  { urls: 'stun:stun1.l.google.com:19302' },
];

export class TransferManager {
  constructor(socket, localPeerId, callbacks = {}, options = {}) {
    this.socket = socket;
    this.localPeerId = localPeerId;
    this.callbacks = callbacks;
    this.iceServers = options.iceServers?.length ? options.iceServers : DEFAULT_ICE_SERVERS;
    this.iceTransportPolicy = options.iceTransportPolicy === 'relay' ? 'relay' : 'all';

    // Optional File System Access API directory handle chosen by user click
    this.saveDirectoryHandle = options.saveDirectoryHandle || null;
    this.sessionUsedNames = new Set();
    this.opfsCleanupCallbacks = new Set();

    // peerId -> RTCPeerConnection
    this.peerConnections = new Map();
    // peerId -> RTCDataChannel
    this.dataChannels = new Map();
    // peerId -> 'direct' | 'relayed'
    this.peerTransportModes = new Map();
    // peerId -> array of queued ICE candidates before remote description is set
    this.queuedCandidates = new Map();
    // Perfect-negotiation bookkeeping
    this.makingOffer = new Map();
    this.politeFlags = new Map();

    // Per-peer sequential outgoing file queue: peerId -> { running: boolean, jobs: [] }
    this.peerSendQueues = new Map();

    // Shared local media stream (camera / screen share)
    this.localStream = null;
    this.lastMode = null;

    // AES-GCM key for encrypting server-relayed payloads
    this.cryptoKey = options.cryptoKey || null;

    // fileId -> incoming transfer state
    this.incomingTransfers = new Map();
    // fileId -> outgoing transfer job
    this.outgoingTransfers = new Map();

    this.destroyed = false;

    this.setupSocketListeners();
    sweepOrphanedOpfsTempFiles().catch(() => {});
  }

  setupSocketListeners() {
    this.socket.on('signal', async ({ fromPeerId, data }) => {
      await this.handleSignal(fromPeerId, data);
    });

    // Fallback Socket Relay handlers (payloads are E2E-encrypted via this.cryptoKey)
    this.socket.on('relay-chunk-meta', async ({ fromPeerId, fileMeta }) => {
      try {
        const json = await decryptString(this.cryptoKey, fileMeta);
        const meta = JSON.parse(json);
        await this.handleIncomingRelayStart(meta, fromPeerId);
      } catch (err) {
        console.warn('[relay] bad meta payload:', err);
      }
    });

    this.socket.on('relay-chunk-data', async ({ fileId, chunkIndex, data }) => {
      const plain = await decryptBytes(this.cryptoKey, data);
      this.handleIncomingChunk(fileId, chunkIndex, plain);
    });

    this.socket.on('relay-chunk-complete', ({ fileId }) => {
      this.handleIncomingEnd(fileId);
    });
  }

  setCryptoKey(key) {
    this.cryptoKey = key || null;
  }

  setIceServers(iceServers) {
    if (Array.isArray(iceServers) && iceServers.length > 0) {
      this.iceServers = iceServers;
    }
  }

  setSaveDirectoryHandle(handle) {
    this.saveDirectoryHandle = handle || null;
  }

  registerTempCleanup(fn) {
    if (typeof fn === 'function') {
      this.opfsCleanupCallbacks.add(fn);
    }
  }

  async cleanupOpfsTempFiles() {
    const tasks = [...this.opfsCleanupCallbacks].map((fn) => fn().catch(() => {}));
    this.opfsCleanupCallbacks.clear();
    await Promise.all(tasks);
    await sweepOrphanedOpfsTempFiles();
  }

  // --- WebRTC Connection Management ---

  createPeerConnection(targetPeerId, isInitiator) {
    if (this.peerConnections.has(targetPeerId)) {
      return this.peerConnections.get(targetPeerId);
    }

    const pc = new RTCPeerConnection({
      iceServers: this.iceServers,
      iceTransportPolicy: this.iceTransportPolicy,
    });
    this.peerConnections.set(targetPeerId, pc);
    this.makingOffer.set(targetPeerId, false);
    this.politeFlags.set(targetPeerId, !isInitiator);

    pc.onicecandidate = (event) => {
      if (event.candidate) {
        this.socket.emit('signal', {
          targetPeerId,
          data: { type: 'candidate', candidate: event.candidate },
        });
      }
    };

    pc.onnegotiationneeded = async () => {
      try {
        this.makingOffer.set(targetPeerId, true);
        await pc.setLocalDescription();
        this.socket.emit('signal', {
          targetPeerId,
          data: { type: 'description', description: pc.localDescription },
        });
      } catch (err) {
        console.error('[P2P] negotiation error:', err);
      } finally {
        this.makingOffer.set(targetPeerId, false);
      }
    };

    pc.ontrack = (event) => {
      const [stream] = event.streams;
      try {
        if (event.receiver) {
          if ('playoutDelayHint' in event.receiver) {
            event.receiver.playoutDelayHint = 0;
          }
          if ('jitterBufferTarget' in event.receiver) {
            event.receiver.jitterBufferTarget = 0;
          }
        }
      } catch {}

      if (stream && this.callbacks.onRemoteStream) {
        this.callbacks.onRemoteStream(targetPeerId, stream);
      }
      if (event.track) {
        event.track.onended = () => {
          if (this.callbacks.onRemoteStreamEnded) {
            this.callbacks.onRemoteStreamEnded(targetPeerId);
          }
        };
      }
    };

    pc.onconnectionstatechange = () => {
      const state = pc.connectionState;
      if (state === 'connected') {
        this.refreshPeerTransportMode(targetPeerId, pc);
        if (this.callbacks.onPeerConnected) {
          this.callbacks.onPeerConnected(targetPeerId);
        }
      } else if (['disconnected', 'failed', 'closed'].includes(state)) {
        this.failTransfersForPeer(targetPeerId, 'Connection lost before transfer finished.');
        if (this.callbacks.onPeerDisconnected) {
          this.callbacks.onPeerDisconnected(targetPeerId);
        }
        this.cleanupPeer(targetPeerId);
      }
      this.updateMode();
    };

    pc.oniceconnectionstatechange = () => {
      if (pc.iceConnectionState === 'connected' || pc.iceConnectionState === 'completed') {
        this.refreshPeerTransportMode(targetPeerId, pc);
      }
    };

    if (this.localStream) {
      for (const track of this.localStream.getTracks()) {
        pc.addTrack(track, this.localStream);
      }
      this.applyBitrateCaps(pc, this.isScreenShare).catch(() => {});
    }

    if (isInitiator) {
      const channel = pc.createDataChannel('tarang-data', { ordered: true });
      this.setupDataChannel(channel, targetPeerId);
      this.dataChannels.set(targetPeerId, channel);
    } else {
      pc.ondatachannel = (event) => {
        const channel = event.channel;
        this.setupDataChannel(channel, targetPeerId);
        this.dataChannels.set(targetPeerId, channel);
      };
    }

    return pc;
  }

  setupDataChannel(channel, peerId) {
    channel.binaryType = 'arraybuffer';
    try {
      channel.bufferedAmountLowThreshold = SENDER_LOW_WATER_BYTES;
    } catch {}

    channel.onopen = () => {
      console.log(`[P2P] WebRTC DataChannel open with peer: ${peerId}`);
      this.refreshPeerTransportMode(peerId, this.peerConnections.get(peerId));
      if (this.callbacks.onChannelOpen) {
        this.callbacks.onChannelOpen(peerId);
      }
      this.updateMode();
    };

    channel.onclose = () => {
      console.log(`[P2P] DataChannel closed with peer: ${peerId}`);
      this.failTransfersForPeer(peerId, 'Data channel closed during transfer.');
      this.updateMode();
    };

    channel.onerror = (err) => {
      console.warn(`[P2P] DataChannel error with ${peerId}:`, err);
      this.failTransfersForPeer(peerId, 'Data channel error during transfer.');
    };

    channel.onmessage = (event) => {
      this.handleChannelMessage(event.data, peerId);
    };
  }

  async handleSignal(fromPeerId, data) {
    let pc = this.peerConnections.get(fromPeerId);
    if (!pc) {
      pc = this.createPeerConnection(fromPeerId, false);
    }
    const polite = this.politeFlags.get(fromPeerId);

    try {
      if (data.type === 'description') {
        const description = data.description;
        const offerCollision =
          description.type === 'offer' &&
          (this.makingOffer.get(fromPeerId) || pc.signalingState !== 'stable');

        if (!polite && offerCollision) {
          return;
        }

        await pc.setRemoteDescription(description);

        const queued = this.queuedCandidates.get(fromPeerId) || [];
        for (const candidate of queued) {
          try {
            await pc.addIceCandidate(new RTCIceCandidate(candidate));
          } catch (e) {
            console.warn('Error adding queued ICE candidate:', e);
          }
        }
        this.queuedCandidates.delete(fromPeerId);

        if (description.type === 'offer') {
          await pc.setLocalDescription();
          this.socket.emit('signal', {
            targetPeerId: fromPeerId,
            data: { type: 'description', description: pc.localDescription },
          });
        }
      } else if (data.type === 'candidate') {
        if (pc.remoteDescription && pc.remoteDescription.type) {
          try {
            await pc.addIceCandidate(new RTCIceCandidate(data.candidate));
          } catch (e) {
            console.warn('Error adding ICE candidate:', e);
          }
        } else {
          if (!this.queuedCandidates.has(fromPeerId)) {
            this.queuedCandidates.set(fromPeerId, []);
          }
          this.queuedCandidates.get(fromPeerId).push(data.candidate);
        }
      } else if (data.type === 'media-stop') {
        if (this.callbacks.onRemoteStreamEnded) {
          this.callbacks.onRemoteStreamEnded(fromPeerId);
        }
      }
    } catch (err) {
      console.error('[P2P] handleSignal error:', err);
    }
  }

  connectToPeer(peerId) {
    this.createPeerConnection(peerId, true);
  }

  cleanupPeer(peerId) {
    this.failTransfersForPeer(peerId, 'Peer disconnected.');
    this.peerSendQueues.delete(peerId);

    if (this.dataChannels.has(peerId)) {
      try {
        this.dataChannels.get(peerId).close();
      } catch {}
      this.dataChannels.delete(peerId);
    }
    if (this.peerConnections.has(peerId)) {
      try {
        this.peerConnections.get(peerId).close();
      } catch {}
      this.peerConnections.delete(peerId);
    }
    this.peerTransportModes.delete(peerId);
    this.queuedCandidates.delete(peerId);
    this.makingOffer.delete(peerId);
    this.politeFlags.delete(peerId);
    this.updateMode();
  }

  async refreshPeerTransportMode(peerId, pc) {
    if (!pc || typeof pc.getStats !== 'function') return;
    try {
      const stats = await pc.getStats();
      let selectedPair = null;

      for (const report of stats.values()) {
        if (report.type === 'transport' && report.selectedCandidatePairId) {
          selectedPair = stats.get(report.selectedCandidatePairId) || null;
          break;
        }
      }

      if (!selectedPair) {
        for (const report of stats.values()) {
          if (report.type === 'candidate-pair' && report.state === 'succeeded') {
            selectedPair = report;
            if (report.nominated) break;
          }
        }
      }

      if (!selectedPair) return;

      const local = stats.get(selectedPair.localCandidateId);
      const remote = stats.get(selectedPair.remoteCandidateId);
      const isRelayed = local?.candidateType === 'relay' || remote?.candidateType === 'relay';

      this.peerTransportModes.set(peerId, isRelayed ? 'relayed' : 'direct');
      this.updateMode();
    } catch {
      // Ignore stats errors on closing connections
    }
  }

  updateMode() {
    let anyOpen = false;
    let anyRelayed = false;
    for (const [peerId, channel] of this.dataChannels) {
      if (channel.readyState === 'open') {
        anyOpen = true;
        if (this.peerTransportModes.get(peerId) === 'relayed') {
          anyRelayed = true;
        }
      }
    }

    let anyFailed = false;
    for (const [, pc] of this.peerConnections) {
      if (['failed', 'disconnected'].includes(pc.connectionState)) {
        anyFailed = true;
        break;
      }
    }

    let mode;
    if (anyOpen) {
      mode = anyRelayed ? 'relayed' : 'direct';
    } else if (this.peerConnections.size === 0) {
      mode = 'idle';
    } else if (anyFailed) {
      mode = 'relayed';
    } else {
      mode = 'connecting';
    }

    if (mode !== this.lastMode) {
      this.lastMode = mode;
      if (this.callbacks.onConnectionModeChange) {
        this.callbacks.onConnectionModeChange(mode);
      }
    }
  }

  // --- Live media: camera / screen share over the same peer connections ---

  async startLocalMedia({ screen = false, video = true, audio = true } = {}) {
    let stream;
    if (screen) {
      stream = await navigator.mediaDevices.getDisplayMedia({
        video: {
          width: { max: 1920 },
          height: { max: 1080 },
          frameRate: { ideal: 30, max: 30 },
        },
        audio: false,
      });
    } else {
      stream = await navigator.mediaDevices.getUserMedia({
        video: video
          ? {
              width: { ideal: 1280, max: 1280 },
              height: { ideal: 720, max: 720 },
              frameRate: { ideal: 30, max: 30 },
            }
          : false,
        audio: audio
          ? {
              echoCancellation: true,
              noiseSuppression: true,
              autoGainControl: true,
            }
          : false,
      });
    }

    this.localStream = stream;
    this.isScreenShare = screen;

    const videoTrack = stream.getVideoTracks()[0];
    if (videoTrack) {
      videoTrack.contentHint = 'motion';
    }

    for (const [, pc] of this.peerConnections) {
      for (const track of stream.getTracks()) {
        pc.addTrack(track, stream);
        this.prioritizeFastCodec(pc);
      }
      await this.applyBitrateCaps(pc, screen);
    }

    if (screen && videoTrack) {
      videoTrack.onended = () => this.stopLocalMedia();
    }

    if (this.callbacks.onLocalStream) {
      this.callbacks.onLocalStream(stream);
    }
    return stream;
  }

  prioritizeFastCodec(pc) {
    try {
      const transceivers = pc.getTransceivers ? pc.getTransceivers() : [];
      for (const t of transceivers) {
        if (t.sender && t.sender.track && t.sender.track.kind === 'video' && typeof RTCRtpSender.getCapabilities === 'function') {
          const capabilities = RTCRtpSender.getCapabilities('video');
          if (capabilities && capabilities.codecs) {
            const preferredCodecs = [...capabilities.codecs].sort((a, b) => {
              const aMime = a.mimeType.toLowerCase();
              const bMime = b.mimeType.toLowerCase();
              if (aMime.includes('vp8')) return -1;
              if (bMime.includes('vp8')) return 1;
              if (aMime.includes('h264')) return -1;
              if (bMime.includes('h264')) return 1;
              return 0;
            });
            if (typeof t.setCodecPreferences === 'function') {
              t.setCodecPreferences(preferredCodecs);
            }
          }
        }
      }
    } catch (err) {
      console.warn('[media] could not set codec preferences:', err);
    }
  }

  async applyBitrateCaps(pc, screen) {
    for (const sender of pc.getSenders()) {
      if (sender.track?.kind !== 'video') continue;
      try {
        const params = sender.getParameters();
        if (!params.encodings || params.encodings.length === 0) {
          params.encodings = [{}];
        }
        params.encodings[0].maxBitrate = screen ? 1500000 : 900000;
        params.encodings[0].maxFramerate = 30;
        params.encodings[0].networkPriority = 'high';
        params.encodings[0].priority = 'high';
        params.degradationPreference = 'maintain-framerate';
        await sender.setParameters(params);
      } catch (err) {
        console.warn('[media] could not apply bitrate caps:', err);
      }
    }
  }

  stopLocalMedia() {
    if (this.localStream) {
      for (const track of this.localStream.getTracks()) {
        track.stop();
      }
    }
    for (const [peerId, pc] of this.peerConnections) {
      for (const sender of pc.getSenders()) {
        if (sender.track) {
          try {
            pc.removeTrack(sender);
          } catch {}
        }
      }
      this.socket.emit('signal', {
        targetPeerId: peerId,
        data: { type: 'media-stop' },
      });
    }
    this.localStream = null;
    this.isScreenShare = false;
    if (this.callbacks.onCallEnded) {
      this.callbacks.onCallEnded();
    }
  }

  setAudioEnabled(enabled) {
    this.localStream?.getAudioTracks().forEach((t) => (t.enabled = enabled));
  }

  setVideoEnabled(enabled) {
    this.localStream?.getVideoTracks().forEach((t) => (t.enabled = enabled));
  }

  // --- Helpers for UI state notifications ---

  emitTransferUpdate(transferObj, force = false) {
    const now = Date.now();
    if (!force && transferObj.lastUiEmit && now - transferObj.lastUiEmit < UI_THROTTLE_MS) {
      return;
    }
    transferObj.lastUiEmit = now;

    const total = transferObj.size || 0;
    const bytes = transferObj.bytesTransferred || 0;
    const progress = total === 0
      ? (transferObj.state === TRANSFER_STATES.DONE ? 100 : 0)
      : Math.min(100, Math.round((bytes / total) * 100));

    const payload = {
      fileId: transferObj.fileId,
      peerId: transferObj.peerId,
      name: transferObj.name,
      relativePath: transferObj.relativePath,
      size: total,
      totalBytes: total,
      bytesTransferred: bytes,
      progress,
      speed: transferObj.speed || 0,
      eta: transferObj.eta || 0,
      state: transferObj.state,
      error: transferObj.error || '',
      isSending: transferObj.isSending,
    };

    if (this.callbacks.onTransferProgress) {
      this.callbacks.onTransferProgress(payload);
    }
  }

  sendControlMessage(channel, obj) {
    if (!channel || channel.readyState !== 'open') return false;
    try {
      channel.send(JSON.stringify(obj));
      return true;
    } catch {
      return false;
    }
  }

  // --- Incoming Message & Chunk Handling ---

  handleChannelMessage(rawMsg, fromPeerId) {
    if (typeof rawMsg === 'string') {
      let payload;
      try {
        payload = JSON.parse(rawMsg);
      } catch (err) {
        console.error('Failed to parse control message:', err);
        return;
      }
      this.handleControlMessage(payload, fromPeerId);
      return;
    }

    if (rawMsg instanceof ArrayBuffer) {
      try {
        const { fileId, chunkIndex, chunkData } = decodeChunkFrame(rawMsg);
        this.handleIncomingChunk(fileId, chunkIndex, chunkData);
      } catch (err) {
        console.warn('[P2P] Dropped malformed binary frame:', err?.message);
      }
    }
  }

  handleControlMessage(payload, fromPeerId) {
    if (!payload || typeof payload !== 'object') return;
    const channel = this.dataChannels.get(fromPeerId);

    // Legacy client compatibility check
    if (payload.type === 'meta') {
      const legacyId = payload.fileMeta?.id;
      const reason = 'Incompatible client version: please refresh both devices.';
      this.sendControlMessage(channel, {
        type: CONTROL_TYPES.REJECT,
        protocolVersion: PROTOCOL_VERSION,
        fileId: legacyId,
        reason,
      });
      return;
    }

    switch (payload.type) {
      case CONTROL_TYPES.OFFER:
        this.handleIncomingOffer(payload, fromPeerId);
        break;
      case CONTROL_TYPES.FILE_START:
        this.handleIncomingFileStart(payload, fromPeerId);
        break;
      case CONTROL_TYPES.FILE_END:
        this.handleIncomingEnd(payload.fileId, payload);
        break;
      case CONTROL_TYPES.ACCEPT:
      case CONTROL_TYPES.REJECT:
      case CONTROL_TYPES.ACK_COMPLETE:
      case CONTROL_TYPES.PAUSE:
      case CONTROL_TYPES.RESUME:
        this.handleSenderControl(payload);
        break;
      case CONTROL_TYPES.CANCEL:
        this.handleRemoteCancel(payload.fileId);
        break;
      case CONTROL_TYPES.ERROR:
        this.handleRemoteError(payload.fileId, payload.reason);
        break;
      default:
        break;
    }
  }

  async handleIncomingOffer(meta, fromPeerId) {
    const channel = this.dataChannels.get(fromPeerId);
    const validation = validateIncomingFileMeta(meta);
    if (!validation.valid) {
      this.sendControlMessage(channel, {
        type: CONTROL_TYPES.REJECT,
        protocolVersion: PROTOCOL_VERSION,
        fileId: meta?.fileId,
        reason: validation.reason,
      });
      return;
    }

    const { fileId, size, mimeType } = meta;
    const sanitized = sanitizeRelativePath(meta.relativePath || meta.name, meta.name);

    const uiRecord = {
      fileId,
      peerId: fromPeerId,
      name: sanitized.name,
      relativePath: sanitized.relativePath,
      size,
      bytesTransferred: 0,
      speed: 0,
      eta: 0,
      state: TRANSFER_STATES.WAITING,
      error: '',
      isSending: false,
      lastUiEmit: 0,
    };

    if (this.callbacks.onTransferStart) {
      this.callbacks.onTransferStart({ ...uiRecord, totalBytes: size, progress: 0 });
    }

    const storageResult = await createReceiveWriter({
      fileId,
      name: sanitized.name,
      relativePath: sanitized.relativePath,
      size,
      mimeType: mimeType || 'application/octet-stream',
      saveDirectoryHandle: this.saveDirectoryHandle,
      sessionUsedNames: this.sessionUsedNames,
      onBackpressureChange: (shouldPause) => {
        const current = this.incomingTransfers.get(fileId);
        if (!current || current.aborted || current.completed) return;
        this.sendControlMessage(channel, {
          type: shouldPause ? CONTROL_TYPES.PAUSE : CONTROL_TYPES.RESUME,
          protocolVersion: PROTOCOL_VERSION,
          fileId,
        });
      },
      onWriteError: (err) => {
        this.abortIncomingTransfer(fileId, err?.message || 'Disk write error.', true);
      },
    });

    if (!storageResult.ok) {
      uiRecord.state = TRANSFER_STATES.FAILED;
      uiRecord.error = storageResult.reason;
      this.emitTransferUpdate(uiRecord, true);
      this.sendControlMessage(channel, {
        type: CONTROL_TYPES.REJECT,
        protocolVersion: PROTOCOL_VERSION,
        fileId,
        reason: storageResult.reason,
      });
      return;
    }

    const writer = storageResult.writer;
    uiRecord.name = writer.name;
    uiRecord.relativePath = writer.relativePath;

    this.incomingTransfers.set(fileId, {
      ...uiRecord,
      meta,
      method: 'p2p',
      writer,
      expectedChunkIndex: 0,
      bytesTransferred: 0,
      startTime: Date.now(),
      lastSampleTime: Date.now(),
      lastSampleBytes: 0,
      aborted: false,
      completed: false,
    });

    if (!this.sendControlMessage(channel, {
      type: CONTROL_TYPES.ACCEPT,
      protocolVersion: PROTOCOL_VERSION,
      fileId,
    })) {
      await this.abortIncomingTransfer(fileId, 'Connection closed before accepting file.', false);
    }
  }

  async handleIncomingRelayStart(meta, fromPeerId) {
    const validation = validateIncomingFileMeta(meta);
    if (!validation.valid) return;

    const sanitized = sanitizeRelativePath(meta.relativePath || meta.name, meta.name);
    const storageResult = await createReceiveWriter({
      fileId: meta.fileId,
      name: sanitized.name,
      relativePath: sanitized.relativePath,
      size: meta.size,
      mimeType: meta.mimeType || 'application/octet-stream',
      saveDirectoryHandle: this.saveDirectoryHandle,
      sessionUsedNames: this.sessionUsedNames,
      onWriteError: (err) => {
        this.abortIncomingTransfer(meta.fileId, err?.message || 'Disk write error.', false);
      },
    });

    if (!storageResult.ok) {
      const failed = {
        fileId: meta.fileId,
        peerId: fromPeerId,
        name: sanitized.name,
        relativePath: sanitized.relativePath,
        size: meta.size,
        totalBytes: meta.size,
        bytesTransferred: 0,
        progress: 0,
        speed: 0,
        eta: 0,
        state: TRANSFER_STATES.FAILED,
        error: storageResult.reason,
        isSending: false,
      };
      this.callbacks.onTransferStart?.(failed);
      this.callbacks.onTransferProgress?.(failed);
      return;
    }

    const writer = storageResult.writer;
    const transfer = {
      fileId: meta.fileId,
      peerId: fromPeerId,
      name: writer.name,
      relativePath: writer.relativePath,
      size: meta.size,
      bytesTransferred: 0,
      speed: 0,
      eta: 0,
      state: TRANSFER_STATES.SENDING,
      error: '',
      isSending: false,
      lastUiEmit: 0,
      meta,
      method: 'relay',
      writer,
      expectedChunkIndex: 0,
      startTime: Date.now(),
      lastSampleTime: Date.now(),
      lastSampleBytes: 0,
      aborted: false,
      completed: false,
    };

    this.incomingTransfers.set(meta.fileId, transfer);
    this.callbacks.onTransferStart?.({ ...transfer, totalBytes: meta.size, progress: 0 });
    this.emitTransferUpdate(transfer, true);
  }

  handleIncomingFileStart(meta, fromPeerId) {
    const transfer = this.incomingTransfers.get(meta?.fileId);
    const channel = this.dataChannels.get(fromPeerId);

    if (!transfer) {
      this.sendControlMessage(channel, {
        type: CONTROL_TYPES.REJECT,
        protocolVersion: PROTOCOL_VERSION,
        fileId: meta?.fileId,
        reason: 'Received file-start for an unaccepted transfer.',
      });
      return;
    }

    const validation = validateIncomingFileMeta(meta);
    if (!validation.valid || meta.size !== transfer.meta.size) {
      this.abortIncomingTransfer(transfer.fileId, validation.reason || 'Metadata mismatch.', true);
      return;
    }

    transfer.meta = meta;
    transfer.state = TRANSFER_STATES.SENDING;
    transfer.startTime = Date.now();
    transfer.lastSampleTime = Date.now();
    this.emitTransferUpdate(transfer, true);
  }

  handleIncomingChunk(fileId, chunkIndex, chunkData) {
    const transfer = this.incomingTransfers.get(fileId);
    if (!transfer || transfer.aborted || transfer.completed) return;

    if (!Number.isSafeInteger(chunkIndex) || chunkIndex !== transfer.expectedChunkIndex) {
      this.abortIncomingTransfer(
        fileId,
        `Chunk sequence error (got ${chunkIndex}, expected ${transfer.expectedChunkIndex}).`,
        true
      );
      return;
    }

    if (chunkIndex >= transfer.meta.totalChunks) {
      this.abortIncomingTransfer(fileId, 'Received extra chunk beyond totalChunks.', true);
      return;
    }

    const byteLen = chunkData?.byteLength || 0;
    if (transfer.bytesTransferred + byteLen > transfer.meta.size) {
      this.abortIncomingTransfer(fileId, 'Received more bytes than declared file size.', true);
      return;
    }

    const isLastChunk = chunkIndex === transfer.meta.totalChunks - 1;
    if (!isLastChunk && byteLen !== transfer.meta.chunkSize) {
      this.abortIncomingTransfer(fileId, 'Unexpected intermediate chunk size.', true);
      return;
    }

    transfer.expectedChunkIndex += 1;
    transfer.bytesTransferred += byteLen;
    transfer.writer.enqueueChunk(chunkData);

    const now = Date.now();
    const dt = (now - transfer.lastSampleTime) / 1000;
    if (dt >= 0.25 || transfer.expectedChunkIndex === transfer.meta.totalChunks) {
      const dBytes = transfer.bytesTransferred - transfer.lastSampleBytes;
      if (dt > 0) {
        transfer.speed = dBytes / dt;
        transfer.lastSampleTime = now;
        transfer.lastSampleBytes = transfer.bytesTransferred;
      }
      const remaining = Math.max(0, transfer.meta.size - transfer.bytesTransferred);
      transfer.eta = transfer.speed > 0 ? remaining / transfer.speed : 0;
      this.emitTransferUpdate(transfer, transfer.expectedChunkIndex === transfer.meta.totalChunks);
    }
  }

  async handleIncomingEnd(fileId, endPayload = null) {
    const transfer = this.incomingTransfers.get(fileId);
    if (!transfer || transfer.aborted || transfer.completed) return;

    if (endPayload && Number.isSafeInteger(endPayload.totalBytes) && endPayload.totalBytes !== transfer.meta.size) {
      await this.abortIncomingTransfer(fileId, 'Final byte count mismatch.', true);
      return;
    }

    if (transfer.expectedChunkIndex !== transfer.meta.totalChunks || transfer.bytesTransferred !== transfer.meta.size) {
      await this.abortIncomingTransfer(
        fileId,
        `Incomplete file received (${transfer.bytesTransferred} / ${transfer.meta.size} bytes).`,
        true
      );
      return;
    }

    transfer.completed = true;
    transfer.state = TRANSFER_STATES.SAVING;
    transfer.eta = 0;
    this.emitTransferUpdate(transfer, true);

    try {
      const saved = await transfer.writer.finish();
      if (saved.cleanupTempFile) {
        this.registerTempCleanup(saved.cleanupTempFile);
      }

      if (transfer.method === 'p2p') {
        const channel = this.dataChannels.get(transfer.peerId);
        this.sendControlMessage(channel, {
          type: CONTROL_TYPES.ACK_COMPLETE,
          protocolVersion: PROTOCOL_VERSION,
          fileId,
        });
      }

      transfer.state = TRANSFER_STATES.DONE;
      this.emitTransferUpdate(transfer, true);

      let previewUrl = null;
      if (saved.blob && transfer.meta.mimeType?.startsWith('image/')) {
        previewUrl = URL.createObjectURL(saved.blob);
      }

      if (this.callbacks.onFileReceived) {
        this.callbacks.onFileReceived({
          fileId,
          name: saved.name,
          size: transfer.meta.size,
          mimeType: transfer.meta.mimeType,
          relativePath: saved.relativePath,
          savedToDisk: saved.savedToDisk,
          storageMode: saved.mode,
          blob: saved.blob,
          previewUrl,
          cleanupTempFile: saved.cleanupTempFile,
          receivedAt: Date.now(),
        });
      }
    } catch (err) {
      await this.abortIncomingTransfer(fileId, err?.message || 'Failed to save received file.', true);
      return;
    }

    setTimeout(() => {
      this.incomingTransfers.delete(fileId);
    }, 5000);
  }

  async abortIncomingTransfer(fileId, reason, notifyPeer = true, nextState = TRANSFER_STATES.FAILED) {
    const transfer = this.incomingTransfers.get(fileId);
    if (!transfer || transfer.aborted) return;

    transfer.aborted = true;
    transfer.state = nextState;
    transfer.error = nextState === TRANSFER_STATES.CANCELLED ? '' : reason;
    this.emitTransferUpdate(transfer, true);

    if (notifyPeer && transfer.method === 'p2p') {
      const channel = this.dataChannels.get(transfer.peerId);
      this.sendControlMessage(channel, {
        type: nextState === TRANSFER_STATES.CANCELLED ? CONTROL_TYPES.CANCEL : CONTROL_TYPES.ERROR,
        protocolVersion: PROTOCOL_VERSION,
        fileId,
        reason,
      });
    }

    try {
      await transfer.writer?.abort();
    } catch {}

    this.incomingTransfers.delete(fileId);
  }

  // --- Outgoing File Queue & Sender ---

  sendFile(file, targetPeerId, relativePath = '') {
    if (this.destroyed) {
      return Promise.resolve();
    }

    const fileId = createFileId();
    const sanitized = sanitizeRelativePath(relativePath || file.webkitRelativePath || file.name, file.name);

    return new Promise((resolve) => {
      const job = {
        fileId,
        file,
        peerId: targetPeerId,
        name: sanitized.name,
        relativePath: sanitized.relativePath,
        size: file.size,
        mimeType: file.type || 'application/octet-stream',
        lastModified: file.lastModified || 0,
        bytesTransferred: 0,
        speed: 0,
        eta: 0,
        state: TRANSFER_STATES.WAITING,
        error: '',
        isSending: true,
        lastUiEmit: 0,
        cancelled: false,
        failed: false,
        pausedByReceiver: false,
        waiters: new Set(),
        resolve,
      };

      this.outgoingTransfers.set(fileId, job);

      if (this.callbacks.onTransferStart) {
        this.callbacks.onTransferStart({
          fileId,
          peerId: targetPeerId,
          name: job.name,
          relativePath: job.relativePath,
          size: job.size,
          totalBytes: job.size,
          bytesTransferred: 0,
          progress: 0,
          speed: 0,
          eta: 0,
          state: TRANSFER_STATES.WAITING,
          error: '',
          isSending: true,
        });
      }

      if (!this.peerSendQueues.has(targetPeerId)) {
        this.peerSendQueues.set(targetPeerId, { running: false, jobs: [] });
      }
      const queue = this.peerSendQueues.get(targetPeerId);
      queue.jobs.push(job);
      this.drainPeerQueue(targetPeerId);
    });
  }

  async drainPeerQueue(peerId) {
    const queue = this.peerSendQueues.get(peerId);
    if (!queue || queue.running) return;
    queue.running = true;

    try {
      while (queue.jobs.length > 0 && !this.destroyed) {
        const job = queue.jobs.shift();
        if (job.cancelled || job.failed) {
          job.resolve();
          continue;
        }

        const channel = this.dataChannels.get(peerId);
        const useP2P = channel && channel.readyState === 'open';
        if (useP2P) {
          await this.sendJobOverP2P(job, channel, this.peerConnections.get(peerId));
        } else {
          await this.sendJobOverRelay(job);
        }

        job.resolve();
      }
    } finally {
      queue.running = false;
    }
  }

  wakeWaiters(job, event) {
    for (const wake of job.waiters) {
      wake(event);
    }
  }

  waitForJobControl(job, predicate, timeoutMs = 0) {
    if (predicate()) return Promise.resolve();
    if (job.cancelled || job.failed) {
      return Promise.reject(new Error(job.error || 'Transfer aborted.'));
    }

    return new Promise((resolve, reject) => {
      let timer = null;
      const onEvent = (evt) => {
        if (evt?.type === 'abort') {
          cleanup();
          reject(new Error(evt.reason || 'Transfer aborted.'));
          return;
        }
        if (predicate()) {
          cleanup();
          resolve();
        }
      };

      const cleanup = () => {
        if (timer) clearTimeout(timer);
        job.waiters.delete(onEvent);
      };

      if (timeoutMs > 0) {
        timer = setTimeout(() => {
          cleanup();
          reject(new Error('Peer did not respond in time.'));
        }, timeoutMs);
      }

      job.waiters.add(onEvent);
    });
  }

  waitForBufferedAmountLow(channel, job) {
    if (channel.bufferedAmount <= SENDER_HIGH_WATER_BYTES) {
      return Promise.resolve();
    }
    if (channel.readyState !== 'open') {
      return Promise.reject(new Error('Data channel closed.'));
    }
    if (job.cancelled || job.failed) {
      return Promise.reject(new Error(job.error || 'Transfer aborted.'));
    }

    return new Promise((resolve, reject) => {
      const cleanup = () => {
        channel.removeEventListener('bufferedamountlow', onLow);
        channel.removeEventListener('close', onClose);
        channel.removeEventListener('error', onClose);
        job.waiters.delete(onAbort);
      };

      const onLow = () => {
        if (channel.bufferedAmount <= SENDER_HIGH_WATER_BYTES) {
          cleanup();
          resolve();
        }
      };

      const onClose = () => {
        cleanup();
        reject(new Error('Data channel closed while draining send buffer.'));
      };

      const onAbort = (evt) => {
        if (evt?.type === 'abort') {
          cleanup();
          reject(new Error(evt.reason || 'Transfer aborted.'));
        }
      };

      channel.addEventListener('bufferedamountlow', onLow);
      channel.addEventListener('close', onClose);
      channel.addEventListener('error', onClose);
      job.waiters.add(onAbort);
    });
  }

  async sendJobOverP2P(job, channel, pc) {
    const { fileId, file } = job;

    try {
      const { idBytes, payloadSize } = computeChunkSizing(fileId, pc?.sctp?.maxMessageSize);
      const totalChunks = file.size === 0 ? 0 : Math.ceil(file.size / payloadSize);

      const meta = {
        protocolVersion: PROTOCOL_VERSION,
        fileId,
        name: job.name,
        relativePath: job.relativePath,
        size: file.size,
        mimeType: job.mimeType,
        lastModified: job.lastModified,
        chunkSize: payloadSize,
        totalChunks,
      };

      job.accepted = false;
      job.acked = false;

      if (!this.sendControlMessage(channel, { type: CONTROL_TYPES.OFFER, ...meta })) {
        throw new Error('Data channel is not open.');
      }

      // Wait for receiver's accept (or reject) before reading/sending any file bytes
      await this.waitForJobControl(job, () => job.accepted, HANDSHAKE_TIMEOUT_MS);

      if (job.cancelled || job.failed) return;
      if (!this.sendControlMessage(channel, { type: CONTROL_TYPES.FILE_START, ...meta })) {
        throw new Error('Data channel closed before file-start.');
      }

      job.state = TRANSFER_STATES.SENDING;
      job.startTime = Date.now();
      job.lastSampleTime = Date.now();
      job.lastSampleBytes = 0;
      this.emitTransferUpdate(job, true);

      try {
        channel.bufferedAmountLowThreshold = SENDER_LOW_WATER_BYTES;
      } catch {}

      let offset = 0;
      let chunkIndex = 0;

      while (chunkIndex < totalChunks) {
        if (job.cancelled || job.failed) return;

        if (job.pausedByReceiver) {
          await this.waitForJobControl(job, () => !job.pausedByReceiver);
        }

        if (channel.bufferedAmount > SENDER_HIGH_WATER_BYTES) {
          await this.waitForBufferedAmountLow(channel, job);
        }

        if (job.cancelled || job.failed) return;
        if (channel.readyState !== 'open') {
          throw new Error('Data channel closed during transfer.');
        }

        const end = Math.min(offset + payloadSize, file.size);
        const expectedLen = end - offset;

        let sliceBuf;
        try {
          sliceBuf = await file.slice(offset, end).arrayBuffer();
        } catch {
          throw new Error('Source file could not be read (moved or deleted).');
        }

        if (sliceBuf.byteLength !== expectedLen) {
          throw new Error('Source file changed size while sending.');
        }

        if (job.cancelled || job.failed) return;
        if (channel.readyState !== 'open') {
          throw new Error('Data channel closed during transfer.');
        }

        const frame = encodeChunkFrame(idBytes, chunkIndex, sliceBuf);
        channel.send(frame);

        offset = end;
        chunkIndex += 1;
        job.bytesTransferred = offset;

        const now = Date.now();
        const dt = (now - job.lastSampleTime) / 1000;
        if (dt >= 0.25 || chunkIndex === totalChunks) {
          const dBytes = job.bytesTransferred - job.lastSampleBytes;
          if (dt > 0) {
            job.speed = dBytes / dt;
            job.lastSampleTime = now;
            job.lastSampleBytes = job.bytesTransferred;
          }
          const remaining = Math.max(0, file.size - job.bytesTransferred);
          job.eta = job.speed > 0 ? remaining / job.speed : 0;
          this.emitTransferUpdate(job, chunkIndex === totalChunks);
        }
      }

      if (job.cancelled || job.failed) return;
      if (!this.sendControlMessage(channel, {
        type: CONTROL_TYPES.FILE_END,
        protocolVersion: PROTOCOL_VERSION,
        fileId,
        totalChunks,
        totalBytes: file.size,
      })) {
        throw new Error('Data channel closed before file-end.');
      }

      job.state = TRANSFER_STATES.SAVING;
      job.eta = 0;
      this.emitTransferUpdate(job, true);

      // Sender marks done ONLY after receiver sends ack-complete
      await this.waitForJobControl(job, () => job.acked, HANDSHAKE_TIMEOUT_MS);

      if (job.cancelled || job.failed) return;
      job.state = TRANSFER_STATES.DONE;
      this.emitTransferUpdate(job, true);
      this.callbacks.onTransferComplete?.({ fileId, name: job.name, isSending: true });
    } catch (err) {
      if (!job.cancelled) {
        job.failed = true;
        job.state = TRANSFER_STATES.FAILED;
        job.error = err?.message || 'File transfer failed.';
        this.emitTransferUpdate(job, true);
        this.sendControlMessage(channel, {
          type: CONTROL_TYPES.ERROR,
          protocolVersion: PROTOCOL_VERSION,
          fileId,
          reason: job.error,
        });
      }
    } finally {
      setTimeout(() => {
        this.outgoingTransfers.delete(fileId);
      }, 5000);
    }
  }

  async sendJobOverRelay(job) {
    const { fileId, file, peerId } = job;
    try {
      const chunkSize = RELAY_CHUNK_BYTES;
      const totalChunks = file.size === 0 ? 0 : Math.ceil(file.size / chunkSize);

      const fileMeta = {
        protocolVersion: PROTOCOL_VERSION,
        fileId,
        name: job.name,
        relativePath: job.relativePath,
        size: file.size,
        mimeType: job.mimeType,
        lastModified: job.lastModified,
        chunkSize,
        totalChunks,
      };

      this.socket.emit('relay-chunk-meta', {
        targetPeerId: peerId,
        fileMeta: await encryptString(this.cryptoKey, JSON.stringify(fileMeta)),
      });

      job.state = TRANSFER_STATES.SENDING;
      job.startTime = Date.now();
      job.lastSampleTime = Date.now();
      job.lastSampleBytes = 0;
      this.emitTransferUpdate(job, true);

      let offset = 0;
      let chunkIndex = 0;

      while (chunkIndex < totalChunks) {
        if (job.cancelled || job.failed) return;
        if (!this.socket?.connected) {
          throw new Error('Relay socket disconnected.');
        }

        const end = Math.min(offset + chunkSize, file.size);
        const expectedLen = end - offset;

        let sliceBuf;
        try {
          sliceBuf = await file.slice(offset, end).arrayBuffer();
        } catch {
          throw new Error('Source file could not be read.');
        }
        if (sliceBuf.byteLength !== expectedLen) {
          throw new Error('Source file changed size while sending.');
        }

        this.socket.emit('relay-chunk-data', {
          targetPeerId: peerId,
          fileId,
          chunkIndex,
          totalChunks,
          data: await encryptBytes(this.cryptoKey, sliceBuf),
        });

        offset = end;
        chunkIndex += 1;
        job.bytesTransferred = offset;

        const now = Date.now();
        const dt = (now - job.lastSampleTime) / 1000;
        if (dt >= 0.25 || chunkIndex === totalChunks) {
          const dBytes = job.bytesTransferred - job.lastSampleBytes;
          if (dt > 0) {
            job.speed = dBytes / dt;
            job.lastSampleTime = now;
            job.lastSampleBytes = job.bytesTransferred;
          }
          const remaining = Math.max(0, file.size - job.bytesTransferred);
          job.eta = job.speed > 0 ? remaining / job.speed : 0;
          this.emitTransferUpdate(job, chunkIndex === totalChunks);
        }

        // Yield to event loop without busy loop or fixed-delay sleep
        await Promise.resolve();
      }

      if (job.cancelled || job.failed) return;
      this.socket.emit('relay-chunk-complete', {
        targetPeerId: peerId,
        fileId,
      });

      job.state = TRANSFER_STATES.DONE;
      job.eta = 0;
      this.emitTransferUpdate(job, true);
      this.callbacks.onTransferComplete?.({ fileId, name: job.name, isSending: true });
    } catch (err) {
      if (!job.cancelled) {
        job.failed = true;
        job.state = TRANSFER_STATES.FAILED;
        job.error = err?.message || 'Relay transfer failed.';
        this.emitTransferUpdate(job, true);
      }
    } finally {
      setTimeout(() => {
        this.outgoingTransfers.delete(fileId);
      }, 5000);
    }
  }

  handleSenderControl(payload) {
    const job = this.outgoingTransfers.get(payload?.fileId);
    if (!job) return;

    if (payload.type === CONTROL_TYPES.ACCEPT) {
      job.accepted = true;
      this.wakeWaiters(job, { type: 'accept' });
    } else if (payload.type === CONTROL_TYPES.REJECT) {
      job.failed = true;
      job.state = TRANSFER_STATES.FAILED;
      job.error = payload.reason || 'Receiver rejected this file.';
      this.emitTransferUpdate(job, true);
      this.wakeWaiters(job, { type: 'abort', reason: job.error });
    } else if (payload.type === CONTROL_TYPES.ACK_COMPLETE) {
      job.acked = true;
      this.wakeWaiters(job, { type: 'ack' });
    } else if (payload.type === CONTROL_TYPES.PAUSE) {
      job.pausedByReceiver = true;
    } else if (payload.type === CONTROL_TYPES.RESUME) {
      job.pausedByReceiver = false;
      this.wakeWaiters(job, { type: 'resume' });
    }
  }

  handleRemoteCancel(fileId) {
    const outgoing = this.outgoingTransfers.get(fileId);
    if (outgoing && !outgoing.cancelled && !outgoing.failed && outgoing.state !== TRANSFER_STATES.DONE) {
      outgoing.cancelled = true;
      outgoing.state = TRANSFER_STATES.CANCELLED;
      this.emitTransferUpdate(outgoing, true);
      this.wakeWaiters(outgoing, { type: 'abort', reason: 'Cancelled by receiver.' });
    }

    const incoming = this.incomingTransfers.get(fileId);
    if (incoming && !incoming.aborted && !incoming.completed) {
      this.abortIncomingTransfer(fileId, 'Cancelled by sender.', false, TRANSFER_STATES.CANCELLED);
    }
  }

  handleRemoteError(fileId, reason) {
    const outgoing = this.outgoingTransfers.get(fileId);
    if (outgoing && !outgoing.cancelled && !outgoing.failed && outgoing.state !== TRANSFER_STATES.DONE) {
      outgoing.failed = true;
      outgoing.state = TRANSFER_STATES.FAILED;
      outgoing.error = reason || 'Transfer failed on receiver.';
      this.emitTransferUpdate(outgoing, true);
      this.wakeWaiters(outgoing, { type: 'abort', reason: outgoing.error });
    }

    const incoming = this.incomingTransfers.get(fileId);
    if (incoming && !incoming.aborted && !incoming.completed) {
      this.abortIncomingTransfer(fileId, reason || 'Transfer failed on sender.', false, TRANSFER_STATES.FAILED);
    }
  }

  failTransfersForPeer(peerId, reason) {
    for (const [, job] of this.outgoingTransfers) {
      if (job.peerId === peerId && !job.cancelled && !job.failed && job.state !== TRANSFER_STATES.DONE) {
        job.failed = true;
        job.state = TRANSFER_STATES.FAILED;
        job.error = reason;
        this.emitTransferUpdate(job, true);
        this.wakeWaiters(job, { type: 'abort', reason });
      }
    }

    for (const [fileId, transfer] of this.incomingTransfers) {
      if (transfer.peerId === peerId && !transfer.aborted && !transfer.completed) {
        this.abortIncomingTransfer(fileId, reason, false, TRANSFER_STATES.FAILED);
      }
    }
  }

  cancelTransfer(fileId) {
    const outgoing = this.outgoingTransfers.get(fileId);
    if (outgoing && !outgoing.cancelled && outgoing.state !== TRANSFER_STATES.DONE) {
      outgoing.cancelled = true;
      outgoing.state = TRANSFER_STATES.CANCELLED;
      this.emitTransferUpdate(outgoing, true);
      this.wakeWaiters(outgoing, { type: 'abort', reason: 'Cancelled by sender.' });

      const channel = this.dataChannels.get(outgoing.peerId);
      this.sendControlMessage(channel, {
        type: CONTROL_TYPES.CANCEL,
        protocolVersion: PROTOCOL_VERSION,
        fileId,
      });
    }

    const incoming = this.incomingTransfers.get(fileId);
    if (incoming && !incoming.aborted && !incoming.completed) {
      this.abortIncomingTransfer(fileId, 'Cancelled by receiver.', true, TRANSFER_STATES.CANCELLED);
    }
  }

  destroy() {
    this.destroyed = true;
    this.stopLocalMedia();

    for (const [, job] of this.outgoingTransfers) {
      if (!job.cancelled && !job.failed && job.state !== TRANSFER_STATES.DONE) {
        job.cancelled = true;
        job.state = TRANSFER_STATES.CANCELLED;
        this.wakeWaiters(job, { type: 'abort', reason: 'Session closed.' });
        const channel = this.dataChannels.get(job.peerId);
        this.sendControlMessage(channel, {
          type: CONTROL_TYPES.CANCEL,
          protocolVersion: PROTOCOL_VERSION,
          fileId: job.fileId,
        });
      }
    }

    for (const [fileId] of this.incomingTransfers) {
      this.abortIncomingTransfer(fileId, 'Session closed.', true, TRANSFER_STATES.CANCELLED);
    }

    for (const [peerId] of this.peerConnections) {
      this.cleanupPeer(peerId);
    }
    this.peerConnections.clear();
    this.dataChannels.clear();
    this.incomingTransfers.clear();
    this.outgoingTransfers.clear();
    this.peerSendQueues.clear();

    this.cleanupOpfsTempFiles().catch(() => {});
  }
}
