import express from 'express';
import { randomInt } from 'node:crypto';
import { isHubAdmin } from './access.js';

// Mini app debug sessions for App Hub (Miniapp module → Debug log).
//
//   Hub user   POST   /debug/sessions                 start a session, get a pairing code (miniapp: view)
//              GET    /debug/sessions                 my open sessions
//              GET    /debug/sessions/:code/events?after=<id>   new events since <id>
//              DELETE /debug/sessions/:code           end the session and drop its events
//   Mini app   POST   /debug/ingest/:code             { events: [...] } from a dev build; the code is the only credential
//
// Requests are counted by the platform rate limit (per IP per minute, and per day for the whole Lambda),
// so the clients batch: the mini app sends at most every few seconds and the hub polls slowly when idle.

const CODE_ALPHABET = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789'; // no 0/O, 1/I/L
const SESSION_HOURS = 4;
const MAX_SESSIONS_PER_USER = 5;
export const MAX_BATCH = 100;
export const MAX_EVENT_BYTES = 64 * 1024;
export const MAX_EVENTS_PER_SESSION = 5000;
const MAX_PAGE = 500;
export const EVENT_TYPES = ['hello', 'nav', 'bridge', 'api', 'render', 'track', 'log', 'error'];

const codePattern = /^[A-Z2-9]{3}-[A-Z2-9]{3}$/;
const isObject = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const clip = (value, max) => (typeof value === 'string' ? value.slice(0, max) : null);

export function newCode() {
  const pick = () => CODE_ALPHABET[randomInt(CODE_ALPHABET.length)];
  return `${pick()}${pick()}${pick()}-${pick()}${pick()}${pick()}`;
}

/** Validate and normalise one event from a mini app. Returns null to drop it. */
export function normaliseEvent(raw, receivedAt) {
  if (!isObject(raw)) return null;
  const type = EVENT_TYPES.includes(raw.type) ? raw.type : 'log';
  const at = typeof raw.at === 'number' && Number.isFinite(raw.at) ? new Date(raw.at) : receivedAt;
  if (Number.isNaN(at.getTime())) return null;
  const data = raw.data === undefined ? null : raw.data;
  let size;
  try { size = Buffer.byteLength(JSON.stringify(data ?? null)); } catch { return null; }
  return {
    type,
    name: clip(raw.name, 300) ?? '',
    status: clip(raw.status, 60),
    duration_ms: Number.isFinite(raw.durationMs) && raw.durationMs >= 0 ? Math.min(Math.round(raw.durationMs), 2_147_483_647) : null,
    at: at.toISOString(),
    data: size > MAX_EVENT_BYTES ? { truncated: true, bytes: size } : data
  };
}

const publicSession = s => s && {
  code: s.code, label: s.label, client: s.client, event_count: s.event_count, created_at: s.created_at, expires_at: s.expires_at
};

/**
 * @param getDeps   same as the hub router: { store, now }
 * @param auth      { authenticate, loadActor, requireAccess } from createAuthMiddleware
 */
export function createDebugRouter(getDeps, { requireAccess }, { HttpError, wrap }) {
  const router = express.Router();
  const fail = (status, message) => { throw new HttpError(status, message); };
  const canView = requireAccess('miniapp', 'view');

  async function openSession(code, now) {
    if (!codePattern.test(code)) fail(404, 'Không có phiên debug này');
    const session = await getDeps().store.getDebugSession(code);
    if (!session || new Date(session.expires_at) <= now) fail(404, 'Phiên debug không tồn tại hoặc đã hết hạn');
    return session;
  }

  async function ownSession(req) {
    const session = await openSession(String(req.params.code).toUpperCase(), getDeps().now());
    if (session.owner_email !== req.actor.email && !isHubAdmin(req.actor)) fail(404, 'Không có phiên debug này');
    return session;
  }

  router.post('/sessions', ...canView, wrap(async (req, res) => {
    const { store, now } = getDeps();
    const at = now();
    await store.deleteExpiredDebugSessions(at.toISOString());
    const mine = await store.listDebugSessions(req.actor.email, at.toISOString());
    if (mine.length >= MAX_SESSIONS_PER_USER) fail(429, `Mỗi người mở tối đa ${MAX_SESSIONS_PER_USER} phiên cùng lúc. Hãy kết thúc bớt phiên cũ`);
    const label = clip(isObject(req.body) ? req.body.label : null, 80)?.trim() || null;
    const expires = new Date(at.getTime() + SESSION_HOURS * 3600_000).toISOString();
    for (let attempt = 0; attempt < 5; attempt++) {
      try {
        const session = await store.createDebugSession({ code: newCode(), owner_email: req.actor.email, label, client: null, event_count: 0, expires_at: expires });
        return res.status(201).json({ session: publicSession(session) });
      } catch (error) {
        if (error?.code !== '23505') throw error; // code taken: try another
      }
    }
    fail(503, 'Không tạo được mã ghép nối. Hãy thử lại');
  }));

  router.get('/sessions', ...canView, wrap(async (req, res) => {
    const { store, now } = getDeps();
    const sessions = await store.listDebugSessions(req.actor.email, now().toISOString());
    res.set('Cache-Control', 'no-store').json({ sessions: sessions.map(publicSession) });
  }));

  router.get('/sessions/:code/events', ...canView, wrap(async (req, res) => {
    const session = await ownSession(req);
    const after = req.query.after === undefined ? 0 : Number(req.query.after);
    if (!Number.isSafeInteger(after) || after < 0) fail(400, 'after phải là số nguyên không âm');
    const events = await getDeps().store.listDebugEvents(session.code, after, MAX_PAGE);
    res.set('Cache-Control', 'no-store').json({ session: publicSession(session), events, more: events.length === MAX_PAGE });
  }));

  router.delete('/sessions/:code', ...canView, wrap(async (req, res) => {
    const session = await ownSession(req);
    await getDeps().store.deleteDebugSession(session.code);
    res.status(204).end();
  }));

  // No hub login here: a dev build of a mini app sends events with the pairing code.
  router.post('/ingest/:code', wrap(async (req, res) => {
    const { store, now } = getDeps();
    const at = now();
    const session = await openSession(String(req.params.code).toUpperCase(), at);
    const body = isObject(req.body) ? req.body : fail(400, 'Body phải là JSON object { events: [...] }');
    const list = Array.isArray(body.events) ? body.events : [body];
    if (list.length > MAX_BATCH) fail(413, `Tối đa ${MAX_BATCH} sự kiện mỗi lần gửi`);
    const room = MAX_EVENTS_PER_SESSION - (session.event_count ?? 0);
    if (room <= 0) fail(429, `Phiên đã đủ ${MAX_EVENTS_PER_SESSION} sự kiện. Hãy mở phiên mới`);
    const rows = list.map(event => normaliseEvent(event, at)).filter(Boolean).slice(0, room).map(row => ({ ...row, code: session.code }));
    const hello = rows.findLast(row => row.type === 'hello');
    if (rows.length) await store.addDebugEvents(rows);
    await store.updateDebugSession(session.code, {
      event_count: (session.event_count ?? 0) + rows.length,
      ...(hello && isObject(hello.data) ? { client: hello.data } : {})
    });
    res.status(202).json({ accepted: rows.length, dropped: list.length - rows.length });
  }));

  return router;
}
