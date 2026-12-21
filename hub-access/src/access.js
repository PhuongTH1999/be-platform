// Pure permission rules for App Hub. No I/O, so every rule is unit-testable.
//
// One role per person: owner (one person) > admin > member.
// Each role has one level per module: owner and admins 'manage' everywhere, active members 'edit' in
// open (live, beta) modules and 'none' in planned ones. Everyone else has 'none'.
// Rows in hub_module_access are kept in the database but no longer decide anything.

export const HUB_ROLES = ['owner', 'admin', 'member'];
export const LEVELS = ['none', 'view', 'edit', 'manage'];
export const OPEN_STATUSES = ['live', 'beta'];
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

/** What a role gives in a module, whether or not the account is active. `module` is { id, status }. */
export function roleLevel(user, module) {
  if (isHubAdmin(user)) return 'manage';
  return user?.hub_role === 'member' && OPEN_STATUSES.includes(module?.status) ? 'edit' : 'none';
}

export const levelFor = (user, module, now) => (isActive(user, now) ? roleLevel(user, module) : 'none');

export function accessMap(user, modules, now) {
  return Object.fromEntries(modules.map(module => [module.id, levelFor(user, module, now)]));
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
