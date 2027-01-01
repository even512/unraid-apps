// WebSocket-Rahmen (RFC 6455) lesen und schreiben, nur was der Vermittler braucht.
import crypto from 'node:crypto';

export const OP = Object.freeze({ CONT: 0, TEXT: 1, BINARY: 2, CLOSE: 8, PING: 9, PONG: 10 });
const MAX_CONTROL = 125;

export class ProtocolError extends Error {}

/** Zerlegt einen Bytestrom in Rahmen. `masked`: Rahmen vom Browser sind immer maskiert, die vom Server nie. */
export class FrameParser {
  #chunks = [];
  #have = 0;
  #need = 2;

  constructor({ masked, maxPayload }) {
    this.masked = masked;
    this.maxPayload = maxPayload;
  }

  push(chunk) {
    const frames = [];
    this.#chunks.push(chunk);
    this.#have += chunk.length;
    while (this.#have >= this.#need) {
      const buf = this.#chunks.length === 1 ? this.#chunks[0] : Buffer.concat(this.#chunks, this.#have);
      this.#chunks = [buf];
      const frame = this.#take(buf);
      if (frame) frames.push(frame);
    }
    return frames;
  }

  /** Einen Rahmen entnehmen oder `#need` auf die noetige Laenge setzen. */
  #take(buf) {
    const opcode = buf[0] & 0x0f;
    const fin = (buf[0] & 0x80) !== 0;
    let length = buf[1] & 0x7f;
    if (buf[0] & 0x70) throw new ProtocolError('Erweiterung nicht vereinbart');
    if (!Object.values(OP).includes(opcode)) throw new ProtocolError('unbekannter Rahmen');
    if (((buf[1] & 0x80) !== 0) !== this.masked) throw new ProtocolError('falsche Maskierung');
    if (opcode >= 8 && (!fin || length > MAX_CONTROL)) throw new ProtocolError('falscher Steuerrahmen');

    let offset = 2;
    if (length === 126) offset = 4;
    else if (length === 127) offset = 10;
    if (buf.length < offset) {
      this.#need = offset;
      return null;
    }
    if (length === 126) length = buf.readUInt16BE(2);
    else if (length === 127) length = Number(buf.readBigUInt64BE(2));
    if (length > this.maxPayload) throw new ProtocolError('Rahmen zu gross');

    const start = offset + (this.masked ? 4 : 0);
    const end = start + length;
    if (buf.length < end) {
      this.#need = end;
      return null;
    }
    let payload = buf.subarray(start, end);
    if (this.masked) {
      const key = buf.subarray(offset, start);
      payload = Buffer.from(payload);
      for (let i = 0; i < payload.length; i += 1) payload[i] ^= key[i & 3];
    }
    const rest = buf.subarray(end);
    this.#chunks = rest.length > 0 ? [rest] : [];
    this.#have = rest.length;
    this.#need = 2;
    return { fin, opcode, payload, raw: buf.subarray(0, end) };
  }
}

export function encodeFrame(opcode, payload = Buffer.alloc(0), { mask = false } = {}) {
  const data = Buffer.from(payload);
  let header;
  if (data.length < 126) header = Buffer.from([0x80 | opcode, data.length]);
  else if (data.length < 65536) {
    header = Buffer.from([0x80 | opcode, 126, 0, 0]);
    header.writeUInt16BE(data.length, 2);
  } else {
    header = Buffer.alloc(10);
    header[0] = 0x80 | opcode;
    header[1] = 127;
    header.writeBigUInt64BE(BigInt(data.length), 2);
  }
  if (!mask) return Buffer.concat([header, data]);
  header[1] |= 0x80;
  const key = crypto.randomBytes(4);
  for (let i = 0; i < data.length; i += 1) data[i] ^= key[i & 3];
  return Buffer.concat([header, key, data]);
}

export const acceptKey = (key) => crypto.createHash('sha1').update(`${key}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`).digest('base64');
