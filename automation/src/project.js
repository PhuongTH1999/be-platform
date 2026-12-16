import { requireAccess } from '../../hub-access/src/project.js';
import { hubStore } from '../../hub-access/src/store.js';
import { createCliPackageReader } from './cli-package.js';
import { createAutomationRouter } from './routes.js';
import { automationStore } from './store.js';

// Environment (root .env or Lambda configuration):
//   HUB_PUBLIC_ORIGIN  optional, e.g. https://hub.example.com; makes the run link returned to momo-perf absolute

const readCliPackage = createCliPackageReader(new URL('./assets/momo-perf.tgz', import.meta.url));
const getDeps = () => ({
  store: automationStore, hubStore, now: () => new Date(), publicOrigin: process.env.HUB_PUBLIC_ORIGIN, readCliPackage
});

export default {
  name: 'automation',
  basePath: '/api/automation',
  // Larger than the shared 1 MB limit; see src/app.js.
  bodyLimits: [{ path: '/ingest', limit: '1536kb' }, { path: '/runs/import', limit: '5mb' }],
  router: createAutomationRouter(getDeps, { requireAccess }),
  async checkDatabase(db) {
    // Warn instead of failing: other projects must keep running before this migration is applied.
    const { error } = await db.from('automation_runs').select('id').limit(1);
    if (error) console.warn(`automation: ${error.message}. Run automation/migrations/001_automation.sql`);
  }
};
