import { getDB } from '../../src/db.js';

// Supabase access for App Hub. Tests replace this object with an in-memory store of the same shape.

const userFields = 'id, email, name, picture, hub_role, status, expires_at, created_by, created_at, last_login_at';
const debugSessionFields = 'code, owner_email, label, client, event_count, created_at, expires_at';
const requestFields = 'id, email, name, picture, modules, reason, status, reviewed_by, reviewed_at, created_at';

async function run(query) {
  const { data, error } = await query;
  if (error) throw error;
  return data;
}

export const hubStore = {
  findUserByEmail: email => run(getDB().from('hub_users').select(userFields).eq('email', email).maybeSingle()),
  getUser: id => run(getDB().from('hub_users').select(userFields).eq('id', id).maybeSingle()),
  listUsers: () => run(getDB().from('hub_users').select(userFields).order('created_at').order('email')),
  createUsers: rows => run(getDB().from('hub_users').insert(rows).select(userFields)),
  updateUser: (id, patch) => run(getDB().from('hub_users').update(patch).eq('id', id).select(userFields).maybeSingle()),
  deleteUser: id => run(getDB().from('hub_users').delete().eq('id', id).select('id').maybeSingle()),

  listAccess(userId) {
    const query = getDB().from('hub_module_access').select('user_id, module_id, level');
    return run(userId ? query.eq('user_id', userId) : query);
  },
  setAccess: (row) => run(getDB().from('hub_module_access').upsert(row, { onConflict: 'user_id,module_id' })),
  removeAccess: (userId, moduleId) => run(getDB().from('hub_module_access').delete().eq('user_id', userId).eq('module_id', moduleId)),

  listModules: () => run(getDB().from('hub_modules').select('id, name, status, sort_order').order('sort_order')),
  listTools: () => run(getDB().from('hub_tools').select('id, module_id, name, min_level, sort_order').order('sort_order')),

  latestRequest: email => run(getDB().from('hub_access_requests').select(requestFields).eq('email', email)
    .order('created_at', { ascending: false }).limit(1).maybeSingle()),
  getRequest: id => run(getDB().from('hub_access_requests').select(requestFields).eq('id', id).maybeSingle()),
  listRequests: status => run(getDB().from('hub_access_requests').select(requestFields).eq('status', status).order('created_at')),
  createRequest: row => run(getDB().from('hub_access_requests').insert(row).select(requestFields).single()),
  updateRequest: (id, patch) => run(getDB().from('hub_access_requests').update(patch).eq('id', id).select(requestFields).maybeSingle()),
  closePendingRequests: (emails, patch) => run(getDB().from('hub_access_requests').update(patch).in('email', emails).eq('status', 'pending')),

  audit: entry => run(getDB().from('hub_audit_log').insert(entry)),

  // Miniapp debug sessions (migration 002)
  createDebugSession: row => run(getDB().from('hub_debug_sessions').insert(row).select(debugSessionFields).single()),
  getDebugSession: code => run(getDB().from('hub_debug_sessions').select(debugSessionFields).eq('code', code).maybeSingle()),
  listDebugSessions: (email, nowIso) => run(getDB().from('hub_debug_sessions').select(debugSessionFields)
    .eq('owner_email', email).gt('expires_at', nowIso).order('created_at', { ascending: false })),
  updateDebugSession: (code, patch) => run(getDB().from('hub_debug_sessions').update(patch).eq('code', code)),
  deleteDebugSession: code => run(getDB().from('hub_debug_sessions').delete().eq('code', code)),
  deleteExpiredDebugSessions: nowIso => run(getDB().from('hub_debug_sessions').delete().lte('expires_at', nowIso)),
  addDebugEvents: rows => run(getDB().from('hub_debug_events').insert(rows)),
  listDebugEvents: (code, afterId, limit) => run(getDB().from('hub_debug_events').select('id, at, type, name, status, duration_ms, data')
    .eq('code', code).gt('id', afterId).order('id').limit(limit)),
  listAudit: limit => run(getDB().from('hub_audit_log').select('id, actor, action, target, detail, created_at')
    .order('created_at', { ascending: false }).limit(limit))
};
