/**
 * Sends everything the Capturadora records to the collector (services/capturadora-collector) as
 * soon as it exists: each saved capture run (its files, then `capture.json`, which marks it
 * complete), the app's events (appended line by line) and its log. Trace response bodies and
 * screenshots (`resources/<sha1>` and `screencast/…` in each run's trace.zip) can be shared by
 * later runs of the same browser, so each one is sent once, to the installation's folders; the
 * runs keep only their trace's other entries (`tools/rebuild-trace.ts` puts a trace.zip together
 * again). Nothing is deleted locally: the capture folder is also the backup.
 */
import fs from 'node:fs/promises';
import path from 'node:path';
import { readZip } from '@sa/browser';
import type { Logger } from '../../main/core/logger';

export interface UploaderOptions {
  baseUrl: string;
  key: string;
  install: string;
  capturesDir: string;
  /** The app's own state (resources already sent). */
  stateFile: string;
  logFile: string;
  logger: Logger;
  fetch?: typeof fetch;
}

export interface UploadStatus {
  pendingRuns: number;
  sentRuns: number;
  sentBytes: number;
  lastSentAt?: string;
  lastError?: string;
}

const UPLOADED_MARK = '.uploaded';
const SCAN_MS = 5_000;
const LOG_MS = 60_000;

export class Uploader {
  private readonly sentResources = new Set<string>();
  /** The last `trace.network` sent (in this run of the app). */
  private lastNetwork?: Buffer;
  private scanning?: Promise<void>;
  private timers: NodeJS.Timeout[] = [];
  private events: string[] = [];
  private flushingEvents?: Promise<void>;
  readonly status: UploadStatus = { pendingRuns: 0, sentRuns: 0, sentBytes: 0 };
  onStatus?: (status: UploadStatus) => void;

  constructor(private readonly opts: UploaderOptions) {}

  async start(): Promise<void> {
    try {
      const state = JSON.parse(await fs.readFile(this.opts.stateFile, 'utf8')) as {
        resources?: string[];
      };
      for (const r of state.resources ?? []) this.sentResources.add(r);
    } catch {}
    this.timers.push(setInterval(() => void this.scan(), SCAN_MS));
    this.timers.push(setInterval(() => void this.sendLog(), LOG_MS));
    void this.scan();
  }

  stop(): void {
    for (const t of this.timers) clearInterval(t);
    this.timers = [];
  }

  /** One line of `events.jsonl` on the collector (sent at once, retried with the next scan). */
  event(type: string, data: Record<string, unknown> = {}): void {
    this.events.push(`${JSON.stringify({ at: new Date().toISOString(), type, ...data })}\n`);
    void this.flushEvents();
  }

  /** Sends one file as it is (a download), retried a few times. */
  async sendFile(rel: string, data: Uint8Array): Promise<void> {
    try {
      await this.send(rel, data);
    } catch (err) {
      this.failed(err);
    }
  }

  /** Sends what is pending now (before quitting). */
  async flush(): Promise<void> {
    await this.scan();
    await this.flushEvents();
    await this.sendLog();
  }

  private url(rel: string): string {
    const parts = rel.split('/').map(encodeURIComponent).join('/');
    return `${this.opts.baseUrl}/v1/files/${encodeURIComponent(this.opts.install)}/${parts}`;
  }

  private async send(rel: string, body: Uint8Array | string, append = false): Promise<void> {
    const f = this.opts.fetch ?? fetch;
    let last: unknown;
    for (let attempt = 0; attempt < 3; attempt++) {
      try {
        const res = await f(`${this.url(rel)}${append ? '?append=1' : ''}`, {
          method: 'PUT',
          headers: {
            'x-capturadora-key': this.opts.key,
            'content-type': 'application/octet-stream',
          },
          body: typeof body === 'string' ? body : Buffer.from(body),
          signal: AbortSignal.timeout(120_000),
        });
        if (res.ok) {
          this.status.sentBytes += typeof body === 'string' ? Buffer.byteLength(body) : body.length;
          this.status.lastSentAt = new Date().toISOString();
          return;
        }
        last = new Error(`HTTP ${res.status}: ${(await res.text()).slice(0, 200)}`);
      } catch (err) {
        last = err;
      }
      await new Promise((r) => setTimeout(r, 1_000 * 2 ** attempt));
    }
    throw last instanceof Error ? last : new Error(String(last));
  }

  private failed(err: unknown): void {
    this.status.lastError = `${new Date().toLocaleTimeString()}: ${(err as Error).message}`;
    this.opts.logger.warn('upload failed', { error: (err as Error).message });
    this.onStatus?.(this.status);
  }

  private flushEvents(): Promise<void> {
    this.flushingEvents ??= (async () => {
      while (this.events.length) {
        const batch = this.events.join('');
        const count = this.events.length;
        try {
          await this.send('events.jsonl', batch, true);
          this.events.splice(0, count);
        } catch (err) {
          this.failed(err);
          return;
        }
      }
    })().finally(() => {
      this.flushingEvents = undefined;
    });
    return this.flushingEvents;
  }

  private async sendLog(): Promise<void> {
    try {
      const log = await fs.readFile(this.opts.logFile).catch(() => undefined);
      if (log) await this.send('logs/main.log', log);
    } catch (err) {
      this.failed(err);
    }
  }

  scan(): Promise<void> {
    this.scanning ??= this.scanOnce().finally(() => {
      this.scanning = undefined;
    });
    return this.scanning;
  }

  private async scanOnce(): Promise<void> {
    const names = (await fs.readdir(this.opts.capturesDir).catch(() => [] as string[])).sort();
    const pending: string[] = [];
    for (const name of names) {
      const dir = path.join(this.opts.capturesDir, name);
      const done = await fs.stat(path.join(dir, UPLOADED_MARK)).catch(() => undefined);
      const complete = await fs.stat(path.join(dir, 'capture.json')).catch(() => undefined);
      if (!done && complete) pending.push(name);
    }
    this.status.pendingRuns = pending.length;
    this.onStatus?.(this.status);
    if (this.events.length) await this.flushEvents();
    for (const name of pending) {
      try {
        await this.sendRun(name);
        this.status.pendingRuns--;
        this.status.sentRuns++;
        this.status.lastError = undefined;
        this.onStatus?.(this.status);
      } catch (err) {
        this.failed(err);
        return;
      }
    }
  }

  private async sendRun(name: string): Promise<void> {
    const dir = path.join(this.opts.capturesDir, name);
    const entries = await fs.readdir(dir, { recursive: true, withFileTypes: true });
    const files = entries
      .filter((e) => e.isFile())
      .map((e) => path.relative(dir, path.join(e.parentPath, e.name)).split(path.sep).join('/'))
      .filter((rel) => rel !== UPLOADED_MARK && rel !== 'capture.json')
      .sort();
    let network: Buffer | undefined;
    for (const rel of files) {
      const data = await fs.readFile(path.join(dir, rel));
      if (rel !== 'trace.zip') {
        await this.send(`runs/${name}/${rel}`, data);
        continue;
      }
      for (const entry of readZip(data)) {
        // Bodies, screenshots and screencast frames: named by content or time, shared by runs.
        if (entry.name.startsWith('resources/') || entry.name.startsWith('screencast/')) {
          if (this.sentResources.has(entry.name)) continue;
          await this.send(entry.name, entry.data);
          this.sentResources.add(entry.name);
          continue;
        }
        if (entry.name === 'trace.network') {
          await this.sendNetwork(name, entry.data);
          network = entry.data;
          continue;
        }
        await this.send(`runs/${name}/trace/${entry.name}`, entry.data);
      }
      await this.saveState();
    }
    // Last: on the collector, a run without capture.json is incomplete.
    await this.send(`runs/${name}/capture.json`, await fs.readFile(path.join(dir, 'capture.json')));
    await fs.writeFile(path.join(dir, UPLOADED_MARK), new Date().toISOString());
    if (network) this.lastNetwork = network;
    this.opts.logger.info('capture run sent', { run: name });
  }

  /**
   * A chunk's `trace.network` repeats the earlier chunks' records first: when it starts with the
   * last one sent, only the rest goes, as `trace.network.tail` (the rebuild appends it to the
   * run before's).
   */
  private async sendNetwork(run: string, data: Buffer): Promise<void> {
    const last = this.lastNetwork;
    if (last && data.length >= last.length && data.subarray(0, last.length).equals(last)) {
      await this.send(`runs/${run}/trace/trace.network.tail`, data.subarray(last.length));
    } else {
      await this.send(`runs/${run}/trace/trace.network`, data);
    }
  }

  private async saveState(): Promise<void> {
    await fs.writeFile(
      this.opts.stateFile,
      JSON.stringify({ resources: [...this.sentResources] }),
      { mode: 0o600 },
    );
  }
}
