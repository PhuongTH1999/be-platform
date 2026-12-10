import test from 'node:test';
import assert from 'node:assert/strict';
import { generateKeyPairSync, randomUUID, sign } from 'node:crypto';
import express from 'express';
import { createHubRouter, createAuthMiddleware, hubErrorHandler, ConfigError } from '../hub-access/src/routes.js';
import { createGoogleVerifier, GoogleTokenError } from '../hub-access/src/google.js';
import { createSessions } from '../hub-access/src/session.js';
import { canSetLevel, canChangeRole, canManageMember, levelFor } from '../hub-access/src/access.js';

const OWNER = 'phuong.tran18@mservice.com.vn';
const SECRET = 'test-secret-that-is-long-enough-1234567890';

function memoryStore() {
  const users = new Map(); let access = []; const requests = new Map(); const auditLog = [];
  const modules = [
    { id: 'cornerstone', name: 'Cornerstone', status: 'live', sort_order: 1 },
    { id: 'promotion', name: 'Promotion', status: 'planned', sort_order: 2 }
  ];
  const tools = [{ id: 'cornerstone.docs', module_id: 'cornerstone', name: 'Docs', min_level: 'view', sort_order: 1 }];
  const clone = value => value && structuredClone(value);
  return {
    users, auditLog,
    async findUserByEmail(email) { return clone([...users.values()].find(user => user.email === email) || null); },
    async getUser(id) { return clone(users.get(id) || null); },
    async listUsers() { return [...users.values()].map(clone); },
    async createUsers(rows) {
      return rows.map(row => {
        if ([...users.values()].some(user => user.email === row.email || (row.hub_role === 'owner' && user.hub_role === 'owner'))) throw { code: '23505' };
        const user = { id: randomUUID(), name: null, picture: null, expires_at: null, created_at: new Date().toISOString(), last_login_at: null, ...row };
        users.set(user.id, user); return clone(user);
      });
    },
    async updateUser(id, patch) { if (!users.has(id)) return null; Object.assign(users.get(id), patch); return clone(users.get(id)); },
    async deleteUser(id) { const user = users.get(id); users.delete(id); access = access.filter(row => row.user_id !== id); return user ? { id } : null; },
    async listAccess(userId) { return access.filter(row => !userId || row.user_id === userId).map(clone); },
    async setAccess(row) { access = access.filter(r => !(r.user_id === row.user_id && r.module_id === row.module_id)); access.push({ ...row }); },
    async removeAccess(userId, moduleId) { access = access.filter(r => !(r.user_id === userId && r.module_id === moduleId)); },
    async listModules() { return clone(modules); },
    async listTools() { return clone(tools); },
    async latestRequest(email) { return clone([...requests.values()].filter(r => r.email === email).at(-1) || null); },
    async getRequest(id) { return clone(requests.get(id) || null); },
    async listRequests(status) { return [...requests.values()].filter(r => r.status === status).map(clone); },
    async createRequest(row) { const request = { id: randomUUID(), created_at: new Date().toISOString(), ...row }; requests.set(request.id, request); return clone(request); },
    async updateRequest(id, patch) { Object.assign(requests.get(id), patch); return clone(requests.get(id)); },
    async closePendingRequests(emails, patch) { for (const r of requests.values()) if (emails.includes(r.email) && r.status === 'pending') Object.assign(r, patch); },
    async audit(entry) { auditLog.push(entry); },
    async listAudit(limit) { return auditLog.slice(-limit).reverse(); }
  };
}

async function start(store = memoryStore()) {
  const sessions = createSessions({ secret: SECRET });
  // Fake Google: the credential is "google:<email>".
  const verifyGoogle = async credential => {
    if (!credential.startsWith('google:')) throw new GoogleTokenError('bad');
    return { email: credential.slice(7).toLowerCase(), name: 'Tên', picture: null };
  };
  const deps = { store, verifyGoogle, sessions, ownerEmail: OWNER, now: () => new Date() };
  const app = express(); app.use(express.json()); app.use('/api/hub', createHubRouter(() => deps));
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
  const login = async email => (await call('/auth/google', { method: 'POST', body: { credential: `google:${email}` } })).body;
  return { store, call, login, close: () => new Promise(resolve => server.close(resolve)) };
}

test('sign-in: owner bootstrap, unknown people get not_member, bad tokens are refused', async () => {
  const hub = await start();
  try {
    const owner = await hub.login(OWNER.toUpperCase());
    assert.equal(owner.state, 'active');
    assert.equal(owner.user.hub_role, 'owner');
    assert.deepEqual(owner.access, { cornerstone: 'manage', promotion: 'manage' });
    assert.equal(typeof owner.token, 'string');

    const stranger = await hub.login('someone@gmail.com');
    assert.equal(stranger.state, 'not_member');
    assert.equal(stranger.user, null);
    assert.deepEqual(stranger.access, { cornerstone: 'none', promotion: 'none' });
    assert.equal((await hub.call('/members', { token: stranger.token })).status, 403);

    assert.equal((await hub.call('/auth/google', { method: 'POST', body: { credential: 'forged' } })).status, 401);
    assert.equal((await hub.call('/auth/google', { method: 'POST', body: {} })).status, 400);
    assert.equal((await hub.call('/auth/me')).status, 401);
    assert.equal((await hub.call('/auth/me', { token: owner.token.slice(0, -2) + 'xx' })).status, 401);
    const me = await hub.call('/auth/me', { token: owner.token });
    assert.equal(me.status, 200); assert.equal(me.body.user.email, OWNER);
    // A second account with the owner email cannot appear: there is only one owner.
    assert.equal([...hub.store.users.values()].filter(user => user.hub_role === 'owner').length, 1);
  } finally { await hub.close(); }
});

test('owner adds members with levels; members and managers are limited', async () => {
  const hub = await start();
  try {
    const owner = await hub.login(OWNER);
    const add = await hub.call('/members', { method: 'POST', token: owner.token, body: {
      emails: ['Binh@gmail.com', 'chi@mservice.com.vn', 'binh@gmail.com'], access: { cornerstone: 'edit' }
    } });
    assert.equal(add.status, 201);
    assert.deepEqual(add.body.added.map(user => user.email), ['binh@gmail.com', 'chi@mservice.com.vn']);
    const again = await hub.call('/members', { method: 'POST', token: owner.token, body: { emails: ['binh@gmail.com'] } });
    assert.deepEqual(again.body.skipped, ['binh@gmail.com']);
    for (const body of [{ emails: [] }, { emails: ['not-an-email'] }, { emails: ['a@b.co'], access: { nope: 'view' } }, { emails: ['a@b.co'], access: { cornerstone: 'god' } }, { emails: ['a@b.co'], hub_role: 'owner' }]) {
      assert.equal((await hub.call('/members', { method: 'POST', token: owner.token, body })).status, 400, JSON.stringify(body));
    }

    const binh = await hub.login('binh@gmail.com');
    assert.equal(binh.state, 'active');
    assert.deepEqual(binh.access, { cornerstone: 'edit', promotion: 'none' });
    assert.equal((await hub.call('/members', { token: binh.token })).status, 403);

    const list = await hub.call('/members', { token: owner.token });
    const chi = list.body.members.find(member => member.email === 'chi@mservice.com.vn');
    const binhId = list.body.members.find(member => member.email === 'binh@gmail.com').id;

    // Make Binh manager of Cornerstone, then check what a manager may do.
    assert.equal((await hub.call(`/members/${binhId}/access/cornerstone`, { method: 'PUT', token: owner.token, body: { level: 'manage' } })).status, 200);
    assert.equal((await hub.call('/members', { token: binh.token })).status, 200);
    assert.equal((await hub.call(`/members/${chi.id}/access/cornerstone`, { method: 'PUT', token: binh.token, body: { level: 'view' } })).status, 200);
    assert.equal((await hub.call(`/members/${chi.id}/access/cornerstone`, { method: 'PUT', token: binh.token, body: { level: 'manage' } })).status, 403);
    assert.equal((await hub.call(`/members/${chi.id}/access/promotion`, { method: 'PUT', token: binh.token, body: { level: 'view' } })).status, 403);
    assert.equal((await hub.call(`/members/${binhId}/access/cornerstone`, { method: 'PUT', token: binh.token, body: { level: 'edit' } })).status, 403);
    assert.equal((await hub.call(`/members/${chi.id}`, { method: 'DELETE', token: binh.token })).status, 403);
    const managerAdd = await hub.call('/members', { method: 'POST', token: binh.token, body: { emails: ['dung@gmail.com'], access: { cornerstone: 'view' } } });
    assert.equal(managerAdd.status, 201);
    assert.equal((await hub.call('/members', { method: 'POST', token: binh.token, body: { emails: ['e@gmail.com'], access: { promotion: 'view' } } })).status, 403);
    assert.equal((await hub.call('/members', { method: 'POST', token: binh.token, body: { emails: ['e@gmail.com'], hub_role: 'admin' } })).status, 403);

    // Removing a member takes effect on the next request, even with a valid session.
    assert.equal((await hub.call(`/members/${binhId}`, { method: 'DELETE', token: owner.token })).status, 204);
    assert.equal((await hub.call('/members', { token: binh.token })).status, 403);
    assert.equal((await hub.call('/auth/me', { token: binh.token })).body.state, 'not_member');
    assert.ok(hub.store.auditLog.some(entry => entry.action === 'member.remove' && entry.target === 'binh@gmail.com'));
  } finally { await hub.close(); }
});

test('roles: only the owner manages admins, nobody edits the owner', async () => {
  const hub = await start();
  try {
    const owner = await hub.login(OWNER);
    await hub.call('/members', { method: 'POST', token: owner.token, body: { emails: ['an@gmail.com'], hub_role: 'admin' } });
    await hub.call('/members', { method: 'POST', token: owner.token, body: { emails: ['giang@gmail.com'], access: { promotion: 'view' } } });
    const admin = await hub.login('an@gmail.com');
    assert.deepEqual(admin.access, { cornerstone: 'manage', promotion: 'manage' });
    const { members } = (await hub.call('/members', { token: admin.token })).body;
    const id = email => members.find(member => member.email === email).id;

    assert.equal((await hub.call(`/members/${id('giang@gmail.com')}`, { method: 'PATCH', token: admin.token, body: { hub_role: 'admin' } })).status, 403);
    assert.equal((await hub.call(`/members/${id(OWNER)}`, { method: 'DELETE', token: admin.token })).status, 403);
    assert.equal((await hub.call(`/members/${id(OWNER)}`, { method: 'DELETE', token: owner.token })).status, 403);
    assert.equal((await hub.call(`/members/${id('an@gmail.com')}`, { method: 'PATCH', token: admin.token, body: { status: 'disabled' } })).status, 403);
    assert.equal((await hub.call(`/members/${id('giang@gmail.com')}`, { method: 'PATCH', token: admin.token, body: { status: 'disabled' } })).status, 200);
    assert.equal((await hub.call(`/members/${id('giang@gmail.com')}`, { method: 'PATCH', token: admin.token, body: { expires_at: '2000-01-01' } })).status, 400);
    assert.equal((await hub.call(`/members/${id('giang@gmail.com')}`, { method: 'PATCH', token: admin.token, body: { name: 'x' } })).status, 400);
    assert.equal((await hub.call(`/members/${id('an@gmail.com')}`, { method: 'PATCH', token: owner.token, body: { hub_role: 'member' } })).status, 200);
    assert.equal((await hub.call('/members', { token: admin.token })).status, 403);
    assert.equal((await hub.call('/audit', { token: owner.token })).status, 200);
    assert.equal((await hub.call('/members/not-a-uuid', { method: 'DELETE', token: owner.token })).status, 400);
  } finally { await hub.close(); }
});

test('access requests: a stranger asks, the owner approves; expired members can ask again', async () => {
  const hub = await start();
  try {
    const owner = await hub.login(OWNER);
    const lan = await hub.login('lan@gmail.com');
    assert.equal((await hub.call('/access-requests', { method: 'POST', token: lan.token, body: { modules: [] } })).status, 400);
    assert.equal((await hub.call('/access-requests', { method: 'POST', token: lan.token, body: { modules: ['nope'] } })).status, 400);
    const sent = await hub.call('/access-requests', { method: 'POST', token: lan.token, body: { modules: ['cornerstone'], reason: 'QC' } });
    assert.equal(sent.status, 201);
    const resent = await hub.call('/access-requests', { method: 'POST', token: lan.token, body: { modules: ['cornerstone', 'promotion'] } });
    assert.equal(resent.body.request.id, sent.body.request.id, 'one pending request per person');
    assert.equal((await hub.call('/auth/me', { token: lan.token })).body.request.status, 'pending');

    const pending = (await hub.call('/access-requests', { token: owner.token })).body.requests;
    assert.equal(pending.length, 1);
    const approve = await hub.call(`/access-requests/${pending[0].id}/approve`, { method: 'POST', token: owner.token, body: { access: { cornerstone: 'view' } } });
    assert.equal(approve.status, 200);
    assert.equal((await hub.call(`/access-requests/${pending[0].id}/approve`, { method: 'POST', token: owner.token, body: {} })).status, 409);
    const me = (await hub.call('/auth/me', { token: lan.token })).body;
    assert.equal(me.state, 'active'); assert.equal(me.access.cornerstone, 'view');
    assert.equal((await hub.call('/access-requests', { method: 'POST', token: lan.token, body: { modules: ['promotion'] } })).status, 409);

    // Expire Lan, then she asks again and is reactivated.
    const member = [...hub.store.users.values()].find(user => user.email === 'lan@gmail.com');
    member.expires_at = '2001-01-01T00:00:00.000Z';
    assert.equal((await hub.call('/auth/me', { token: lan.token })).body.state, 'expired');
    const again = await hub.call('/access-requests', { method: 'POST', token: lan.token, body: { modules: ['cornerstone'] } });
    assert.equal(again.status, 201);
    assert.equal((await hub.call(`/access-requests/${again.body.request.id}/approve`, { method: 'POST', token: owner.token, body: { access: { cornerstone: 'edit' } } })).status, 200);
    const back = (await hub.call('/auth/me', { token: lan.token })).body;
    assert.equal(back.state, 'active'); assert.equal(back.access.cornerstone, 'edit');

    const minh = await hub.login('minh@gmail.com');
    const request = await hub.call('/access-requests', { method: 'POST', token: minh.token, body: { modules: ['promotion'] } });
    assert.equal((await hub.call(`/access-requests/${request.body.request.id}/reject`, { method: 'POST', token: owner.token })).status, 204);
    assert.equal((await hub.call('/auth/me', { token: minh.token })).body.request.status, 'rejected');
    const cancelSent = await hub.call('/access-requests', { method: 'POST', token: minh.token, body: { modules: ['promotion'] } });
    assert.equal(cancelSent.status, 201);
    assert.equal((await hub.call('/access-requests/mine', { method: 'DELETE', token: minh.token })).status, 204);
    assert.equal((await hub.call('/access-requests/mine', { method: 'DELETE', token: minh.token })).status, 404);
  } finally { await hub.close(); }
});

test('requireAccess protects routes of other projects; missing config answers 503', async () => {
  const store = memoryStore();
  const sessions = createSessions({ secret: SECRET });
  const [owner, viewer] = await store.createUsers([
    { email: OWNER, hub_role: 'owner', status: 'active' }, { email: 'v@gmail.com', hub_role: 'member', status: 'active' }
  ]);
  await store.setAccess({ user_id: viewer.id, module_id: 'cornerstone', level: 'view' });
  const deps = { store, sessions, now: () => new Date() };
  const { requireAccess } = createAuthMiddleware(() => deps);
  const app = express();
  app.patch('/edit', ...requireAccess('cornerstone', 'edit'), (_req, res) => res.json({ ok: true }));
  app.use('/broken', createHubRouter(() => { throw new ConfigError('Missing GOOGLE_CLIENT_ID'); }));
  app.use(hubErrorHandler);
  const server = app.listen(0, '127.0.0.1');
  await new Promise(resolve => server.once('listening', resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  const patch = token => fetch(base + '/edit', { method: 'PATCH', headers: token ? { Authorization: `Bearer ${token}` } : {} });
  try {
    assert.equal((await patch()).status, 401);
    assert.equal((await patch(sessions.issue({ email: 'v@gmail.com' }))).status, 403);
    assert.equal((await patch(sessions.issue({ email: OWNER }))).status, 200);
    assert.equal(owner.hub_role, 'owner');
    const broken = await fetch(base + '/broken/auth/me', { headers: { Authorization: 'Bearer x' } });
    assert.equal(broken.status, 503);
    assert.doesNotMatch(await broken.text(), /GOOGLE_CLIENT_ID/);
  } finally { await new Promise(resolve => server.close(resolve)); }
});

test('permission rules', () => {
  const now = new Date();
  const owner = { id: 'o', hub_role: 'owner', status: 'active' };
  const admin = { id: 'a', hub_role: 'admin', status: 'active' };
  const manager = { id: 'm', hub_role: 'member', status: 'active' };
  const member = { id: 'x', hub_role: 'member', status: 'active' };
  const rows = [{ user_id: 'm', module_id: 'cornerstone', level: 'manage' }];
  assert.equal(levelFor({ ...member, expires_at: '2000-01-01' }, [], 'cornerstone', now), 'none');
  assert.equal(levelFor({ ...admin, status: 'disabled' }, [], 'cornerstone', now), 'none');
  assert.equal(canSetLevel({ actor: manager, actorRows: rows, target: member, moduleId: 'cornerstone', level: 'edit', now }), true);
  assert.equal(canSetLevel({ actor: manager, actorRows: rows, target: member, moduleId: 'cornerstone', currentLevel: 'manage', level: 'view', now }), false);
  assert.equal(canSetLevel({ actor: admin, actorRows: [], target: admin, moduleId: 'cornerstone', level: 'view', now }), false);
  assert.equal(canChangeRole({ actor: admin, target: member, role: 'admin', now }), false);
  assert.equal(canChangeRole({ actor: owner, target: member, role: 'owner', now }), false);
  assert.equal(canManageMember({ actor: admin, target: admin, now }), false);
  assert.equal(canManageMember({ actor: owner, target: admin, now }), true);
});

test('Google ID token verification', async () => {
  const { privateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
  const jwk = { ...publicKey.export({ format: 'jwk' }), kid: 'k1', alg: 'RS256', use: 'sig' };
  let fetches = 0;
  const fetchImpl = async () => { fetches++; return new Response(JSON.stringify({ keys: [jwk] }), { headers: { 'cache-control': 'public, max-age=600' } }); };
  const at = Date.now();
  const verify = createGoogleVerifier({ clientId: 'client-1', fetchImpl, now: () => at });
  const b64 = value => Buffer.from(JSON.stringify(value)).toString('base64url');
  const token = (claims, { kid = 'k1', key = privateKey } = {}) => {
    const head = `${b64({ alg: 'RS256', kid, typ: 'JWT' })}.${b64(claims)}`;
    return `${head}.${sign('RSA-SHA256', Buffer.from(head), key).toString('base64url')}`;
  };
  const good = { iss: 'https://accounts.google.com', aud: 'client-1', exp: Math.floor(at / 1000) + 600, iat: Math.floor(at / 1000), email: 'Lan@Gmail.com', email_verified: true, name: 'Lan' };

  assert.deepEqual(await verify(token(good)), { email: 'lan@gmail.com', name: 'Lan', picture: null });
  await verify(token(good));
  assert.equal(fetches, 1, 'keys are cached');
  const other = generateKeyPairSync('rsa', { modulusLength: 2048 }).privateKey;
  for (const bad of [
    token({ ...good, aud: 'someone-else' }),
    token({ ...good, iss: 'evil.example' }),
    token({ ...good, exp: Math.floor(at / 1000) - 3600 }),
    token({ ...good, email_verified: false }),
    token(good, { key: other }),
    token(good, { kid: 'unknown' }),
    'a.b', 'not a token'
  ]) {
    await assert.rejects(verify(bad), GoogleTokenError);
  }
  await assert.rejects(createGoogleVerifier({ clientId: '', fetchImpl })(token(good)), /GOOGLE_CLIENT_ID/);
});

test('sessions expire and reject tampering', () => {
  let at = Date.now();
  const sessions = createSessions({ secret: SECRET, ttlSeconds: 60, now: () => at });
  const token = sessions.issue({ email: 'a@b.co', name: 'A' });
  assert.equal(sessions.verify(token).email, 'a@b.co');
  assert.throws(() => createSessions({ secret: 'short' }), /32/);
  assert.throws(() => createSessions({ secret: SECRET.replace('test', 'diff') }).verify(token));
  const [h, p, s] = token.split('.');
  const forged = Buffer.from(JSON.stringify({ sub: 'owner@x.co', exp: 9e9 })).toString('base64url');
  assert.throws(() => sessions.verify(`${h}.${forged}.${s}`));
  assert.throws(() => sessions.verify(`${h}.${p}`));
  at += 61_000;
  assert.throws(() => sessions.verify(token), /expired/);
});

test('module managers only see and review requests and members of their own modules', async () => {
  const hub = await start();
  try {
    const owner = await hub.login(OWNER);
    await hub.call('/members', { method: 'POST', token: owner.token, body: { emails: ['promo.lead@gmail.com'], access: { promotion: 'manage' } } });
    await hub.call('/members', { method: 'POST', token: owner.token, body: { emails: ['cns.dev@gmail.com'], access: { cornerstone: 'edit' } } });
    await hub.call('/members', { method: 'POST', token: owner.token, body: { emails: ['promo.qc@gmail.com'], access: { promotion: 'view' } } });
    const lead = await hub.login('promo.lead@gmail.com');

    const seen = (await hub.call('/members', { token: lead.token })).body.members.map(member => member.email);
    assert.deepEqual(seen.sort(), ['promo.lead@gmail.com', 'promo.qc@gmail.com']);

    const cnsAsker = await hub.login('x@gmail.com');
    const cnsRequest = (await hub.call('/access-requests', { method: 'POST', token: cnsAsker.token, body: { modules: ['cornerstone'] } })).body.request;
    const bothAsker = await hub.login('y@gmail.com');
    const bothRequest = (await hub.call('/access-requests', { method: 'POST', token: bothAsker.token, body: { modules: ['cornerstone', 'promotion'] } })).body.request;

    const listed = (await hub.call('/access-requests', { token: lead.token })).body.requests.map(request => request.id);
    assert.deepEqual(listed, [bothRequest.id]);
    assert.equal((await hub.call('/access-requests', { token: owner.token })).body.requests.length, 2);
    assert.equal((await hub.call(`/access-requests/${cnsRequest.id}/reject`, { method: 'POST', token: lead.token })).status, 404);
    assert.equal((await hub.call(`/access-requests/${cnsRequest.id}/approve`, { method: 'POST', token: lead.token, body: { access: { promotion: 'view' } } })).status, 404);
    assert.equal((await hub.call(`/access-requests/${bothRequest.id}/approve`, { method: 'POST', token: lead.token, body: { access: { cornerstone: 'view' } } })).status, 403);
    assert.equal((await hub.call(`/access-requests/${bothRequest.id}/approve`, { method: 'POST', token: lead.token, body: { access: { promotion: 'view' } } })).status, 200);
    assert.equal((await hub.call('/auth/me', { token: bothAsker.token })).body.access.promotion, 'view');

    // Editing a pending request does not add audit rows.
    const before = hub.store.auditLog.length;
    await hub.call('/access-requests', { method: 'POST', token: cnsAsker.token, body: { modules: ['cornerstone'], reason: 'again' } });
    assert.equal(hub.store.auditLog.length, before);
  } finally { await hub.close(); }
});

test('Google verifier refuses tokens whose header is not an object', async () => {
  const verify = createGoogleVerifier({ clientId: 'c', fetchImpl: async () => { throw new Error('should not fetch'); } });
  const part = value => Buffer.from(JSON.stringify(value)).toString('base64url');
  await assert.rejects(verify(`${part(null)}.${part({})}.sig`), GoogleTokenError);
  await assert.rejects(verify(`${part({ alg: 'RS256', kid: 'k' })}.${part(7)}.sig`), GoogleTokenError);
});
