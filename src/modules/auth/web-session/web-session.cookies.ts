import type { Response } from 'express';
import { SIGN_IN_TTL_MS, cookieName, readCookie } from './web-session.core';

const SESSION = 'flui_web';
const SIGN_IN = 'flui_sign_in';

const secure = (): boolean =>
  process.env.NODE_ENV === 'production' ||
  process.env.FLUI_COOKIE_SECURE === 'true';

const options = () => ({
  httpOnly: true,
  secure: secure(),
  sameSite: 'lax' as const,
  path: '/',
});

export const readSessionCookie = (header: string | undefined) =>
  readCookie(header, cookieName(SESSION, secure()));

export const readSignInCookie = (header: string | undefined) =>
  readCookie(header, cookieName(SIGN_IN, secure()));

export function setSessionCookie(
  res: Response,
  secret: string,
  expires: Date,
): void {
  res.cookie(cookieName(SESSION, secure()), secret, { ...options(), expires });
}

export function clearSessionCookie(res: Response): void {
  res.clearCookie(cookieName(SESSION, secure()), options());
}

export function setSignInCookie(res: Response, browser: string): void {
  res.cookie(cookieName(SIGN_IN, secure()), browser, {
    ...options(),
    maxAge: SIGN_IN_TTL_MS,
  });
}
