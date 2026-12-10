import { createHmac, timingSafeEqual } from 'node:crypto';

// App Hub session token: a compact HS256 JWT holding only the verified Google identity.
// Membership and permissions are read from the database on every request, so removing a
// member or changing a level takes effect immediately, without waiting for the token to expire.

export const SESSION_TTL_SECONDS = 7 * 24 * 60 * 60;
const HEADER = Buffer.from(JSON.stringify({ alg: 'HS256', typ: 'JWT' })).toString('base64url');

export class SessionError extends Error {}

export function createSessions({ secret, ttlSeconds = SESSION_TTL_SECONDS, now = () => Date.now() }) {
  if (typeof secret !== 'string' || secret.length < 32) throw new Error('HUB_SESSION_SECRET must be at least 32 characters');
  const sign = data => createHmac('sha256', secret).update(data).digest();

  return {
    issue({ email, name = null, picture = null }) {
      const iat = Math.floor(now() / 1000);
      const payload = Buffer.from(JSON.stringify({ sub: email, name, picture, iat, exp: iat + ttlSeconds })).toString('base64url');
      return `${HEADER}.${payload}.${sign(`${HEADER}.${payload}`).toString('base64url')}`;
    },
    verify(token) {
      if (typeof token !== 'string' || token.length > 4096) throw new SessionError('Malformed session');
      const [header, payload, signature, extra] = token.split('.');
      if (extra !== undefined || header !== HEADER || !payload || !signature) throw new SessionError('Malformed session');
      const expected = sign(`${header}.${payload}`);
      const given = Buffer.from(signature, 'base64url');
      if (given.length !== expected.length || !timingSafeEqual(given, expected)) throw new SessionError('Bad session signature');
      let claims;
      try { claims = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8')); } catch { throw new SessionError('Malformed session'); }
      if (typeof claims.sub !== 'string' || typeof claims.exp !== 'number' || claims.exp * 1000 <= now()) throw new SessionError('Session expired');
      return { email: claims.sub, name: claims.name ?? null, picture: claims.picture ?? null };
    }
  };
}
