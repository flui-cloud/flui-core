import { createHash, randomBytes } from 'node:crypto';

const CODE_SHAPE = /^[A-Za-z0-9_-]{32}$/;

export function newInviteCode(): string {
  return randomBytes(24).toString('base64url');
}

export function inviteCodeHash(code: string): string | null {
  const trimmed = code?.trim() ?? '';
  if (!CODE_SHAPE.test(trimmed)) return null;
  return createHash('sha256').update(trimmed).digest('hex');
}

export function invitationLink(origin: string, code: string): string {
  return `${origin}/try?invite=${encodeURIComponent(code)}`;
}
