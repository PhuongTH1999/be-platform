import express from 'express';
import { GoogleTokenError } from './google.js';
import { SessionError } from './session.js';
import {
  accessMap, canChangeRole, canManageMember, isActive, isHubAdmin, levelFor, memberState, rank, roleLevel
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
const LEVELS_GONE = 'App Hub không còn chia quyền theo từng domain. Hãy tải lại trang để dùng bản mới.';
const isObject = value => value !== null && typeof value === 'object' && !Array.isArray(value);

const publicUser = user => user && {
  id: user.id, email: user.email, name: user.name, picture: user.picture, hub_role: user.hub_role, status: user.status,
  expires_at: user.expires_at, created_by: user.created_by, created_at: user.created_at, last_login_at: user.last_login_at
};
const publicRequest = request => request && {
  id: request.id, email: request.email, name: request.name, picture: request.picture, modules: request.modules,
  reason: request.reason, status: request.status, reviewed_by: request.reviewed_by, reviewed_at: request.reviewed_at, created_at: request.created_at
};
/** Levels from the role alone, also for inactive members: what they would get back. `state` says whether they have it now. */
const accessByRole = (user, modules) => Object.fromEntries(modules.map(module => [module.id, roleLevel(user, module)]));

function parseExpiry(value, now) {
  if (value === null) return null;
  const date = typeof value === 'string' ? new Date(value) : null;
  if (!date || Number.isNaN(date.getTime())) fail(400, 'expires_at phải là ngày ISO hoặc null');
  if (date <= now) fail(400, 'Ngày hết hạn phải ở tương lai');
  return date.toISOString();
}

/**
 * Older App Hub tabs still send per-module levels. They are ignored, because the role decides. The exception is
 * 'none': answering success to that would look as if the person had been kept out.
 */
function refuseNone(access) {
  if (isObject(access) && Object.values(access).includes('none')) fail(410, LEVELS_GONE);
}

function parseEmails(value) {
  if (!Array.isArray(value) || value.length === 0) fail(400, 'Cần ít nhất một email');
  const emails = [...new Set(value.map(email => typeof email === 'string' ? email.trim().toLowerCase() : ''))];
  if (emails.length > MAX_EMAILS) fail(400, `Tối đa ${MAX_EMAILS} email mỗi lần`);
  const invalid = emails.find(email => !emailPattern.test(email));
  if (invalid !== undefined) fail(400, `Email không hợp lệ: ${invalid || '(trống)'}`);
  return emails;
}

/** Level in one module by id. Owner and admins do not depend on hub_modules, so they skip that query. */
export async function moduleLevel(store, user, moduleId, now) {
  if (!isActive(user, now)) return 'none';
  const module = isHubAdmin(user) ? null : (await store.listModules()).find(item => item.id === moduleId);
  return levelFor(user, module, now);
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
    next();
  });

  /** For other projects: `router.patch('/x', ...requireAccess('cornerstone', 'edit'), handler)`. */
  const requireAccess = (moduleId, level) => [authenticate, loadActor, wrap(async (req, _res, next) => {
    const { store, now } = getDeps();
    if (rank(await moduleLevel(store, req.actor, moduleId, now())) < rank(level)) fail(403, 'Bạn không có quyền thực hiện thao tác này');
    next();
  })];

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
    const request = state === 'active' ? null : await store.latestRequest(identity.email);
    return { identity, state, user: publicUser(user), access: accessMap(user, modules, at), modules, tools, request: publicRequest(request) };
  }

  const audit = (actor, action, target, detail) => getDeps().store.audit({ actor, action, target, detail });

  const hubAdminOnly = [authenticate, loadActor, (req, _res, next) => {
    next(isHubAdmin(req.actor) ? undefined : new HttpError(403, 'Chỉ owner và admin thực hiện được thao tác này'));
  }];

  async function pendingRequest(id) {
    const request = await getDeps().store.getRequest(id) || fail(404, 'Không tìm thấy yêu cầu');
    if (request.status !== 'pending') fail(409, 'Yêu cầu không còn chờ duyệt');
    return request;
  }

  async function addMembers(req, body) {
    const { store, now } = getDeps();
    const at = now();
    const emails = parseEmails(body.emails);
    refuseNone(body.access);
    const hubRole = body.hub_role ?? 'member';
    if (hubRole !== 'member' && hubRole !== 'admin') fail(400, 'hub_role phải là admin hoặc member');
    if (hubRole === 'admin' && req.actor.hub_role !== 'owner') fail(403, 'Chỉ owner mới thêm được Admin');
    const expiresAt = body.expires_at === undefined ? null : parseExpiry(body.expires_at, at);

    const skipped = [];
    const fresh = [];
    for (const email of emails) ((await store.findUserByEmail(email)) ? skipped : fresh).push(email);
    const added = fresh.length ? await store.createUsers(fresh.map(email => ({
      email, hub_role: hubRole, status: 'active', expires_at: expiresAt, created_by: req.actor.email
    }))) : [];
    for (const user of added) {
      await audit(req.actor.email, 'member.add', user.email, { hub_role: hubRole, expires_at: expiresAt });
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
    // Optional: people no longer pick modules, but App Hub tabs opened before that change still send them.
    if (body.modules != null && !Array.isArray(body.modules)) fail(400, 'modules phải là mảng');
    const wanted = [...new Set(body.modules ?? [])];
    if (wanted.some(id => !modules.some(module => module.id === id))) fail(400, 'modules có domain không hợp lệ');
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

  // ---- Member management (owner and admins) ------------------------------------------------

  router.get('/members', ...hubAdminOnly, wrap(async (req, res) => {
    const { store, now } = getDeps();
    const [users, modules] = await Promise.all([store.listUsers(), store.listModules()]);
    const at = now();
    res.set('Cache-Control', 'no-store').json({
      members: users.map(user => ({ ...publicUser(user), state: memberState(user, at), access: accessByRole(user, modules) })),
      modules,
      permissions: { hub_role: req.actor.hub_role, managed: modules.map(module => module.id) }
    });
  }));

  router.post('/members', ...hubAdminOnly, wrap(async (req, res) => {
    res.status(201).json(await addMembers(req, isObject(req.body) ? req.body : {}));
  }));

  router.patch('/members/:id', ...hubAdminOnly, wrap(async (req, res) => {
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

  // Levels per module are gone. The path stays so that an App Hub tab opened before the change says why nothing was saved.
  router.put('/members/:id/access/:moduleId', ...hubAdminOnly, () => fail(410, LEVELS_GONE));

  router.delete('/members/:id', ...hubAdminOnly, wrap(async (req, res) => {
    const { store, now } = getDeps();
    if (!uuidPattern.test(req.params.id)) fail(400, 'id không hợp lệ');
    const target = await store.getUser(req.params.id) || fail(404, 'Không tìm thấy thành viên');
    if (!canManageMember({ actor: req.actor, target, now: now() })) fail(403, 'Bạn không được gỡ thành viên này');
    await store.deleteUser(target.id);
    await audit(req.actor.email, 'member.remove', target.email, null);
    res.status(204).end();
  }));

  router.get('/access-requests', ...hubAdminOnly, wrap(async (req, res) => {
    const requests = await getDeps().store.listRequests('pending');
    res.set('Cache-Control', 'no-store').json({ requests: requests.map(publicRequest) });
  }));

  router.post('/access-requests/:id/approve', ...hubAdminOnly, wrap(async (req, res) => {
    const { store, now } = getDeps();
    if (!uuidPattern.test(req.params.id)) fail(400, 'id không hợp lệ');
    const request = await pendingRequest(req.params.id);
    const body = isObject(req.body) ? req.body : {};
    refuseNone(body.access);
    const at = now();
    const existing = await store.findUserByEmail(request.email);
    if (!existing) {
      const result = await addMembers(req, { emails: [request.email], expires_at: body.expires_at });
      return res.json({ member: result.added[0] });
    }
    if (!canManageMember({ actor: req.actor, target: existing, now: at })) fail(403, 'Bạn không được sửa thành viên này');
    const expiresAt = body.expires_at === undefined ? null : parseExpiry(body.expires_at, at);
    // Expired or disabled people come back as members, former admins too: making someone admin is the owner's separate step.
    // Someone who was already reactivated in the members list keeps their role.
    const hubRole = isActive(existing, at) ? existing.hub_role : 'member';
    const member = await store.updateUser(existing.id, { status: 'active', hub_role: hubRole, expires_at: expiresAt });
    await store.updateRequest(request.id, { status: 'approved', reviewed_by: req.actor.email, reviewed_at: at.toISOString() });
    await audit(req.actor.email, 'member.reactivate', existing.email, { from_role: existing.hub_role, hub_role: hubRole, expires_at: expiresAt });
    res.json({ member: publicUser(member) });
  }));

  router.post('/access-requests/:id/reject', ...hubAdminOnly, wrap(async (req, res) => {
    const { store, now } = getDeps();
    if (!uuidPattern.test(req.params.id)) fail(400, 'id không hợp lệ');
    const request = await pendingRequest(req.params.id);
    await store.updateRequest(request.id, { status: 'rejected', reviewed_by: req.actor.email, reviewed_at: now().toISOString() });
    await audit(req.actor.email, 'request.reject', request.email, null);
    res.status(204).end();
  }));

  router.get('/audit', ...hubAdminOnly, wrap(async (req, res) => {
    const limit = req.query.limit === undefined ? 50 : Number(req.query.limit);
    if (!Number.isInteger(limit) || limit < 1 || limit > 200) fail(400, 'limit phải từ 1 đến 200');
    res.set('Cache-Control', 'no-store').json({ entries: await getDeps().store.listAudit(limit) });
  }));

  // ---- Miniapp: live debug sessions ---------------------------------------------------------
  router.use('/debug', createDebugRouter(getDeps, { requireAccess }, { HttpError, wrap }));

  router.use(hubErrorHandler);
  return router;
}
