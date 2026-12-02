import { randomUUID } from 'node:crypto';
import type { Pool } from '@eventhub/db';

/**
 * Operator-only publishing of EventHub's Terms of Service and Privacy Policy versions (ADR-0075),
 * run with migrator credentials through `pnpm legal:publish`. There is no API or web route that
 * does this. EventHub stores each version's identifier and address, never the document's text;
 * the document itself lives at that address. Each publication is audited at platform level with
 * the operator's name.
 */
export type LegalDocumentKind = 'terms' | 'privacy';

export const LEGAL_VERSION_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,39}$/;
const OPERATOR_RE = /^[A-Za-z0-9 ._@-]{2,80}$/;

export class LegalPublishError extends Error {}

export async function publishLegalDocument(
  migrator: Pool,
  input: { kind: string; version: string; url: string; operator: string },
): Promise<{ id: string }> {
  if (input.kind !== 'terms' && input.kind !== 'privacy') {
    throw new LegalPublishError('The document is terms or privacy.');
  }
  if (!LEGAL_VERSION_RE.test(input.version)) {
    throw new LegalPublishError(
      'Give the version as letters, digits, dots, dashes or underscores, up to 40 (e.g. 2026-12-01).',
    );
  }
  let url: URL;
  try {
    url = new URL(input.url);
  } catch {
    throw new LegalPublishError('Give the full https address where the document is published.');
  }
  if (url.protocol !== 'https:' || input.url.length > 2000 || /\s/.test(input.url)) {
    throw new LegalPublishError('Give the full https address where the document is published.');
  }
  if (!OPERATOR_RE.test(input.operator)) {
    throw new LegalPublishError('Give your own name with --by (letters, digits, spaces, . _ @ -).');
  }
  const client = await migrator.connect();
  try {
    await client.query('BEGIN');
    const existing = await client.query(
      'SELECT 1 FROM eventhub.legal_document WHERE kind = $1 AND version = $2',
      [input.kind, input.version],
    );
    if ((existing.rowCount ?? 0) > 0) {
      throw new LegalPublishError(
        `${input.kind} ${input.version} is already published; give the new text a new version.`,
      );
    }
    const { rows } = await client.query<{ id: string }>(
      `INSERT INTO eventhub.legal_document (kind, version, url, published_by)
       VALUES ($1, $2, $3, $4) RETURNING id`,
      [input.kind, input.version, input.url, input.operator],
    );
    const id = rows[0]!.id;
    await client.query(
      `INSERT INTO eventhub.audit_event
         (organization_id, actor_type, actor_id, action, target_type, target_id, correlation_id,
          metadata)
       VALUES (NULL, 'system', NULL, 'platform.legal_document_published', 'legal_document', $1,
               $2, jsonb_build_object('kind', $3::text, 'version', $4::text, 'operator', $5::text))`,
      [id, `cli-${randomUUID()}`, input.kind, input.version, input.operator],
    );
    await client.query('COMMIT');
    return { id };
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally {
    client.release();
  }
}
