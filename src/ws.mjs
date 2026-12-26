// WebSocket mínimo (RFC 6455) sem dependências: texto, ping/pong, close.
// Frames fragmentados e binários são rejeitados; tamanho máximo aplicado.
import { createHash } from 'node:crypto';
const GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';
export const MAX_MESSAGE = 16384;

export function acceptKey(key) {
  return createHash('sha1').update(key + GUID).digest('base64');
}

export function encodeFrame(text) {
  const payload = Buffer.from(text);
  let header;
  if (payload.length < 126) { header = Buffer.from([0x81, payload.length]); }
  else if (payload.length < 65536) { header = Buffer.alloc(4); header[0] = 0x81; header[1] = 126; header.writeUInt16BE(payload.length, 2); }
  else { header = Buffer.alloc(10); header[0] = 0x81; header[1] = 127; header.writeBigUInt64BE(BigInt(payload.length), 2); }
  return Buffer.concat([header, payload]);
}

export class WSConnection {
  constructor(socket, onMessage, onClose) {
    this.socket = socket; this.onMessage = onMessage; this.onClose = onClose;
    this.buffer = Buffer.alloc(0); this.closed = false; this.msgCount = 0; this.windowStart = Date.now();
    socket.on('data', chunk => this.feed(chunk));
    socket.on('close', () => this.emitClose());
    socket.on('error', () => this.emitClose());
  }
  emitClose() { if (!this.closed) { this.closed = true; this.onClose?.(); } }
  send(obj) { if (!this.closed) this.socket.write(encodeFrame(JSON.stringify(obj))); }
  close() { try { this.socket.write(Buffer.from([0x88, 0])); this.socket.end(); } catch {} this.emitClose(); }
  feed(chunk) {
    this.buffer = Buffer.concat([this.buffer, chunk]);
    while (true) {
      if (this.buffer.length < 2) return;
      const b0 = this.buffer[0], b1 = this.buffer[1];
      const fin = (b0 & 0x80) !== 0, opcode = b0 & 0x0f, masked = (b1 & 0x80) !== 0;
      let len = b1 & 0x7f, offset = 2;
      if (len === 126) { if (this.buffer.length < 4) return; len = this.buffer.readUInt16BE(2); offset = 4; }
      else if (len === 127) { if (this.buffer.length < 10) return; len = Number(this.buffer.readBigUInt64BE(2)); offset = 10; }
      if (len > MAX_MESSAGE) return this.close();
      const maskLen = masked ? 4 : 0;
      if (this.buffer.length < offset + maskLen + len) return;
      let payload = this.buffer.subarray(offset + maskLen, offset + maskLen + len);
      if (masked) {
        const mask = this.buffer.subarray(offset, offset + 4);
        payload = Buffer.from(payload.map((byte, i) => byte ^ mask[i % 4]));
      }
      this.buffer = this.buffer.subarray(offset + maskLen + len);
      if (!fin || opcode === 2) return this.close();
      if (opcode === 8) return this.close();
      if (opcode === 9) { this.socket.write(Buffer.from([0x8a, payload.length, ...payload])); continue; }
      if (opcode !== 1) continue;
      // Rate limit: 60 mensagens/s por conexão.
      const now = Date.now();
      if (now - this.windowStart > 1000) { this.windowStart = now; this.msgCount = 0; }
      if (++this.msgCount > 60) return this.close();
      try { this.onMessage(JSON.parse(payload.toString('utf8'))); } catch { /* malformada: ignora */ }
    }
  }
}
