// Pure permission rules for App Hub. No I/O, so every rule is unit-testable.
//
// Hub roles: owner (one person) > admin > member.
// Module levels: none < view < edit < manage. Owner and admins have 'manage' in every module.

export const HUB_ROLES = ['owner', 'admin', 'member'];
export const LEVELS = ['none', 'view', 'edit', 'manage'];
export const rank = level => LEVELS.indexOf(level);

export const isExpired = (user, now) => !!user?.expires_at && new Date(user.expires_at) <= now;
export const isActive = (user, now) => !!user && user.status === 'active' && !isExpired(user, now);
export const isHubAdmin = user => user?.hub_role === 'owner' || user?.hub_role === 'admin';

/** 'active' | 'expired' | 'disabled' | 'not_member' */
export function memberState(user, now) {
  if (!user) return 'not_member';
  if (user.status !== 'active') return 'disabled';
  return isExpired(user, now) ? 'expired' : 'active';
}

export function levelFor(user, rows, moduleId, now) {
  if (!isActive(user, now)) return 'none';
  if (isHubAdmin(user)) return 'manage';
  return rows.find(row => row.user_id === user.id && row.module_id === moduleId)?.level || 'none';
}

export function accessMap(user, rows, modules, now) {
  return Object.fromEntries(modules.map(module => [module.id, levelFor(user, rows, module.id, now)]));
}

/** Modules this actor may hand out levels in (hub admins: all). */
export function managedModules(actor, rows, modules, now) {
  return modules.filter(module => levelFor(actor, rows, module.id, now) === 'manage').map(module => module.id);
}

/**
 * May `actor` set `target`'s level in `moduleId` from `currentLevel` to `level`?
 * `target` may be a not-yet-created member ({ hub_role: 'member' }).
 * Module managers may give view/edit in their own module to plain members, but may not
 * create or demote other managers, and may not change themselves.
 */
export function canSetLevel({ actor, actorRows, target, moduleId, currentLevel = 'none', level, now }) {
  if (!isActive(actor, now) || !LEVELS.includes(level)) return false;
  if (target.hub_role !== 'member') return false; // owner/admin already have manage everywhere
  if (isHubAdmin(actor)) return true;
  if (target.id && target.id === actor.id) return false;
  return levelFor(actor, actorRows, moduleId, now) === 'manage' && level !== 'manage' && currentLevel !== 'manage';
}

/** Only the owner changes hub roles, never their own, and the owner role cannot be given away here. */
export function canChangeRole({ actor, target, role, now }) {
  return isActive(actor, now) && actor.hub_role === 'owner' && target.id !== actor.id
    && target.hub_role !== 'owner' && (role === 'admin' || role === 'member');
}

/** Status, expiry and removal: hub admins on members; only the owner on admins; nobody on the owner or themselves. */
export function canManageMember({ actor, target, now }) {
  if (!isActive(actor, now) || target.id === actor.id || target.hub_role === 'owner') return false;
  if (target.hub_role === 'admin') return actor.hub_role === 'owner';
  return isHubAdmin(actor);
}
