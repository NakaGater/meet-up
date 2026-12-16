import { randomBytes } from 'node:crypto';
import type { Clock, IdGenerator, Logger } from '../core/ports.js';

export const systemClock: Clock = { now: () => new Date().toISOString() };

/** Resolves after `ms` milliseconds of real time. */
export const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

/** 192 bits of entropy, URL-safe. */
export const randomIds: IdGenerator = { randomId: () => randomBytes(24).toString('base64url') };

/** One JSON object per line (CloudWatch Logs friendly). */
export function jsonLogger(write: (line: string) => void): Logger {
  const at =
    (level: string) =>
    (message: string, data?: Record<string, unknown>): void =>
      write(JSON.stringify({ level, message, ...data }));
  return { info: at('info'), warn: at('warn'), error: at('error') };
}

/** Value of a required environment variable; a missing or empty one is a deployment error. */
export function requireEnv(env: Record<string, string | undefined>, name: string): string {
  const value = env[name];
  if (!value) throw new Error(`Missing required environment variable ${name}`);
  return value;
}

/** Shares one successful result of `create` between all callers; a failed attempt is retried on the next call. */
export function memoizeAsync<T>(create: () => Promise<T>): () => Promise<T> {
  let cached: Promise<T> | undefined;
  return () => {
    cached ??= create().catch((error: unknown) => {
      cached = undefined;
      throw error;
    });
    return cached;
  };
}
