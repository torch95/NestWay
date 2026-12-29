// Node.js 22 builtin declarations for test/phase3Api.test.ts (keeps apps/web/api/tsconfig.json free of node:fs!).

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
  cwd(): string;
  exit(code?: number): never;
  on(event: 'SIGINT' | 'SIGTERM', listener: () => void): void;
  stdout: { write(chunk: string): boolean };
  stderr: { write(chunk: string): boolean };
};

declare module 'node:assert/strict' {
  function assert(value: unknown, message?: string | Error): asserts value;
  namespace assert {
    export function equal<T>(actual: T, expected: T, message?: string): void;
    export function notEqual<T>(actual: T, expected: T, message?: string): void;
    export function deepEqual(actual: unknown, expected: unknown, message?: string): void;
    export function match(str: string, regexp: RegExp, message?: string): void;
    export function rejects(
      fn: () => Promise<unknown>,
      validate?: ((err: Error) => boolean) | RegExp,
      message?: string
    ): Promise<void>;
  }
  export default assert;
}

declare module 'node:fs' {
  export interface Dirent {
    name: string;
    isDirectory(): boolean;
    isFile(): boolean;
  }
  export function readFileSync(path: string, encoding: 'utf8' | 'utf-8'): string;
  export function readdirSync(
    path: string,
    opts: { withFileTypes: true }
  ): Dirent[];
}

declare module 'node:path' {
  export function resolve(...paths: string[]): string;
  export function join(...paths: string[]): string;
  const path: {
    resolve: typeof resolve;
    join: typeof join;
  };
  export default path;
}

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
    statusCode?: number;
    headers: IncomingHttpHeaders;
    socket: { remoteAddress?: string };
    destroyed?: boolean;
    on(event: 'data', listener: (chunk: BufferInstance) => void): this;
    once(event: 'data', listener: (chunk: BufferInstance) => void): this;
    on(event: 'end' | 'close' | 'aborted', listener: () => void): this;
    on(event: 'error', listener: (err: Error) => void): this;
    resume(): this;
    destroy(err?: Error): this;
  }
  export interface ClientRequest {
    on(event: 'error', listener: (err: Error) => void): this;
    write(chunk: string | Uint8Array): boolean;
    end(): this;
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
  export function request(
    options: {
      hostname: string;
      port: number;
      method: string;
      path: string;
      headers?: Record<string, string>;
    },
    cb: (res: IncomingMessage) => void
  ): ClientRequest;
  const http: {
    createServer: typeof createServer;
    request: typeof request;
  };
  export default http;
}

declare module 'node:util' {
  export const types: {
    isAnyArrayBuffer(value: unknown): value is ArrayBufferLike;
    isDate(value: unknown): boolean;
    isNativeError(value: unknown): boolean;
    isProxy(value: unknown): boolean;
  };
}

declare module 'node:vm' {
  export function runInNewContext(code: string): unknown;
  const vm: {
    runInNewContext: typeof runInNewContext;
  };
  export default vm;
}

