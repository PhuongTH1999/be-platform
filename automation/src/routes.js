import express from 'express';
import { createHash } from 'node:crypto';
import { isHubAdmin, rank } from '../../hub-access/src/access.js';
import { HttpError, hubErrorHandler, moduleLevel, wrap } from '../../hub-access/src/routes.js';
import {
  MAX_LINES_PER_CALL, MAX_RUN_LINES, isObject, isPlat, mergeRun, metaColumns, metaFromLines, parseLines, text
} from './events.js';
import { computeStats } from './stats.js';
import { MAX_ACTIVE_TOKENS, TOKEN_DAYS, hashToken, isUsable, newToken, readBearer } from './tokens.js';

// App Hub › Automation, mounted at /api/automation.
//
//   Hub user   GET    /runs, /runs/:id                 benchmark runs (automation: view)
//              POST   /runs/import                     upload a JSONL file (automation: edit)
//              DELETE /runs/:id                        own run; any run for owner and admins
//              GET / POST / DELETE  /tokens            own upload tokens (automation: edit)
//              GET    /cli                             the momo-perf package to install (automation: view)
//   momo-perf  POST   /ingest/runs                     create a run; `Authorization: Bearer mp_…`
//              POST   /ingest/runs/:id/lines           append lines to a run made with the same token
//
// `getDeps()` returns { store, hubStore, now, publicOrigin, readCliPackage }.

const MODULE = 'automation';
export const STALE_MS = 30 * 60_000;
export const MAX_EVENTS = 20000;
/** Lambda responses may not pass 6 MB, so raw events stop here even below MAX_EVENTS. */
export const MAX_EVENTS_BYTES = 4.5 * 1024 * 1024;
const READ_WINDOW = 1000;
const READ_PARALLEL = 8;
const WRITE_CHUNK = 2000;
const LAST_USED_STEP_MS = 60_000;

const uuidPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const fail = (status, message) => { throw new HttpError(status, message); };
const iso = value => (value ? new Date(value).toISOString() : null);

function runSummary(run, now) {
  const stale = run.status === 'running' && now - new Date(run.last_line_at) >= STALE_MS;
  return {
    id: run.id, source: run.source, status: stale ? 'stale' : run.status,
    pkgs: run.pkgs, plat: run.plat, device: run.device ?? undefined, app: run.app ?? undefined,
    cases: run.cases, label: run.label, branch: run.branch, commit: run.commit,
    iterOk: run.iter_ok, iterTotal: run.iter_total,
    createdBy: { name: run.created_by_name, email: run.created_by_email },
    startedAt: iso(run.started_at), finishedAt: iso(run.finished_at), createdAt: iso(run.created_at)
  };
}
const publicEvent = row => ({
  seq: row.seq, ev: row.ev, pkg: row.pkg, name: row.name, id: row.event_id ?? undefined, run: row.event_run ?? undefined,
  t: row.t ?? undefined, ms: row.ms ?? undefined, attrs: row.attrs ?? undefined
});
const publicIteration = row => ({
  case: row.case_id, pkg: row.pkg, iter: row.iter, ok: row.ok, wallMs: row.wall_ms ?? undefined, error: row.error ?? undefined
});
const publicToken = row => ({
  id: row.id, name: row.name, last4: row.last4, created_at: iso(row.created_at), expires_at: iso(row.expires_at),
  last_used_at: iso(row.last_used_at), revoked_at: iso(row.revoked_at)
});

/** Reads rows 1..lastSeq in small parallel windows and stops early once `max` rows are in. */
async function readRows(list, runId, lastSeq, max = Infinity) {
  const rows = [];
  for (let from = 1; from <= lastSeq && rows.length < max; from += READ_WINDOW * READ_PARALLEL) {
    const windows = [];
    for (let start = from; start <= lastSeq && windows.length < READ_PARALLEL; start += READ_WINDOW) {
      windows.push(list(runId, start, Math.min(start + READ_WINDOW - 1, lastSeq)));
    }
    for (const window of await Promise.all(windows)) rows.push(...window);
  }
  return rows.length > max ? rows.slice(0, max) : rows;
}

function capBytes(events) {
  let bytes = 0;
  const end = events.findIndex(event => (bytes += Buffer.byteLength(JSON.stringify(event)) + 1) > MAX_EVENTS_BYTES);
  return end < 0 ? events : events.slice(0, end);
}

export function automationErrorHandler(error, req, res, next) {
  if (['42P01', 'PGRST205', '42703', 'PGRST204'].includes(error?.code)) return res.status(503).json({ error: 'Chưa chạy migration automation' });
  return hubErrorHandler(error, req, res, next);
}

export function createAutomationRouter(getDeps, { requireAccess }) {
  const router = express.Router();
  const canView = requireAccess(MODULE, 'view');
  const canEdit = requireAccess(MODULE, 'edit');
  const bodyOf = req => (isObject(req.body) ? req.body : fail(400, 'Body phải là JSON object'));

  // ---- Writing runs (shared by import and ingest) -------------------------------------------

  async function insertChunks(insert, runId, rows) {
    for (let i = 0; i < rows.length; i += WRITE_CHUNK) {
      await insert(rows.slice(i, i + WRITE_CHUNK).map(row => ({ run_id: runId, ...row })));
    }
  }

  /** Stores parsed lines, then moves the run forward. Returns null when another request changed the run first. */
  async function append(run, parsed, { done, at, batch = null }) {
    const { store } = getDeps();
    await insertChunks(store.addEvents, run.id, parsed.events);
    await insertChunks(store.addIterations, run.id, parsed.iterations);
    const patch = { ...mergeRun(run, parsed), last_batch: batch };
    if (parsed.accepted + parsed.dropped > 0) patch.last_line_at = at.toISOString();
    if (done) {
      const earlier = await readRows(store.listEvents, run.id, run.line_count);
      Object.assign(patch, { status: 'done', finished_at: patch.last_iter_at, stats: computeStats(earlier.concat(parsed.events)) });
    }
    return store.updateRun(run.id, run.line_count, patch);
  }

  async function createRun({ user, tokenId = null, source, meta, parsed, done, at, contentHash = null }) {
    const { store } = getDeps();
    const run = await store.createRun({
      ...metaColumns(meta), source, status: 'running', user_id: user.id, token_id: tokenId, ...(contentHash ? { content_hash: contentHash } : {}),
      created_by_email: user.email, created_by_name: user.name ?? null, last_line_at: at.toISOString(), created_at: at.toISOString()
    });
    try {
      if ((parsed.accepted || done) && !await append(run, parsed, { done, at })) fail(409, 'Lần chạy vừa bị thay đổi. Hãy thử lại');
    } catch (error) {
      // The caller never learns this id, so do not leave a half-written run behind.
      await store.deleteRun(run.id).catch(cleanup => console.error('automation: cannot remove failed run:', cleanup?.message));
      throw error;
    }
    return run.id;
  }

  // ---- Hub pages ----------------------------------------------------------------------------

  router.get('/runs', ...canView, wrap(async (req, res) => {
    const { store, now } = getDeps();
    const query = req.query;
    const limit = query.limit === undefined ? 50 : Number(query.limit);
    if (!Number.isInteger(limit) || limit < 1 || limit > 200) fail(400, 'limit phải từ 1 đến 200');
    if (query.plat && !isPlat(query.plat)) fail(400, 'plat phải là android hoặc ios');
    const before = query.before ? new Date(String(query.before)) : null;
    if (before && Number.isNaN(before.getTime())) fail(400, 'before phải là ngày ISO');
    const withStats = query.stats === '1';
    const rows = await store.listRuns({
      pkg: text(query.pkg, 100), caseId: text(query.case, 200), plat: query.plat || null, userId: query.mine === '1' ? req.actor.id : null,
      before: before?.toISOString() ?? null, limit: limit + 1, withStats
    });
    const at = now();
    const runs = rows.slice(0, limit).map(row => ({
      ...runSummary(row, at), ...(withStats && row.status === 'done' ? { stats: row.stats ?? [] } : {})
    }));
    res.set('Cache-Control', 'no-store').json({ runs, ...(rows.length > limit ? { next: runs.at(-1).createdAt } : {}) });
  }));

  async function findRun(id) {
    const run = uuidPattern.test(id) ? await getDeps().store.getRun(id) : null;
    return run || fail(404, 'Không tìm thấy lần chạy này');
  }

  router.get('/runs/:id', ...canView, wrap(async (req, res) => {
    const { store, now } = getDeps();
    const run = await findRun(req.params.id);
    const withEvents = req.query.events === '1';
    const needsStats = run.status !== 'done';
    const [iterations, events] = await Promise.all([
      run.iter_total ? readRows(store.listIterations, run.id, run.line_count) : [],
      withEvents || needsStats ? readRows(store.listEvents, run.id, run.line_count, needsStats ? Infinity : MAX_EVENTS) : []
    ]);
    res.set('Cache-Control', 'no-store').json({
      run: runSummary(run, now()),
      iterations: iterations.map(publicIteration),
      stats: needsStats ? computeStats(events) : run.stats ?? [],
      ...(withEvents ? { events: capBytes(events.slice(0, MAX_EVENTS).map(publicEvent)) } : {})
    });
  }));

  router.post('/runs/import', ...canEdit, wrap(async (req, res) => {
    const body = bodyOf(req);
    if (typeof body.jsonl !== 'string') fail(400, 'Thiếu jsonl');
    if (body.meta != null && !isObject(body.meta)) fail(400, 'meta phải là object');
    const lines = body.jsonl.split(/\r?\n/).map(line => line.trim()).filter(line => line.startsWith('{'));
    // One line too many is enough to tell a file over the limit from a full one.
    const parsed = parseLines(lines, 0, MAX_RUN_LINES + 1);
    if (!parsed.accepted) fail(400, 'File không có dòng begin, end, mark hoặc run hợp lệ');
    if (parsed.accepted > MAX_RUN_LINES) fail(413, `Tối đa ${MAX_RUN_LINES} dòng mỗi lần chạy`);
    const { store, now } = getDeps();
    const contentHash = createHash('sha256').update(lines.join('\n')).digest('hex');
    const duplicate = async () => {
      const existing = await store.findRunByContentHash(req.actor.id, contentHash);
      return existing && res.status(409).json({ error: 'Lần đo này đã có trên App Hub', code: 'duplicate', id: existing.id });
    };
    if (await duplicate()) return;
    try {
      const id = await createRun({
        user: req.actor, source: 'upload', meta: { ...metaFromLines(lines), ...body.meta }, parsed, done: true, at: now(), contentHash
      });
      res.status(201).json({ id });
    } catch (error) {
      if (error?.code !== '23505' || !await duplicate()) throw error;
    }
  }));

  router.delete('/runs/:id', ...canEdit, wrap(async (req, res) => {
    const { store } = getDeps();
    const run = await findRun(req.params.id);
    if (run.user_id !== req.actor.id && !isHubAdmin(req.actor)) fail(403, 'Bạn chỉ xoá được lần chạy của mình');
    await store.deleteRun(run.id);
    res.status(204).end();
  }));

  // JSON with base64 data instead of a binary body, so the Lambda adapter and gateway need no binary settings.
  router.get('/cli', ...canView, wrap(async (_req, res) => {
    const cli = await getDeps().readCliPackage() || fail(503, 'Gói momo-perf chưa có trên máy chủ. Hãy báo Admin của App Hub');
    res.set('Cache-Control', 'no-store').json(cli);
  }));

  // ---- Upload tokens (own only) -------------------------------------------------------------

  router.get('/tokens', ...canEdit, wrap(async (req, res) => {
    const tokens = await getDeps().store.listTokens(req.actor.id);
    res.set('Cache-Control', 'no-store').json({ tokens: tokens.map(publicToken) });
  }));

  router.post('/tokens', ...canEdit, wrap(async (req, res) => {
    const { store, now } = getDeps();
    const name = text(bodyOf(req).name, 80) || fail(400, 'Hãy đặt tên cho token');
    const at = now();
    const active = await store.listActiveTokens(req.actor.id, at.toISOString());
    if (active.length >= MAX_ACTIVE_TOKENS) fail(409, `Mỗi người có tối đa ${MAX_ACTIVE_TOKENS} token còn hạn. Hãy thu hồi bớt token cũ`);
    const token = newToken();
    const row = await store.createToken({
      user_id: req.actor.id, name, token_hash: hashToken(token), last4: token.slice(-4),
      created_at: at.toISOString(), expires_at: new Date(at.getTime() + TOKEN_DAYS * 86_400_000).toISOString()
    });
    // The only response that ever carries the full token.
    res.status(201).set('Cache-Control', 'no-store').json({ token, id: row.id, last4: row.last4, expires_at: iso(row.expires_at) });
  }));

  router.delete('/tokens/:id', ...canEdit, wrap(async (req, res) => {
    const { store, now } = getDeps();
    const token = uuidPattern.test(req.params.id) ? await store.getToken(req.params.id) : null;
    if (!token || token.user_id !== req.actor.id) fail(404, 'Không tìm thấy token này');
    if (!token.revoked_at) await store.updateToken(token.id, { revoked_at: now().toISOString() });
    res.status(204).end();
  }));

  // ---- momo-perf CLI ------------------------------------------------------------------------

  const tokenAuth = wrap(async (req, _res, next) => {
    const { store, hubStore, now } = getDeps();
    const at = now();
    const secret = readBearer(req.get('authorization'));
    const token = secret ? await store.findTokenByHash(hashToken(secret)) : null;
    if (!isUsable(token, at)) fail(401, 'Token không hợp lệ, đã hết hạn hoặc đã bị thu hồi');
    const user = await hubStore.getUser(token.user_id);
    if (rank(await moduleLevel(hubStore, user, MODULE, at)) < rank('edit')) fail(403, 'Chủ token không còn quyền tải lên ở mảng Automation');
    if (!token.last_used_at || at - new Date(token.last_used_at) >= LAST_USED_STEP_MS) {
      await store.updateToken(token.id, { last_used_at: at.toISOString() });
    }
    req.token = token;
    req.tokenUser = user;
    next();
  });

  function linesOf(body, required) {
    const lines = body.lines ?? (required ? null : []);
    if (!Array.isArray(lines)) fail(400, 'lines phải là mảng chuỗi JSONL');
    if (lines.length > MAX_LINES_PER_CALL) fail(413, `Tối đa ${MAX_LINES_PER_CALL} dòng mỗi lần gửi`);
    return lines;
  }

  router.post('/ingest/runs', tokenAuth, wrap(async (req, res) => {
    const { now, publicOrigin } = getDeps();
    const body = bodyOf(req);
    if (!isObject(body.meta) || body.meta.tool !== 'momo-perf') fail(400, 'meta.tool phải là momo-perf');
    const id = await createRun({
      user: req.tokenUser, tokenId: req.token.id, source: 'cli', meta: body.meta,
      parsed: parseLines(linesOf(body, false)), done: body.done === true, at: now()
    });
    res.status(201).json({ id, url: `${(publicOrigin || '').trim().replace(/\/+$/, '')}/automation/runs/${id}` });
  }));

  router.post('/ingest/runs/:id/lines', tokenAuth, wrap(async (req, res) => {
    const { store, now } = getDeps();
    const body = bodyOf(req);
    const lines = linesOf(body, true);
    const done = body.done === true;
    const hash = createHash('sha256').update(JSON.stringify([lines, done])).digest('hex');
    // The CLI sends a batch again when the answer was lost. Event lines carry a clock, so equal batches are the same batch.
    const repeated = run => run.last_batch?.hash === hash && { accepted: run.last_batch.accepted, dropped: run.last_batch.dropped };
    const ownRun = async () => {
      const run = await findRun(req.params.id);
      return run.token_id === req.token.id ? run : fail(404, 'Không tìm thấy lần chạy này');
    };

    const run = await ownRun();
    if (repeated(run)) return res.json(repeated(run));
    if (run.status !== 'running') fail(409, 'Lần chạy đã kết thúc, không nhận thêm dòng');
    const parsed = parseLines(lines, run.line_count);
    const result = { accepted: parsed.accepted, dropped: parsed.dropped };
    if (!await append(run, parsed, { done, at: now(), batch: { hash, ...result } })) {
      if (!repeated(await ownRun())) fail(409, 'Lần chạy đang nhận một lô khác. Hãy gửi tuần tự');
    }
    res.json(result);
  }));

  router.use(automationErrorHandler);
  return router;
}
