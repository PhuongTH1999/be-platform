// Parsing of momo-perf JSONL lines and run metadata. No I/O, so every rule is unit-testable.

export const MAX_LINES_PER_CALL = 2000;
export const MAX_LINE_BYTES = 8 * 1024;
export const MAX_RUN_LINES = 50000;
const MAX_CASES = 200;
const MAX_INT = 2_147_483_647;

export const isObject = value => value !== null && typeof value === 'object' && !Array.isArray(value);
export const isPlat = value => value === 'android' || value === 'ios';
const union = (...lists) => [...new Set(lists.flat())];
/** Trimmed, cut text that Postgres can store, or null when there is none. */
export const text = (value, max) => (typeof value === 'string' ? value.replaceAll('\0', '').trim().slice(0, max).toWellFormed() || null : null);
const integer = value => (Number.isSafeInteger(value) ? value : null);
const duration = value => (Number.isFinite(value) && value >= 0 ? value : null);
export function isoDate(value) {
  const date = typeof value === 'string' ? new Date(value) : null;
  return date && !Number.isNaN(date.getTime()) ? date.toISOString() : null;
}

/** One stored row from a raw line: { kind: 'event' | 'iteration', row, plat, at }, or null to drop it. */
export function parseLine(line) {
  if (typeof line !== 'string' || Buffer.byteLength(line) > MAX_LINE_BYTES) return null;
  let raw;
  try { raw = JSON.parse(line); } catch { return null; }
  if (!isObject(raw) || raw.v !== 1) return null;
  // jsonb and text cannot hold NUL or a lone surrogate; JSON.stringify leaves only those escaped as \u.
  if (/\\u(?:0000|d[89a-f])/.test(JSON.stringify(raw))) return null;
  const pkg = text(raw.pkg, 100);
  const plat = isPlat(raw.plat) ? raw.plat : null;
  if (!pkg) return null;
  if (raw.ev === 'run') {
    const caseId = text(raw.case, 200);
    if (!caseId || !Number.isInteger(raw.iter) || raw.iter < 0 || raw.iter > MAX_INT) return null;
    return { kind: 'iteration', plat, at: isoDate(raw.at), row: {
      case_id: caseId, pkg, iter: raw.iter, ok: raw.ok === true, wall_ms: duration(raw.wallMs), error: text(raw.error, 2000)
    } };
  }
  const name = text(raw.name, 300);
  if (!['begin', 'end', 'mark'].includes(raw.ev) || !name) return null;
  return { kind: 'event', plat, at: null, row: {
    ev: raw.ev, pkg, name, event_id: integer(raw.id), event_run: text(raw.run, 100), t: integer(raw.t),
    ms: raw.ev === 'end' ? duration(raw.ms) : null, attrs: isObject(raw.attrs) ? raw.attrs : null
  } };
}

/** Parse lines into rows numbered after `lastSeq`. Lines that are invalid or over `maxLines` per run are dropped. */
export function parseLines(lines, lastSeq = 0, maxLines = MAX_RUN_LINES) {
  const result = { events: [], iterations: [], accepted: 0, dropped: 0, plat: null, pkgs: [], cases: [], lastAt: null };
  const pkgs = new Set();
  const cases = new Set();
  for (const line of lines) {
    const parsed = lastSeq + result.accepted < maxLines ? parseLine(line) : null;
    if (!parsed) { result.dropped++; continue; }
    const row = { seq: lastSeq + ++result.accepted, ...parsed.row };
    (parsed.kind === 'event' ? result.events : result.iterations).push(row);
    pkgs.add(row.pkg);
    if (row.case_id) cases.add(row.case_id);
    result.plat ??= parsed.plat;
    if (parsed.at && (!result.lastAt || parsed.at > result.lastAt)) result.lastAt = parsed.at;
  }
  return { ...result, pkgs: [...pkgs], cases: [...cases] };
}

/** Run columns after adding `parsed` to `run`. */
export function mergeRun(run, parsed) {
  const lastIter = run.last_iter_at ? new Date(run.last_iter_at).toISOString() : null;
  return {
    line_count: run.line_count + parsed.accepted,
    pkgs: union(run.pkgs, parsed.pkgs),
    cases: union(run.cases, parsed.cases).slice(0, MAX_CASES),
    plat: parsed.plat ?? run.plat,
    iter_ok: run.iter_ok + parsed.iterations.filter(row => row.ok).length,
    iter_total: run.iter_total + parsed.iterations.length,
    last_iter_at: parsed.lastAt && (!lastIter || parsed.lastAt > lastIter) ? parsed.lastAt : lastIter
  };
}

function strings(value, keys) {
  if (!isObject(value)) return null;
  const entries = keys.map(key => [key, text(value[key], 200)]).filter(([, item]) => item);
  return entries.length ? Object.fromEntries(entries) : null;
}

/** Contract `Meta` as run columns. Unknown or malformed fields are ignored. */
export function metaColumns(meta) {
  return {
    tool_version: text(meta.toolVersion, 50),
    plat: isPlat(meta.plat) ? meta.plat : null,
    device: strings(meta.device, ['id', 'model', 'os']),
    app: strings(meta.app, ['id', 'version', 'build']),
    cases: union(Array.isArray(meta.cases) ? meta.cases.map(item => text(item, 200)).filter(Boolean) : []).slice(0, MAX_CASES),
    repeat: Number.isInteger(meta.repeat) && meta.repeat > 0 && meta.repeat <= MAX_INT ? meta.repeat : null,
    branch: text(meta.branch, 200),
    commit: text(meta.commit, 100),
    label: text(meta.label, 200),
    started_at: isoDate(meta.startedAt)
  };
}

/** Meta from the first `meta: true` line that `momo-perf record` / `run` writes, as `momo-perf upload` reads it. */
export function metaFromLines(lines) {
  for (const line of lines) {
    if (!line.includes('"meta"')) continue;
    let raw;
    try { raw = JSON.parse(line); } catch { continue; }
    if (!isObject(raw) || raw.meta !== true) continue;
    return {
      plat: raw.plat, device: { id: raw.device, model: raw.model, os: raw.os }, app: raw.app,
      cases: raw.cases, repeat: raw.repeat, startedAt: raw.recordedAt
    };
  }
  return {};
}
