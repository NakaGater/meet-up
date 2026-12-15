import { randomBytes } from 'node:crypto';
import type { Clock, IdGenerator, Logger } from '../core/ports.js';

export const systemClock: Clock = { now: () => new Date().toISOString() };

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
