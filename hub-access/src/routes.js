import express from 'express';
import { GoogleTokenError } from './google.js';
import { SessionError } from './session.js';
import {
  LEVELS, accessMap, canChangeRole, canManageMember, canSetLevel, isActive, isHubAdmin, levelFor, managedModules, memberState, rank
} from './access.js';
import { createDebugRouter } from './debug.js';

// App Hub API, mounted at /api/hub. `getDeps()` returns { store, verifyGoogle, sessions, ownerEmail, now }.
// It is called per request so environment variables are read after dotenv has loaded them.

export class ConfigError extends Error {}
export class HttpError extends Error {
  constructor(status, message) { super(message); this.status = status; }
}
const fail = (status, message) => { throw new HttpError(status, message); };
export const wrap = handler => (req, res, next) => Promise.resolve(handler(req, res, next)).catch(next);

const uuidPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const emailPattern = /^[^\s@,;]{1,64}@[^\s@,;]{1,190}\.[^\s@,;]{2,}$/;
const MAX_EMAILS = 50;
const MAX_REASON = 500;
const isObject = value => value !== null && typeof value === 'object' && !Array.isArray(value);

const publicUser = user => user && {
  id: user.id, email: user.email, name: user.name, picture: user.picture, hub_role: user.hub_role, status: user.status,
  expires_at: user.expires_at, created_by: user.created_by, created_at: user.created_at, last_login_at: user.last_login_at
};
const publicRequest = request => request && {
  id: request.id, email: request.email, name: request.name, picture: request.picture, modules: request.modules,
  reason: request.reason, status: request.status, reviewed_by: request.reviewed_by, reviewed_at: request.reviewed_at, created_at: request.created_at
};
/** Levels as stored, also for inactive members, so the matrix shows what they would get back. */
const storedAccess = (user, rows, modules) => Object.fromEntries(modules.map(module => [module.id,
  isHubAdmin(user) ? 'manage' : rows.find(row => row.user_id === user.id && row.module_id === module.id)?.level || 'none']));

function parseExpiry(value, now) {
  if (value === null) return null;
  const date = typeof value === 'string' ? new Date(value) : null;
  if (!date || Number.isNaN(date.getTime())) fail(400, 'expires_at phải là ngày ISO hoặc null');
  if (date <= now) fail(400, 'Ngày hết hạn phải ở tương lai');
  return date.toISOString();
}

function parseAccess(value, modules) {
  if (value === undefined) return {};
  if (!isObject(value)) fail(400, 'access phải là object { moduleId: level }');
  const access = {};
  for (const [moduleId, level] of Object.entries(value)) {
    if (!modules.some(module => module.id === moduleId)) fail(400, `Không có mảng ${moduleId}`);
    if (!LEVELS.includes(level)) fail(400, `Quyền không hợp lệ: ${level}`);
    if (level !== 'none') access[moduleId] = level;
  }
  return access;
}

function parseEmails(value) {
  if (!Array.isArray(value) || value.length === 0) fail(400, 'Cần ít nhất một email');
  const emails = [...new Set(value.map(email => typeof email === 'string' ? email.trim().toLowerCase() : ''))];
  if (emails.length > MAX_EMAILS) fail(400, `Tối đa ${MAX_EMAILS} email mỗi lần`);
  const invalid = emails.find(email => !emailPattern.test(email));
  if (invalid !== undefined) fail(400, `Email không hợp lệ: ${invalid || '(trống)'}`);
  return emails;
}

export function createAuthMiddleware(getDeps) {
  function authenticate(req, _res, next) {
    try {
      const { sessions } = getDeps();
      const match = /^Bearer ([^\s]+)$/.exec(req.get('authorization') || '');
      if (!match) fail(401, 'Bạn cần đăng nhập');
      req.identity = sessions.verify(match[1]);
      next();
    } catch (error) {
      next(error instanceof SessionError ? new HttpError(401, 'Phiên đăng nhập không hợp lệ hoặc đã hết hạn') : error);
    }
  }

  const loadActor = wrap(async (req, _res, next) => {
    const { store, now } = getDeps();
    const user = await store.findUserByEmail(req.identity.email);
    if (!isActive(user, now())) fail(403, 'Bạn chưa có quyền truy cập App Hub');
    req.actor = user;
    req.actorRows = await store.listAccess(user.id);
    next();
  });

  /** For other projects: `router.patch('/x', ...requireAccess('cornerstone', 'edit'), handler)`. */
  const requireAccess = (moduleId, level) => [authenticate, loadActor, (req, _res, next) => {
    const { now } = getDeps();
    next(rank(levelFor(req.actor, req.actorRows, moduleId, now())) >= rank(level) ? undefined : new HttpError(403, 'Bạn không có quyền thực hiện thao tác này'));
  }];

  return { authenticate, loadActor, requireAccess };
}

export function hubErrorHandler(error, _req, res, _next) {
  if (error instanceof HttpError) return res.status(error.status).json({ error: error.message });
  if (error instanceof ConfigError) {
    console.error('hub-access config:', error.message);
    return res.status(503).json({ error: 'App Hub chưa được cấu hình trên máy chủ' });
  }
  if (['42P01', 'PGRST205'].includes(error?.code)) return res.status(503).json({ error: 'Chưa chạy migration hub-access' });
  if (error?.code === '23505') return res.status(409).json({ error: 'Dữ liệu vừa bị thay đổi. Hãy tải lại và thử lại' });
  console.error('hub-access request failed:', error?.message);
  return res.status(500).json({ error: 'Máy chủ gặp lỗi. Vui lòng thử lại sau' });
}

export function createHubRouter(getDeps) {
  const router = express.Router();
  const { authenticate, loadActor, requireAccess } = createAuthMiddleware(getDeps);

  async function describe(identity) {
    const { store, now } = getDeps();
    const [user, modules, tools] = await Promise.all([store.findUserByEmail(identity.email), store.listModules(), store.listTools()]);
    const at = now();
    const state = memberState(user, at);
    const rows = state === 'active' ? await store.listAccess(user.id) : [];
    const request = state === 'active' ? null : await store.latestRequest(identity.email);
    return { identity, state, user: publicUser(user), access: accessMap(user, rows, modules, at), modules, tools, request: publicRequest(request) };
  }

  const audit = (actor, action, target, detail) => getDeps().store.audit({ actor, action, target, detail });

  function requireMemberManager(req, modules) {
    const managed = managedModules(req.actor, req.actorRows, modules, getDeps().now());
    if (!isHubAdmin(req.actor) && managed.length === 0) fail(403, 'Bạn không có quyền quản lý thành viên');
    return managed;
  }

  /** Hub admins review every request; a module manager only requests that ask for a module they manage. */
  const canReview = (req, request, managed) => isHubAdmin(req.actor) || request.modules.some(id => managed.includes(id));

  async function reviewable(req, managed) {
    const request = await getDeps().store.getRequest(req.params.id);
    if (!request || !canReview(req, request, managed)) fail(404, 'Không tìm thấy yêu cầu');
    if (request.status !== 'pending') fail(409, 'Yêu cầu không còn chờ duyệt');
    return request;
  }

  /** Checks every level first, then writes; a refused level writes nothing. */
  function assertLevels(req, target, access, currentRows = []) {
    const at = getDeps().now();
    for (const [moduleId, level] of Object.entries(access)) {
      const currentLevel = currentRows.find(row => row.module_id === moduleId)?.level || 'none';
      if (!canSetLevel({ actor: req.actor, actorRows: req.actorRows, target, moduleId, currentLevel, level, now: at })) {
        fail(403, `Bạn không được cấp quyền "${level}" ở mảng ${moduleId}`);
      }
    }
  }

  async function writeLevels(req, userId, access) {
    const { store } = getDeps();
    for (const [moduleId, level] of Object.entries(access)) {
      await store.setAccess({ user_id: userId, module_id: moduleId, level, granted_by: req.actor.email });
    }
  }

  async function addMembers(req, body, modules) {
    const { store, now } = getDeps();
    const at = now();
    const emails = parseEmails(body.emails);
    const hubRole = body.hub_role ?? 'member';
    if (hubRole !== 'member' && hubRole !== 'admin') fail(400, 'hub_role phải là admin hoặc member');
    if (hubRole === 'admin' && req.actor.hub_role !== 'owner') fail(403, 'Chỉ owner mới thêm được Admin');
    const access = hubRole === 'admin' ? {} : parseAccess(body.access, modules);
    if (!isHubAdmin(req.actor) && Object.keys(access).length === 0) fail(400, 'Hãy cấp ít nhất một mảng');
    assertLevels(req, { hub_role: hubRole }, access);
    const expiresAt = body.expires_at === undefined ? null : parseExpiry(body.expires_at, at);

    const skipped = [];
    const fresh = [];
    for (const email of emails) ((await store.findUserByEmail(email)) ? skipped : fresh).push(email);
    const added = fresh.length ? await store.createUsers(fresh.map(email => ({
      email, hub_role: hubRole, status: 'active', expires_at: expiresAt, created_by: req.actor.email
    }))) : [];
    for (const user of added) {
      await writeLevels(req, user.id, access);
      await audit(req.actor.email, 'member.add', user.email, { hub_role: hubRole, access, expires_at: expiresAt });
    }
    if (added.length) {
      await store.closePendingRequests(added.map(user => user.email), { status: 'approved', reviewed_by: req.actor.email, reviewed_at: at.toISOString() });
    }
    return { added: added.map(publicUser), skipped };
  }

  // ---- Sign-in ---------------------------------------------------------------------------

  router.post('/auth/google', wrap(async (req, res) => {
    const { store, verifyGoogle, sessions, ownerEmail, now } = getDeps();
    const credential = req.body?.credential;
    if (typeof credential !== 'string' || !credential) fail(400, 'Thiếu credential của Google');
    let identity;
    try {
      identity = await verifyGoogle(credential);
    } catch (error) {
      if (error instanceof GoogleTokenError) fail(401, 'Đăng nhập Google không hợp lệ. Vui lòng thử lại');
      throw error;
    }
    let user = await store.findUserByEmail(identity.email);
    if (!user && ownerEmail && identity.email === ownerEmail) {
      try {
        [user] = await store.createUsers([{ email: identity.email, hub_role: 'owner', status: 'active', created_by: 'bootstrap' }]);
        await audit(identity.email, 'owner.bootstrap', identity.email, null);
      } catch (error) {
        if (error?.code !== '23505') throw error; // another owner already exists
      }
    }
    if (user) {
      await store.updateUser(user.id, { name: identity.name ?? user.name, picture: identity.picture ?? user.picture, last_login_at: now().toISOString() });
    }
    res.json({ token: sessions.issue(identity), ...(await describe(identity)) });
  }));

  router.get('/auth/me', authenticate, wrap(async (req, res) => {
    res.set('Cache-Control', 'no-store').json(await describe(req.identity));
  }));

  router.get('/modules', authenticate, wrap(async (_req, res) => {
    const { store } = getDeps();
    const [modules, tools] = await Promise.all([store.listModules(), store.listTools()]);
    res.json({ modules, tools });
  }));

  // ---- Access requests from people who are not (or no longer) members ---------------------

  router.post('/access-requests', authenticate, wrap(async (req, res) => {
    const { store, now } = getDeps();
    const body = isObject(req.body) ? req.body : fail(400, 'Body phải là JSON object');
    const modules = await store.listModules();
    const wanted = Array.isArray(body.modules) ? [...new Set(body.modules)] : [];
    if (wanted.length === 0 || wanted.some(id => !modules.some(module => module.id === id))) fail(400, 'Hãy chọn ít nhất một mảng hợp lệ');
    if (body.reason != null && (typeof body.reason !== 'string' || body.reason.length > MAX_REASON)) fail(400, `Lý do tối đa ${MAX_REASON} ký tự`);
    const reason = body.reason?.trim() || null;
    const { email, name, picture } = req.identity;
    if (isActive(await store.findUserByEmail(email), now())) fail(409, 'Bạn đã có quyền truy cập');
    const latest = await store.latestRequest(email);
    const isUpdate = latest?.status === 'pending';
    const request = isUpdate
      ? await store.updateRequest(latest.id, { modules: wanted, reason, name, picture })
      : await store.createRequest({ email, name, picture, modules: wanted, reason, status: 'pending' });
    // Only new requests are logged, so repeated edits cannot push real changes out of the audit view.
    if (!isUpdate) await audit(email, 'request.create', email, { modules: wanted });
    res.status(201).json({ request: publicRequest(request) });
  }));

  router.delete('/access-requests/mine', authenticate, wrap(async (req, res) => {
    const { store } = getDeps();
    const latest = await store.latestRequest(req.identity.email);
    if (latest?.status !== 'pending') fail(404, 'Không có yêu cầu đang chờ');
    await store.updateRequest(latest.id, { status: 'cancelled' });
    res.status(204).end();
  }));

  // ---- Member management (owner, admins, module managers) --------------------------------

  router.get('/members', authenticate, loadActor, wrap(async (req, res) => {
    const { store, now } = getDeps();
    const [users, rows, modules] = await Promise.all([store.listUsers(), store.listAccess(), store.listModules()]);
    const managed = requireMemberManager(req, modules);
    const at = now();
    // Module managers see only plain members who already have access to a module they manage.
    const visible = isHubAdmin(req.actor) ? users : users.filter(user => user.hub_role === 'member'
      && rows.some(row => row.user_id === user.id && managed.includes(row.module_id)));
    res.set('Cache-Control', 'no-store').json({
      members: visible.map(user => ({ ...publicUser(user), state: memberState(user, at), access: storedAccess(user, rows, modules) })),
      modules,
      permissions: { hub_role: req.actor.hub_role, managed }
    });
  }));

  router.post('/members', authenticate, loadActor, wrap(async (req, res) => {
    const modules = await getDeps().store.listModules();
    requireMemberManager(req, modules);
    res.status(201).json(await addMembers(req, isObject(req.body) ? req.body : {}, modules));
  }));

  router.patch('/members/:id', authenticate, loadActor, wrap(async (req, res) => {
    const { store, now } = getDeps();
    if (!uuidPattern.test(req.params.id)) fail(400, 'id không hợp lệ');
    const body = isObject(req.body) ? req.body : fail(400, 'Body phải là JSON object');
    const keys = Object.keys(body);
    if (keys.length === 0 || keys.some(key => !['hub_role', 'status', 'expires_at'].includes(key))) fail(400, 'Chỉ nhận hub_role, status, expires_at');
    const target = await store.getUser(req.params.id) || fail(404, 'Không tìm thấy thành viên');
    const at = now();
    const patch = {};
    if ('hub_role' in body) {
      if (!canChangeRole({ actor: req.actor, target, role: body.hub_role, now: at })) fail(403, 'Chỉ owner mới đổi được vai trò');
      patch.hub_role = body.hub_role;
    }
    if ('status' in body || 'expires_at' in body) {
      if (!canManageMember({ actor: req.actor, target, now: at })) fail(403, 'Bạn không được sửa thành viên này');
      if ('status' in body) {
        if (!['active', 'disabled'].includes(body.status)) fail(400, 'status phải là active hoặc disabled');
        patch.status = body.status;
      }
      if ('expires_at' in body) patch.expires_at = parseExpiry(body.expires_at, at);
    }
    const updated = await store.updateUser(target.id, patch);
    await audit(req.actor.email, 'member.update', target.email, patch);
    res.json({ member: publicUser(updated) });
  }));

  router.put('/members/:id/access/:moduleId', authenticate, loadActor, wrap(async (req, res) => {
    const { store, now } = getDeps();
    if (!uuidPattern.test(req.params.id)) fail(400, 'id không hợp lệ');
    const modules = await store.listModules();
    const { moduleId } = req.params;
    if (!modules.some(module => module.id === moduleId)) fail(404, 'Không có mảng này');
    const level = req.body?.level;
    if (!LEVELS.includes(level)) fail(400, `level phải là một trong ${LEVELS.join(', ')}`);
    const target = await store.getUser(req.params.id) || fail(404, 'Không tìm thấy thành viên');
    const rows = await store.listAccess(target.id);
    const currentLevel = rows.find(row => row.module_id === moduleId)?.level || 'none';
    if (!canSetLevel({ actor: req.actor, actorRows: req.actorRows, target, moduleId, currentLevel, level, now: now() })) {
      fail(403, 'Bạn không được đổi quyền này');
    }
    if (level === 'none') await store.removeAccess(target.id, moduleId);
    else await store.setAccess({ user_id: target.id, module_id: moduleId, level, granted_by: req.actor.email });
    await audit(req.actor.email, 'access.set', target.email, { module: moduleId, from: currentLevel, to: level });
    res.json({ level });
  }));

  router.delete('/members/:id', authenticate, loadActor, wrap(async (req, res) => {
    const { store, now } = getDeps();
    if (!uuidPattern.test(req.params.id)) fail(400, 'id không hợp lệ');
    const target = await store.getUser(req.params.id) || fail(404, 'Không tìm thấy thành viên');
    if (!canManageMember({ actor: req.actor, target, now: now() })) fail(403, 'Bạn không được gỡ thành viên này');
    await store.deleteUser(target.id);
    await audit(req.actor.email, 'member.remove', target.email, null);
    res.status(204).end();
  }));

  router.get('/access-requests', authenticate, loadActor, wrap(async (req, res) => {
    const { store } = getDeps();
    const managed = requireMemberManager(req, await store.listModules());
    const requests = (await store.listRequests('pending')).filter(request => canReview(req, request, managed));
    res.set('Cache-Control', 'no-store').json({ requests: requests.map(publicRequest) });
  }));

  router.post('/access-requests/:id/approve', authenticate, loadActor, wrap(async (req, res) => {
    const { store, now } = getDeps();
    if (!uuidPattern.test(req.params.id)) fail(400, 'id không hợp lệ');
    const modules = await store.listModules();
    const managed = requireMemberManager(req, modules);
    const request = await reviewable(req, managed);
    const body = isObject(req.body) ? req.body : {};
    if (!isHubAdmin(req.actor)) {
      // Managers grant only modules that were asked for and that they manage.
      const outside = Object.keys(parseAccess(body.access, modules)).find(id => !request.modules.includes(id) || !managed.includes(id));
      if (outside) fail(403, `Bạn không được cấp quyền ở mảng ${outside} cho yêu cầu này`);
    }
    const at = now();
    const existing = await store.findUserByEmail(request.email);
    if (!existing) {
      const result = await addMembers(req, { ...body, emails: [request.email] }, modules);
      return res.json({ member: result.added[0] });
    }
    // Expired or disabled member asking again: reactivate and apply the levels.
    if (!canManageMember({ actor: req.actor, target: existing, now: at })) fail(403, 'Bạn không được sửa thành viên này');
    const access = parseAccess(body.access, modules);
    assertLevels(req, existing, access, await store.listAccess(existing.id));
    const expiresAt = body.expires_at === undefined ? null : parseExpiry(body.expires_at, at);
    const member = await store.updateUser(existing.id, { status: 'active', expires_at: expiresAt });
    await writeLevels(req, existing.id, access);
    await store.updateRequest(request.id, { status: 'approved', reviewed_by: req.actor.email, reviewed_at: at.toISOString() });
    await audit(req.actor.email, 'member.reactivate', existing.email, { access, expires_at: expiresAt });
    res.json({ member: publicUser(member) });
  }));

  router.post('/access-requests/:id/reject', authenticate, loadActor, wrap(async (req, res) => {
    const { store, now } = getDeps();
    if (!uuidPattern.test(req.params.id)) fail(400, 'id không hợp lệ');
    const managed = requireMemberManager(req, await store.listModules());
    const request = await reviewable(req, managed);
    await store.updateRequest(request.id, { status: 'rejected', reviewed_by: req.actor.email, reviewed_at: now().toISOString() });
    await audit(req.actor.email, 'request.reject', request.email, null);
    res.status(204).end();
  }));

  router.get('/audit', authenticate, loadActor, wrap(async (req, res) => {
    if (!isHubAdmin(req.actor)) fail(403, 'Chỉ owner và admin xem được nhật ký');
    const limit = req.query.limit === undefined ? 50 : Number(req.query.limit);
    if (!Number.isInteger(limit) || limit < 1 || limit > 200) fail(400, 'limit phải từ 1 đến 200');
    res.set('Cache-Control', 'no-store').json({ entries: await getDeps().store.listAudit(limit) });
  }));

  // ---- Miniapp: live debug sessions ---------------------------------------------------------
  router.use('/debug', createDebugRouter(getDeps, { requireAccess }, { HttpError, wrap }));

  router.use(hubErrorHandler);
  return router;
}
