import { createPublicKey, verify as verifySignature } from 'node:crypto';

// Verifies a Google Identity Services ID token (the `credential` the Sign-In button returns)
// without extra dependencies: RS256 signature against Google's published JWKS, then the claims.
// https://developers.google.com/identity/gsi/web/guides/verify-google-id-token

const CERTS_URL = 'https://www.googleapis.com/oauth2/v3/certs';
const ISSUERS = new Set(['accounts.google.com', 'https://accounts.google.com']);
const CLOCK_SKEW_MS = 60_000;
const MIN_REFRESH_MS = 60_000;

export class GoogleTokenError extends Error {}

const decodePart = part => JSON.parse(Buffer.from(part, 'base64url').toString('utf8'));
const isObject = value => value !== null && typeof value === 'object' && !Array.isArray(value);

export function createGoogleVerifier({ clientId, fetchImpl = fetch, now = () => Date.now() }) {
  let keys = new Map();
  let expiresAt = 0;
  let fetchedAt = -Infinity;

  async function refresh() {
    const response = await fetchImpl(CERTS_URL);
    if (!response.ok) throw new Error(`Google certs request failed: HTTP ${response.status}`);
    const { keys: jwks } = await response.json();
    keys = new Map(jwks.filter(jwk => jwk.kty === 'RSA' && jwk.kid).map(jwk => [jwk.kid, createPublicKey({ key: jwk, format: 'jwk' })]));
    const maxAge = Number(/max-age=(\d+)/.exec(response.headers.get('cache-control') || '')?.[1] || 3600);
    fetchedAt = now();
    expiresAt = fetchedAt + maxAge * 1000;
  }

  async function keyFor(kid) {
    // Unknown kid: Google may have rotated keys. Refresh, but not more than once a minute.
    if (now() >= expiresAt || (!keys.has(kid) && now() - fetchedAt >= MIN_REFRESH_MS)) await refresh();
    const key = keys.get(kid);
    if (!key) throw new GoogleTokenError('Unknown signing key');
    return key;
  }

  return async function verifyGoogleIdToken(token) {
    if (!clientId) throw new Error('GOOGLE_CLIENT_ID is not configured');
    if (typeof token !== 'string' || token.length > 4096) throw new GoogleTokenError('Malformed token');
    const parts = token.split('.');
    if (parts.length !== 3) throw new GoogleTokenError('Malformed token');
    let header, claims;
    try { header = decodePart(parts[0]); claims = decodePart(parts[1]); } catch { throw new GoogleTokenError('Malformed token'); }
    if (!isObject(header) || !isObject(claims)) throw new GoogleTokenError('Malformed token');
    if (header.alg !== 'RS256' || typeof header.kid !== 'string') throw new GoogleTokenError('Unsupported token');

    const key = await keyFor(header.kid);
    const signed = Buffer.from(`${parts[0]}.${parts[1]}`);
    if (!verifySignature('RSA-SHA256', signed, key, Buffer.from(parts[2], 'base64url'))) throw new GoogleTokenError('Bad signature');

    const at = now();
    const audience = Array.isArray(claims.aud) ? claims.aud : [claims.aud];
    if (!ISSUERS.has(claims.iss)) throw new GoogleTokenError('Wrong issuer');
    if (!audience.includes(clientId)) throw new GoogleTokenError('Wrong audience');
    if (typeof claims.exp !== 'number' || claims.exp * 1000 + CLOCK_SKEW_MS < at) throw new GoogleTokenError('Token expired');
    if (typeof claims.iat === 'number' && claims.iat * 1000 - CLOCK_SKEW_MS > at) throw new GoogleTokenError('Token issued in the future');
    if (typeof claims.email !== 'string' || !claims.email) throw new GoogleTokenError('Token has no email');
    if (claims.email_verified !== true && claims.email_verified !== 'true') throw new GoogleTokenError('Email is not verified');

    return {
      email: claims.email.toLowerCase(),
      name: typeof claims.name === 'string' ? claims.name.slice(0, 200) : null,
      picture: typeof claims.picture === 'string' && claims.picture.startsWith('https://') ? claims.picture.slice(0, 1000) : null
    };
  };
}
