import { createAuthMiddleware, createHubRouter, ConfigError } from './routes.js';
import { createGoogleVerifier } from './google.js';
import { createSessions } from './session.js';
import { hubStore } from './store.js';

// Environment (root .env or Lambda configuration):
//   GOOGLE_CLIENT_ID    OAuth Web client ID; must match the frontend's VITE_GOOGLE_CLIENT_ID
//   HUB_SESSION_SECRET  random string, at least 32 characters (e.g. `openssl rand -base64 48`)
//   HUB_OWNER_EMAIL     Google email that becomes owner on its first sign-in

let deps;
function getDeps() {
  if (deps) return deps;
  const env = process.env;
  const missing = ['GOOGLE_CLIENT_ID', 'HUB_SESSION_SECRET'].filter(key => !env[key]?.trim());
  if (missing.length) throw new ConfigError(`Missing ${missing.join(', ')}`);
  let sessions;
  try { sessions = createSessions({ secret: env.HUB_SESSION_SECRET.trim() }); } catch (error) { throw new ConfigError(error.message); }
  deps = {
    store: hubStore,
    verifyGoogle: createGoogleVerifier({ clientId: env.GOOGLE_CLIENT_ID.trim() }),
    sessions,
    ownerEmail: env.HUB_OWNER_EMAIL?.trim().toLowerCase() || null,
    now: () => new Date()
  };
  return deps;
}

/** Protect another project's route: `router.patch(path, ...requireAccess('cornerstone', 'edit'), handler)`. */
export const { requireAccess } = createAuthMiddleware(getDeps);

export default {
  name: 'hub-access',
  basePath: '/api/hub',
  router: createHubRouter(getDeps),
  async checkDatabase(db) {
    // Warn instead of failing: other projects must keep running before this migration is applied.
    const { error } = await db.from('hub_users').select('id').limit(1);
    if (error) console.warn(`hub-access: ${error.message}. Run hub-access/migrations/001_create_hub_access.sql`);
  }
};
