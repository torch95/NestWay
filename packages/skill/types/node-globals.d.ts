// Minimal Node.js 22 builtin declarations for @nestway/skill typechecking without external @types/node.
interface MinimalWritableStream {
  write(chunk: string, cb?: () => void): boolean;
  end?(cb?: () => void): void;
}

interface MinimalReadableStream {
  isTTY?: boolean;
  setEncoding(encoding: string): this;
  on(event: 'data', listener: (chunk: string) => void): this;
  on(event: 'end' | 'close', listener: () => void): this;
  on(event: 'error', listener: (err: Error) => void): this;
  resume(): this;
}

declare const process: {
  argv: string[];
  stdin: MinimalReadableStream;
  stdout: MinimalWritableStream;
  stderr: MinimalWritableStream;
  exit(code?: number): never;
  exitCode?: number;
};

declare const console: {
  log(...args: unknown[]): void;
  error(...args: unknown[]): void;
  warn(...args: unknown[]): void;
};

declare module 'node:fs' {
  export function readFileSync(path: string, encoding: 'utf8' | 'utf-8'): string;
  export function writeFileSync(path: string, data: string, encoding: 'utf8' | 'utf-8'): void;
  export function existsSync(path: string): boolean;
}

declare module 'node:path' {
  export function resolve(...paths: string[]): string;
  export function dirname(p: string): string;
}

declare module 'node:readline' {
  export interface Interface {
    on(event: 'line', listener: (line: string) => void): this;
    on(event: 'close', listener: () => void): this;
    close(): void;
  }
  export function createInterface(options: {
    input: MinimalReadableStream;
    output?: MinimalWritableStream;
    crlfDelay?: number;
    terminal?: boolean;
  }): Interface;
}

declare module 'node:readline/promises' {
  export interface Interface {
    question(query: string): Promise<string>;
    close(): void;
  }
  export function createInterface(options: {
    input: MinimalReadableStream;
    output?: MinimalWritableStream;
  }): Interface;
}
