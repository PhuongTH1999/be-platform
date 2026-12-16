import { createHash, randomBytes } from 'node:crypto';

// Upload tokens for the momo-perf CLI. Only the SHA-256 and the last 4 characters are ever stored.

export const TOKEN_DAYS = 90;
export const MAX_ACTIVE_TOKENS = 5;
const bearerPattern = /^Bearer (mp_[A-Za-z0-9_-]{43})$/;

export const newToken = () => `mp_${randomBytes(32).toString('base64url')}`;
export const hashToken = token => createHash('sha256').update(token).digest('hex');
export const readBearer = header => bearerPattern.exec(header || '')?.[1] ?? null;
export const isUsable = (token, now) => !!token && !token.revoked_at && new Date(token.expires_at) > now;
