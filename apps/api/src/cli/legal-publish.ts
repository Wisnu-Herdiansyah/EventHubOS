import { parseArgs } from 'node:util';
import { loadMigratorConfig } from '@eventhub/config';
import { createPool } from '@eventhub/db';
import { LegalPublishError, publishLegalDocument } from '../modules/legal/publish.ts';

/**
 * Publish a new version of EventHub's Terms of Service or Privacy Policy (ADR-0075). Operators
 * only: needs DATABASE_MIGRATOR_URL. Owners are asked to accept it on the next page they open.
 *
 *   pnpm legal:publish terms   2026-12-01 https://eventhub.example/terms/2026-12-01   --by "Name"
 *   pnpm legal:publish privacy 2026-12-01 https://eventhub.example/privacy/2026-12-01 --by "Name"
 */
const { positionals, values } = parseArgs({
  allowPositionals: true,
  options: { by: { type: 'string' } },
});
const [kind, version, url] = positionals;
if (!kind || !version || !url || !values.by) {
  process.stderr.write(
    'Usage: pnpm legal:publish terms|privacy <version> <https address> --by "<your name>"\n',
  );
  process.exit(2);
}
const config = loadMigratorConfig(process.env);
const pool = createPool({
  connectionString: config.database.migratorUrl,
  applicationName: 'eventhub-legal-publish',
});
try {
  await publishLegalDocument(pool, { kind, version, url, operator: values.by });
  process.stdout.write(`published ${kind} ${version}\n`);
  process.stdout.write('Owners are asked to accept it on the next page they open.\n');
} catch (error) {
  if (error instanceof LegalPublishError) {
    process.stderr.write(`${error.message}\n`);
    process.exitCode = 1;
  } else {
    throw error;
  }
} finally {
  await pool.end();
}
