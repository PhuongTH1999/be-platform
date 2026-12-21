import test from 'node:test';
import assert from 'node:assert/strict';
import { generateKeyPairSync, randomUUID, sign } from 'node:crypto';
import express from 'express';
import { createHubRouter, createAuthMiddleware, hubErrorHandler, ConfigError } from '../hub-access/src/routes.js';
import { createGoogleVerifier, GoogleTokenError } from '../hub-access/src/google.js';
import { createSessions } from '../hub-access/src/session.js';
import { canChangeRole, canManageMember, levelFor } from '../hub-access/src/access.js';

const OWNER = 'phuong.tran18@mservice.com.vn';
const SECRET = 'test-secret-that-is-long-enough-1234567890';

const ALL_MANAGE = { cornerstone: 'manage', promotion: 'manage', automation: 'manage' };
const MEMBER_ACCESS = { cornerstone: 'edit', promotion: 'none', automation: 'edit' };
const NO_ACCESS = { cornerstone: 'none', promotion: 'none', automation: 'none' };

// No hub_module_access here: any code that still reads or writes levels per module fails.
function memoryStore() {
  const users = new Map(); const requests = new Map(); const auditLog = [];
  const modules = [
    { id: 'cornerstone', name: 'Cornerstone', status: 'live', sort_order: 1 },
    { id: 'promotion', name: 'Promotion', status: 'planned', sort_order: 2 },
    { id: 'automation', name: 'Automation', status: 'beta', sort_order: 3 }
  ];
  const tools = [{ id: 'cornerstone.docs', module_id: 'cornerstone', name: 'Docs', min_level: 'view', sort_order: 1 }];
  const clone = value => value && structuredClone(value);
  return {
    users, auditLog, requests, modules,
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
    async deleteUser(id) { const user = users.get(id); users.delete(id); return user ? { id } : null; },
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
    assert.deepEqual(owner.access, ALL_MANAGE);
    assert.equal(typeof owner.token, 'string');

    const stranger = await hub.login('someone@gmail.com');
    assert.equal(stranger.state, 'not_member');
    assert.equal(stranger.user, null);
    assert.deepEqual(stranger.access, NO_ACCESS);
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

test('owner and admins add members; a member cannot manage anyone', async () => {
  const hub = await start();
  try {
    const owner = await hub.login(OWNER);
    const add = await hub.call('/members', { method: 'POST', token: owner.token, body: { emails: ['Binh@gmail.com', 'chi@mservice.com.vn', 'binh@gmail.com'] } });
    assert.equal(add.status, 201);
    assert.deepEqual(add.body.added.map(user => [user.email, user.hub_role]), [['binh@gmail.com', 'member'], ['chi@mservice.com.vn', 'member']]);
    const again = await hub.call('/members', { method: 'POST', token: owner.token, body: { emails: ['binh@gmail.com'] } });
    assert.deepEqual(again.body.skipped, ['binh@gmail.com']);
    for (const body of [{ emails: [] }, { emails: ['not-an-email'] }, { emails: ['a@b.co'], hub_role: 'owner' }]) {
      assert.equal((await hub.call('/members', { method: 'POST', token: owner.token, body })).status, 400, JSON.stringify(body));
    }

    const binh = await hub.login('binh@gmail.com');
    assert.equal(binh.state, 'active');
    assert.deepEqual(binh.access, MEMBER_ACCESS);

    const list = (await hub.call('/members', { token: owner.token })).body;
    assert.deepEqual(list.permissions, { hub_role: 'owner', managed: ['cornerstone', 'promotion', 'automation'] });
    const idOf = email => list.members.find(member => member.email === email).id;
    assert.deepEqual(list.members.find(member => member.email === 'binh@gmail.com').access, MEMBER_ACCESS);
    assert.deepEqual(list.members.find(member => member.email === OWNER).access, ALL_MANAGE);

    const asker = await hub.login('asker@gmail.com');
    const request = (await hub.call('/access-requests', { method: 'POST', token: asker.token, body: {} })).body.request;
    const chi = idOf('chi@mservice.com.vn');
    for (const [method, path, body] of [
      ['GET', '/members'], ['POST', '/members', { emails: ['e@gmail.com'] }], ['PATCH', `/members/${chi}`, { status: 'disabled' }],
      ['PATCH', `/members/${chi}`, { hub_role: 'admin' }], ['DELETE', `/members/${chi}`], ['PUT', `/members/${chi}/access/cornerstone`, { level: 'view' }],
      ['GET', '/access-requests'], ['POST', `/access-requests/${request.id}/approve`, {}], ['POST', `/access-requests/${request.id}/reject`], ['GET', '/audit']
    ]) assert.equal((await hub.call(path, { method, token: binh.token, body })).status, 403, `${method} ${path}`);
    assert.equal(hub.store.users.size, 3);
    assert.equal(hub.store.requests.get(request.id).status, 'pending');

    // Removing a member takes effect on the next request, even with a valid session.
    assert.equal((await hub.call(`/members/${idOf('binh@gmail.com')}`, { method: 'DELETE', token: owner.token })).status, 204);
    const gone = (await hub.call('/auth/me', { token: binh.token })).body;
    assert.equal(gone.state, 'not_member');
    assert.deepEqual(gone.access, NO_ACCESS);
    assert.ok(hub.store.auditLog.some(entry => entry.action === 'member.remove' && entry.target === 'binh@gmail.com'));
  } finally { await hub.close(); }
});

test('App Hub tabs from before the change: levels are ignored, and never look like a stricter level was saved', async () => {
  const hub = await start();
  try {
    const owner = await hub.login(OWNER);
    const added = await hub.call('/members', { method: 'POST', token: owner.token, body: { emails: ['old@gmail.com'], hub_role: 'member', access: { cornerstone: 'view' }, expires_at: null } });
    assert.equal(added.status, 201);
    const member = await hub.login('old@gmail.com');
    assert.deepEqual(member.access, MEMBER_ACCESS);

    for (const level of ['none', 'view', 'edit', 'manage']) {
      const set = await hub.call(`/members/${added.body.added[0].id}/access/cornerstone`, { method: 'PUT', token: owner.token, body: { level } });
      assert.equal(set.status, 410, level);
      assert.match(set.body.error, /tải lại trang/);
    }
    const refused = await hub.call('/members', { method: 'POST', token: owner.token, body: { emails: ['kept.out@gmail.com'], access: { cornerstone: 'edit', automation: 'none' } } });
    assert.equal(refused.status, 410);
    assert.equal(hub.store.users.size, 2);

    const asker = await hub.login('asker@gmail.com');
    const { request } = (await hub.call('/access-requests', { method: 'POST', token: asker.token, body: { modules: ['cornerstone'], reason: '' } })).body;
    assert.deepEqual(request.modules, ['cornerstone']);
    const approve = access => hub.call(`/access-requests/${request.id}/approve`, { method: 'POST', token: owner.token, body: { access, expires_at: null } });
    assert.equal((await approve({ cornerstone: 'none' })).status, 410);
    assert.equal((await hub.call('/auth/me', { token: asker.token })).body.state, 'not_member');
    assert.equal((await approve({ cornerstone: 'view' })).status, 200);
    assert.deepEqual((await hub.call('/auth/me', { token: asker.token })).body.access, MEMBER_ACCESS);
  } finally { await hub.close(); }
});

test('roles: only the owner manages admins, nobody edits the owner', async () => {
  const hub = await start();
  try {
    const owner = await hub.login(OWNER);
    await hub.call('/members', { method: 'POST', token: owner.token, body: { emails: ['an@gmail.com'], hub_role: 'admin' } });
    await hub.call('/members', { method: 'POST', token: owner.token, body: { emails: ['giang@gmail.com'] } });
    const admin = await hub.login('an@gmail.com');
    assert.deepEqual(admin.access, ALL_MANAGE);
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
    for (const modules of [['nope'], 'cornerstone']) {
      assert.equal((await hub.call('/access-requests', { method: 'POST', token: lan.token, body: { modules } })).status, 400);
    }
    const sent = await hub.call('/access-requests', { method: 'POST', token: lan.token, body: { reason: 'QC' } });
    assert.equal(sent.status, 201);
    assert.deepEqual(sent.body.request.modules, []);
    const resent = await hub.call('/access-requests', { method: 'POST', token: lan.token, body: { modules: ['cornerstone', 'promotion'] } });
    assert.equal(resent.body.request.id, sent.body.request.id, 'one pending request per person');
    assert.equal((await hub.call('/auth/me', { token: lan.token })).body.request.status, 'pending');

    const pending = (await hub.call('/access-requests', { token: owner.token })).body.requests;
    assert.equal(pending.length, 1);
    const approve = await hub.call(`/access-requests/${pending[0].id}/approve`, { method: 'POST', token: owner.token, body: { hub_role: 'admin' } });
    assert.equal(approve.status, 200);
    assert.equal(approve.body.member.hub_role, 'member', 'approving never makes an admin');
    assert.equal((await hub.call(`/access-requests/${pending[0].id}/approve`, { method: 'POST', token: owner.token, body: {} })).status, 409);
    const me = (await hub.call('/auth/me', { token: lan.token })).body;
    assert.equal(me.state, 'active'); assert.deepEqual(me.access, MEMBER_ACCESS);
    assert.equal((await hub.call('/access-requests', { method: 'POST', token: lan.token, body: { modules: ['promotion'] } })).status, 409);

    // Expire Lan, then she asks again and is reactivated.
    const member = [...hub.store.users.values()].find(user => user.email === 'lan@gmail.com');
    member.expires_at = '2001-01-01T00:00:00.000Z';
    assert.equal((await hub.call('/auth/me', { token: lan.token })).body.state, 'expired');
    const again = await hub.call('/access-requests', { method: 'POST', token: lan.token, body: {} });
    assert.equal(again.status, 201);
    assert.equal((await hub.call(`/access-requests/${again.body.request.id}/approve`, { method: 'POST', token: owner.token, body: {} })).status, 200);
    const back = (await hub.call('/auth/me', { token: lan.token })).body;
    assert.equal(back.state, 'active'); assert.deepEqual(back.access, MEMBER_ACCESS);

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
  const people = { owner: {}, admin: {}, member: {}, disabled: { status: 'disabled' }, expired: { expires_at: '2001-01-01T00:00:00.000Z' },
    disabledAdmin: { hub_role: 'admin', status: 'disabled' }, expiredAdmin: { hub_role: 'admin', expires_at: '2001-01-01T00:00:00.000Z' } };
  await store.createUsers(Object.entries(people).map(([name, patch]) => ({
    email: `${name.toLowerCase()}@gmail.com`, hub_role: name === 'owner' || name === 'admin' ? name : 'member', status: 'active', ...patch
  })));
  const deps = { store, sessions, now: () => new Date() };
  const { requireAccess } = createAuthMiddleware(() => deps);
  const app = express();
  for (const moduleId of ['cornerstone', 'automation', 'promotion', 'unknown']) {
    for (const level of ['view', 'edit', 'manage']) app.patch(`/${moduleId}/${level}`, ...requireAccess(moduleId, level), (_req, res) => res.json({ ok: true }));
  }
  app.use('/broken', createHubRouter(() => { throw new ConfigError('Missing GOOGLE_CLIENT_ID'); }));
  app.use(hubErrorHandler);
  const server = app.listen(0, '127.0.0.1');
  await new Promise(resolve => server.once('listening', resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  const patch = async (path, token) => (await fetch(base + path, { method: 'PATCH', headers: token ? { Authorization: `Bearer ${token}` } : {} })).status;
  const as = name => sessions.issue({ email: `${name.toLowerCase()}@gmail.com` });
  try {
    assert.equal(await patch('/cornerstone/view'), 401);
    const levels = ['view', 'edit', 'manage'];
    const statuses = async (moduleId, name) => Promise.all(levels.map(level => patch(`/${moduleId}/${level}`, as(name))));
    for (const moduleId of ['cornerstone', 'automation', 'promotion']) {
      for (const name of ['owner', 'admin']) assert.deepEqual(await statuses(moduleId, name), [200, 200, 200], `${name} ${moduleId}`);
      assert.deepEqual(await statuses(moduleId, 'member'), moduleId === 'promotion' ? [403, 403, 403] : [200, 200, 403], `member ${moduleId}`);
      for (const name of ['disabled', 'expired', 'disabledAdmin', 'expiredAdmin', 'stranger']) {
        assert.deepEqual(await statuses(moduleId, name), [403, 403, 403], `${name} ${moduleId}`);
      }
    }
    assert.deepEqual(await statuses('unknown', 'member'), [403, 403, 403]);
    // A broken module list must not lock out the owner or admins.
    store.listModules = async () => { throw new Error('down'); };
    assert.deepEqual(await statuses('cornerstone', 'owner'), [200, 200, 200]);
    assert.deepEqual(await statuses('cornerstone', 'admin'), [200, 200, 200]);
    const broken = await fetch(base + '/broken/auth/me', { headers: { Authorization: 'Bearer x' } });
    assert.equal(broken.status, 503);
    assert.doesNotMatch(await broken.text(), /GOOGLE_CLIENT_ID/);
  } finally { await new Promise(resolve => server.close(resolve)); }
});

test('permission rules', () => {
  const now = new Date();
  const owner = { id: 'o', hub_role: 'owner', status: 'active' };
  const admin = { id: 'a', hub_role: 'admin', status: 'active' };
  const member = { id: 'x', hub_role: 'member', status: 'active' };
  const levels = user => ['live', 'beta', 'planned', 'typo'].map(status => levelFor(user, { id: 'x', status }, now));
  assert.deepEqual(levels(owner), ['manage', 'manage', 'manage', 'manage']);
  assert.deepEqual(levels(admin), ['manage', 'manage', 'manage', 'manage']);
  assert.deepEqual(levels(member), ['edit', 'edit', 'none', 'none']);
  for (const user of [null, { ...member, hub_role: 'guest' }, { ...member, status: 'disabled' }, { ...member, expires_at: '2000-01-01' }, { ...admin, status: 'disabled' }, { ...admin, expires_at: '2000-01-01' }]) {
    assert.deepEqual(levels(user), ['none', 'none', 'none', 'none']);
  }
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

test('access requests: admins review them; a former admin comes back as a member, approved by the owner only', async () => {
  const hub = await start();
  try {
    const owner = await hub.login(OWNER);
    await hub.call('/members', { method: 'POST', token: owner.token, body: { emails: ['an@gmail.com', 'cuong@gmail.com'], hub_role: 'admin' } });
    const admin = await hub.login('an@gmail.com');
    const former = await hub.login('cuong@gmail.com');
    const row = [...hub.store.users.values()].find(user => user.email === 'cuong@gmail.com');
    const ask = async token => (await hub.call('/access-requests', { method: 'POST', token, body: {} })).body.request.id;
    const approve = (id, token) => hub.call(`/access-requests/${id}/approve`, { method: 'POST', token, body: {} });
    const role = async token => { const { state, user } = (await hub.call('/auth/me', { token })).body; return [state, user.hub_role]; };

    for (const patch of [{ status: 'disabled' }, { status: 'active', expires_at: '2001-01-01T00:00:00.000Z' }]) {
      Object.assign(row, { hub_role: 'admin', ...patch });
      const id = await ask(former.token);
      assert.equal((await approve(id, admin.token)).status, 403);
      assert.equal(row.hub_role, 'admin');
      const approved = await approve(id, owner.token);
      assert.equal(approved.status, 200);
      assert.equal(approved.body.member.hub_role, 'member');
      assert.deepEqual(await role(former.token), ['active', 'member']);
    }
    assert.equal((await hub.call('/members', { token: former.token })).status, 403);
    assert.equal(hub.store.auditLog.at(-1).detail.from_role, 'admin');

    // Re-enabled from the members list while the request was still open: approving it does not take the role away.
    Object.assign(row, { hub_role: 'admin', status: 'disabled' });
    const open = await ask(former.token);
    assert.equal((await hub.call(`/members/${row.id}`, { method: 'PATCH', token: owner.token, body: { status: 'active' } })).status, 200);
    assert.equal((await approve(open, owner.token)).status, 200);
    assert.deepEqual(await role(former.token), ['active', 'admin']);

    // Plain members and new people: an admin is enough.
    Object.assign(row, { hub_role: 'member', status: 'disabled' });
    const id = await ask(former.token);
    // Editing a pending request does not add audit rows.
    const before = hub.store.auditLog.length;
    await ask(former.token);
    assert.equal(hub.store.auditLog.length, before);
    assert.equal((await approve(id, admin.token)).status, 200);
    const fresh = await hub.login('new@gmail.com');
    const freshId = await ask(fresh.token);
    assert.deepEqual((await hub.call('/access-requests', { token: admin.token })).body.requests.map(item => item.id), [freshId]);
    assert.equal((await approve(freshId, admin.token)).status, 200);
    assert.deepEqual(await role(fresh.token), ['active', 'member']);
  } finally { await hub.close(); }
});

test('Google verifier refuses tokens whose header is not an object', async () => {
  const verify = createGoogleVerifier({ clientId: 'c', fetchImpl: async () => { throw new Error('should not fetch'); } });
  const part = value => Buffer.from(JSON.stringify(value)).toString('base64url');
  await assert.rejects(verify(`${part(null)}.${part({})}.sig`), GoogleTokenError);
  await assert.rejects(verify(`${part({ alg: 'RS256', kid: 'k' })}.${part(7)}.sig`), GoogleTokenError);
});
