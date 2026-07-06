// ─────────────────────────────────────────────────────────────────────────────
//  JobFlow Ingestion – shared utilities
//  Logger, env loading, retry with backoff, concurrency limiter, chunking.
// ─────────────────────────────────────────────────────────────────────────────

import * as path from 'path';
import * as dotenv from 'dotenv';

// ── Env ──────────────────────────────────────────────────────────────────────

let envLoaded = false;

/** Load .env.local (project convention) then .env, once. Call at script start. */
export function loadEnv(): void {
  if (envLoaded) return;
  const root = path.resolve(__dirname, '..');
  dotenv.config({ path: path.join(root, '.env.local') });
  dotenv.config({ path: path.join(root, '.env') });
  envLoaded = true;
}

export function requireEnv(name: string): string {
  const v = process.env[name];
  if (!v) throw new Error(`Missing required env var: ${name}`);
  return v;
}

export function envInt(name: string, fallback: number): number {
  const v = process.env[name];
  const n = v ? parseInt(v, 10) : NaN;
  return Number.isFinite(n) ? n : fallback;
}

export function envList(name: string, fallback: string[]): string[] {
  const v = process.env[name];
  if (!v) return fallback;
  return v.split(',').map((s) => s.trim()).filter(Boolean);
}

// ── Logger ───────────────────────────────────────────────────────────────────

export interface Logger {
  info: (msg: string, extra?: unknown) => void;
  warn: (msg: string, extra?: unknown) => void;
  error: (msg: string, extra?: unknown) => void;
}

export function createLogger(scope: string): Logger {
  const fmt = (level: string, msg: string) =>
    `${new Date().toISOString()} [${level}] [${scope}] ${msg}`;
  const emit = (fn: (...a: unknown[]) => void, level: string, msg: string, extra?: unknown) =>
    extra !== undefined ? fn(fmt(level, msg), extra) : fn(fmt(level, msg));
  return {
    info: (msg, extra) => emit(console.log, 'INFO', msg, extra),
    warn: (msg, extra) => emit(console.warn, 'WARN', msg, extra),
    error: (msg, extra) => emit(console.error, 'ERROR', msg, extra),
  };
}

// ── Timing / retry ───────────────────────────────────────────────────────────

export const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

/** Random jitter in [min, max] ms — used between outbound requests. */
export const jitter = (min: number, max: number) =>
  sleep(min + Math.random() * (max - min));

export interface RetryOptions {
  attempts?: number;   // total attempts, including the first
  baseMs?: number;     // backoff base (exponential: base * 2^n + jitter)
  label?: string;
  log?: Logger;
  /** Return false to stop retrying (e.g. on 4xx errors that will never succeed). */
  shouldRetry?: (err: unknown) => boolean;
}

export async function retry<T>(fn: () => Promise<T>, opts: RetryOptions = {}): Promise<T> {
  const { attempts = 3, baseMs = 2000, label = 'operation', log, shouldRetry } = opts;
  let lastErr: unknown;
  for (let i = 0; i < attempts; i++) {
    try {
      return await fn();
    } catch (err) {
      lastErr = err;
      if (shouldRetry && !shouldRetry(err)) break;
      if (i < attempts - 1) {
        const delay = baseMs * 2 ** i + Math.random() * 1000;
        log?.warn(`${label} failed (attempt ${i + 1}/${attempts}), retrying in ${Math.round(delay)}ms: ${(err as Error).message}`);
        await sleep(delay);
      }
    }
  }
  throw lastErr;
}

// ── Concurrency limiter (tiny p-limit) ───────────────────────────────────────

export function pLimit(concurrency: number) {
  const queue: Array<() => void> = [];
  let active = 0;
  const next = () => {
    active--;
    queue.shift()?.();
  };
  return <T>(fn: () => Promise<T>): Promise<T> =>
    new Promise<T>((resolve, reject) => {
      const run = () => {
        active++;
        fn().then(resolve, reject).finally(next);
      };
      if (active < concurrency) run();
      else queue.push(run);
    });
}

// ── Misc ─────────────────────────────────────────────────────────────────────

export function chunk<T>(arr: T[], size: number): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < arr.length; i += size) out.push(arr.slice(i, i + size));
  return out;
}

export function formatDuration(ms: number): string {
  if (ms < 1000) return `${ms}ms`;
  const s = Math.round(ms / 1000);
  if (s < 60) return `${s}s`;
  return `${Math.floor(s / 60)}m ${s % 60}s`;
}
