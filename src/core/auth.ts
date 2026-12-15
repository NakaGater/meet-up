/**
 * Capability-key access control. A meeting stores only SHA-256 hashes of its edit and view keys.
 */
import { createHash, timingSafeEqual } from 'node:crypto';
import type { Meeting } from './types.js';

/** SHA-256 of `key` as lowercase hex. */
export function hashKey(key: string): string {
  return createHash('sha256').update(key).digest('hex');
}

function safeEqual(a: string, b: string): boolean {
  const x = Buffer.from(a);
  const y = Buffer.from(b);
  return x.length === y.length && timingSafeEqual(x, y);
}

/**
 * Access granted by `key` on `meeting`. Hashes are compared in constant time and both hashes are
 * always compared. A missing or empty key never grants access (even if a stored hash happens to be
 * the hash of ''); a stored hash of unexpected length simply never matches. Edit wins over view.
 */
export function accessFor(meeting: Meeting, key: string | undefined): 'edit' | 'view' | 'none' {
  if (!key) return 'none';
  const hash = hashKey(key);
  const edit = safeEqual(hash, meeting.editKeyHash);
  const view = safeEqual(hash, meeting.viewKeyHash);
  if (edit) return 'edit';
  return view ? 'view' : 'none';
}
