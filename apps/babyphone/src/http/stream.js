// Livebild: Vermittler zwischen Browser und go2rtc auf fest verdrahtetem Ziel. Vom Browser kommt genau eine
// Nachricht durch (type mse), zurueck gehen die Videostuecke unveraendert.
import crypto from 'node:crypto';
import http from 'node:http';
import { FrameParser, OP, acceptKey, encodeFrame } from '../ws-frames.js';
import { VideoDetector } from '../mp4.js';

const MAX_VIEWERS = 12;
const MAX_CLIENT_MESSAGE = 4 * 1024;
const MAX_SERVER_MESSAGE = 16 * 1024 * 1024;
const MAX_BACKLOG = 4 * 1024 * 1024; // harte Grenze fuer den Speicher; vorher greift fast immer maxAge
const UPSTREAM_PATH = '/api/ws?src=baby';
const CLOSE = { normal: 1000, goingAway: 1001, protocol: 1002, policy: 1008, tooSlow: 1013 };

// maxAge: Der Ping steht in derselben Schlange wie die Bilder. Kommt seine Antwort so spaet,
// sind die Bilder hier oder im Netzwerkpuffer so alt geworden. Was im Geraet selbst liegen bleibt (Abspielpuffer), sieht
// der Ping nicht, das misst die Oberflaeche.
const DEFAULT_TIMINGS = { firstMessage: 15_000, connect: 5_000, ping: 1_000, maxAge: 5_000 };

/** Gueltige Anfangsnachricht neu aufbauen, sonst null. */
export function parseClientMessage(payload) {
  let message;
  try {
    message = JSON.parse(payload.toString('utf8'));
  } catch {
    return null;
  }
  const { type, value } = message ?? {};
  if (type !== 'mse' || typeof value !== 'string' || value.length > 1024 || !/^[\w.,:;=" /+-]*$/.test(value)) return null;
  return JSON.stringify({ type, value });
}

/** Nachricht von go2rtc fuer den Browser. Fehlertexte nennen interne Adressen und bleiben hier. */
function parseServerMessage(payload) {
  let message;
  try {
    message = JSON.parse(payload.toString('utf8'));
  } catch {
    return null;
  }
  if (message?.type === 'mse' && typeof message.value === 'string') return { type: 'mse', value: message.value };
  if (message?.type === 'error') return { type: 'error', value: 'stream_unavailable' };
  return null;
}

class Viewer {
  #upstream = null;
  #request = null;
  #closed = false;
  #started = false;
  #timers = [];
  #pings = []; // unbeantwortete: { id, at }
  #pingId = 0;
  #detector = new VideoDetector();

  constructor({ socket, head, sessionId, camera, port, timings, onClose }) {
    this.socket = socket;
    this.sessionId = sessionId;
    this.camera = camera;
    this.port = port;
    this.onClose = onClose;
    const parser = new FrameParser({ masked: true, maxPayload: MAX_CLIENT_MESSAGE });
    const receive = (chunk) => {
      try {
        for (const frame of parser.push(chunk)) this.#fromClient(frame);
      } catch {
        this.close(CLOSE.protocol);
      }
    };
    socket.setNoDelay(true);
    socket.on('data', receive);
    socket.on('error', () => this.close(null));
    socket.on('close', () => this.close(null));
    this.#timers.push(
      setTimeout(() => { if (!this.#started) this.close(CLOSE.policy); }, timings.firstMessage),
      setInterval(() => {
        if (this.#pings.length > 0 && Date.now() - this.#pings[0].at > timings.maxAge) {
          this.close(CLOSE.tooSlow);
          return;
        }
        this.#pingId += 1;
        this.#pings.push({ id: String(this.#pingId), at: Date.now() });
        this.#send(encodeFrame(OP.PING, String(this.#pingId)));
      }, timings.ping),
    );
    this.connectTimeout = timings.connect;
    if (head.length > 0) receive(head);
  }

  get closed() {
    return this.#closed;
  }

  #fromClient({ fin, opcode, payload }) {
    if (this.#closed) return;
    if (opcode === OP.PONG) {
      // Der Browser darf mehrere Pings mit der Antwort auf den letzten erledigen
      const answered = this.#pings.findIndex((p) => p.id === payload.toString('latin1'));
      this.#pings.splice(0, answered + 1);
      return;
    }
    if (opcode === OP.PING) this.#send(encodeFrame(OP.PONG, payload));
    else if (opcode === OP.CLOSE) this.close(CLOSE.normal);
    else {
      const message = fin && opcode === OP.TEXT && !this.#started ? parseClientMessage(payload) : null;
      if (!message) {
        this.close(CLOSE.policy);
        return;
      }
      this.#started = true;
      this.camera.addViewer(this);
      this.#connect(message);
    }
  }

  #connect(message) {
    const key = crypto.randomBytes(16).toString('base64');
    const lost = () => this.close(CLOSE.goingAway, true);
    this.#request = http.request({
      host: '127.0.0.1',
      port: this.port,
      path: UPSTREAM_PATH,
      timeout: this.connectTimeout,
      headers: { Connection: 'Upgrade', Upgrade: 'websocket', 'Sec-WebSocket-Version': '13', 'Sec-WebSocket-Key': key },
    });
    this.#request.on('error', lost);
    this.#request.on('timeout', () => { if (!this.#upstream) lost(); });
    this.#request.on('response', (res) => {
      res.destroy();
      lost();
    });
    this.#request.on('upgrade', (res, upstream, head) => {
      upstream.on('error', lost);
      upstream.on('close', lost);
      if (this.#closed || res.headers['sec-websocket-accept'] !== acceptKey(key)) {
        upstream.destroy();
        lost();
        return;
      }
      upstream.setTimeout(0);
      this.#upstream = upstream;
      const parser = new FrameParser({ masked: false, maxPayload: MAX_SERVER_MESSAGE });
      const receive = (chunk) => {
        try {
          for (const frame of parser.push(chunk)) this.#fromServer(frame);
        } catch {
          lost();
        }
      };
      upstream.on('data', receive);
      upstream.write(encodeFrame(OP.TEXT, message, { mask: true }));
      if (head.length > 0) receive(head);
    });
    this.#request.end();
  }

  #fromServer({ opcode, payload, raw }) {
    if (this.#closed) return;
    if (opcode === OP.BINARY || opcode === OP.CONT) {
      if (opcode === OP.BINARY && this.#detector.isVideo(payload)) this.camera.media();
      this.#send(raw);
    } else if (opcode === OP.PING) this.#upstream.write(encodeFrame(OP.PONG, payload, { mask: true }));
    else if (opcode === OP.CLOSE) this.close(CLOSE.goingAway, true);
    else if (opcode === OP.TEXT) {
      const message = parseServerMessage(payload);
      if (message) this.#send(encodeFrame(OP.TEXT, JSON.stringify(message)));
      if (message?.type === 'error') this.close(CLOSE.goingAway, true);
    }
  }

  #send(frame) {
    if (this.#closed) return;
    this.socket.write(frame);
    if (this.socket.writableLength > MAX_BACKLOG) this.close(CLOSE.tooSlow);
  }

  /** `code` null: Die Leitung ist schon tot. `lost`: Der Videoserver ist schuld, nicht der Zuschauer. */
  close(code, lost = false) {
    if (this.#closed) return;
    this.#closed = true;
    this.#timers.forEach((t) => clearTimeout(t));
    this.#request?.destroy();
    this.#upstream?.destroy();
    if (code === null || code === CLOSE.tooSlow) this.socket.destroy();
    else {
      const reason = Buffer.alloc(2);
      reason.writeUInt16BE(code);
      this.socket.end(encodeFrame(OP.CLOSE, reason));
      setTimeout(() => this.socket.destroy(), 2_000).unref();
    }
    this.camera.removeViewer(this, lost);
    this.onClose(this);
  }
}

export class StreamProxy {
  #viewers = new Set();

  constructor({ camera, port, timings = {} }) {
    this.onChange = () => {}; // Zahl der Zuschauer hat sich geaendert
    this.camera = camera;
    this.port = port;
    this.timings = { ...DEFAULT_TIMINGS, ...timings };
  }

  get usage() {
    return { count: this.#viewers.size, max: MAX_VIEWERS };
  }

  get full() {
    return this.#viewers.size >= MAX_VIEWERS;
  }

  /** Handschlag abschliessen. Anmeldung und Herkunft hat der Aufrufer schon geprueft. */
  accept(req, socket, head, sessionId) {
    socket.write([
      'HTTP/1.1 101 Switching Protocols', 'Upgrade: websocket', 'Connection: Upgrade',
      `Sec-WebSocket-Accept: ${acceptKey(req.headers['sec-websocket-key'])}`, '', '',
    ].join('\r\n'));
    const viewer = new Viewer({
      socket, head, sessionId, camera: this.camera, port: this.port, timings: this.timings,
      onClose: (v) => { if (this.#viewers.delete(v)) this.onChange(); },
    });
    if (viewer.closed) return;
    this.#viewers.add(viewer);
    this.onChange();
  }

  closeSession(sessionId) {
    for (const viewer of this.#viewers) if (viewer.sessionId === sessionId) viewer.close(CLOSE.policy);
  }

  closeAll() {
    for (const viewer of this.#viewers) viewer.close(CLOSE.goingAway);
  }
}
