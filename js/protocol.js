/**
 * Fylink - Bidirectional Transfer Protocol
 * Handles chunking, backpressure, checksum verification, and two-way send/receive.
 */

import { calculateSha256 } from './utils.js';

const HEADER_SIZE = 16;
export const CHUNK_SIZE = 64 * 1024 - HEADER_SIZE;
const READ_SIZE = 1024 * 1024;
const PROGRESS_INTERVAL_MS = 100;
export const MAX_BUFFERED_AMOUNT = 1024 * 1024;
export const PACKET_MAGIC = 0x46594C4B; // "FYLK" in hex
export const PROTOCOL_TYPES = {
  SESSION_INIT: 'session:init',
  CONTENT_OFFER: 'content:offer',
  CONTENT_ACCEPT: 'content:accept',
  CONTENT_REJECT: 'content:reject',
  FILE_META: 'file:meta',
  FILE_COMPLETE: 'file:complete',
  TEXT_DATA: 'text:data',
  LINK_DATA: 'link:data',
  TRANSFER_CANCEL: 'transfer:cancel',
  TRANSFER_ERROR: 'transfer:error',
  TRANSFER_ACK: 'transfer:ack'
};

/**
 * Creates binary packet with header:
 * [0..3] Magic: "FYLK" (Uint32)
 * [4..7] File Index: (Uint32)
 * [8..11] Chunk Index: (Uint32)
 * [12..15] Payload Length: (Uint32)
 * [16..] Raw chunk data
 */
export function createBinaryChunkPacket(fileIndex, chunkIndex, chunkArrayBuffer) {
  const payloadSize = chunkArrayBuffer.byteLength;
  const packetBuffer = new ArrayBuffer(HEADER_SIZE + payloadSize);
  const dataView = new DataView(packetBuffer);

  dataView.setUint32(0, PACKET_MAGIC, false);
  dataView.setUint32(4, fileIndex, false);
  dataView.setUint32(8, chunkIndex, false);
  dataView.setUint32(12, payloadSize, false);

  const uint8View = new Uint8Array(packetBuffer, HEADER_SIZE);
  uint8View.set(chunkArrayBuffer instanceof Uint8Array ? chunkArrayBuffer : new Uint8Array(chunkArrayBuffer));

  return packetBuffer;
}

/**
 * Parses binary chunk packet from ArrayBuffer, Uint8Array or any TypedArray
 */
export function parseBinaryChunkPacket(bufferOrView) {
  if (!(bufferOrView instanceof ArrayBuffer) && !ArrayBuffer.isView(bufferOrView)) return null;
  if (bufferOrView.byteLength < HEADER_SIZE) return null;
  const dataView = ArrayBuffer.isView(bufferOrView)
    ? new DataView(bufferOrView.buffer, bufferOrView.byteOffset, bufferOrView.byteLength)
    : new DataView(bufferOrView);
  const magic = dataView.getUint32(0, false);
  if (magic !== PACKET_MAGIC) {
    console.warn('[Protocol] Magic header không khớp:', magic.toString(16));
    return null;
  }

  const fileIndex = dataView.getUint32(4, false);
  const chunkIndex = dataView.getUint32(8, false);
  const payloadLength = dataView.getUint32(12, false);

  if (payloadLength !== dataView.byteLength - HEADER_SIZE) return null;
  // Keep a view of the received packet until it is batched into a Blob.
  const chunkData = new Uint8Array(dataView.buffer, dataView.byteOffset + HEADER_SIZE, payloadLength);
  return { fileIndex, chunkIndex, payloadLength, chunkData };
}

export class TransferCoordinator {
  constructor(peerConnection, options = {}) {
    this.conn = peerConnection;
    this.options = options;
    this.myDeviceName = options.myDeviceName || 'My Device';

    this.onPeerInfo = options.onPeerInfo || (() => {});
    this.onStatusChange = options.onStatusChange || (() => {});
    this.onProgress = options.onProgress || (() => {});
    this.onOfferReceived = options.onOfferReceived || (() => {});
    this.onTransferComplete = options.onTransferComplete || (() => {});
    this.onError = options.onError || (() => {});
    this.onCancelled = options.onCancelled || (() => {});

    // Transfer status tracking
    this.isSending = false;
    this.isReceiving = false;
    this.sendController = null;

    // Sender metrics
    this.outContentData = null;
    this.outLocalFiles = [];
    this.outTotalBytes = 0;
    this.outTransferredBytes = 0;
    this.outLastProgress = 0;
    this.outLastSpeedUpdate = 0;
    this.outBytesSinceLastSpeed = 0;
    this.outCurrentSpeed = 0;

    // Receiver metrics
    this.inOffer = null;
    this.inTotalBytes = 0;
    this.inTransferredBytes = 0;
    this.inFiles = [];
    this.inFileStates = new Map();
    this.inLastProgress = 0;
    this.inLastSpeedUpdate = 0;
    this.inBytesSinceLastSpeed = 0;
    this.inCurrentSpeed = 0;
    this._receiveQueue = Promise.resolve();

    this.setupListeners();
  }

  setupListeners() {
    if (!this.conn) return;

    this.conn.on('data', (data) => {
      // Xử lý tuần tự theo hàng đợi để tránh race condition khi nhận nhiều ảnh/file liên tiếp
      this._receiveQueue = this._receiveQueue
        .then(() => this.processIncomingData(data))
        .catch(() => {
          this.failTransfer('Không thể xử lý dữ liệu nhận được. Hãy thử gửi lại.');
        });
    });

    this.conn.on('close', () => {
      if (this.isSending || this.isReceiving) {
        this.stopTransfer();
        this.onError('Kết nối bị đóng trong quá trình truyền dữ liệu.');
      }
    });

    this.conn.on('error', (err) => {
      this.stopTransfer();
      this.onError('Lỗi kết nối WebRTC: ' + (err.message || 'Lỗi mạng'));
    });
  }

  async processIncomingData(data) {
    // 1. Dữ liệu nhị phân: Blob
    if (data instanceof Blob) {
      this.handleBinaryChunk(await data.arrayBuffer());
      return;
    }

    // 2. Dữ liệu nhị phân: ArrayBuffer hoặc Uint8Array/TypedArray
    if (data instanceof ArrayBuffer || ArrayBuffer.isView(data)) {
      this.handleBinaryChunk(data);
      return;
    }

    // 3. Tin nhắn dạng chuỗi JSON
    if (typeof data === 'string') {
      try {
        const parsed = JSON.parse(data);
        return this.handleMessage(parsed);
      } catch {
        // chuỗi thuần
      }
      return;
    }

    // 4. Tin nhắn dạng Object điều khiển (phải có thuộc tính .type)
    if (data && typeof data === 'object' && typeof data.type === 'string') {
      await this.handleMessage(data);
      return;
    }

    console.warn('[Protocol] Bỏ qua gói tin không nhận diện được:', typeof data, data);
  }

  sendMessage(type, payload = {}) {
    if (!this.conn || !this.conn.open) {
      console.warn('[Protocol] Kết nối chưa mở, không thể gửi:', type);
      return;
    }
    const msg = JSON.stringify({ type, timestamp: Date.now(), ...payload });
    this.conn.send(msg);
  }

  async handleMessage(msg) {
    if (!msg || !msg.type) return;

    switch (msg.type) {
      case PROTOCOL_TYPES.SESSION_INIT:
        this.onPeerInfo({
          deviceName: msg.deviceName,
          code: msg.code
        });
        break;

      case PROTOCOL_TYPES.CONTENT_OFFER:
        this.inOffer = msg;
        this.inTotalBytes = msg.totalSize || 0;
        this.inTransferredBytes = 0;
        this.onOfferReceived(msg);
        break;

      case PROTOCOL_TYPES.CONTENT_ACCEPT:
        if (this.isSending && !this.sendController) {
          this.onStatusChange('sending');
          // Leave the receive queue free for cancellation and error messages.
          this.sendController = new AbortController();
          const { signal } = this.sendController;
          this.executeSendProcess(signal).catch(() => {
            if (!signal.aborted) this.failTransfer('Không thể gửi tệp. Hãy kiểm tra kết nối và thử lại.');
          });
        }
        break;

      case PROTOCOL_TYPES.CONTENT_REJECT:
        if (this.isSending) {
          this.sendController?.abort();
          this.sendController = null;
          this.isSending = false;
          this.onStatusChange('rejected');
          this.onError('Thiết bị nhận đã từ chối chia sẻ.');
        }
        break;

      case PROTOCOL_TYPES.TEXT_DATA:
        if (!this.isReceiving || this.inOffer?.contentType !== 'text') return;
        this.isReceiving = false;
        this.onTransferComplete({
          type: 'text',
          text: msg.text,
          deviceName: msg.deviceName
        });
        this.sendMessage(PROTOCOL_TYPES.TRANSFER_ACK, { success: true });
        break;

      case PROTOCOL_TYPES.LINK_DATA:
        if (!this.isReceiving || this.inOffer?.contentType !== 'link') return;
        this.isReceiving = false;
        this.onTransferComplete({
          type: 'link',
          url: msg.url,
          title: msg.title,
          domain: msg.domain,
          deviceName: msg.deviceName
        });
        this.sendMessage(PROTOCOL_TYPES.TRANSFER_ACK, { success: true });
        break;

      case PROTOCOL_TYPES.FILE_META: {
        const idx = msg.fileIndex ?? 0;
        if (!this.isReceiving) return;
        if (!['files', 'image', 'video'].includes(this.inOffer?.contentType) ||
            idx !== this.inFiles.length || this.inFileStates.has(idx) ||
            !Number.isSafeInteger(msg.size) || msg.size < 0 ||
            this.inTransferredBytes + msg.size > this.inTotalBytes) {
          this.failTransfer('Thông tin tệp không khớp với yêu cầu đã nhận.');
          return;
        }
        this.inFileStates.set(idx, {
          meta: msg,
          parts: [],
          chunks: [],
          nextIndex: 0,
          pendingBytes: 0,
          receivedBytes: 0
        });
        this.onStatusChange('receiving', { file: msg });
        break;
      }

      case PROTOCOL_TYPES.FILE_COMPLETE:
        await this.finalizeReceivedFile(msg);
        break;

      case PROTOCOL_TYPES.TRANSFER_CANCEL:
        this.stopTransfer();
        this.onCancelled('Quá trình truyền bị hủy bởi thiết bị kia.');
        break;

      case PROTOCOL_TYPES.TRANSFER_ERROR:
        this.stopTransfer();
        this.onError(msg.reason || 'Lỗi truyền dữ liệu từ phía đối phương.');
        break;

      case PROTOCOL_TYPES.TRANSFER_ACK:
        if (this.isSending && this.sendController && msg.success) {
          this.sendController?.abort();
          this.sendController = null;
          this.isSending = false;
          this.onStatusChange('completed');
          this.onTransferComplete({ success: true, isSender: true });
        }
        break;
    }
  }

  handleBinaryChunk(bufferOrView) {
    if (!this.isReceiving) return;
    const packet = parseBinaryChunkPacket(bufferOrView);
    const fileState = packet && this.inFileStates.get(packet.fileIndex);
    // FyLink uses an ordered, reliable DataChannel.
    if (!fileState || packet.chunkIndex !== fileState.nextIndex ||
        fileState.receivedBytes + packet.payloadLength > fileState.meta.size) {
      this.failTransfer('Dữ liệu tệp không hợp lệ. Hãy gửi lại.');
      return;
    }

    fileState.nextIndex++;
    fileState.chunks.push(packet.chunkData);
    fileState.pendingBytes += packet.payloadLength;
    if (fileState.pendingBytes >= 4 * 1024 * 1024) {
      fileState.parts.push(new Blob(fileState.chunks));
      fileState.chunks = [];
      fileState.pendingBytes = 0;
    }
    fileState.receivedBytes += packet.payloadLength;
    this.inTransferredBytes += packet.payloadLength;
    this.inBytesSinceLastSpeed += packet.payloadLength;

    const now = Date.now();
    const delta = (now - this.inLastSpeedUpdate) / 1000;
    if (delta >= 0.5) {
      this.inCurrentSpeed = Math.round(this.inBytesSinceLastSpeed / delta);
      this.inLastSpeedUpdate = now;
      this.inBytesSinceLastSpeed = 0;
    }

    if (fileState.receivedBytes !== fileState.meta.size &&
        now - this.inLastProgress < PROGRESS_INTERVAL_MS) return;
    this.inLastProgress = now;
    const currentFileMeta = fileState.meta;
    const currentFileProgress = currentFileMeta && currentFileMeta.size > 0
      ? (fileState.receivedBytes / currentFileMeta.size) * 100
      : 100;

    const totalProgress = this.inTotalBytes > 0
      ? Math.min(100, (this.inTransferredBytes / this.inTotalBytes) * 100)
      : 100;

    const eta = this.inCurrentSpeed > 0 ? Math.round((this.inTotalBytes - this.inTransferredBytes) / this.inCurrentSpeed) : 0;

    this.onProgress({
      mode: 'receiving',
      fileIndex: packet.fileIndex,
      totalFiles: this.inOffer?.itemCount || 1,
      fileName: currentFileMeta?.name || 'file',
      currentFileProgress,
      totalProgress,
      transferredBytes: this.inTransferredBytes,
      totalBytes: this.inTotalBytes,
      speed: this.inCurrentSpeed,
      eta
    });
  }

  async finalizeReceivedFile(msg) {
    const idx = msg.fileIndex ?? 0;
    const fileState = this.inFileStates.get(idx);
    if (!this.isReceiving) return;

    const fileMeta = fileState?.meta;
    if (!fileMeta || fileState.receivedBytes !== fileMeta.size ||
        (fileMeta.size > 0 && fileState.nextIndex !== fileMeta.totalChunks) ||
        (msg.isLastFile && (this.inTransferredBytes !== this.inTotalBytes ||
          this.inFiles.length + 1 !== this.inOffer.itemCount))) {
      this.failTransfer('Tệp nhận được chưa đầy đủ. Hãy gửi lại.');
      return;
    }
    const blob = new Blob([...fileState.parts, ...fileState.chunks], {
      type: fileMeta.mimeType || 'application/octet-stream'
    });

    let checksumValid = false;
    if (fileMeta.checksum && blob.size > 0) {
      const calculatedHash = await calculateSha256(await blob.arrayBuffer());
      if (!this.isReceiving || this.inFileStates.get(idx) !== fileState) return;
      if (calculatedHash && calculatedHash !== fileMeta.checksum) {
        this.failTransfer('Nội dung tệp không khớp. Hãy gửi lại.');
        return;
      }
      checksumValid = !!calculatedHash;
    }

    this.inFiles.push({
      name: fileMeta.name,
      size: blob.size,
      mimeType: fileMeta.mimeType || 'application/octet-stream',
      blob,
      url: URL.createObjectURL(blob),
      checksumValid
    });

    this.inFileStates.delete(idx);

    if (msg.isLastFile) {
      this.isReceiving = false;
      this.sendMessage(PROTOCOL_TYPES.TRANSFER_ACK, { success: true });
      this.onStatusChange('completed');
      this.onTransferComplete({
        type: this.inOffer?.contentType || 'files',
        files: this.inFiles,
        deviceName: this.inOffer?.deviceName
      });
    }
  }

  /**
   * Bắt đầu gửi nội dung tới đối phương
   */
  sendOffer(contentData, localFiles = []) {
    if (this.isSending) return;
    this.outContentData = contentData;
    this.outLocalFiles = localFiles && localFiles.length > 0 ? localFiles : (contentData.files || []);
    this.outTotalBytes = contentData.totalSize || 0;
    this.outTransferredBytes = 0;
    this.isSending = true;
    this.onStatusChange('offered');

    // Không chuyển object DOM File qua mạng để tránh lỗi serialization
    const networkOffer = { ...contentData };
    delete networkOffer.files;
    this.sendMessage(PROTOCOL_TYPES.CONTENT_OFFER, networkOffer);
  }

  acceptOffer() {
    this.isReceiving = true;
    this.inFiles = [];
    this.inFileStates.clear();
    this.inLastSpeedUpdate = Date.now();
    this.inCurrentSpeed = 0;
    this.inLastProgress = 0;
    this.inBytesSinceLastSpeed = 0;
    this.sendMessage(PROTOCOL_TYPES.CONTENT_ACCEPT);
    this.onStatusChange('receiving');
  }

  rejectOffer() {
    this.isReceiving = false;
    this.sendMessage(PROTOCOL_TYPES.CONTENT_REJECT);
    this.onStatusChange('idle');
  }

  stopTransfer() {
    this.sendController?.abort();
    this.sendController = null;
    this.isSending = false;
    this.isReceiving = false;
    this.inFileStates.clear();
  }

  failTransfer(reason) {
    this.stopTransfer();
    this.onError(reason);
    try {
      if (this.conn.open) this.sendMessage(PROTOCOL_TYPES.TRANSFER_ERROR, { reason });
    } catch {
      // The channel may already have closed.
    }
  }

  cancelTransfer() {
    this.stopTransfer();
    this.sendMessage(PROTOCOL_TYPES.TRANSFER_CANCEL);
    this.onCancelled('Bạn đã hủy chuyển dữ liệu.');
  }

  async executeSendProcess(signal = new AbortController().signal) {
    if (!this.outContentData) return;
    this.outCurrentSpeed = 0;
    this.outLastProgress = 0;
    this.outLastSpeedUpdate = Date.now();
    this.outBytesSinceLastSpeed = 0;

    const { contentType } = this.outContentData;

    if (contentType === 'text') {
      this.sendMessage(PROTOCOL_TYPES.TEXT_DATA, {
        text: this.outContentData.text,
        deviceName: this.myDeviceName
      });
      return;
    }

    if (contentType === 'link') {
      this.sendMessage(PROTOCOL_TYPES.LINK_DATA, {
        url: this.outContentData.url,
        title: this.outContentData.title,
        domain: this.outContentData.domain,
        deviceName: this.myDeviceName
      });
      return;
    }

    // Gửi binary file/ảnh/video từ danh sách local
    const files = this.outLocalFiles || [];
    for (let fIdx = 0; fIdx < files.length; fIdx++) {
      if (signal.aborted) break;
      const fileItem = files[fIdx];
      await this.sendFileItem(fileItem, fIdx, fIdx === files.length - 1, signal);
    }
  }

  async sendFileItem(fileItem, fileIndex, isLastFile, signal) {
    const file = fileItem.file || fileItem;
    const fileSize = file.size;
    const maxMessage = this.conn.peerConnection?.sctp?.maxMessageSize;
    const chunkSize = maxMessage > 0 ? Math.min(CHUNK_SIZE, maxMessage - HEADER_SIZE) : CHUNK_SIZE;
    if (chunkSize <= 0) throw new Error('DataChannel message limit too small');
    const totalChunks = Math.ceil(fileSize / chunkSize);
    const batchSize = Math.floor(READ_SIZE / chunkSize) * chunkSize;

    let checksum = null;
    let cached = null;
    if (fileSize <= 100 * 1024 * 1024 && fileSize > 0 && window.crypto?.subtle) {
      cached = await file.arrayBuffer();
      if (signal.aborted) return;
      checksum = await calculateSha256(cached);
    }
    if (signal.aborted) return;

    this.sendMessage(PROTOCOL_TYPES.FILE_META, {
      fileIndex,
      name: fileItem.name || file.name,
      size: fileSize,
      mimeType: fileItem.type || file.type,
      totalChunks,
      checksum,
      isLastFile
    });

    let offset = 0;
    let chunkIndex = 0;

    const dc = this.conn.dataChannel;
    while (offset < fileSize && !signal.aborted) {
      // Read many packets at once, reusing the checksum buffer for smaller files.
      const end = Math.min(offset + batchSize, fileSize);
      const batch = cached || await file.slice(offset, end).arrayBuffer();
      const base = cached ? 0 : offset;
      if (batch.byteLength < end - base) throw new Error('Incomplete file read');

      while (offset < end) {
        if (signal.aborted) return;
        const chunkLen = Math.min(chunkSize, end - offset);
        if (dc && dc.bufferedAmount + HEADER_SIZE + chunkLen > MAX_BUFFERED_AMOUNT) {
          await this.waitForBufferDrain(dc, signal);
          if (signal.aborted) return;
        }
        if (!this.conn.open || (dc && dc.readyState !== 'open')) throw new Error('Channel closed');
        const chunk = new Uint8Array(batch, offset - base, chunkLen);
        this.conn.send(createBinaryChunkPacket(fileIndex, chunkIndex, chunk));

        offset += chunkLen;
        chunkIndex++;
        this.outTransferredBytes += chunkLen;
        this.outBytesSinceLastSpeed += chunkLen;

        const now = Date.now();
        const delta = (now - this.outLastSpeedUpdate) / 1000;
        if (delta >= 0.5) {
          this.outCurrentSpeed = Math.round(this.outBytesSinceLastSpeed / delta);
          this.outLastSpeedUpdate = now;
          this.outBytesSinceLastSpeed = 0;
        }

        if (offset !== fileSize && now - this.outLastProgress < PROGRESS_INTERVAL_MS) continue;
        this.outLastProgress = now;
        const currentFileProgress = fileSize > 0 ? (offset / fileSize) * 100 : 100;
        const totalProgress = this.outTotalBytes > 0
          ? Math.min(100, (this.outTransferredBytes / this.outTotalBytes) * 100)
          : 100;

        const eta = this.outCurrentSpeed > 0 ? Math.round((this.outTotalBytes - this.outTransferredBytes) / this.outCurrentSpeed) : 0;

        this.onProgress({
          mode: 'sending',
          fileIndex,
          totalFiles: this.outLocalFiles.length || 1,
          fileName: fileItem.name || file.name,
          currentFileProgress,
          totalProgress,
          transferredBytes: this.outTransferredBytes,
          totalBytes: this.outTotalBytes,
          speed: this.outCurrentSpeed,
          eta
        });
      }
    }

    if (!signal.aborted) {
      this.sendMessage(PROTOCOL_TYPES.FILE_COMPLETE, { fileIndex, isLastFile });
    }
  }

  waitForBufferDrain(dc, signal) {
    return new Promise((resolve, reject) => {
      dc.bufferedAmountLowThreshold = MAX_BUFFERED_AMOUNT / 2;
      const deadline = Date.now() + 30_000;
      const finish = () => {
        clearInterval(poll);
        dc.removeEventListener('bufferedamountlow', check);
        dc.removeEventListener('close', check);
        signal.removeEventListener('abort', check);
      };
      const check = () => {
        if (signal.aborted || dc.bufferedAmount <= dc.bufferedAmountLowThreshold) {
          finish();
          resolve();
        } else if (dc.readyState !== 'open' || Date.now() >= deadline) {
          finish();
          reject(new Error('Channel closed or stalled'));
        }
      };
      // A missed event must not leave the sender stalled or bypass backpressure.
      const poll = setInterval(check, 50);
      dc.addEventListener('bufferedamountlow', check);
      dc.addEventListener('close', check);
      signal.addEventListener('abort', check);
      check();
    });
  }
}
