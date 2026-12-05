import { Duplex } from "node:stream";
import { setTimeout as delay } from "node:timers/promises";

const OPEN = 1, DATA = 2, END = 3, RESET = 4;
const headerSize = 5, frameSize = 64 * 1024, highWater = 4 * 1024 * 1024;
export const relayMaxPayload = headerSize + frameSize;

// The subset of ws used by both endpoints.
type RelaySocket = {
  readonly readyState: number;
  readonly bufferedAmount: number;
  send(data: Buffer, cb: (error?: Error) => void): void;
  terminate(): void;
  once(event: "close" | "error", cb: () => void): unknown;
  on(event: "message", cb: (data: Buffer | Buffer[] | ArrayBuffer, binary: boolean) => void): unknown;
};

type Wire = (type: number, id: number, payload?: Buffer) => void;

class RelayStream extends Duplex {
  private timer?: NodeJS.Timeout;
  private timeoutMs = 0;

  private readonly id: number;
  private readonly ws: RelaySocket;
  private readonly send: Wire;
  private readonly remove: (id: number) => boolean;

  constructor(id: number, ws: RelaySocket, send: Wire, remove: (id: number) => boolean) {
    super({ allowHalfOpen: true });
    this.id = id;
    this.ws = ws;
    this.send = send;
    this.remove = remove;
    this.on("error", () => {});
  }

  override _read() {}

  override _write(chunk: Buffer, _encoding: BufferEncoding, done: (error?: Error | null) => void) {
    this.touch();
    void (async () => {
      for (let offset = 0; offset < chunk.length; offset += frameSize) {
        while (!this.destroyed && this.ws.readyState === 1 && this.ws.bufferedAmount > highWater) await delay(10);
        if (this.destroyed || this.ws.readyState !== 1) throw new Error("Relay disconnected");
        this.send(DATA, this.id, chunk.subarray(offset, offset + frameSize));
      }
    })().then(() => done(), done);
  }

  override _final(done: (error?: Error | null) => void) {
    try { this.send(END, this.id); done(); }
    catch (error) { done(error as Error); }
  }

  override _destroy(error: Error | null, done: (error?: Error | null) => void) {
    clearTimeout(this.timer);
    if (this.remove(this.id) && this.ws.readyState === 1 && (error || !this.readableEnded || !this.writableFinished)) {
      this.send(RESET, this.id);
    }
    done(error);
  }

  receive(payload: Buffer | null) {
    this.touch();
    this.push(payload);
  }

  // Node's HTTP client uses these socket methods on the stream supplied by createConnection.
  setTimeout(ms: number, callback?: () => void) {
    this.timeoutMs = ms;
    if (callback) this.once("timeout", callback);
    this.touch();
    return this;
  }

  private touch() {
    clearTimeout(this.timer);
    if (this.timeoutMs) this.timer = setTimeout(() => this.emit("timeout"), this.timeoutMs).unref();
  }

  setNoDelay() { return this; }
  setKeepAlive() { return this; }
  destroySoon() { this.end(() => this.destroy()); }
}

function relay(ws: RelaySocket, connect?: () => Duplex) {
  const streams = new Map<number, RelayStream>();
  const callbacks = new Set<() => void>();
  let next = 0, closed = false;
  const send: Wire = (type, id, payload) => {
    if (ws.readyState !== 1) throw new Error("Relay disconnected");
    const frame = Buffer.allocUnsafe(headerSize + (payload?.length ?? 0));
    frame[0] = type;
    frame.writeUInt32BE(id, 1);
    payload?.copy(frame, headerSize);
    ws.send(frame, error => { if (error) close(); });
  };
  function make(id: number) {
    const stream = new RelayStream(id, ws, send, id => streams.delete(id));
    streams.set(id, stream);
    return stream;
  }
  function disconnect() {
    if (closed) return;
    closed = true;
    const active = [...streams.values()];
    streams.clear();
    for (const stream of active) stream.destroy(new Error("Relay disconnected"));
    for (const callback of callbacks) callback();
    callbacks.clear();
  }
  function close() {
    disconnect();
    ws.terminate();
  }
  ws.once("close", disconnect);
  ws.once("error", close);
  ws.on("message", (data, binary) => {
    if (closed) return;
    if (!binary) return close();
    const frame = Buffer.isBuffer(data) ? data : Array.isArray(data) ? Buffer.concat(data) : Buffer.from(data);
    if (frame.length < headerSize || frame.length > relayMaxPayload) return close();
    const type = frame[0], id = frame.readUInt32BE(1);
    if (!id || (type !== DATA && frame.length !== headerSize)) return close();
    const stream = streams.get(id);
    if (type === OPEN) {
      if (!connect || stream) return close();
      let socket: Duplex;
      try { socket = connect(); }
      catch { send(RESET, id); return; }
      const opened = make(id);
      socket.on("error", error => opened.destroy(error));
      socket.once("close", () => {
        if (!socket.readableEnded || !socket.writableFinished) opened.destroy();
      });
      opened.once("close", () => {
        if (!opened.readableEnded || !opened.writableFinished) socket.destroy();
      });
      socket.pipe(opened).pipe(socket);
    } else if (type === RESET) {
      streams.delete(id);
      stream?.destroy(new Error("Relay stream reset"));
    } else if (type === DATA || type === END) {
      // A stream may have been reset while frames in the other direction were in flight.
      if (stream) stream.receive(type === DATA ? frame.subarray(headerSize) : null);
    } else close();
  });
  return {
    open(): Duplex {
      if (closed || ws.readyState !== 1) throw new Error("Relay disconnected");
      do { next = next === 0xffffffff ? 1 : next + 1; } while (streams.has(next));
      send(OPEN, next);
      return make(next);
    },
    close,
    onClose(callback: () => void) { if (closed) callback(); else callbacks.add(callback); },
  };
}

export function relayServer(ws: RelaySocket) { return relay(ws); }
export function relayClient(ws: RelaySocket, connect: () => Duplex) { relay(ws, connect); }
