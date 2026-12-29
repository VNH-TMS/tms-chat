import { createHmac, timingSafeEqual } from 'node:crypto';
import type { AuthenticatedUser } from './chat.service';

export function verifyChatSocketTicket(
  ticket: unknown,
  secret: string,
): AuthenticatedUser | null {
  if (typeof ticket !== 'string') return null;
  const parts = ticket.split(':');
  if (parts.length < 4) return null;
  const signature = parts.pop();
  const expiresAtRaw = parts.pop();
  const name = parts.pop();
  const id = parts.pop();
  if (!id || !name || !expiresAtRaw || !signature) return null;

  const expiresAt = Number(expiresAtRaw);
  if (!Number.isFinite(expiresAt) || expiresAt < Date.now()) return null;

  const payload = `${id}:${name}:${expiresAtRaw}`;
  const expected = createHmac('sha256', secret).update(payload).digest('hex');
  const receivedBuffer = Buffer.from(signature);
  const expectedBuffer = Buffer.from(expected);
  if (
    receivedBuffer.length !== expectedBuffer.length ||
    !timingSafeEqual(receivedBuffer, expectedBuffer)
  ) {
    return null;
  }
  return { id, name };
}
