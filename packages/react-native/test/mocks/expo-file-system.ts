// A Node stand-in for the part of `expo-file-system` the adapter uses, over real files in a
// temporary directory: `Paths.document`, `File` and `Directory` (the new API) and `FileMode`.
// Its behavior follows the SDK 58 types and docs: `File.copy` refuses an existing destination,
// `delete` throws for something that is not there, `readBytes` returns an empty array at the end.

import { closeSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, openSync, readSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";

export const root = mkdtempSync(join(tmpdir(), "narada-rn-"));
process.on("exit", () => {
  rmSync(root, { recursive: true, force: true });
});

const documentPath = join(root, "Documents");
mkdirSync(documentPath, { recursive: true });
export const documentsPath: string = documentPath;

/** What a test can arrange and observe. */
export const control: { failNextCopy: Error | undefined; reads: number[]; openHandles: number } = {
  failNextCopy: undefined,
  reads: [],
  openHandles: 0,
};

/** Deletes everything the tests made under the documents directory and resets the controls. */
export function reset(): void {
  rmSync(documentPath, { recursive: true, force: true });
  mkdirSync(documentPath, { recursive: true });
  control.failNextCopy = undefined;
  control.reads = [];
  control.openHandles = 0;
}

type Part = string | Entry;

const pathOf = (part: Part): string => (typeof part === "string" ? (part.startsWith("file://") ? part.slice("file://".length) : part) : part.path);

abstract class Entry {
  readonly path: string;
  constructor(...parts: Part[]) {
    this.path = join(...parts.map(pathOf));
  }
}

export class FileHandle {
  private readonly fd: number;
  private position = 0;
  constructor(path: string) {
    this.fd = openSync(path, "r");
    control.openHandles += 1;
  }
  async readBytes(length: number): Promise<Uint8Array> {
    control.reads.push(length);
    const buffer = new Uint8Array(length);
    const read = readSync(this.fd, buffer, 0, length, this.position);
    this.position += read;
    return buffer.slice(0, read);
  }
  close(): void {
    closeSync(this.fd);
    control.openHandles -= 1;
  }
}

export const FileMode = { ReadOnly: "r", ReadWrite: "rw" } as const;

export class File extends Entry {
  get uri(): string {
    return `file://${this.path}`;
  }
  get exists(): boolean {
    try {
      return statSync(this.path).isFile();
    } catch {
      return false;
    }
  }
  get size(): number {
    return this.exists ? statSync(this.path).size : 0;
  }
  async copy(destination: File | Directory): Promise<void> {
    if (control.failNextCopy !== undefined) {
      const error = control.failNextCopy;
      control.failNextCopy = undefined;
      throw error;
    }
    const target = destination instanceof Directory ? join(destination.path, basename(this.path)) : destination.path;
    if (existsSync(target)) throw new Error("the destination already exists");
    copyFileSync(this.path, target);
  }
  delete(): void {
    if (!this.exists) throw new Error("the file does not exist");
    rmSync(this.path);
  }
  open(mode?: string): FileHandle {
    if (!this.exists) throw new Error("the file does not exist");
    if (mode !== undefined && mode !== FileMode.ReadOnly) throw new Error("this stand-in opens for reading only");
    return new FileHandle(this.path);
  }
}

export class Directory extends Entry {
  get uri(): string {
    return `file://${this.path}/`;
  }
  get exists(): boolean {
    try {
      return statSync(this.path).isDirectory();
    } catch {
      return false;
    }
  }
  create(options: { intermediates?: boolean; idempotent?: boolean } = {}): void {
    if (this.exists) {
      if (options.idempotent === true) return;
      throw new Error("the directory already exists");
    }
    mkdirSync(this.path, { recursive: options.intermediates === true });
  }
  delete(): void {
    if (!this.exists) throw new Error("the directory does not exist");
    rmSync(this.path, { recursive: true });
  }
}

export class Paths {
  static get document(): Directory {
    return new Directory(documentPath);
  }
}
