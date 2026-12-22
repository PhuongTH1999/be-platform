import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { gzipSync } from 'node:zlib';
import { createApp } from '../src/app.js';
import automationProject from '../automation/src/project.js';
import { createCliPackageReader, versionInTgz } from '../automation/src/cli-package.js';
import { createAutomationRouter } from '../automation/src/routes.js';
import { MAX_LINE_BYTES, MAX_RUN_LINES, metaFromLines, parseLine, parseLines } from '../automation/src/events.js';
import { computeStats, summarise } from '../automation/src/stats.js';
import { hashToken, newToken, readBearer } from '../automation/src/tokens.js';
import { createAuthMiddleware } from '../hub-access/src/routes.js';
import { createSessions } from '../hub-access/src/session.js';

const SAMPLE = readFileSync(new URL('./fixtures/automation-ph-r3.jsonl', import.meta.url), 'utf8');
const PKG = 'promotion-hub';
const META = { tool: 'momo-perf', toolVersion: '1.2.0', plat: 'android', device: { id: 'D1', model: 'SM-S931B', os: 'Android 15' }, cases: ['ph.home.first_content'] };
const event = (ev, id, extra = {}) => JSON.stringify({ v: 1, pkg: PKG, ev, name: 'A', id, t: id * 1e6, plat: 'android', run: 'r1', ...extra });
const runLine = (iter, extra = {}) => JSON.stringify({ ev: 'run', v: 1, case: 'ph.home.first_content', pkg: PKG, iter, ok: true, wallMs: 900, at: `2026-12-16T00:00:0${iter}.000Z`, ...extra });

function memoryStores() {
  const users = new Map(); const modules = [{ id: 'automation', name: 'Automation', status: 'beta' }]; const tokens = new Map(); const runs = new Map();
  let events = []; let iterations = [];
  const clone = value => value && structuredClone(value);
  const upsert = (list, rows) => {
    for (const row of rows) {
      const i = list.findIndex(item => item.run_id === row.run_id && item.seq === row.seq);
      if (i < 0) list.push(clone(row)); else list[i] = clone(row);
    }
  };
  const windowOf = (list, runId, from, to) => {
    assert.ok(to - from < 1000, 'a read window may not pass the Supabase row cap');
    return list.filter(row => row.run_id === runId && row.seq >= from && row.seq <= to).sort((a, b) => a.seq - b.seq).map(({ run_id: _r, ...row }) => clone(row));
  };
  const hidden = ({ token_hash: _h, ...row }) => clone(row);
  return {
    users, modules, tokens, runs, rows: () => ({ events, iterations }),
    hubStore: {
      async findUserByEmail(email) { return clone([...users.values()].find(user => user.email === email) || null); },
      async getUser(id) { return clone(users.get(id) || null); },
      async listModules() { return clone(modules); }
    },
    store: {
      async createToken(row) { const token = { id: randomUUID(), last_used_at: null, revoked_at: null, ...row }; tokens.set(token.id, token); return hidden(token); },
      async findTokenByHash(hash) { const token = [...tokens.values()].find(item => item.token_hash === hash); return token ? hidden(token) : null; },
      async getToken(id) { return tokens.has(id) ? hidden(tokens.get(id)) : null; },
      async listTokens(userId) { return [...tokens.values()].filter(item => item.user_id === userId).map(hidden); },
      async listActiveTokens(userId, nowIso) { return [...tokens.values()].filter(item => item.user_id === userId && !item.revoked_at && item.expires_at > nowIso).map(({ id }) => ({ id })); },
      async updateToken(id, patch) { Object.assign(tokens.get(id), patch); },
      async createRun(row) {
        if (row.content_hash && [...runs.values()].some(item => item.user_id === row.user_id && item.content_hash === row.content_hash)) {
          throw { code: '23505', message: 'duplicate key value violates unique constraint "automation_runs_user_content_hash"' };
        }
        const run = { id: randomUUID(), pkgs: [], iter_ok: 0, iter_total: 0, line_count: 0, last_batch: null, last_iter_at: null, stats: null, finished_at: null, ...clone(row) };
        runs.set(run.id, run); return clone(run);
      },
      async getRun(id) { return clone(runs.get(id) || null); },
      async findRunByContentHash(userId, hash) {
        const run = [...runs.values()].find(item => item.user_id === userId && item.content_hash === hash);
        return run ? { id: run.id } : null;
      },
      async listRuns({ pkg, plat, caseId, userId, before, limit, withStats }) {
        return [...runs.values()].filter(run => (!userId || run.user_id === userId) && (!pkg || run.pkgs.includes(pkg)) && (!plat || run.plat === plat)
          && (!caseId || run.cases.includes(caseId)) && (!before || run.created_at < before))
          .sort((a, b) => b.created_at.localeCompare(a.created_at)).slice(0, limit)
          .map(({ stats, ...run }) => clone(withStats ? { ...run, stats } : run));
      },
      async updateRun(id, lineCount, patch) {
        const run = runs.get(id);
        if (!run || run.status !== 'running' || run.line_count !== lineCount) return null;
        Object.assign(run, clone(patch)); return clone(run);
      },
      async deleteRun(id) { runs.delete(id); events = events.filter(row => row.run_id !== id); iterations = iterations.filter(row => row.run_id !== id); },
      async addEvents(rows) {
        // Appending in order is the common case; the linear upsert would make the large test quadratic.
        if (rows.length > 500) events.push(...clone(rows)); else upsert(events, rows);
      },
      async addIterations(rows) { upsert(iterations, rows); },
      async listEvents(runId, from, to) { return windowOf(events, runId, from, to); },
      async listIterations(runId, from, to) { return windowOf(iterations, runId, from, to); }
    }
  };
}

async function start({ publicOrigin, readCliPackage } = {}) {
  const memory = memoryStores();
  let clock = new Date('2026-12-16T00:00:00Z');
  const now = () => clock;
  const sessions = createSessions({ secret: 'test-secret-that-is-long-enough-1234567890' });
  const { requireAccess } = createAuthMiddleware(() => ({ store: memory.hubStore, sessions, now }));
  const router = createAutomationRouter(() => ({ store: memory.store, hubStore: memory.hubStore, now, publicOrigin, readCliPackage }), { requireAccess });
  // The real app, so the shared 1 MB body limit is part of the test.
  const server = createApp([{ ...automationProject, router }]).listen(0, '127.0.0.1');
  await new Promise(resolve => server.once('listening', resolve));
  const call = async (path, { method = 'GET', token, body } = {}) => {
    const response = await fetch(`http://127.0.0.1:${server.address().port}/api/automation${path}`, {
      method, headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}) },
      body: body === undefined ? undefined : JSON.stringify(body)
    });
    const content = await response.text();
    return { status: response.status, body: content ? JSON.parse(content) : null, headers: response.headers };
  };
  const member = (email, patch = {}) => {
    const user = { id: randomUUID(), email, name: 'Tên', hub_role: 'member', status: 'active', expires_at: null, ...patch };
    memory.users.set(user.id, user);
    return { user, session: sessions.issue({ email, name: user.name, picture: null }) };
  };
  const cliToken = async session => (await call('/tokens', { method: 'POST', token: session, body: { name: 'laptop' } })).body;
  return {
    ...memory, call, member, cliToken, post: (path, token, body) => call(path, { method: 'POST', token, body }),
    tick: ms => { clock = new Date(clock.getTime() + ms); }, close: () => new Promise(resolve => server.close(resolve))
  };
}

async function withHub(options, run) {
  const hub = await start(options);
  try { await run(hub); } finally { await hub.close(); }
}

// ---- Pure rules ------------------------------------------------------------------------------

test('percentiles interpolate like momo-perf report', () => {
  const stats = summarise([271.3, 193.2, 233.1, 210, 220.8]);
  assert.deepEqual([stats.n, stats.p50, stats.p90, stats.min, stats.max, stats.mean], [5, 220.8, 256, 193.2, 271.3, 225.7]);
  assert.equal(stats.cvPct, 13);
  assert.deepEqual(summarise([10]), { n: 1, p50: 10, p90: 10, min: 10, max: 10, mean: 10, cvPct: 0 });
  assert.equal(summarise([0, 0]).cvPct, 0);
});

test('stats of the real sample file match the contract', () => {
  const rows = computeStats(parseLines(SAMPLE.split('\n')).events);
  const first = rows.find(row => row.name === 'PromotionHub:Home:FirstContent');
  const open = rows.find(row => row.name === 'PromotionHub:Home:Open');
  assert.deepEqual([first.n, first.p50, first.p90], [6, 221.3, 233.4]);
  assert.deepEqual([open.p50, open.p90], [221.4, 233.5]);
});

test('a mark pairs by id inside its own package and process, once per start and name', () => {
  const mark = (id, begin, extra) => event('mark', id, { name: 'M', attrs: { begin }, ...extra });
  const rows = computeStats(parseLines([
    event('begin', 1), mark(5, 1), mark(9, 1),       // 4 ms; the second mark of the same start is ignored
    mark(7, 1, { run: 'r2' }), mark(7, 99), mark(7, 'x'), // other process, unknown start, not numeric
    event('mark', 10, { name: 'S' }), mark(13, 10)   // a mark can be a start: 3 ms
  ]).events);
  assert.deepEqual(rows.map(({ name, n, min, max }) => ({ name, n, min, max })), [{ name: 'M', n: 2, min: 3, max: 4 }]);
});

test('only valid v1 lines are kept', () => {
  assert.equal(parseLine(event('end', 1, { ms: 12.5 })).row.ms, 12.5);
  assert.deepEqual(parseLine(runLine(1)).row, { case_id: 'ph.home.first_content', pkg: PKG, iter: 1, ok: true, wall_ms: 900, error: null });
  const base = { v: 1, pkg: PKG, ev: 'mark', name: 'A' };
  for (const bad of [
    'not json', '[]', 'null', 42, JSON.stringify({ ...base, v: 2 }), JSON.stringify({ ...base, ev: 'hello' }), JSON.stringify({ ...base, name: '' }),
    JSON.stringify({ ...base, pkg: undefined }), JSON.stringify({ ...base, attrs: { a: 'x'.repeat(MAX_LINE_BYTES) } }),
    JSON.stringify({ ...base, attrs: { a: 'nul\0' } }), '{"v":1,"pkg":"p","ev":"mark","name":"A","attrs":{"a":"\\ud800"}}', runLine(-1)
  ]) assert.equal(parseLine(bad), null, String(bad).slice(0, 60));
  assert.ok(parseLine(JSON.stringify({ ...base, attrs: { emoji: '🚀' } })));
});

test('lines over the run limit are dropped and numbering continues', () => {
  const parsed = parseLines([event('mark', 1), 'bad', runLine(1), event('mark', 2)], MAX_RUN_LINES - 2);
  assert.deepEqual([parsed.accepted, parsed.dropped], [2, 2]);
  assert.equal(parsed.events[0].seq, MAX_RUN_LINES - 1);
  assert.equal(parsed.iterations[0].seq, MAX_RUN_LINES);
});

test('meta comes from the file meta line; tokens have the agreed shape', () => {
  const meta = metaFromLines(SAMPLE.split('\n'));
  assert.equal(meta.device.model, 'SM-S931B');
  assert.equal(meta.startedAt, '2026-12-15T10:38:04.241Z');
  const token = newToken();
  assert.match(token, /^mp_[A-Za-z0-9_-]{43}$/);
  assert.equal(readBearer(`Bearer ${token}`), token);
  assert.equal(readBearer(`Bearer ${token}x`), null);
});

// ---- Tokens ----------------------------------------------------------------------------------

test('token lifecycle: shown once, stored hashed, own only, revoke, limit, expiry', () => withHub({}, async hub => {
  const { session } = hub.member('editor@example.com');
  const created = await hub.post('/tokens', session, { name: ' laptop ' });
  assert.equal(created.status, 201);
  const { token, id, last4, expires_at } = created.body;
  assert.match(token, /^mp_[A-Za-z0-9_-]{43}$/);
  assert.equal(last4, token.slice(-4));
  assert.equal(expires_at, '2027-03-16T00:00:00.000Z');
  assert.equal(hub.tokens.get(id).token_hash, hashToken(token));
  assert.ok(!JSON.stringify([...hub.tokens.values()]).includes(token));

  const list = await hub.call('/tokens', { token: session });
  assert.deepEqual(list.body.tokens, [{ id, name: 'laptop', last4, created_at: '2026-12-16T00:00:00.000Z', expires_at, last_used_at: null, revoked_at: null }]);

  const other = hub.member('other@example.com');
  assert.deepEqual((await hub.call('/tokens', { token: other.session })).body.tokens, []);
  assert.equal((await hub.call(`/tokens/${id}`, { method: 'DELETE', token: other.session })).status, 404);
  assert.equal((await hub.post('/tokens', session, { name: '  ' })).status, 400);

  for (let i = 0; i < 4; i++) assert.equal((await hub.post('/tokens', session, { name: `t${i}` })).status, 201);
  assert.equal((await hub.post('/tokens', session, { name: 'sixth' })).status, 409);

  assert.equal((await hub.post('/ingest/runs', token, { meta: META })).status, 201);
  assert.equal(hub.tokens.get(id).last_used_at, '2026-12-16T00:00:00.000Z');
  assert.equal((await hub.call(`/tokens/${id}`, { method: 'DELETE', token: session })).status, 204);
  assert.equal((await hub.call(`/tokens/${id}`, { method: 'DELETE', token: session })).status, 204);
  assert.equal((await hub.post('/ingest/runs', token, { meta: META })).status, 401);

  const next = await hub.post('/tokens', session, { name: 'after revoke' });
  assert.equal(next.status, 201);
  hub.tick(90 * 86_400_000);
  assert.equal((await hub.post('/ingest/runs', next.body.token, { meta: META })).status, 401);
}));

test('ingest auth: 401 without a valid token, 403 once its user lost access', () => withHub({}, async hub => {
  const { user, session } = hub.member('editor@example.com');
  const { token } = await hub.cliToken(session);
  assert.equal((await hub.post('/ingest/runs', undefined, { meta: META })).status, 401);
  assert.equal((await hub.post('/ingest/runs', session, { meta: META })).status, 401);
  assert.equal((await hub.post('/ingest/runs', newToken(), { meta: META })).status, 401);
  assert.equal((await hub.call('/runs', { token })).status, 401); // a CLI token does not open the hub pages

  hub.modules[0].status = 'planned';
  assert.equal((await hub.post('/ingest/runs', token, { meta: META })).status, 403);
  hub.modules[0].status = 'live';
  for (const patch of [{ status: 'disabled' }, { status: 'active', expires_at: '2026-01-01T00:00:00Z' }]) {
    Object.assign(hub.users.get(user.id), patch);
    assert.equal((await hub.post('/ingest/runs', token, { meta: META })).status, 403);
  }
  assert.equal(hub.runs.size, 0);
}));

// ---- Ingest ----------------------------------------------------------------------------------

test('ingest: create, append, done, then read the run', () => withHub({ publicOrigin: 'https://hub.example.com/' }, async hub => {
  const { session } = hub.member('editor@example.com');
  const { token } = await hub.cliToken(session);
  const created = await hub.post('/ingest/runs', token, { meta: { ...META, label: 'nightly' }, lines: [event('begin', 1), 'garbage'] });
  assert.equal(created.status, 201);
  const { id, url } = created.body;
  assert.deepEqual(created.body, { id, url: `https://hub.example.com/automation/runs/${id}` });

  const lines = [event('mark', 5, { name: 'M', attrs: { begin: 1 } }), event('end', 1, { ms: 12.34 }), runLine(1), '{"hello":true}'];
  const appended = await hub.post(`/ingest/runs/${id}/lines`, token, { lines });
  assert.deepEqual([appended.status, appended.body], [200, { accepted: 3, dropped: 1 }]);
  // The same batch again (lost answer) is answered the same way and not stored twice.
  assert.deepEqual((await hub.post(`/ingest/runs/${id}/lines`, token, { lines })).body, { accepted: 3, dropped: 1 });
  assert.equal(hub.rows().events.length, 3);

  const live = await hub.call(`/runs/${id}`, { token: session });
  assert.equal(live.body.run.status, 'running');
  assert.deepEqual(live.body.stats.map(row => [row.name, row.p50]), [['A', 12.3], ['M', 4]]); // M starts in an earlier batch
  assert.equal(live.body.events, undefined);

  const end = { lines: [runLine(2, { ok: false, wallMs: undefined, error: 'timeout' })], done: true };
  assert.deepEqual((await hub.post(`/ingest/runs/${id}/lines`, token, end)).body, { accepted: 1, dropped: 0 });
  assert.deepEqual((await hub.post(`/ingest/runs/${id}/lines`, token, end)).body, { accepted: 1, dropped: 0 });
  assert.equal((await hub.post(`/ingest/runs/${id}/lines`, token, { lines: [event('mark', 8)] })).status, 409);

  const { run, iterations, stats, events } = (await hub.call(`/runs/${id}?events=1`, { token: session })).body;
  assert.deepEqual(run, {
    id, source: 'cli', status: 'done', pkgs: [PKG], plat: 'android', device: META.device, cases: ['ph.home.first_content'],
    label: 'nightly', branch: null, commit: null, iterOk: 1, iterTotal: 2, createdBy: { name: 'Tên', email: 'editor@example.com' },
    startedAt: null, finishedAt: '2026-12-16T00:00:02.000Z', createdAt: '2026-12-16T00:00:00.000Z'
  });
  assert.deepEqual(iterations, [
    { case: 'ph.home.first_content', pkg: PKG, iter: 1, ok: true, wallMs: 900 },
    { case: 'ph.home.first_content', pkg: PKG, iter: 2, ok: false, error: 'timeout' }
  ]);
  assert.deepEqual(stats, live.body.stats);
  assert.deepEqual(events[1], { seq: 2, ev: 'mark', pkg: PKG, name: 'M', id: 5, run: 'r1', t: 5e6, attrs: { begin: 1 } });
}));

test('ingest: an empty done call finishes a run; a lost write is safe to send again', () => withHub({}, async hub => {
  const { session } = hub.member('editor@example.com');
  const { token } = await hub.cliToken(session);
  const { id, url } = (await hub.post('/ingest/runs', token, { meta: META })).body;
  assert.equal(url, `/automation/runs/${id}`);
  const { updateRun } = hub.store;
  hub.store.updateRun = async () => { throw new Error('connection lost'); };
  const lines = [event('end', 1, { ms: 5 })];
  assert.equal((await hub.post(`/ingest/runs/${id}/lines`, token, { lines })).status, 500);
  // A create that fails removes its half-written run.
  assert.equal((await hub.post('/ingest/runs', token, { meta: META, lines })).status, 500);
  assert.equal(hub.runs.size, 1);
  hub.store.updateRun = updateRun;
  assert.deepEqual((await hub.post(`/ingest/runs/${id}/lines`, token, { lines })).body, { accepted: 1, dropped: 0 });
  assert.equal(hub.rows().events.length, 1);
  assert.deepEqual((await hub.post(`/ingest/runs/${id}/lines`, token, { lines: [], done: true })).body, { accepted: 0, dropped: 0 });
  assert.equal(hub.runs.get(id).status, 'done');
  assert.equal(hub.runs.get(id).stats[0].n, 1);
}));

test('ingest: only the token that made the run can add lines; limits and bad bodies', () => withHub({}, async hub => {
  const { session } = hub.member('editor@example.com');
  const { token } = await hub.cliToken(session);
  const second = await hub.cliToken(session);
  const { id } = (await hub.post('/ingest/runs', token, { meta: META })).body;
  const path = `/ingest/runs/${id}/lines`;
  assert.equal((await hub.post(path, second.token, { lines: [] })).status, 404);
  assert.equal((await hub.post('/ingest/runs/not-a-uuid/lines', token, { lines: [] })).status, 404);
  assert.equal((await hub.post(path, token, {})).status, 400);
  assert.equal((await hub.post('/ingest/runs', token, {})).status, 400);
  assert.equal((await hub.post('/ingest/runs', token, { meta: { tool: 'other' } })).status, 400);
  assert.equal((await hub.post(path, token, { lines: Array(2001).fill('x') })).status, 413);

  // 1.2 MB passes the shared 1 MB limit, 1.6 MB does not pass the ingest limit.
  const big = event('mark', 1, { attrs: { pad: 'x'.repeat(8000) } });
  assert.deepEqual((await hub.post(path, token, { lines: Array(145).fill(big) })).body, { accepted: 145, dropped: 0 });
  assert.equal((await hub.post(path, token, { lines: Array(200).fill(big) })).status, 413);

  hub.runs.get(id).line_count = MAX_RUN_LINES - 1;
  assert.deepEqual((await hub.post(path, token, { lines: [event('mark', 1), event('mark', 2)] })).body, { accepted: 1, dropped: 1 });
  assert.deepEqual((await hub.post(path, token, { lines: [event('mark', 3)] })).body, { accepted: 0, dropped: 1 });
}));

test('a running run reads as stale after 30 quiet minutes and recovers with new lines', () => withHub({}, async hub => {
  const { session } = hub.member('editor@example.com');
  const { token } = await hub.cliToken(session);
  const { id } = (await hub.post('/ingest/runs', token, { meta: META })).body;
  const status = async () => (await hub.call(`/runs/${id}`, { token: session })).body.run.status;
  hub.tick(30 * 60_000 - 1);
  assert.equal(await status(), 'running');
  hub.tick(1);
  assert.equal(await status(), 'stale');
  assert.equal((await hub.call('/runs', { token: session })).body.runs[0].status, 'stale');
  assert.equal((await hub.post(`/ingest/runs/${id}/lines`, token, { lines: [event('mark', 1)] })).status, 200);
  assert.equal(await status(), 'running');
}));

// ---- Hub pages -------------------------------------------------------------------------------

test('import: the sample file becomes a done run with meta from the file', () => withHub({}, async hub => {
  const { session } = hub.member('editor@example.com');
  const viewer = hub.member('viewer@example.com');
  const imported = await hub.post('/runs/import', session, { jsonl: SAMPLE, meta: { tool: 'momo-perf', label: 'from hub' } });
  assert.equal(imported.status, 201);
  assert.deepEqual(Object.keys(imported.body), ['id']);
  const { run, stats, iterations } = (await hub.call(`/runs/${imported.body.id}`, { token: viewer.session })).body;
  assert.deepEqual([run.source, run.status, run.plat, run.label, run.device.model], ['upload', 'done', 'android', 'from hub', 'SM-S931B']);
  assert.deepEqual([run.startedAt, run.finishedAt], ['2026-12-15T10:38:04.241Z', '2026-12-15T10:40:21.651Z']);
  assert.deepEqual(run.cases.toSorted(), ['ph.block.render', 'ph.home.first_content']);
  assert.equal(iterations.length, run.iterTotal);
  assert.equal(stats.find(row => row.name === 'PromotionHub:Home:Open').p90, 233.5);

  assert.equal((await hub.post('/runs/import', session, { jsonl: 'nothing here\n{"a":1}' })).status, 400);
  assert.equal((await hub.post('/runs/import', session, {})).status, 400);
}));

test('import: limits, and reads page past 1000 rows and stop at 20000 events', () => withHub({}, async hub => {
  const { session } = hub.member('editor@example.com');
  const line = '{"v":1,"pkg":"p","ev":"end","name":"A","ms":1}\n';
  const { body } = await hub.post('/runs/import', session, { jsonl: line.repeat(20500) }); // about 1.2 MB of JSON
  const detail = (await hub.call(`/runs/${body.id}?events=1`, { token: session })).body;
  assert.equal(detail.stats[0].n, 20500);
  assert.equal(detail.events.length, 20000);
  assert.deepEqual([detail.events[0].seq, detail.events.at(-1).seq], [1, 20000]);
  assert.equal((await hub.post('/runs/import', session, { jsonl: line.repeat(MAX_RUN_LINES + 1) })).status, 413);
  assert.equal((await hub.post('/runs/import', session, { jsonl: 'x'.repeat(5 * 1024 * 1024) })).status, 413);
}));

test('runs list: filters, paging and ?stats=1', () => withHub({}, async hub => {
  const { session } = hub.member('editor@example.com');
  const { token } = await hub.cliToken(session);
  const ids = [];
  for (const [pkg, plat] of [['promotion-hub', 'android'], ['native-widget', 'ios'], ['promotion-hub', 'ios']]) {
    ids.push((await hub.post('/runs/import', session, { jsonl: event('end', 1, { pkg, plat, ms: 7 }) })).body.id);
    hub.tick(1000);
  }
  ids.push((await hub.post('/ingest/runs', token, { meta: META })).body.id);
  const list = async query => (await hub.call(`/runs${query}`, { token: session })).body;
  assert.deepEqual((await list('')).runs.map(run => run.id), ids.toReversed());
  assert.deepEqual((await list('?pkg=promotion-hub')).runs.map(run => run.id), [ids[2], ids[0]]);
  assert.deepEqual((await list('?pkg=promotion-hub&plat=ios')).runs.map(run => run.id), [ids[2]]);
  assert.deepEqual((await list('?case=ph.home.first_content')).runs.map(run => run.id), [ids[3]]);

  const first = await list('?limit=2');
  assert.deepEqual(first.runs.map(run => run.id), [ids[3], ids[2]]);
  const second = await list(`?limit=2&before=${encodeURIComponent(first.next)}`);
  assert.deepEqual(second.runs.map(run => run.id), [ids[1], ids[0]]);
  assert.equal(second.next, undefined);

  const stats = (await list('?stats=1')).runs.map(run => run.stats?.[0].p50);
  assert.deepEqual(stats, [undefined, 7, 7, 7]);
  assert.equal(first.runs[1].stats, undefined);
  for (const bad of ['?limit=0', '?limit=x', '?plat=web', '?before=x']) assert.equal((await hub.call(`/runs${bad}`, { token: session })).status, 400);
}));

test('runs list: ?mine=1 keeps own session imports and token uploads, with filters and paging', () => withHub({}, async hub => {
  const me = hub.member('me@example.com');
  const other = hub.member('other@example.com');
  const { token } = await hub.cliToken(me.session);
  const mine = [];
  const add = async (who, pkg) => {
    const { body } = await hub.post('/runs/import', who.session, { jsonl: event('end', 1, { pkg, ms: hub.runs.size + 1 }) });
    hub.tick(1000);
    return body.id;
  };
  mine.push(await add(me, 'promotion-hub'));
  await add(other, 'promotion-hub');
  mine.push(await add(me, 'native-widget'));
  mine.push((await hub.post('/ingest/runs', token, { meta: META })).body.id);
  hub.tick(1000);
  await add(other, 'native-widget');

  const list = async (query, who = me) => (await hub.call(`/runs${query}`, { token: who.session })).body;
  assert.equal((await list('')).runs.length, 5);
  assert.deepEqual((await list('?mine=1')).runs.map(run => run.id), mine.toReversed());
  assert.ok((await list('?mine=1')).runs.every(run => run.createdBy.email === 'me@example.com'));
  assert.equal((await list('?mine=0')).runs.length, 5);
  assert.equal((await list('?mine=yes')).runs.length, 5);
  assert.deepEqual((await list('?mine=1&pkg=promotion-hub')).runs.map(run => run.id), [mine[0]]);
  assert.equal((await list('?mine=1', other)).runs.length, 2);

  const first = await list('?mine=1&limit=2&stats=1');
  assert.deepEqual(first.runs.map(run => run.id), [mine[2], mine[1]]);
  assert.equal(first.runs[1].stats[0].n, 1);
  const second = await list(`?mine=1&limit=2&before=${encodeURIComponent(first.next)}`);
  assert.deepEqual(second.runs.map(run => run.id), [mine[0]]);
  assert.equal(second.next, undefined);
}));

test('import: the stats for the done card are there as soon as the import answers', () => withHub({}, async hub => {
  const { session } = hub.member('editor@example.com');
  const { body } = await hub.post('/runs/import', session, { jsonl: SAMPLE });
  const detail = (await hub.call(`/runs/${body.id}`, { token: session })).body;
  assert.equal(detail.run.status, 'done');
  assert.ok(detail.run.iterTotal > 0);
  assert.equal(detail.run.iterOk, detail.iterations.filter(row => row.ok).length);
  const open = detail.stats.find(row => row.name === 'PromotionHub:Home:Open');
  assert.deepEqual([open.p50, open.p90], [221.4, 233.5]);
  const listed = (await hub.call('/runs?mine=1&limit=1&stats=1', { token: session })).body.runs[0];
  assert.deepEqual([listed.id, listed.iterOk, listed.iterTotal], [body.id, detail.run.iterOk, detail.run.iterTotal]);
  assert.deepEqual(listed.stats, detail.stats);
}));

test('import: the same file twice from one user answers 409 with the first run id', () => withHub({}, async hub => {
  const me = hub.member('me@example.com');
  const other = hub.member('other@example.com');
  const first = await hub.post('/runs/import', me.session, { jsonl: SAMPLE });
  assert.equal(first.status, 201);

  const again = await hub.post('/runs/import', me.session, { jsonl: SAMPLE.replaceAll('\n', '\r\n') + '\n\n', meta: { label: 'retry' } });
  assert.equal(again.status, 409);
  assert.deepEqual(again.body, { error: 'Lần đo này đã có trên App Hub', code: 'duplicate', id: first.body.id });
  assert.equal(hub.runs.size, 1);

  assert.equal((await hub.post('/runs/import', other.session, { jsonl: SAMPLE })).status, 201);
  assert.equal((await hub.post('/runs/import', me.session, { jsonl: `${SAMPLE}\n${event('end', 999, { ms: 5 })}` })).status, 201);

  assert.equal((await hub.call(`/runs/${first.body.id}`, { method: 'DELETE', token: me.session })).status, 204);
  const afterDelete = await hub.post('/runs/import', me.session, { jsonl: SAMPLE });
  assert.equal(afterDelete.status, 201);

  const { token } = await hub.cliToken(me.session);
  const lines = [event('end', 1, { ms: 3 })];
  assert.equal((await hub.post('/ingest/runs', token, { meta: META, lines, done: true })).status, 201);
  assert.equal((await hub.post('/ingest/runs', token, { meta: META, lines, done: true })).status, 201);
  assert.equal((await hub.post('/runs/import', me.session, { jsonl: lines.join('\n') })).status, 201);

  const lookup = hub.store.findRunByContentHash;
  let calls = 0;
  hub.store.findRunByContentHash = async (...args) => (calls++ === 0 ? null : lookup(...args));
  const raced = await hub.post('/runs/import', me.session, { jsonl: SAMPLE });
  assert.deepEqual([raced.status, raced.body.code, raced.body.id], [409, 'duplicate', afterDelete.body.id]);
}));

test('roles: a member deletes only own runs, owner and admins any run; blocked accounts and planned modules get 403', () => withHub({}, async hub => {
  const author = hub.member('author@example.com');
  const other = hub.member('other@example.com');
  const bosses = [hub.member('owner@example.com', { hub_role: 'owner' }), hub.member('admin@example.com', { hub_role: 'admin' })];
  const blocked = [hub.member('off@example.com', { status: 'disabled' }), hub.member('old@example.com', { expires_at: '2026-01-01T00:00:00Z' }),
    hub.member('off.admin@example.com', { hub_role: 'admin', status: 'disabled' })];
  const gone = hub.member('gone@example.com');
  hub.users.delete(gone.user.id);
  const make = async who => (await hub.post('/runs/import', who.session, { jsonl: event('mark', 1) })).body.id;
  const remove = (id, who) => hub.call(`/runs/${id}`, { method: 'DELETE', token: who.session });

  const own = await make(author);
  assert.equal((await hub.call('/runs')).status, 401);
  assert.equal((await remove(own, other)).status, 403);
  for (const who of [...blocked, gone]) {
    for (const path of ['/runs', `/runs/${own}`, '/tokens', '/cli']) assert.equal((await hub.call(path, { token: who.session })).status, 403, path);
    assert.equal((await hub.post('/runs/import', who.session, { jsonl: event('mark', 1) })).status, 403);
    assert.equal((await hub.post('/tokens', who.session, { name: 'x' })).status, 403);
    assert.equal((await remove(own, who)).status, 403);
  }
  assert.equal((await remove(own, author)).status, 204);
  for (const boss of bosses) {
    const id = await make(author);
    assert.equal((await remove(id, boss)).status, 204);
    assert.equal((await remove(id, boss)).status, 404);
  }

  // A run uploaded with a token belongs to the token's owner, who may delete it.
  const { token } = await hub.cliToken(author.session);
  const uploaded = (await hub.post('/ingest/runs', token, { meta: META, lines: [event('mark', 1)], done: true })).body.id;
  assert.equal((await remove(uploaded, other)).status, 403);
  assert.equal((await remove(uploaded, author)).status, 204);
  assert.equal(hub.rows().events.length, 0);

  hub.modules[0].status = 'planned';
  for (const path of ['/runs', '/tokens']) {
    assert.equal((await hub.call(path, { token: author.session })).status, 403);
    for (const boss of bosses) assert.equal((await hub.call(path, { token: boss.session })).status, 200);
  }
  const bossToken = (await hub.cliToken(bosses[1].session)).token;
  assert.equal((await hub.post('/ingest/runs', bossToken, { meta: META })).status, 201);
}));

test('a missing migration answers 503', () => withHub({}, async hub => {
  const { session } = hub.member('viewer@example.com');
  hub.store.listRuns = async () => { throw { code: 'PGRST205', message: 'no table' }; };
  assert.equal((await hub.call('/runs', { token: session })).status, 503);
  hub.store.findRunByContentHash = async () => { throw { code: '42703', message: 'column automation_runs.content_hash does not exist' }; };
  const imported = await hub.post('/runs/import', session, { jsonl: event('end', 1, { ms: 1 }) });
  assert.deepEqual([imported.status, imported.body.error], [503, 'Chưa chạy migration automation']);
}));

// ---- momo-perf package -----------------------------------------------------------------------

function tgzOf(files) {
  const blocks = Object.entries(files).flatMap(([name, content]) => {
    const body = Buffer.from(content);
    const header = Buffer.alloc(512);
    header.write(name, 0);
    header.write(`${body.length.toString(8).padStart(11, '0')}\0`, 124);
    header.write('0', 156);
    return [header, body, Buffer.alloc((512 - body.length % 512) % 512)];
  });
  return gzipSync(Buffer.concat([...blocks, Buffer.alloc(1024)]));
}

test('cli: 503 until the package exists, then its JSON form, kept in memory', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'automation-cli-'));
  const file = join(dir, 'momo-perf.tgz');
  try {
    await withHub({ readCliPackage: createCliPackageReader(file) }, async hub => {
      const { session } = hub.member('viewer@example.com');
      const none = hub.member('none@example.com', { status: 'disabled' });
      const missing = await hub.call('/cli', { token: session });
      assert.equal(missing.status, 503);
      assert.match(missing.body.error, /momo-perf chưa có/);

      const tgz = tgzOf({
        'package/bin/momo-perf.js': 'x'.repeat(700), 'package/lib/package.json': '{"version":"9.9.9"}',
        'package/package.json': JSON.stringify({ name: 'momo-perf-cli', version: '1.3.0' })
      });
      writeFileSync(file, tgz);
      assert.equal((await hub.call('/cli')).status, 401);
      assert.equal((await hub.call('/cli', { token: none.session })).status, 403);
      const found = await hub.call('/cli', { token: session });
      assert.equal(found.status, 200);
      assert.equal(found.headers.get('cache-control'), 'no-store');
      assert.deepEqual(found.body, {
        name: 'momo-perf-cli-1.3.0.tgz', version: '1.3.0', size: tgz.length,
        sha256: createHash('sha256').update(tgz).digest('hex'), data: tgz.toString('base64')
      });

      rmSync(file);
      assert.deepEqual((await hub.call('/cli', { token: session })).body, found.body);
    });
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('cli: a package without a valid version is refused', () => {
  assert.throws(() => versionInTgz(tgzOf({ 'package/readme.md': 'x' })), /no package\.json/);
  assert.throws(() => versionInTgz(tgzOf({ 'package/package.json': '{"version":"../1"}' })), /valid version/);
});
