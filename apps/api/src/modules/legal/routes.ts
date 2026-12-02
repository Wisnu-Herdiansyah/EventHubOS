import { z } from 'zod';
import { AppError } from '@eventhub/kernel';
import { withTransaction, writeAudit, type Pool, type PoolClient } from '@eventhub/db';
import { runIdempotentCommand } from '../../http/idempotent-command.ts';
import { defineRoute, type AnyRoute } from '../../http/route.ts';

/**
 * EventHub's Terms of Service and Privacy Policy (ADR-0075): the current versions, and an Owner
 * accepting a new version. Acceptance at organization creation is in the organization routes.
 */
const version = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._-]{0,39}$/, 'Malformed version.');

/** The versions a person was shown and accepts. */
export const legalAcceptanceInput = z
  .object({ termsVersion: version, privacyVersion: version })
  .strict()
  .meta({ id: 'LegalAcceptance' });

export const legalDocumentSchema = z
  .object({
    kind: z.enum(['terms', 'privacy']),
    version: z.string(),
    /** Where the document is published; EventHub does not hold its text. */
    url: z.string(),
  })
  .meta({ id: 'LegalDocument' });

export type LegalDocument = z.infer<typeof legalDocumentSchema>;

interface DocumentRow {
  out_kind: 'terms' | 'privacy';
  out_version: string;
  out_url: string;
}
const toDto = (r: DocumentRow): LegalDocument => ({
  kind: r.out_kind,
  version: r.out_version,
  url: r.out_url,
});

/** The current version of each published document, terms first. */
export async function currentLegalDocuments(client: PoolClient): Promise<LegalDocument[]> {
  const { rows } = await client.query<DocumentRow>(
    'SELECT out_kind, out_version, out_url FROM eventhub.legal_current_documents() ORDER BY out_kind DESC',
  );
  return rows.map(toDto);
}

/** Current documents this person still has to accept (Owners only, ADR-0075). */
export async function pendingLegalDocuments(
  client: PoolClient,
  userId: string,
): Promise<LegalDocument[]> {
  const { rows } = await client.query<DocumentRow>(
    'SELECT out_kind, out_version, out_url FROM eventhub.legal_pending($1) ORDER BY out_kind DESC',
    [userId],
  );
  return rows.map(toDto);
}

/** Both documents must be published for anyone to accept them. */
export const isPublished = (docs: LegalDocument[]) =>
  docs.some((d) => d.kind === 'terms') && docs.some((d) => d.kind === 'privacy');

/**
 * Records acceptance of the versions given; refuses when they are no longer current (the person
 * was shown an older version) or not published. Runs in the caller's transaction.
 */
export async function recordLegalAcceptance(
  client: PoolClient,
  userId: string,
  accepted: z.infer<typeof legalAcceptanceInput>,
  organizationId: string | null,
): Promise<void> {
  const { rows } = await client.query<{ outcome: 'recorded' | 'stale' | 'unpublished' }>(
    'SELECT eventhub.legal_record_acceptance($1, $2, $3, $4) AS outcome',
    [userId, accepted.termsVersion, accepted.privacyVersion, organizationId],
  );
  const outcome = rows[0]!.outcome;
  if (outcome === 'stale') {
    throw new AppError(
      'conflict',
      'The Terms of Service or Privacy Policy changed while you were reading. Review the new version.',
      { details: { reason: 'legal_versions_changed' } },
    );
  }
  if (outcome === 'unpublished') {
    throw new AppError('conflict', 'EventHub has not published its terms yet.', {
      details: { reason: 'legal_documents_unpublished' },
    });
  }
}

export function legalRoutes(pool: Pool): AnyRoute[] {
  return [
    defineRoute({
      method: 'GET',
      path: '/v1/legal/documents',
      operationId: 'getLegalDocuments',
      summary:
        "The current versions of EventHub's Terms of Service and Privacy Policy, with where to read them (ADR-0075). Empty until both are published.",
      tags: ['legal'],
      requires: 'authenticated',
      idempotent: false,
      schemas: {
        response: {
          status: 200,
          schema: z
            .object({ data: z.array(legalDocumentSchema) })
            .meta({ id: 'LegalDocumentList' }),
        },
      },
      async handler({ principal }) {
        const docs = await withTransaction(pool, { userId: principal.userId }, (client) =>
          currentLegalDocuments(client),
        );
        return { status: 200, body: { data: isPublished(docs) ? docs : [] } };
      },
    }),

    defineRoute({
      method: 'POST',
      path: '/v1/me/legal-acceptance',
      operationId: 'acceptLegalDocuments',
      summary:
        'Accept the current Terms of Service and Privacy Policy, as the versions shown (ADR-0075). Owners are asked to after a new version is published.',
      tags: ['legal'],
      requires: 'authenticated',
      idempotent: true,
      schemas: {
        body: legalAcceptanceInput,
        response: {
          status: 200,
          schema: z
            .object({ legalPending: z.array(legalDocumentSchema) })
            .meta({ id: 'LegalAcceptanceResult' }),
        },
      },
      async handler({ principal, body, correlationId, idempotencyKey, idempotencyScope }) {
        return withTransaction(pool, { userId: principal.userId }, (client) =>
          runIdempotentCommand(
            client,
            { actorId: principal.userId, scope: idempotencyScope, key: idempotencyKey!, body },
            async () => {
              await recordLegalAcceptance(client, principal.userId, body, null);
              await writeAudit(client, {
                organizationId: null,
                actor: { type: 'user', id: principal.userId },
                action: 'identity.legal_accepted',
                targetType: 'user',
                targetId: principal.userId,
                correlationId,
                metadata: { terms: body.termsVersion, privacy: body.privacyVersion },
              });
              return {
                status: 200,
                body: { legalPending: await pendingLegalDocuments(client, principal.userId) },
              };
            },
          ),
        );
      },
    }),
  ];
}
