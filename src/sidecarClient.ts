import * as cp from 'child_process';
import * as fs from 'fs';
import * as readline from 'readline';
import type { SidecarResponse } from './types';

export interface SidecarClientOptions {
  sidecarPath: string;
  dotnetPath: string;
  cwd: string;
  maxBytes: number;
  timeoutMs: number;
  onStderr: (text: string) => void;
  mode?: string;
}

interface PendingEntry {
  resolve: (value: any) => void;
  reject: (reason?: any) => void;
  timer: NodeJS.Timeout;
}

export class SidecarClient {
  sidecarPath: string;
  dotnetPath: string;
  cwd: string;
  maxBytes: number;
  timeoutMs: number;
  onStderr: (text: string) => void;
  mode: string;
  pending: Map<number, PendingEntry>;
  nextId: number;
  queue: Promise<unknown>;
  closed: boolean;
  child: cp.ChildProcess | null = null;

  constructor(options: SidecarClientOptions) {
    this.sidecarPath = options.sidecarPath;
    this.dotnetPath = options.dotnetPath;
    this.cwd = options.cwd;
    this.maxBytes = options.maxBytes;
    this.timeoutMs = options.timeoutMs;
    this.onStderr = options.onStderr;
    this.mode = options.mode || '--daemon';
    this.pending = new Map();
    this.nextId = 1;
    this.queue = Promise.resolve();
    this.closed = true;
  }

  start(): Promise<void> {
    return new Promise((resolve, reject) => {
      if (!this.sidecarPath || !fs.existsSync(this.sidecarPath)) {
        reject(
          new Error(
            `sidecar not found: ${this.sidecarPath}. Build E:/VisualStudio/Projects/RoslynGeneratedExplorer/sidecar/RoslynGeneratedExplorer.Sidecar and set roslynGeneratedExplorer.sidecarPath.`
          )
        );
        return;
      }
      if (!this.sidecarPath.toLowerCase().endsWith('.dll')) {
        reject(new Error('roslynGeneratedExplorer.sidecarPath must point to a .dll'));
        return;
      }

      const child = cp.spawn(this.dotnetPath, [this.sidecarPath, this.mode], {
        cwd: this.cwd,
        windowsHide: true,
      });
      this.child = child;
      this.closed = false;

      child.once('error', (error) => {
        this.closed = true;
        reject(error);
      });
      child.once('spawn', () => resolve());
      child.once('exit', (code) => {
        this.closed = true;
        for (const entry of this.pending.values()) {
          clearTimeout(entry.timer);
          entry.reject(new Error(`sidecar exited (${code})`));
        }
        this.pending.clear();
      });
      child.stderr?.on('data', (data: Buffer) => this.onStderr(String(data)));
      readline
        .createInterface({ input: child.stdout!, crlfDelay: Infinity })
        .on('line', (line: string) => this.handleLine(line));
    });
  }

  handleLine(line: string): void {
    if (!line) {
      return;
    }
    if (Buffer.byteLength(line, 'utf8') > this.maxBytes) {
      const error = new Error(
        `sidecar response exceeds roslynGeneratedExplorer.maxBufferMB (${Math.round(this.maxBytes / 1024 / 1024)} MB)`
      );
      this.rejectAll(error);
      this.onStderr(error.message + '\n');
      return;
    }

    let message: SidecarResponse;
    try {
      message = JSON.parse(line) as SidecarResponse;
    } catch (error) {
      this.onStderr(`invalid sidecar response: ${(error as Error).message}\n`);
      return;
    }
    if (message.id === undefined) {
      return;
    }
    const entry = this.pending.get(message.id);
    if (!entry) {
      return;
    }
    this.pending.delete(message.id);
    clearTimeout(entry.timer);
    if (message.ok === false) {
      entry.reject(new Error(message.error || 'sidecar error'));
    } else {
      entry.resolve(message);
    }
  }

  rejectAll(error: Error): void {
    for (const entry of this.pending.values()) {
      clearTimeout(entry.timer);
      entry.reject(error);
    }
    this.pending.clear();
  }

  request<T = SidecarResponse>(
    type: string,
    payload: Record<string, unknown> = {}
  ): Promise<T> {
    const run = () => this.send<T>(type, payload);
    const next = this.queue.then(run, run);
    this.queue = next.catch(() => {});
    return next;
  }

  send<T = SidecarResponse>(type: string, payload: Record<string, unknown>): Promise<T> {
    if (this.closed || !this.child) {
      return Promise.reject(new Error('sidecar is not running'));
    }
    const id = this.nextId++;
    const message = { id, type, ...payload };
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`sidecar request '${type}' timed out after ${this.timeoutMs} ms`));
      }, this.timeoutMs);
      this.pending.set(id, { resolve, reject, timer });
      this.child!.stdin!.write(JSON.stringify(message) + '\n');
    });
  }

  stop(): void {
    if (!this.child) {
      return;
    }
    try {
      this.child.stdin?.write(JSON.stringify({ id: 0, type: 'shutdown' }) + '\n');
      this.child.stdin?.end();
    } catch {
      // already gone
    }
    const child = this.child;
    setTimeout(() => {
      try {
        child.kill();
      } catch {
        // already gone
      }
    }, 500);
    this.closed = true;
  }
}
