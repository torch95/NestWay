// Minimal Node.js 22 builtin declarations for apps/web/api without external @types/node.

interface BufferInstance extends Uint8Array {
  length: number;
  toString(encoding?: 'utf8' | 'utf-8' | 'base64' | 'base64url' | 'hex'): string;
  fill(value: number, offset?: number, end?: number): this;
  subarray(begin?: number, end?: number): BufferInstance;
  equals(other: Uint8Array): boolean;
  readUInt8(offset: number): number;
  readUInt32BE(offset: number): number;
}

interface BufferConstructor {
  from(input: string, encoding?: 'utf8' | 'utf-8' | 'base64' | 'base64url' | 'hex'): BufferInstance;
  from(input: Uint8Array | number[]): BufferInstance;
  concat(list: readonly Uint8Array[], totalLength?: number): BufferInstance;
  alloc(size: number, fill?: number): BufferInstance;
  byteLength(input: string, encoding?: 'utf8' | 'utf-8' | 'base64' | 'base64url'): number;
  isBuffer(obj: unknown): obj is BufferInstance;
}

declare const Buffer: BufferConstructor;

declare const process: {
  env: Record<string, string | undefined>;
  argv: string[];
  exit(code?: number): never;
  on(event: 'SIGINT' | 'SIGTERM', listener: () => void): void;
  stdout: { write(chunk: string): boolean };
  stderr: { write(chunk: string): boolean };
};

declare const console: {
  log(...args: unknown[]): void;
  warn(...args: unknown[]): void;
  error(...args: unknown[]): void;
};

declare class TextEncoder {
  encode(input?: string): Uint8Array;
}

declare class TextDecoder {
  constructor(label?: string);
  decode(input?: Uint8Array, options?: { stream?: boolean }): string;
}

declare class URL {
  constructor(input: string, base?: string);
  href: string;
  origin: string;
  pathname: string;
  search: string;
  searchParams: {
    get(name: string): string | null;
    has(name: string): boolean;
    toString(): string;
  };
  toString(): string;
}

declare class URLSearchParams {
  constructor(init?: Record<string, string> | string);
  toString(): string;
}

declare class Headers {
  constructor(init?: Record<string, string>);
  get(name: string): string | null;
  set(name: string, value: string): void;
  has(name: string): boolean;
}

interface AbortSignal {
  readonly aborted: boolean;
  readonly reason?: unknown;
  addEventListener(type: 'abort', listener: () => void, options?: { once?: boolean }): void;
  removeEventListener(type: 'abort', listener: () => void): void;
}

declare class AbortController {
  readonly signal: AbortSignal;
  abort(reason?: unknown): void;
}

interface FetchResponse {
  readonly ok: boolean;
  readonly status: number;
  readonly statusText: string;
  readonly headers: Headers;
  text(): Promise<string>;
  json(): Promise<unknown>;
}

interface FetchInit {
  method?: string;
  headers?: Record<string, string>;
  body?: string | Uint8Array;
  signal?: AbortSignal;
}

declare function fetch(input: string, init?: FetchInit): Promise<FetchResponse>;

declare function setTimeout(callback: () => void, ms?: number): unknown;
declare function clearTimeout(handle: unknown): void;

declare module 'node:crypto' {
  export interface Hmac {
    update(data: string | Uint8Array): Hmac;
    digest(): BufferInstance;
    digest(encoding: 'base64' | 'base64url' | 'hex'): string;
  }
  export function createHmac(algorithm: string, key: string | BufferInstance): Hmac;
  export function randomBytes(size: number): BufferInstance;
  export function timingSafeEqual(a: Uint8Array, b: Uint8Array): boolean;
  export function randomUUID(): string;
}

declare module 'node:http' {
  export interface IncomingHttpHeaders {
    [key: string]: string | string[] | undefined;
  }
  export interface IncomingMessage {
    method?: string;
    url?: string;
    headers: IncomingHttpHeaders;
    socket: { remoteAddress?: string };
    destroyed?: boolean;
    on(event: 'data', listener: (chunk: BufferInstance | Uint8Array) => void): this;
    on(event: 'end' | 'close' | 'aborted', listener: () => void): this;
    on(event: 'error', listener: (err: Error) => void): this;
    resume(): this;
    destroy(err?: Error): this;
  }
  export interface ServerResponse {
    statusCode: number;
    headersSent: boolean;
    writableEnded: boolean;
    destroyed?: boolean;
    setHeader(name: string, value: string | string[]): this;
    getHeader(name: string): string | string[] | number | undefined;
    removeHeader(name: string): void;
    writeHead(statusCode: number, headers?: Record<string, string | string[]>): this;
    flushHeaders(): void;
    write(chunk: string | Uint8Array): boolean;
    end(chunk?: string | Uint8Array): this;
    on(event: 'close', listener: () => void): this;
    on(event: 'error', listener: (err: Error) => void): this;
  }
  export interface Server {
    listen(port: number, host?: string, cb?: () => void): this;
    close(cb?: (err?: Error) => void): this;
    address(): { address: string; port: number; family: string } | string | null;
    on(event: 'error' | 'listening' | 'close', listener: (...args: unknown[]) => void): this;
  }
  export type RequestListener = (req: IncomingMessage, res: ServerResponse) => void;
  export function createServer(listener: RequestListener): Server;
}

declare module 'node:util' {
  export const types: {
    isAnyArrayBuffer(value: unknown): value is ArrayBufferLike;
    isDate(value: unknown): boolean;
    isNativeError(value: unknown): boolean;
    isProxy(value: unknown): boolean;
  };
}

