import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import express from 'express';
import { createHubRouter } from '../hub-access/src/routes.js';
import { createSessions } from '../hub-access/src/session.js';
import { MAX_BATCH, MAX_EVENT_BYTES, newCode, normaliseEvent } from '../hub-access/src/debug.js';

const OWNER = 'owner@example.com';
const SECRET = 'test-secret-that-is-long-enough-1234567890';

function memoryStore() {
  const users = new Map(); const sessions = new Map(); let events = []; let nextId = 1;
  const modules = [{ id: 'miniapp', name: 'Miniapp', status: 'beta', sort_order: 4 }];
  const clone = value => value && structuredClone(value);
  return {
    sessions, users, modules,
    async findUserByEmail(email) { return clone([...users.values()].find(u => u.email === email) || null); },
    async createUsers(rows) { return rows.map(row => { const u = { id: randomUUID(), expires_at: null, ...row }; users.set(u.id, u); return clone(u); }); },
    async updateUser(id, patch) { Object.assign(users.get(id), patch); return clone(users.get(id)); },
    async listModules() { return clone(modules); },
    async listTools() { return []; },
    async latestRequest() { return null; },
    async audit() {},
    async createDebugSession(row) {
      if (sessions.has(row.code)) throw { code: '23505' };
      const s = { created_at: new Date().toISOString(), ...row }; sessions.set(row.code, s); return clone(s);
    },
    async getDebugSession(code) { return clone(sessions.get(code) || null); },
    async listDebugSessions(email, nowIso) { return [...sessions.values()].filter(s => s.owner_email === email && s.expires_at > nowIso).map(clone); },
    async updateDebugSession(code, patch) { Object.assign(sessions.get(code), patch); },
    async deleteDebugSession(code) { sessions.delete(code); events = events.filter(e => e.code !== code); },
    async deleteExpiredDebugSessions(nowIso) { for (const [code, s] of sessions) if (s.expires_at <= nowIso) sessions.delete(code); },
    async addDebugEvents(rows) { for (const row of rows) events.push({ id: nextId++, ...row }); },
    async listDebugEvents(code, after, limit) { return events.filter(e => e.code === code && e.id > after).slice(0, limit).map(({ code: _c, ...e }) => clone(e)); }
  };
}

async function start() {
  const store = memoryStore();
  let clock = new Date('2026-12-11T00:00:00Z');
  const deps = {
    store, sessions: createSessions({ secret: SECRET }), ownerEmail: OWNER, now: () => clock,
    verifyGoogle: async credential => ({ email: credential.slice(7).toLowerCase(), name: 'Tên', picture: null })
  };
  const app = express(); app.use(express.json({ limit: '1mb' })); app.use('/api/hub', createHubRouter(() => deps));
  const server = app.listen(0, '127.0.0.1');
  await new Promise(resolve => server.once('listening', resolve));
  const base = `http://127.0.0.1:${server.address().port}/api/hub`;
  const call = async (path, { method = 'GET', token, body } = {}) => {
    const response = await fetch(base + path, {
      method, headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}) },
      body: body === undefined ? undefined : JSON.stringify(body)
    });
    const text = await response.text();
    return { status: response.status, body: text ? JSON.parse(text) : null };
  };
  const login = async email => (await call('/auth/google', { method: 'POST', body: { credential: `google:${email}` } })).body.token;
  const addMember = (email, patch = {}) => store.createUsers([{ email, hub_role: 'member', status: 'active', ...patch }]);
  return { store, call, login, addMember, tick: ms => { clock = new Date(clock.getTime() + ms); }, close: () => new Promise(resolve => server.close(resolve)) };
}

test('pairing codes use an unambiguous alphabet', () => {
  for (let i = 0; i < 200; i++) assert.match(newCode(), /^[A-HJKMNP-Z2-9]{3}-[A-HJKMNP-Z2-9]{3}$/);
});

test('events are normalised: unknown type becomes log, huge data is replaced, bad input dropped', () => {
  const at = new Date('2026-12-11T00:00:00Z');
  assert.equal(normaliseEvent({ type: 'weird', name: 'x' }, at).type, 'log');
  assert.equal(normaliseEvent({ type: 'api', at: Date.parse('2026-12-11T00:00:01Z') }, at).at, '2026-12-11T00:00:01.000Z');
  assert.deepEqual(normaliseEvent({ type: 'log', data: 'x'.repeat(MAX_EVENT_BYTES + 10) }, at).data, { truncated: true, bytes: MAX_EVENT_BYTES + 12 });
  assert.equal(normaliseEvent('nope', at), null);
  assert.equal(normaliseEvent({ type: 'api', durationMs: -5 }, at).duration_ms, null);
});

test('session flow: create, ingest without login, poll with after, end', async () => {
  const hub = await start();
  try {
    const token = await hub.login(OWNER);
    const created = await hub.call('/debug/sessions', { method: 'POST', token, body: { label: 'Bill test' } });
    assert.equal(created.status, 201);
    const { code } = created.body.session;
    assert.match(code, /^[A-Z2-9]{3}-[A-Z2-9]{3}$/);

    const sent = await hub.call(`/debug/ingest/${code.toLowerCase()}`, { method: 'POST', body: { events: [
      { type: 'hello', name: 'vn.momo.bill', data: { device: 'Pixel 7', appVersion: '5.18.0' } },
      { type: 'api', name: 'GET /bill', status: '200', durationMs: 241, data: { response: { status: 200 } } },
      'garbage'
    ] } });
    assert.deepEqual(sent.body, { accepted: 2, dropped: 1 });

    const first = await hub.call(`/debug/sessions/${code}/events`, { token });
    assert.equal(first.status, 200);
    assert.equal(first.body.events.length, 2);
    assert.deepEqual(first.body.session.client, { device: 'Pixel 7', appVersion: '5.18.0' });
    assert.equal(first.body.session.event_count, 2);
    const last = first.body.events.at(-1).id;
    await hub.call(`/debug/ingest/${code}`, { method: 'POST', body: { type: 'log', name: 'hello again' } });
    const next = await hub.call(`/debug/sessions/${code}/events?after=${last}`, { token });
    assert.deepEqual(next.body.events.map(e => e.name), ['hello again']);

    assert.equal((await hub.call('/debug/sessions', { token })).body.sessions.length, 1);
    assert.equal((await hub.call(`/debug/sessions/${code}`, { method: 'DELETE', token })).status, 204);
    assert.equal((await hub.call(`/debug/ingest/${code}`, { method: 'POST', body: { type: 'log' } })).status, 404);
  } finally { await hub.close(); }
});

test('access: any active member while the module is open; sessions are private to their owner; codes expire', async () => {
  const hub = await start();
  try {
    await hub.addMember('disabled@example.com', { status: 'disabled' });
    await hub.addMember('viewer@example.com');
    await hub.addMember('other@example.com');
    for (const email of ['disabled@example.com', 'stranger@example.com']) {
      assert.equal((await hub.call('/debug/sessions', { method: 'POST', token: await hub.login(email) })).status, 403);
    }
    assert.equal((await hub.call('/debug/sessions', { method: 'POST' })).status, 401);

    const viewer = await hub.login('viewer@example.com');
    const { code } = (await hub.call('/debug/sessions', { method: 'POST', token: viewer })).body.session;
    const other = await hub.login('other@example.com');
    assert.equal((await hub.call(`/debug/sessions/${code}/events`, { token: other })).status, 404);
    // The owner of the hub sees everyone's sessions
    const owner = await hub.login(OWNER);
    assert.equal((await hub.call(`/debug/sessions/${code}/events`, { token: owner })).status, 200);

    // Planned again: closed for members, open for the owner.
    hub.store.modules[0].status = 'planned';
    assert.equal((await hub.call(`/debug/sessions/${code}/events`, { token: viewer })).status, 403);
    assert.equal((await hub.call(`/debug/sessions/${code}/events`, { token: owner })).status, 200);
    hub.store.modules[0].status = 'beta';

    hub.tick(4 * 3600_000 + 1);
    assert.equal((await hub.call(`/debug/ingest/${code}`, { method: 'POST', body: { type: 'log' } })).status, 404);
    assert.equal((await hub.call(`/debug/sessions/${code}/events`, { token: viewer })).status, 404);
  } finally { await hub.close(); }
});

test('limits: batch size, malformed codes, open sessions per user', async () => {
  const hub = await start();
  try {
    const token = await hub.login(OWNER);
    const { code } = (await hub.call('/debug/sessions', { method: 'POST', token })).body.session;
    const tooMany = Array.from({ length: MAX_BATCH + 1 }, () => ({ type: 'log' }));
    assert.equal((await hub.call(`/debug/ingest/${code}`, { method: 'POST', body: { events: tooMany } })).status, 413);
    assert.equal((await hub.call('/debug/ingest/not-a-code', { method: 'POST', body: { type: 'log' } })).status, 404);
    for (let i = 0; i < 4; i++) await hub.call('/debug/sessions', { method: 'POST', token });
    assert.equal((await hub.call('/debug/sessions', { method: 'POST', token })).status, 429);
  } finally { await hub.close(); }
});
