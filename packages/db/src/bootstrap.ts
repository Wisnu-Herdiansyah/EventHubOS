import { createHash, createHmac, pbkdf2Sync, randomBytes } from 'node:crypto';
import type pg from 'pg';

/**
 * Database role bootstrap, executed once per environment by a platform operator as the owner of
 * the target database. CREATEROLE is enough: managed databases such as Cloud SQL offer no
 * superuser (ADR-0096). Creates three roles, none of which may bypass row-level security:
 *
 *  - eventhub_migrator: owns the `eventhub` schema; used only by the migration job. Reaches every
 *    row through its own policy (migration 0055), for reviewed backfills and SECURITY DEFINER
 *    functions. Never used by runtime workloads.
 *  - eventhub_app:      runtime API role. Owns nothing, column-scoped grants.
 *  - eventhub_worker:   outbox relay role. Delivery-state access only.
 *
 * Passwords are supplied at runtime (secret manager / CI-generated) and never stored.
 */

export const ROLE_NAMES = {
  migrator: 'eventhub_migrator',
  app: 'eventhub_app',
  worker: 'eventhub_worker',
} as const;

export interface RolePasswords {
  migrator: string;
  app: string;
  worker: string;
}

const MIN_PASSWORD_LENGTH = 24;

export async function bootstrapDatabase(
  admin: pg.Client,
  databaseName: string,
  passwords: RolePasswords,
): Promise<void> {
  for (const role of ['migrator', 'app', 'worker'] as const) {
    const pw = passwords[role];
    if (pw.length < MIN_PASSWORD_LENGTH) {
      throw new Error(
        `Password for ${role} role must be at least ${MIN_PASSWORD_LENGTH} characters`,
      );
    }
  }
  const db = admin.escapeIdentifier(databaseName);
  const { migrator, app, worker } = ROLE_NAMES;

  await admin.query('BEGIN');
  try {
    for (const role of ['migrator', 'app', 'worker'] as const) {
      const name = ROLE_NAMES[role];
      const { rowCount } = await admin.query('SELECT 1 FROM pg_roles WHERE rolname = $1', [name]);
      // A new role has none of the powerful attributes. Naming one, even to refuse it, needs an
      // administrator who holds it, so they are checked at the end instead.
      await admin.query(
        `${rowCount === 0 ? 'CREATE' : 'ALTER'} ROLE ${name}
           LOGIN PASSWORD ${admin.escapeLiteral(scramVerifier(passwords[role]))}`,
      );
    }
    // From before ADR-0096. Only an administrator who could grant it can take it away.
    const { rowCount: bypasses } = await admin.query(
      'SELECT 1 FROM pg_roles WHERE rolname = $1 AND rolbypassrls',
      [migrator],
    );
    if (bypasses !== 0) await admin.query(`ALTER ROLE ${migrator} NOBYPASSRLS`);

    await admin.query(`REVOKE ALL ON DATABASE ${db} FROM PUBLIC`);
    await admin.query(`GRANT CONNECT ON DATABASE ${db} TO ${migrator}, ${app}, ${worker}`);
    await admin.query('REVOKE ALL ON SCHEMA public FROM PUBLIC');

    // The administrator acts as the migrator for its schema, and only inside this transaction.
    await admin.query(`GRANT ${migrator} TO CURRENT_USER WITH INHERIT FALSE, SET TRUE`);
    await admin.query(`CREATE SCHEMA IF NOT EXISTS eventhub AUTHORIZATION ${migrator}`);
    await admin.query(`SET LOCAL ROLE ${migrator}`);
    await admin.query('REVOKE ALL ON SCHEMA eventhub FROM PUBLIC');
    await admin.query(`GRANT USAGE ON SCHEMA eventhub TO ${app}, ${worker}`);
    await admin.query('RESET ROLE');
    await admin.query(`REVOKE ${migrator} FROM CURRENT_USER GRANTED BY CURRENT_USER`);

    await assertRoleModel(admin, databaseName);
    await admin.query('COMMIT');
  } catch (error) {
    await admin.query('ROLLBACK').catch(() => undefined);
    throw error;
  }
}

/**
 * PostgreSQL's own stored form of a password (SCRAM-SHA-256), computed here so that the password
 * itself is never in a statement the server might log.
 */
export function scramVerifier(password: string, salt: Buffer = randomBytes(16)): string {
  // Other characters would need Unicode normalization to match what clients send.
  if (!/^[\x20-\x7e]+$/.test(password)) {
    throw new Error('Role passwords may hold printable ASCII characters only');
  }
  const iterations = 4096;
  const salted = pbkdf2Sync(password, salt, iterations, 32, 'sha256');
  const hmac = (text: string) => createHmac('sha256', salted).update(text).digest();
  const storedKey = createHash('sha256').update(hmac('Client Key')).digest('base64');
  const serverKey = hmac('Server Key').toString('base64');
  return `SCRAM-SHA-256$${iterations}:${salt.toString('base64')}$${storedKey}:${serverKey}`;
}

/** Fails closed: a REVOKE by someone who may not revoke is only a warning in PostgreSQL. */
async function assertRoleModel(admin: pg.Client, databaseName: string): Promise<void> {
  const { rows } = await admin.query<{ problem: string }>(
    `SELECT rolname || ' has a role attribute it must not have' AS problem FROM pg_roles
      WHERE rolname = ANY ($1::text[])
        AND (rolsuper OR rolbypassrls OR rolreplication OR rolcreatedb OR rolcreaterole)
     UNION ALL
     SELECT r || ' may use the public schema' FROM unnest($1::text[]) r
      WHERE has_schema_privilege(r, 'public', 'USAGE')
     UNION ALL
     SELECT r || ' may create objects in the database' FROM unnest($1::text[]) r
      WHERE has_database_privilege(r, $2, 'CREATE') OR has_database_privilege(r, $2, 'TEMPORARY')`,
    [Object.values(ROLE_NAMES), databaseName],
  );
  if (rows.length > 0) {
    throw new Error(`Bootstrap refused: ${rows.map((r) => r.problem).join('; ')}`);
  }
}
