const crypto = require('crypto');

const WS_MAGIC_GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';

// [OPT] 32-bit word XOR (about 4x faster than the byte loop on big base64 frames)
function unmaskInPlace(buf, key) {
  const len = buf.length;
  let i = 0;
  if (len >= 64 && (buf.byteOffset & 3) === 0) {
    const words = len >>> 2;
    const k = key[0] | (key[1] << 8) | (key[2] << 16) | (key[3] << 24);
    const view = new Int32Array(buf.buffer, buf.byteOffset, words);
    for (let w = 0; w < words; w++) view[w] ^= k;
    i = words << 2;
  }
  for (; i < len; i++) buf[i] ^= key[i & 3];
}

class DeviceWsRpcHub {
  constructor() {
    this.clients = new Map(); // deviceId -> { socket, deviceId, ownerEmail, pending, alive, pingTimer, buffer }
    this.onStatusChange = null;
  }

  isConnected(deviceId) {
    const c = this.clients.get(deviceId);
    return Boolean(c && c.socket && !c.socket.destroyed && c.socket.writable);
  }

  getConnectedDeviceIds() {
    const ids = [];
    for (const [id, c] of this.clients.entries()) {
      if (c && c.socket && !c.socket.destroyed && c.socket.writable) ids.push(id);
    }
    return ids;
  }

  disconnect(deviceId, code = 1000, reason = 'Disconnected') {
    const c = this.clients.get(deviceId);
    if (!c) return;
    this.cleanupClient(deviceId, c);
    try {
      const msg = Buffer.from(String(reason || ''), 'utf8');
      const payload = Buffer.alloc(2 + msg.length);
      payload.writeUInt16BE(code, 0);
      msg.copy(payload, 2);
      c.socket.write(this.encodeFrame(0x8, payload));
      c.socket.end();
    } catch (e) {}
  }

  handleUpgrade(req, socket, { deviceId, ownerEmail }) {
    const wsKey = req.headers['sec-websocket-key'];
    if (!wsKey) {
      socket.write('HTTP/1.1 400 Bad Request\r\n\r\n');
      socket.destroy();
      return;
    }

    const accept = crypto
      .createHash('sha1')
      .update(wsKey.trim() + WS_MAGIC_GUID)
      .digest('base64');

    const headers = [
      'HTTP/1.1 101 Switching Protocols',
      'Upgrade: websocket',
      'Connection: Upgrade',
      `Sec-WebSocket-Accept: ${accept}`,
      '\r\n'
    ].join('\r\n');

    socket.write(headers);
    socket.setNoDelay(true);
    socket.setKeepAlive(true, 10000);

    // Replace existing socket for the same device cleanly
    const prev = this.clients.get(deviceId);
    if (prev) {
      this.cleanupClient(deviceId, prev);
      try { prev.socket.destroy(); } catch (e) {}
    }

    const client = {
      socket,
      deviceId,
      ownerEmail,
      alive: true,
      buffer: Buffer.alloc(0),
      pendingChunks: [],
      pendingLen: 0,
      need: 0,
      fragments: [],
      fragmentOpcode: null,
      pending: new Map(),
      pingTimer: null
    };

    this.clients.set(deviceId, client);
    if (this.onStatusChange) this.onStatusChange(deviceId, true);

    client.pingTimer = setInterval(() => {
      if (!client.alive) {
        this.cleanupClient(deviceId, client);
        try { socket.destroy(); } catch (e) {}
        return;
      }
      client.alive = false;
      try {
        socket.write(this.encodeFrame(0x9, Buffer.from('hb')));
      } catch (e) {
        this.cleanupClient(deviceId, client);
      }
    }, 15000);

    socket.on('data', (chunk) => {
      client.alive = true;
      // [OPT] don't re-concat the whole buffer for every TCP segment: wait until the current frame is complete
      client.pendingChunks.push(chunk);
      client.pendingLen += chunk.length;
      if (client.need && client.buffer.length + client.pendingLen < client.need) return;
      client.buffer = client.buffer.length === 0 && client.pendingChunks.length === 1
        ? client.pendingChunks[0]
        : Buffer.concat([client.buffer, ...client.pendingChunks]);
      client.pendingChunks = [];
      client.pendingLen = 0;
      client.need = 0;
      this.drainFrames(client);
    });

    socket.on('end', () => {
      this.cleanupClient(deviceId, client);
      try { socket.destroy(); } catch (e) {}
    });
    socket.on('close', () => this.cleanupClient(deviceId, client));
    socket.on('error', () => {
      this.cleanupClient(deviceId, client);
      try { socket.destroy(); } catch (e) {}
    });
  }

  cleanupClient(deviceId, client) {
    if (this.clients.get(deviceId) !== client) return;
    this.clients.delete(deviceId);
    if (client.pingTimer) {
      clearInterval(client.pingTimer);
      client.pingTimer = null;
    }
    for (const [, p] of client.pending.entries()) {
      clearTimeout(p.timer);
      p.reject(new Error('Device WebSocket disconnected'));
    }
    client.pending.clear();
    if (this.onStatusChange) this.onStatusChange(deviceId, false);
  }

  encodeFrame(opcode, payloadBuf) {
    const data = Buffer.isBuffer(payloadBuf) ? payloadBuf : Buffer.from(String(payloadBuf || ''), 'utf8');
    const len = data.length;
    let header;
    if (len < 126) {
      header = Buffer.alloc(2);
      header[0] = 0x80 | (opcode & 0x0f);
      header[1] = len;
    } else if (len <= 0xffff) {
      header = Buffer.alloc(4);
      header[0] = 0x80 | (opcode & 0x0f);
      header[1] = 126;
      header.writeUInt16BE(len, 2);
    } else {
      header = Buffer.alloc(10);
      header[0] = 0x80 | (opcode & 0x0f);
      header[1] = 127;
      header.writeBigUInt64BE(BigInt(len), 2);
    }
    return Buffer.concat([header, data]);
  }

  drainFrames(client) {
    while (client.buffer.length >= 2) {
      const b0 = client.buffer[0];
      const b1 = client.buffer[1];
      const fin = Boolean(b0 & 0x80);
      const opcode = b0 & 0x0f;
      const masked = Boolean(b1 & 0x80);
      let payloadLen = b1 & 0x7f;
      let offset = 2;

      if (payloadLen === 126) {
        if (client.buffer.length < offset + 2) return;
        payloadLen = client.buffer.readUInt16BE(offset);
        offset += 2;
      } else if (payloadLen === 127) {
        if (client.buffer.length < offset + 8) return;
        const bigLen = client.buffer.readBigUInt64BE(offset);
        if (bigLen > BigInt(64 * 1024 * 1024)) {
          this.cleanupClient(client.deviceId, client);
          try { client.socket.destroy(); } catch (e) {}
          return;
        }
        payloadLen = Number(bigLen);
        offset += 8;
      }

      const maskLen = masked ? 4 : 0;
      if (client.buffer.length < offset + maskLen + payloadLen) { client.need = offset + maskLen + payloadLen; return; }

      let maskKey = null;
      if (masked) {
        maskKey = client.buffer.subarray(offset, offset + 4);
        offset += 4;
      }

      const rawPayload = Buffer.from(client.buffer.subarray(offset, offset + payloadLen));
      client.buffer = client.buffer.subarray(offset + payloadLen);

      if (masked && maskKey) {
        unmaskInPlace(rawPayload, maskKey);
      }

      if (opcode === 0x8) {
        // Close frame
        this.cleanupClient(client.deviceId, client);
        try { client.socket.end(); } catch (e) {}
        return;
      } else if (opcode === 0x9) {
        // Ping -> Pong
        try { client.socket.write(this.encodeFrame(0xA, rawPayload)); } catch (e) {}
        continue;
      } else if (opcode === 0xA) {
        // Pong
        client.alive = true;
        continue;
      } else if (opcode === 0x0) {
        client.fragments.push(rawPayload);
        if (fin) {
          const full = Buffer.concat(client.fragments);
          const origOp = client.fragmentOpcode;
          client.fragments = [];
          client.fragmentOpcode = null;
          if (origOp === 0x1) this.handleTextMessage(client, full.toString('utf8'));
        }
      } else if (opcode === 0x1 || opcode === 0x2) {
        if (!fin) {
          client.fragments = [rawPayload];
          client.fragmentOpcode = opcode;
        } else if (opcode === 0x1) {
          this.handleTextMessage(client, rawPayload.toString('utf8'));
        }
      }
    }
  }

  handleTextMessage(client, text) {
    let msg;
    try {
      msg = JSON.parse(text);
    } catch (e) {
      return;
    }
    if (msg.op === 'res' && msg.id) {
      const pending = client.pending.get(msg.id);
      if (!pending) return;
      client.pending.delete(msg.id);
      clearTimeout(pending.timer);
      if (msg.ok) pending.resolve(msg.data || {});
      else pending.reject(new Error(msg.error || 'Device RPC error'));
    } else if (msg.op === 'hello' || msg.op === 'stats') {
      if (this.onStatsUpdate) this.onStatsUpdate(client.deviceId, msg.data || {});
    }
  }

  call(deviceId, method, params = {}, timeoutMs = 25000) {
    return new Promise((resolve, reject) => {
      const client = this.clients.get(deviceId);
      if (!client || !client.socket || client.socket.destroyed || !client.socket.writable) {
        return reject(new Error('DEVICE_OFFLINE: Device is not connected over WebSocket RPC'));
      }
      const id = 'rpc_' + Date.now() + '_' + crypto.randomBytes(4).toString('hex');
      const timer = setTimeout(() => {
        client.pending.delete(id);
        reject(new Error(`Device RPC "${method}" timed out`));
      }, timeoutMs);

      client.pending.set(id, { resolve, reject, timer });
      try {
        const frame = this.encodeFrame(0x1, JSON.stringify({ op: 'req', id, method, params }));
        client.socket.write(frame);
      } catch (err) {
        clearTimeout(timer);
        client.pending.delete(id);
        reject(err);
      }
    });
  }
}

module.exports = new DeviceWsRpcHub();
