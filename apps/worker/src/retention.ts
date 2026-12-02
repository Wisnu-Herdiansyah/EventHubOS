import { withTransaction, type Pool } from '@eventhub/db';

export interface RetentionPass {
  /** Registrations whose attendee personal data was erased (ADR-0074). */
  erased: number;
  /** Events those registrations belong to. */
  events: number;
  /** Platform records deleted, by kind. */
  purged: Record<string, number>;
}

export interface RetentionOptions {
  /** Registrations erased, and records of each kind deleted, per pass. */
  batchSize?: number;
}

/**
 * One retention pass (ADR-0074). First erases attendee personal data of events past their
 * organization's retention period, then deletes platform records past their fixed periods. Each
 * step is its own transaction, and the database functions write the audit entries (counts
 * only). Large backlogs are worked through over several passes.
 */
export async function runRetentionOnce(
  pool: Pool,
  options: RetentionOptions = {},
): Promise<RetentionPass> {
  const batchSize = options.batchSize ?? 1000;
  const erasedRows = await withTransaction(pool, {}, async (client) => {
    const { rows } = await client.query<{ out_event_id: string; out_erased: number }>(
      'SELECT out_event_id, out_erased FROM eventhub.retention_erase_attendee_data($1)',
      [batchSize],
    );
    return rows;
  });
  const purgedRows = await withTransaction(pool, {}, async (client) => {
    const { rows } = await client.query<{ out_kind: string; out_deleted: number }>(
      'SELECT out_kind, out_deleted FROM eventhub.retention_purge_platform_records($1)',
      [batchSize],
    );
    return rows;
  });
  return {
    erased: erasedRows.reduce((n, r) => n + r.out_erased, 0),
    events: erasedRows.length,
    purged: Object.fromEntries(purgedRows.map((r) => [r.out_kind, r.out_deleted])),
  };
}
