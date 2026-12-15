/**
 * WebSocket lifecycle (`wss://.../?meetingId=..&key=..`), transport-independent.
 */
import type { App } from './app.js';
import { AppError, STATUS_BY_CODE } from './errors.js';

/** Registers the connection. Resolves to the HTTP-style status of the handshake (200 = accepted). */
export async function wsConnect(app: App, connectionId: string, query: Record<string, string | undefined>): Promise<{ status: number }> {
  try {
    // A missing meetingId is simply an unknown meeting.
    await app.connect(query.meetingId as string, query.key, connectionId);
    return { status: 200 };
  } catch (error) {
    if (error instanceof AppError) return { status: STATUS_BY_CODE[error.code] };
    throw error;
  }
}

export async function wsDisconnect(app: App, connectionId: string): Promise<void> {
  await app.disconnect(connectionId);
}
