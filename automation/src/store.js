import { getDB } from '../../src/db.js';

// Supabase access for App Hub › Automation. Tests replace this object with an in-memory store of the same shape.

const tokenFields = 'id, user_id, name, last4, created_at, expires_at, last_used_at, revoked_at';
const runFields = 'id, source, status, user_id, token_id, created_by_email, created_by_name, pkgs, plat, device, app, cases, label, branch, commit, '
  + 'iter_ok, iter_total, line_count, last_batch, last_line_at, last_iter_at, started_at, finished_at, created_at';
const eventFields = 'seq, ev, pkg, name, event_id, event_run, t, ms, attrs';
const iterationFields = 'seq, case_id, pkg, iter, ok, wall_ms, error';

async function run(query) {
  const { data, error } = await query;
  if (error) throw error;
  return data;
}

/** Postgres array literal with one quoted element; supabase-js does not quote elements itself. */
const arrayOf = value => `{"${value.replace(/["\\]/g, '\\$&')}"}`;

export const automationStore = {
  createToken: row => run(getDB().from('automation_tokens').insert(row).select(tokenFields).single()),
  findTokenByHash: hash => run(getDB().from('automation_tokens').select(tokenFields).eq('token_hash', hash).maybeSingle()),
  getToken: id => run(getDB().from('automation_tokens').select(tokenFields).eq('id', id).maybeSingle()),
  listTokens: userId => run(getDB().from('automation_tokens').select(tokenFields).eq('user_id', userId)
    .order('created_at', { ascending: false }).limit(200)),
  listActiveTokens: (userId, nowIso) => run(getDB().from('automation_tokens').select('id').eq('user_id', userId)
    .is('revoked_at', null).gt('expires_at', nowIso)),
  updateToken: (id, patch) => run(getDB().from('automation_tokens').update(patch).eq('id', id)),

  createRun: row => run(getDB().from('automation_runs').insert(row).select(runFields).single()),
  getRun: id => run(getDB().from('automation_runs').select(`${runFields}, stats`).eq('id', id).maybeSingle()),
  findRunByContentHash: (userId, hash) => run(getDB().from('automation_runs').select('id')
    .eq('user_id', userId).eq('content_hash', hash).limit(1).maybeSingle()),
  listRuns({ pkg, plat, caseId, userId, before, limit, withStats }) {
    let query = getDB().from('automation_runs').select(withStats ? `${runFields}, stats` : runFields);
    if (userId) query = query.eq('user_id', userId);
    if (pkg) query = query.contains('pkgs', arrayOf(pkg));
    if (caseId) query = query.contains('cases', arrayOf(caseId));
    if (plat) query = query.eq('plat', plat);
    if (before) query = query.lt('created_at', before);
    return run(query.order('created_at', { ascending: false }).limit(limit));
  },
  /** Updates only a running run that still has `lineCount` lines; null means another request changed it first. */
  updateRun: (id, lineCount, patch) => run(getDB().from('automation_runs').update(patch)
    .eq('id', id).eq('status', 'running').eq('line_count', lineCount).select(runFields).maybeSingle()),
  deleteRun: id => run(getDB().from('automation_runs').delete().eq('id', id)),

  // Upsert: a retry after a half-finished append writes the same seq again instead of failing.
  addEvents: rows => run(getDB().from('automation_events').upsert(rows, { onConflict: 'run_id,seq' })),
  addIterations: rows => run(getDB().from('automation_iterations').upsert(rows, { onConflict: 'run_id,seq' })),
  /** Rows with fromSeq <= seq <= toSeq. Keep the window at 1000 or less: Supabase returns at most 1000 rows. */
  listEvents: (runId, fromSeq, toSeq) => run(getDB().from('automation_events').select(eventFields)
    .eq('run_id', runId).gte('seq', fromSeq).lte('seq', toSeq).order('seq')),
  listIterations: (runId, fromSeq, toSeq) => run(getDB().from('automation_iterations').select(iterationFields)
    .eq('run_id', runId).gte('seq', fromSeq).lte('seq', toSeq).order('seq'))
};
