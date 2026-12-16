/**
 * Capability-key access control. A meeting stores only SHA-256 hashes of its edit and view keys.
 */
import { createHash, createHmac, timingSafeEqual } from 'node:crypto';
import type { Meeting } from './types.js';

/** Message of the view-key derivation (SEC-3). */
const VIEW_KEY_CONTEXT = 'meet-up:view:v1';

/** SHA-256 of `key` as lowercase hex. */
export function hashKey(key: string): string {
  return createHash('sha256').update(key).digest('hex');
}

/**
 * View key derived from the edit key: base64url(HMAC-SHA256(key = editKey, msg = 'meet-up:view:v1')).
 * One-way, so a view link never reveals the edit key, and deterministic, so an editor's client can
 * produce the view-only link without the server storing keys.
 */
export function deriveViewKey(editKey: string): string {
  return createHmac('sha256', editKey).update(VIEW_KEY_CONTEXT).digest('base64url');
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
