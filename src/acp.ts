/**
 * Minimal Agent Client Protocol (ACP) client: JSON-RPC 2.0, one message per
 * line, over a child's stdio. Only what the agy hands need:
 *  - client → agent requests (initialize, session/new, session/load,
 *    session/prompt, session/set_model) and notifications (session/cancel);
 *  - agent → client notifications (session/update);
 *  - agent → client requests (session/request_permission), which MUST be
 *    answered or the agent's turn hangs. Unknown agent requests get a
 *    JSON-RPC "method not found" error, never silence.
 */
import type { Readable, Writable } from 'node:stream';

export interface AcpChild {
  stdin: Writable | null;
  stdout: Readable | null;
  stderr?: Readable | null;
  pid?: number;
  kill(signal?: NodeJS.Signals | number): boolean;
  once(event: 'exit', listener: (code: number | null, signal: NodeJS.Signals | null) => void): unknown;
  once(event: 'error', listener: (err: Error) => void): unknown;
  on(event: 'error', listener: (err: Error) => void): unknown;
}

export class AcpError extends Error {
  constructor(
    readonly method: string, readonly code: number, readonly reason: string, readonly data?: unknown,
    /** The structured status/retry fields agy put on the error object itself
     *  besides code/message/data (see ERROR_FIELDS), as sent. */
    readonly fields: Record<string, unknown> = {},
  ) {
    super(`${method} failed (${code}): ${reason}`);
  }
}

/** Structured fields carried from a JSON-RPC error object besides
 *  code/message/data: an HTTP-like status and a retry/reset delay. */
export const ERROR_FIELDS = ['status', 'httpStatus', 'retryDelay', 'retryAfter', 'resetIn', 'resetsIn'] as const;
const errorFields = (e: Record<string, unknown>) =>
  Object.fromEntries(ERROR_FIELDS.filter((k) => e[k] !== undefined && e[k] !== null).map((k) => [k, e[k]]));

/** The connection is gone: the child exited, or it was closed for broken I/O. */
export class AcpClosedError extends Error {}

/** The agent answered with something that is not a valid JSON-RPC 2.0 reply. */
export class AcpProtocolError extends Error {}

export interface AcpHandlers {
  onNotification(method: string, params: unknown): void;
  /** Must resolve to the JSON-RPC result; a throw becomes an error response. */
  onRequest(method: string, params: unknown): Promise<unknown>;
  /** Free-form diagnostics (stderr lines, unparsable output). */
  onLog?(line: string): void;
}

export interface AcpLimits {
  /** Longest stdout line (characters) accepted from the agent. */
  maxLineChars?: number;
  /** Outbound bytes allowed to wait for the child to read its stdin. */
  maxOutboundBytes?: number;
  /** After closing a broken connection: SIGTERM, then SIGKILL after this. */
  killGraceMs?: number;
}

export const ACP_DEFAULT_LIMITS: Required<AcpLimits> = { maxLineChars: 16 * 1024 * 1024, maxOutboundBytes: 4 * 1024 * 1024, killGraceMs: 5000 };

const INVALID_REQUEST = -32600;
const METHOD_NOT_FOUND = -32601;

type Pending = { method: string; resolve: (v: unknown) => void; reject: (e: Error) => void; timer?: NodeJS.Timeout };
const isObject = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
const validId = (id: unknown): id is number | string => typeof id === 'string' || (typeof id === 'number' && Number.isFinite(id));

/**
 * One child, one connection. Anything the child does on its stdio — invalid
 * JSON-RPC, endless lines, an unread stdin, a broken pipe — is contained here:
 * it fails this connection's outstanding requests and closes the connection
 * (the child is terminated, so its exit drives recovery), never the process.
 */
export class AcpConnection {
  private nextId = 1;
  private pending = new Map<number, Pending>();
  private buffer = '';
  private exitInfo?: { code: number | null; signal: NodeJS.Signals | null };
  private closedReason?: string;
  private killTimer?: NodeJS.Timeout;
  private outQueue: string[] = [];
  private queuedBytes = 0;
  private blocked = false;
  private readonly limits: Required<AcpLimits>;
  /** Resolves once the child has exited (never rejects). */
  readonly exited: Promise<{ code: number | null; signal: NodeJS.Signals | null }>;

  constructor(readonly child: AcpChild, private readonly handlers: AcpHandlers, limits: AcpLimits = {}) {
    this.limits = { ...ACP_DEFAULT_LIMITS, ...limits };
    this.exited = new Promise((resolve) => {
      const done = (code: number | null, signal: NodeJS.Signals | null) => {
        if (this.exitInfo) return;
        this.exitInfo = { code, signal };
        if (this.killTimer) clearTimeout(this.killTimer);
        this.outQueue = [];
        this.queuedBytes = 0;
        this.failAll(new AcpClosedError(`agy acp exited (code ${code ?? '-'}, signal ${signal ?? '-'})`));
        resolve(this.exitInfo);
      };
      child.once('exit', done);
      child.on('error', (err) => {
        this.log(`process error: ${err.message}`);
        // No pid: the process never started, so no 'exit' will follow. With a
        // pid (e.g. a failed kill) the process may still run: wait for 'exit'.
        if (child.pid === undefined) done(null, null);
      });
    });
    child.stdout?.setEncoding('utf8');
    child.stdout?.on('data', (chunk: string) => {
      // Per-child exception boundary: nothing on this child's stdout can
      // throw into the daemon's event loop.
      try {
        this.feed(chunk);
      } catch (err) {
        this.close(`internal error while handling agy output: ${(err as Error).message}`);
      }
    });
    child.stdout?.on('error', (err) => this.close(`stdout error: ${err.message}`));
    // stdout closing ahead of the exit is normal; staying open-ended is not.
    child.stdout?.on('end', () => {
      const t = setTimeout(() => this.close('agy acp closed its stdout'), this.limits.killGraceMs);
      t.unref?.();
    });
    child.stderr?.setEncoding('utf8');
    child.stderr?.on('data', (chunk: string) => {
      for (const line of chunk.split('\n')) if (line.trim()) this.log(`stderr: ${line.slice(0, 500)}`);
    });
    child.stderr?.on('error', (err) => this.log(`stderr error: ${err.message}`));
    child.stdin?.on('error', (err) => this.close(`stdin error: ${err.message}`));
  }

  /** Usable: the child has not exited and the connection was not closed. */
  get alive(): boolean {
    return !this.exitInfo && !this.closedReason;
  }

  /** Why the connection was closed while the child was still running, if it was. */
  get closed(): string | undefined {
    return this.closedReason;
  }

  request<T = unknown>(method: string, params: unknown, timeoutMs?: number): Promise<T> {
    if (!this.alive) return Promise.reject(new AcpClosedError(`agy acp is not running (${method})${this.closedReason ? `: ${this.closedReason}` : ''}`));
    const id = this.nextId++;
    return new Promise<T>((resolve, reject) => {
      const entry: Pending = { method, resolve: resolve as (v: unknown) => void, reject };
      if (timeoutMs) {
        entry.timer = setTimeout(() => {
          this.pending.delete(id);
          reject(new Error(`${method} timed out after ${Math.round(timeoutMs / 1000)}s`));
        }, timeoutMs);
      }
      this.pending.set(id, entry);
      this.write({ jsonrpc: '2.0', id, method, params });
    });
  }

  notify(method: string, params: unknown): void {
    if (this.alive) this.write({ jsonrpc: '2.0', method, params });
  }

  /**
   * Broken I/O or protocol: fail everything outstanding and terminate the
   * child (SIGTERM, SIGKILL after the grace). Its exit is what the owner sees.
   */
  close(reason: string): void {
    if (this.exitInfo || this.closedReason) return;
    this.closedReason = reason;
    this.log(`closing connection: ${reason}`);
    this.outQueue = [];
    this.queuedBytes = 0;
    this.buffer = '';
    this.failAll(new AcpClosedError(`agy acp connection closed: ${reason}`));
    try { this.child.stdin?.destroy(); } catch { /* already gone */ }
    try { this.child.kill('SIGTERM'); } catch { /* already gone */ }
    this.killTimer = setTimeout(() => { try { this.child.kill('SIGKILL'); } catch { /* gone */ } }, this.limits.killGraceMs);
    this.killTimer.unref?.();
  }

  private log(line: string): void {
    try { this.handlers.onLog?.(line); } catch { /* diagnostics only */ }
  }

  private write(msg: object): void {
    if (!this.alive) return;
    const stdin = this.child.stdin;
    if (!stdin || stdin.destroyed || stdin.writableEnded || !stdin.writable) {
      this.close('agy acp stdin is not writable');
      return;
    }
    let data: string;
    try {
      data = JSON.stringify(msg) + '\n';
    } catch (err) {
      this.close(`could not encode a message: ${(err as Error).message}`);
      return;
    }
    const bytes = Buffer.byteLength(data);
    if (stdin.writableLength + this.queuedBytes + bytes > this.limits.maxOutboundBytes) {
      this.close(`outbound buffer limit (${this.limits.maxOutboundBytes} bytes) exceeded: agy acp is not reading its stdin`);
      return;
    }
    if (this.blocked) {
      this.outQueue.push(data);
      this.queuedBytes += bytes;
      return;
    }
    this.send(data);
  }

  /** Honors backpressure: once stdin says "wait", later writes queue until 'drain'. */
  private send(data: string): void {
    const stdin = this.child.stdin!;
    try {
      const ok = stdin.write(data, (err) => { if (err) this.close(`stdin write failed: ${err.message}`); });
      if (!ok && this.alive) {
        this.blocked = true;
        stdin.once('drain', () => this.drain());
      }
    } catch (err) {
      this.close(`stdin write failed: ${(err as Error).message}`);
    }
  }

  private drain(): void {
    this.blocked = false;
    while (this.alive && !this.blocked && this.outQueue.length) {
      const data = this.outQueue.shift()!;
      this.queuedBytes -= Buffer.byteLength(data);
      this.send(data);
    }
  }

  private failAll(err: Error): void {
    for (const [id, p] of this.pending) {
      if (p.timer) clearTimeout(p.timer);
      this.pending.delete(id);
      p.reject(err);
    }
  }

  private feed(chunk: string): void {
    if (!this.alive) return;
    const max = this.limits.maxLineChars;
    this.buffer += chunk;
    // Only a chunk with a newline can complete a line; others just grow the frame.
    if (chunk.includes('\n')) {
      let nl: number;
      while (this.alive && (nl = this.buffer.indexOf('\n')) >= 0) {
        if (nl > max) break;
        const line = this.buffer.slice(0, nl).trim();
        this.buffer = this.buffer.slice(nl + 1);
        if (line) this.dispatch(line);
      }
    }
    if (this.alive && this.buffer.length > max && !(this.buffer.indexOf('\n') >= 0 && this.buffer.indexOf('\n') <= max)) {
      this.close(`agy acp sent a line longer than ${max} characters`);
    }
  }

  private dispatch(line: string): void {
    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch {
      this.log(`unparsable output: ${line.slice(0, 200)}`);
      return;
    }
    if (!isObject(parsed)) {
      this.log(`ignored non-object message: ${line.slice(0, 200)}`);
      return;
    }
    const msg = parsed;
    const hasId = msg.id !== undefined && msg.id !== null;
    if (msg.method !== undefined) {
      if (msg.jsonrpc !== '2.0' || typeof msg.method !== 'string' || (hasId && !validId(msg.id))) {
        this.log(`ignored invalid request/notification: ${line.slice(0, 200)}`);
        if (hasId && validId(msg.id)) this.write({ jsonrpc: '2.0', id: msg.id, error: { code: INVALID_REQUEST, message: 'invalid JSON-RPC 2.0 request' } });
        return;
      }
      const method = msg.method;
      if (hasId) {
        const id = msg.id as number | string;
        Promise.resolve().then(() => this.handlers.onRequest(method, msg.params)).then(
          (result) => this.write({ jsonrpc: '2.0', id, result: result ?? null }),
          (err: Error & { code?: number }) => this.write({ jsonrpc: '2.0', id, error: { code: typeof err?.code === 'number' ? err.code : -32603, message: String(err?.message ?? err) } }),
        );
        return;
      }
      try {
        this.handlers.onNotification(method, msg.params);
      } catch (err) {
        this.log(`notification handler failed: ${(err as Error).message}`);
      }
      return;
    }
    // A response: only ever to one of our numeric ids.
    const p = typeof msg.id === 'number' ? this.pending.get(msg.id) : undefined;
    if (!p) return;
    this.pending.delete(msg.id as number);
    if (p.timer) clearTimeout(p.timer);
    const hasResult = 'result' in msg;
    const hasError = 'error' in msg;
    if (msg.jsonrpc !== '2.0') {
      p.reject(new AcpProtocolError(`${p.method}: invalid reply from agy (jsonrpc is not "2.0")`));
    } else if (hasResult === hasError) {
      p.reject(new AcpProtocolError(`${p.method}: invalid reply from agy (${hasResult ? 'both result and error' : 'neither result nor error'})`));
    } else if (hasError) {
      const e = msg.error;
      if (isObject(e) && typeof e.code === 'number' && typeof e.message === 'string') p.reject(new AcpError(p.method, e.code, e.message, e.data, errorFields(e)));
      else p.reject(new AcpProtocolError(`${p.method}: invalid reply from agy (malformed error object)`));
    } else {
      p.resolve(msg.result);
    }
  }
}

/** For agent requests the client does not implement. */
export function methodNotFound(method: string): Error {
  return Object.assign(new Error(`client does not implement ${method}`), { code: METHOD_NOT_FOUND });
}
