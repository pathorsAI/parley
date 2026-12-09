// Newline-delimited JSON-RPC 2.0 peer over a pair of streams (stdio in production).
// stdout carries protocol messages only; log to stderr.

export interface RpcMessage {
  jsonrpc: "2.0";
  id?: number | string | null;
  method?: string;
  params?: unknown;
  result?: unknown;
  error?: { code: number; message: string; data?: unknown };
}

export const RpcErrors = {
  ParseError: -32700,
  InvalidRequest: -32600,
  MethodNotFound: -32601,
  InvalidParams: -32602,
  InternalError: -32603,
} as const;

export class RpcError extends Error {
  readonly code: number;
  readonly data?: unknown;
  constructor(code: number, message: string, data?: unknown) {
    super(message);
    this.code = code;
    this.data = data;
  }
}

export interface LineInput {
  on(event: "data", cb: (chunk: Buffer | string) => void): unknown;
  on(event: "end", cb: () => void): unknown;
}
export interface LineOutput {
  write(s: string): unknown;
}

const DEFAULT_TIMEOUT_MS = 30_000;
const MAX_LINE_CHARS = 8 * 1024 * 1024;

/** Returns the result (or a promise of it). */
type RequestHandler = (params: unknown) => unknown;
type NotificationHandler = (method: string, params: unknown) => void | Promise<void>;

export class RpcPeer {
  private readonly out: LineOutput;
  private buffer = "";
  private nextId = 1;
  private readonly pending = new Map<number | string, { resolve: (v: unknown) => void; reject: (e: Error) => void }>();
  private readonly handlers = new Map<string, RequestHandler>();
  private notificationHandler: NotificationHandler = () => {};
  private readonly closeHandlers: (() => void)[] = [];

  constructor(input: LineInput, output: LineOutput) {
    this.out = output;
    input.on("data", (chunk) => this.receive(typeof chunk === "string" ? chunk : chunk.toString("utf8")));
    input.on("end", () => {
      for (const p of this.pending.values()) p.reject(new Error("connection closed"));
      this.pending.clear();
      for (const h of this.closeHandlers) h();
    });
  }

  onRequest(method: string, handler: RequestHandler): void {
    this.handlers.set(method, handler);
  }

  onNotification(handler: NotificationHandler): void {
    this.notificationHandler = handler;
  }

  onClose(handler: () => void): void {
    this.closeHandlers.push(handler);
  }

  notify(method: string, params?: unknown): void {
    this.send({ jsonrpc: "2.0", method, ...(params === undefined ? {} : { params }) });
  }

  request<T = unknown>(method: string, params?: unknown, opts: { timeoutMs?: number } = {}): Promise<T> {
    const id = this.nextId++;
    const timeoutMs = opts.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        if (this.pending.delete(id)) reject(new RpcError(RpcErrors.InternalError, `${method} timed out after ${timeoutMs} ms`));
      }, timeoutMs);
      timer.unref?.();
      this.pending.set(id, {
        resolve: (v) => {
          clearTimeout(timer);
          (resolve as (v: unknown) => void)(v);
        },
        reject: (e) => {
          clearTimeout(timer);
          reject(e);
        },
      });
      this.send({ jsonrpc: "2.0", id, method, ...(params === undefined ? {} : { params }) });
    });
  }

  /** Feed raw input (exposed for tests). */
  receive(chunk: string): void {
    this.buffer += chunk;
    if (this.buffer.length > MAX_LINE_CHARS && !this.buffer.includes("\n")) {
      // A single line this long is not a message we can handle; drop it.
      process.stderr.write("[recall-meet] dropped an oversized input line\n");
      this.buffer = "";
      return;
    }
    let nl: number;
    while ((nl = this.buffer.indexOf("\n")) >= 0) {
      const line = this.buffer.slice(0, nl).trim();
      this.buffer = this.buffer.slice(nl + 1);
      if (line) void this.handleLine(line);
    }
  }

  private send(msg: RpcMessage): void {
    this.out.write(`${JSON.stringify(msg)}\n`);
  }

  private async handleLine(line: string): Promise<void> {
    let msg: RpcMessage;
    try {
      msg = JSON.parse(line) as RpcMessage;
    } catch {
      this.send({ jsonrpc: "2.0", id: null, error: { code: RpcErrors.ParseError, message: "Parse error" } });
      return;
    }
    if (!msg || typeof msg !== "object" || msg.jsonrpc !== "2.0") {
      this.send({ jsonrpc: "2.0", id: msg?.id ?? null, error: { code: RpcErrors.InvalidRequest, message: "Invalid Request" } });
      return;
    }

    if (msg.method === undefined && msg.id !== undefined && msg.id !== null) {
      this.handleResponse(msg);
    } else if (typeof msg.method !== "string") {
      this.send({ jsonrpc: "2.0", id: msg.id ?? null, error: { code: RpcErrors.InvalidRequest, message: "Invalid Request" } });
    } else if (msg.id === undefined) {
      await this.handleNotification(msg.method, msg.params);
    } else {
      await this.handleRequest(msg.id, msg.method, msg.params);
    }
  }

  /** A response to one of our requests. */
  private handleResponse(msg: RpcMessage): void {
    const id = msg.id as number | string;
    const p = this.pending.get(id);
    if (!p) return;
    this.pending.delete(id);
    if (msg.error) p.reject(new RpcError(msg.error.code, msg.error.message, msg.error.data));
    else p.resolve(msg.result);
  }

  /** Notification: no reply, errors only logged. */
  private async handleNotification(method: string, params: unknown): Promise<void> {
    try {
      await this.notificationHandler(method, params);
    } catch (e) {
      process.stderr.write(`[recall-meet] notification ${method} failed: ${(e as Error).message}\n`);
    }
  }

  private async handleRequest(id: number | string | null, method: string, params: unknown): Promise<void> {
    const handler = this.handlers.get(method);
    if (!handler) {
      this.send({ jsonrpc: "2.0", id, error: { code: RpcErrors.MethodNotFound, message: `Method not found: ${method}` } });
      return;
    }
    try {
      const result = await handler(params);
      this.send({ jsonrpc: "2.0", id, result: result ?? null });
    } catch (e) {
      const err = e instanceof RpcError ? e : new RpcError(RpcErrors.InternalError, (e as Error).message);
      this.send({
        jsonrpc: "2.0",
        id,
        error: { code: err.code, message: err.message, ...(err.data === undefined ? {} : { data: err.data }) },
      });
    }
  }
}
