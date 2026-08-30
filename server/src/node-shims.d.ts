// Minimal ambient declarations for the handful of Node built-ins this app
// uses. Written by hand because @types/node isn't installable without
// network access -- swap this file out for the real @types/node package
// once you have connectivity, no other code needs to change.

declare module "http" {
  export interface IncomingMessage {
    headers: { [key: string]: string | string[] | undefined };
    method?: string;
    url?: string;
    on(event: "data", listener: (chunk: Buffer | string) => void): this;
    on(event: "end", listener: () => void): this;
  }

  export interface ServerResponse {
    writeHead(statusCode: number, headers?: { [key: string]: string }): this;
    end(chunk?: string): void;
  }

  export interface Server {
    listen(port: number, callback?: () => void): this;
  }

  export function createServer(
    requestListener: (req: IncomingMessage, res: ServerResponse) => void | Promise<void>
  ): Server;
}

// eslint-disable-next-line @typescript-eslint/no-empty-interface
declare class Buffer {
  toString(): string;
}

declare const process: {
  env: { [key: string]: string | undefined };
  argv: string[];
  exit(code?: number): never;
  stdout: { write(chunk: string): void };
};

declare const require: {
  (id: string): any;
  main?: { filename?: string };
};

declare const module: { exports: any };
declare const __dirname: string;

declare module "fs" {
  export function readFileSync(path: string, encoding: string): string;
  export function writeFileSync(path: string, data: string): void;
  export function mkdirSync(path: string, options?: { recursive?: boolean }): void;
  export function readdirSync(path: string): string[];
  export function existsSync(path: string): boolean;
}

declare module "path" {
  export function join(...parts: string[]): string;
  export function resolve(...parts: string[]): string;
  export function basename(p: string, ext?: string): string;
}

declare module "crypto" {
  export function randomUUID(): string;
}

declare module "url" {
  export class URL {
    constructor(input: string, base?: string);
    pathname: string;
    searchParams: {
      get(name: string): string | null;
    };
  }
}
