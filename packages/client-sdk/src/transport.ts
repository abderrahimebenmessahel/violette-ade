/**
 * Structural transport view.
 *
 * `SidecarClient` deliberately does not import `node:child_process`: the Theia
 * backend owns process creation (A5). It passes the child's stdio as this
 * interface; tests pass in-memory streams.
 */
export interface WritableStreamLike {
  write(chunk: string): boolean;
  once?(event: "drain", listener: () => void): unknown;
  removeListener?(event: string, listener: (...args: unknown[]) => void): unknown;
  end?(): void;
}

export interface ReadableStreamLike {
  on(event: "data", listener: (chunk: string | Uint8Array) => void): unknown;
  on(event: "end" | "close" | "error", listener: (...args: unknown[]) => void): unknown;
  removeListener?(event: string, listener: (...args: unknown[]) => void): unknown;
  pause?(): unknown;
  resume?(): unknown;
}

export interface SidecarIo {
  stdin: WritableStreamLike;
  stdout: ReadableStreamLike;
  /** Diagnostics only; the client never logs the contents. */
  stderr?: ReadableStreamLike;
  on(event: "exit" | "close" | "error", listener: (...args: unknown[]) => void): unknown;
  removeListener?(event: string, listener: (...args: unknown[]) => void): unknown;
  kill?(signal?: string): boolean;
  readonly pid?: number;
}
