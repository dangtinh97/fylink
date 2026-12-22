import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter, getEventListeners } from 'node:events';
import { setImmediate as tick } from 'node:timers/promises';
import {
  TransferCoordinator, MAX_BUFFERED_AMOUNT, PROTOCOL_TYPES as types,
  createBinaryChunkPacket, parseBinaryChunkPacket
} from '../js/protocol.js';
import { getConnectionSummary } from '../js/webrtc.js';

globalThis.window = globalThis;

function connection(limit = 65536) {
  const conn = new EventEmitter();
  conn.open = true;
  conn.peerConnection = { sctp: { maxMessageSize: limit } };
  conn.dataChannel = Object.assign(new EventTarget(), { readyState: 'open', bufferedAmount: 0 });
  conn.sent = [];
  conn.send = data => {
    conn.sent.push(typeof data === 'string' ? JSON.parse(data) : data);
    conn.remote?.emit('data', data);
  };
  return conn;
}

function offer(sender, files, contentType = 'files') {
  sender.sendOffer({
    contentType, totalSize: files.reduce((n, f) => n + f.size, 0), itemCount: files.length
  }, files);
}

test('two peers: consent, negotiated packet limit, batching, checksum, empty file and ACK', { timeout: 4000 }, async () => {
  const a = connection(16384);
  const b = connection();
  a.remote = b;
  b.remote = a;
  const done = Promise.withResolvers();
  let received;
  const progress = [];
  const sender = new TransferCoordinator(a, {
    onError: done.reject,
    onTransferComplete: done.resolve,
    onProgress: m => progress.push(m)
  });
  const receiver = new TransferCoordinator(b, {
    onError: done.reject,
    onTransferComplete: result => { received = result.files; }
  });
  const bytes = Buffer.alloc(5 * 1024 * 1024 + 77);
  for (let i = 0; i < bytes.length; i++) bytes[i] = i % 251;
  offer(sender, [new File([bytes], 'sample'), new File([], 'empty')]);
  await tick();
  assert.deepEqual(a.sent.map(m => m.type), [types.CONTENT_OFFER]);
  receiver.acceptOffer();
  assert.equal((await done.promise).isSender, true);
  const packets = a.sent.filter(m => m instanceof ArrayBuffer);
  assert.ok(packets.every(p => p.byteLength <= 16384));
  assert.equal(packets.length, Math.ceil(bytes.length / (16384 - 16)));
  assert.ok(progress.length < packets.length);
  assert.equal(progress.at(-1).totalProgress, 100);
  assert.equal(received[0].checksumValid, true);
  assert.equal(received[1].size, 0);
  assert.deepEqual(Buffer.from(await received[0].blob.arrayBuffer()), bytes);
  received.forEach(f => URL.revokeObjectURL(f.url));
});

test('large video reads are bounded and preserve offsets across batches', async () => {
  const a = connection();
  const sender = new TransferCoordinator(a);
  let reads = 0;
  const video = {
    size: 101 * 1024 * 1024 + 13,
    name: 'video.mp4',
    slice(start, end) {
      assert.ok(end - start <= 1024 * 1024);
      reads++;
      const bytes = new Uint8Array(end - start);
      bytes[0] = start % 251;
      bytes[bytes.length - 1] = (end - 1) % 251;
      return new Blob([bytes]);
    }
  };
  let position = 0;
  let packets = 0;
  a.send = data => {
    if (typeof data === 'string') return;
    assert.ok(data.byteLength <= 65536);
    const packet = parseBinaryChunkPacket(data);
    assert.equal(packet.chunkIndex, packets++);
    if (packets % 16 === 1) assert.equal(packet.chunkData[0], position % 251);
    position += packet.payloadLength;
    if (packets % 16 === 0 || position === video.size) {
      assert.equal(packet.chunkData.at(-1), (position - 1) % 251);
    }
  };
  offer(sender, [video], 'video');
  await sender.executeSendProcess();
  assert.equal(position, video.size);
  assert.ok(reads < packets / 15);
  assert.equal(sender.isSending, true, 'wait for receiver confirmation');
});

for (const action of ['drain', 'cancel', 'disconnect']) {
  test('full channel: ' + action, async () => {
    const conn = connection();
    const dc = conn.dataChannel;
    dc.bufferedAmount = MAX_BUFFERED_AMOUNT;
    const errors = [];
    const sender = new TransferCoordinator(conn, { onError: e => errors.push(e) });
    const file = { name: 'sample', size: 101 * 1024 * 1024, slice: () => ({
      arrayBuffer: async () => new ArrayBuffer(1024 * 1024)
    }) };
    offer(sender, [file]);
    conn.emit('data', { type: types.CONTENT_ACCEPT });
    await tick();
    assert.equal(getEventListeners(dc, 'bufferedamountlow').length, 1);
    dc.dispatchEvent(new Event('bufferedamountlow'));
    await tick();
    assert.equal(sender.outTransferredBytes, 0);
    if (action === 'drain') {
      dc.bufferedAmount = 0;
      dc.dispatchEvent(new Event('bufferedamountlow'));
      conn.send = data => {
        if (data instanceof ArrayBuffer) dc.bufferedAmount += data.byteLength;
      };
      await tick();
      assert.equal(dc.bufferedAmount, MAX_BUFFERED_AMOUNT);
      sender.cancelTransfer();
    } else if (action === 'cancel') {
      conn.emit('data', { type: types.TRANSFER_CANCEL });
    } else {
      conn.open = false;
      conn.emit('close');
    }
    await tick();
    assert.equal(sender.isSending, false);
    if (action !== 'drain') assert.equal(sender.outTransferredBytes, 0);
    assert.equal(errors.length, action === 'disconnect' ? 1 : 0);
    assert.equal(getEventListeners(dc, 'bufferedamountlow').length, 0);
    assert.ok(!conn.sent.some(m => m.type === types.FILE_COMPLETE));
  });
}

for (const issue of ['truncated', 'order', 'missing', 'checksum', 'content type']) {
  test('no success ACK for invalid ' + issue, async () => {
    const conn = connection();
    const receiver = new TransferCoordinator(conn);
    await receiver.handleMessage({
      type: types.CONTENT_OFFER, contentType: issue === 'content type' ? 'text' : 'files',
      itemCount: 1, totalSize: 3
    });
    receiver.acceptOffer();
    await receiver.handleMessage({
      type: types.FILE_META, size: 3, totalChunks: 1, checksum: issue === 'checksum' ? 'bad' : null
    });
    const packet = createBinaryChunkPacket(0, issue === 'order' ? 1 : 0, new Uint8Array([5, 6, 7]));
    if (issue !== 'missing') receiver.handleBinaryChunk(issue === 'truncated' ? packet.slice(0, -1) : packet);
    await receiver.handleMessage({ type: types.FILE_COMPLETE, isLastFile: true });
    assert.deepEqual(conn.sent.map(m => m.type), [types.CONTENT_ACCEPT, types.TRANSFER_ERROR]);
  });
}

test('diagnostics use selected route only and omit addresses', async () => {
  const stats = new Map([
    ['transport', { type: 'transport', selectedCandidatePairId: 'chosen' }],
    ['unused', { type: 'candidate-pair', state: 'succeeded', nominated: true }],
    ['chosen', { localCandidateId: 'a', remoteCandidateId: 'b', currentRoundTripTime: 0.012 }],
    ['a', { candidateType: 'host', protocol: 'udp', address: '192.168.0.4' }],
    ['b', { candidateType: 'host' }]
  ]);
  const pc = { getStats: async () => stats };
  assert.equal(await getConnectionSummary(pc), 'Kết nối trực tiếp · UDP · Độ trễ khứ hồi 12 ms');
  stats.get('b').candidateType = 'relay';
  assert.match(await getConnectionSummary(pc), /chuyển tiếp/);
  stats.delete('transport');
  assert.equal(await getConnectionSummary(pc), '');
});
