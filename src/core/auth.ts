/**
 * Capability-key access control. A meeting stores only the SHA-256 hash of its edit key.
 */
import { createHash, timingSafeEqual } from 'node:crypto';
import type { Meeting } from './types.js';

/** SHA-256 of `key` as lowercase hex. */
export function hashKey(key: string): string {
  return createHash('sha256').update(key).digest('hex');
}

/**
 * Constant-time string comparison for secrets (admin key, origin secret, push tokens, key hashes).
 * Both inputs are hashed with SHA-256 first, so neither content nor length leaks through timing.
 */
export function safeEqual(a: string, b: string): boolean {
  const digest = (value: string): Buffer => createHash('sha256').update(value).digest();
  return timingSafeEqual(digest(a), digest(b));
}

/**
 * Access granted by `key` on `meeting`. The hashes are compared in constant time. A missing or empty
 * key never grants access (even if the stored hash happens to be the hash of ''); a malformed stored
 * hash simply never matches.
 */
export function accessFor(meeting: Meeting, key: string | undefined): 'edit' | 'none' {
  if (!key) return 'none';
  return safeEqual(hashKey(key), meeting.editKeyHash) ? 'edit' : 'none';
}
