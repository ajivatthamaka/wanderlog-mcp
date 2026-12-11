/**
 * A small stand-in for the `ws` package, built on the Workers WebSocket API.
 *
 * `src/transport/sharedb.ts` talks to Wanderlog through `new WebSocket(url, { headers })`
 * from `ws`, which does not run on Workers. wrangler.jsonc aliases `ws` to this file,
 * so the shared code stays unchanged. Only the parts sharedb.ts uses are here:
 * the constructor with headers, readyState, send, close, terminate and the
 * "open", "message", "close", "error" and "unexpected-response" events.
 *
 * Workers open an outbound socket with fetch() and an `Upgrade: websocket` header,
 * which (unlike the browser WebSocket) lets us send the Cookie and Origin headers.
 */
import { EventEmitter } from "node:events";

type Options = { headers?: Record<string, string> };

export default class WebSocket extends EventEmitter {
  static readonly CONNECTING = 0;
  static readonly OPEN = 1;
  static readonly CLOSING = 2;
  static readonly CLOSED = 3;

  readyState: number = WebSocket.CONNECTING;
  private socket?: globalThis.WebSocket;
  private aborted = false;

  constructor(url: string, options: Options = {}) {
    super();
    // Defer so callers can attach listeners first, as they do with `ws`.
    queueMicrotask(() => void this.open(url, options));
  }

  private async open(url: string, options: Options): Promise<void> {
    let res: Response;
    try {
      res = await fetch(url.replace(/^ws(s?):/, "http$1:"), {
        headers: { ...options.headers, Upgrade: "websocket" },
      });
    } catch (err) {
      this.fail(err as Error);
      return;
    }
    if (this.aborted) {
      res.webSocket?.close(1000);
      return;
    }
    const socket = res.webSocket;
    if (res.status !== 101 || !socket) {
      this.readyState = WebSocket.CLOSED;
      const fake = { statusCode: res.status, headers: Object.fromEntries(res.headers) };
      if (!this.emit("unexpected-response", {}, fake)) {
        this.fail(new Error(`Unexpected server response: ${res.status}`));
      }
      return;
    }
    socket.accept();
    this.socket = socket;
    this.readyState = WebSocket.OPEN;
    socket.addEventListener("message", (ev) => {
      const data = ev.data;
      this.emit(
        "message",
        typeof data === "string" ? data : new TextDecoder().decode(data as ArrayBuffer),
        false,
      );
    });
    socket.addEventListener("close", (ev) => {
      this.readyState = WebSocket.CLOSED;
      this.emit("close", ev.code, ev.reason);
    });
    socket.addEventListener("error", () => {
      this.emit("error", new Error("WebSocket error"));
    });
    this.emit("open");
  }

  private fail(err: Error): void {
    this.readyState = WebSocket.CLOSED;
    this.emit("error", err);
    this.emit("close", 1006, "");
  }

  send(data: string): void {
    if (!this.socket || this.readyState !== WebSocket.OPEN) {
      throw new Error("WebSocket is not open");
    }
    this.socket.send(data);
  }

  close(code = 1000, reason?: string): void {
    if (!this.socket) {
      this.aborted = true;
      this.readyState = WebSocket.CLOSED;
      return;
    }
    if (this.readyState === WebSocket.CLOSED) return;
    this.readyState = WebSocket.CLOSING;
    try {
      this.socket.close(code, reason);
    } catch {
      // already closed
    }
  }

  terminate(): void {
    const wasOpen = this.readyState === WebSocket.OPEN;
    this.close(1000);
    this.readyState = WebSocket.CLOSED;
    if (!wasOpen) return;
    // `ws` emits "close" synchronously-ish on terminate; the Workers socket will too.
  }
}

export { WebSocket };
