import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import {
  AppError,
  createDomainEvent,
  ROLES,
  roleHasPermission,
  type Permission,
  type FieldIssue,
} from '@eventhub/kernel';
import {
  enqueueEvent,
  pgConstraint,
  pgErrorCode,
  PG_UNIQUE_VIOLATION,
  withTransaction,
  writeAudit,
  type Pool,
} from '@eventhub/db';
import { runIdempotentCommand } from '../../http/idempotent-command.ts';
import { defineRoute, type AnyRoute } from '../../http/route.ts';
import { ianaTimeZone, languageTag, uuid } from '../../http/schemas.ts';
import { emailSchema } from '../identity/password.ts';
import {
  currentLegalDocuments,
  isPublished,
  legalAcceptanceInput,
  recordLegalAcceptance,
} from '../legal/routes.ts';
import { withOrganization } from '../tenancy/access.ts';

const createOrganizationBody = z
  .object({
    displayName: z.string().trim().min(1).max(200),
    legalName: z.string().trim().min(1).max(300).optional(),
    locale: languageTag,
    timezone: ianaTimeZone,
    /**
     * The Terms of Service and Privacy Policy versions the creator was shown and accepts
     * (ADR-0075). Required once EventHub has published both.
     */
    acceptLegal: legalAcceptanceInput.optional(),
  })
  .strict()
  .meta({ id: 'CreateOrganizationRequest' });

/**
 * Public handle (ADR-0021): the organization's part of its public site address,
 * https://{handle}.{platform domain}/{event-slug}. Unique on the platform; DNS-label safe.
 */
export const RESERVED_HANDLES = new Set([
  'admin',
  'api',
  'app',
  'assets',
  'auth',
  'billing',
  'blog',
  'cdn',
  'dashboard',
  'dev',
  'docs',
  'eventhub',
  'ftp',
  'help',
  'login',
  'mail',
  'mx',
  'ns1',
  'ns2',
  'smtp',
  'staging',
  'static',
  'status',
  'support',
  'test',
  'www',
]);

export const publicHandleSchema = z
  .string()
  .trim()
  .toLowerCase()
  .regex(
    /^[a-z0-9]([a-z0-9-]{1,38}[a-z0-9])$/,
    'Use 3–40 lowercase letters, digits and hyphens, starting and ending with a letter or digit.',
  )
  .refine((h) => !RESERVED_HANDLES.has(h), 'This address is reserved. Choose another.');

/** ADR-0074: how long attendee personal data is kept after an event ends. */
export const ATTENDEE_RETENTION_MONTHS = [3, 6, 12, 24] as const;
export type AttendeeRetentionMonths = (typeof ATTENDEE_RETENTION_MONTHS)[number];
const attendeeRetentionMonths = z
  .union(ATTENDEE_RETENTION_MONTHS.map((m) => z.literal(m)))
  .meta({ id: 'AttendeeRetentionMonths' });

const organizationSchema = z
  .object({
    id: uuid,
    displayName: z.string(),
    legalName: z.string().nullable(),
    locale: z.string(),
    timezone: z.string(),
    status: z.enum(['active', 'suspended', 'pending_deletion']),
    /** The caller's role; 'support' for platform staff with granted support access (ADR-0045). */
    role: z.enum([...ROLES, 'support']),
    createdAt: z.iso.datetime(),
    version: z.number().int(),
    /** Public site handle (ADR-0021); null until chosen. */
    publicHandle: z.string().nullable(),
    /** Owners, Admins and Billing admins must use two-step verification to work here (ADR-0024, ADR-0088). */
    requireMfaForAdmins: z.boolean(),
    /** Months attendee personal data is kept after an event ends (ADR-0074). */
    attendeeRetentionMonths: attendeeRetentionMonths,
    /**
     * True when the caller is an Owner, Admin or Billing admin who must set up two-step verification before
     * anything else in this organization is available to them.
     */
    mfaSetupRequired: z.boolean(),
    /** For platform support (ADR-0045): when the granted access ends. */
    supportAccessUntil: z.iso.datetime().optional(),
    /** Present only for roles with billing.read (personal data). */
    billingContact: z
      .object({ name: z.string().nullable(), email: z.string().nullable() })
      .optional(),
  })
  .meta({ id: 'Organization' });

const membershipSummarySchema = z
  .object({ organizationId: uuid, displayName: z.string(), role: z.enum(ROLES) })
  .meta({ id: 'OrganizationMembershipSummary' });

const orgParams = z.object({ organizationId: uuid }).strict();

interface OrganizationRow {
  id: string;
  display_name: string;
  legal_name: string | null;
  locale: string;
  timezone: string;
  status: 'active' | 'suspended' | 'pending_deletion';
  created_at: Date;
  version: number;
  billing_contact_name: string | null;
  billing_contact_email: string | null;
  public_handle: string | null;
  require_mfa_for_admins: boolean;
  attendee_retention_months: number;
}

const ORGANIZATION_COLUMNS =
  'id, display_name, legal_name, locale, timezone, status, created_at, version, billing_contact_name, billing_contact_email, public_handle, require_mfa_for_admins, attendee_retention_months';

function toOrganizationDto(
  row: OrganizationRow,
  role: (typeof ROLES)[number] | 'support',
  mfaSetupRequired = false,
) {
  return {
    id: row.id,
    displayName: row.display_name,
    legalName: row.legal_name,
    locale: row.locale,
    timezone: row.timezone,
    status: row.status,
    role,
    createdAt: row.created_at.toISOString(),
    version: row.version,
    publicHandle: row.public_handle,
    requireMfaForAdmins: row.require_mfa_for_admins,
    attendeeRetentionMonths: row.attendee_retention_months as AttendeeRetentionMonths,
    mfaSetupRequired,
    ...(roleHasPermission(role, 'billing.read')
      ? { billingContact: { name: row.billing_contact_name, email: row.billing_contact_email } }
      : {}),
  };
}

const updateOrganizationBody = z
  .object({
    expectedVersion: z.number().int().min(1),
    displayName: z.string().trim().min(1).max(200).optional(),
    legalName: z.string().trim().min(1).max(300).nullable().optional(),
    locale: languageTag.optional(),
    timezone: ianaTimeZone.optional(),
    /** null removes the handle (public sites stop resolving). */
    publicHandle: publicHandleSchema.nullable().optional(),
    /** Turning this on requires the caller to have two-step verification (ADR-0024). */
    requireMfaForAdmins: z.boolean().optional(),
    /** Applies to every event from then on, past ones included (ADR-0074). */
    attendeeRetentionMonths: attendeeRetentionMonths.optional(),
    billingContact: z
      .object({ name: z.string().trim().min(1).max(200), email: emailSchema })
      .strict()
      .nullable()
      .optional(),
  })
  .strict()
  .refine((b) => Object.keys(b).some((k) => k !== 'expectedVersion'), {
    message: 'Provide at least one field to change.',
  })
  .meta({ id: 'UpdateOrganizationRequest' });

/** Each field names the permission it needs: billing details are separate from the org profile. */
const FIELD_PERMISSIONS: Record<string, Permission> = {
  displayName: 'organization.manage',
  legalName: 'organization.manage',
  locale: 'organization.manage',
  timezone: 'organization.manage',
  publicHandle: 'organization.manage',
  requireMfaForAdmins: 'organization.manage',
  attendeeRetentionMonths: 'organization.manage',
  billingContact: 'billing.manage',
};

export interface OrganizationRouteOptions {
  /**
   * Staging and production (ADR-0075): no organization is created until EventHub's terms are
   * published, so every organization's creator has accepted them.
   */
  requireLegalDocuments?: boolean;
}

export function organizationRoutes(pool: Pool, options: OrganizationRouteOptions = {}): AnyRoute[] {
  return [
    defineRoute({
      method: 'POST',
      path: '/v1/organizations',
      operationId: 'createOrganization',
      summary: 'Create an organization; the caller becomes its Owner (ORG-01).',
      tags: ['organizations'],
      requires: 'authenticated',
      idempotent: true,
      schemas: {
        body: createOrganizationBody,
        response: { status: 201, schema: organizationSchema },
      },
      async handler({ principal, body, correlationId, idempotencyKey, idempotencyScope }) {
        if (!principal.emailVerified) {
          throw new AppError(
            'email_not_verified',
            'Verify your email address before creating an organization.',
          );
        }
        // The tenant ID is generated server-side and is immutable thereafter.
        const organizationId = randomUUID();
        return withTransaction(pool, { userId: principal.userId, organizationId }, (client) =>
          runIdempotentCommand(
            client,
            { actorId: principal.userId, scope: idempotencyScope, key: idempotencyKey!, body },
            async () => {
              const legal = await currentLegalDocuments(client);
              if (!isPublished(legal)) {
                if (options.requireLegalDocuments) {
                  throw new AppError(
                    'conflict',
                    'Organizations cannot be created until EventHub publishes its terms.',
                    { details: { reason: 'legal_documents_unpublished' } },
                  );
                }
              } else if (!body.acceptLegal) {
                throw new AppError('validation_failed', 'Invalid request body.', {
                  details: {
                    fields: [
                      {
                        path: 'body.acceptLegal',
                        message: 'Accept the Terms of Service and Privacy Policy to continue.',
                      },
                    ],
                  },
                });
              }
              const { rows } = await client.query<OrganizationRow>(
                `INSERT INTO eventhub.organization (id, display_name, legal_name, locale, timezone, created_by)
                 VALUES ($1, $2, $3, $4, $5, $6)
                 RETURNING ${ORGANIZATION_COLUMNS}`,
                [
                  organizationId,
                  body.displayName,
                  body.legalName ?? null,
                  body.locale,
                  body.timezone,
                  principal.userId,
                ],
              );
              await client.query(
                `INSERT INTO eventhub.membership (organization_id, user_id, role, status, accepted_at)
                 VALUES ($1, $2, 'owner', 'active', now())`,
                [organizationId, principal.userId],
              );
              const accepted = isPublished(legal) ? body.acceptLegal! : null;
              if (accepted) {
                await recordLegalAcceptance(client, principal.userId, accepted, organizationId);
              }
              const actor = { type: 'user' as const, id: principal.userId };
              await writeAudit(client, {
                organizationId,
                actor,
                action: 'organization.created',
                targetType: 'organization',
                targetId: organizationId,
                correlationId,
                metadata: {
                  ownerMembership: true,
                  ...(accepted
                    ? { legal: { terms: accepted.termsVersion, privacy: accepted.privacyVersion } }
                    : {}),
                },
              });
              await enqueueEvent(
                client,
                createDomainEvent({
                  eventType: 'organization.created',
                  schemaVersion: 1,
                  actor,
                  organizationId,
                  aggregateType: 'organization',
                  aggregateId: organizationId,
                  correlationId,
                  payload: { organizationId },
                }),
              );
              return { status: 201, body: toOrganizationDto(rows[0]!, 'owner') };
            },
          ),
        );
      },
    }),

    defineRoute({
      method: 'GET',
      path: '/v1/me/organizations',
      operationId: 'listMyOrganizations',
      summary:
        'List organizations the caller is an active member of (for explicit switching, ORG-03).',
      tags: ['organizations'],
      requires: 'authenticated',
      idempotent: false,
      schemas: {
        response: {
          status: 200,
          schema: z
            .object({ data: z.array(membershipSummarySchema) })
            .meta({ id: 'MyOrganizationList' }),
        },
      },
      async handler({ principal }) {
        const rows = await withTransaction(
          pool,
          { userId: principal.userId },
          async (client) =>
            (
              await client.query<{
                organization_id: string;
                display_name: string;
                role: (typeof ROLES)[number];
              }>(
                `SELECT m.organization_id, o.display_name, m.role
                 FROM eventhub.membership m
                 JOIN eventhub.organization o ON o.id = m.organization_id
                WHERE m.user_id = $1 AND m.status = 'active'
                ORDER BY o.display_name, o.id`,
                [principal.userId],
              )
            ).rows,
        );
        return {
          status: 200,
          body: {
            data: rows.map((r) => ({
              organizationId: r.organization_id,
              displayName: r.display_name,
              role: r.role,
            })),
          },
        };
      },
    }),

    defineRoute({
      method: 'GET',
      path: '/v1/organizations/:organizationId',
      operationId: 'getOrganization',
      summary: 'Read an organization the caller belongs to.',
      tags: ['organizations'],
      requires: 'organization.read',
      idempotent: false,
      schemas: { params: orgParams, response: { status: 200, schema: organizationSchema } },
      async handler({ principal, params }) {
        return withOrganization(
          pool,
          principal,
          params.organizationId,
          'organization.read',
          async (client, access) => {
            const { rows } = await client.query<OrganizationRow>(
              `SELECT ${ORGANIZATION_COLUMNS}
               FROM eventhub.organization WHERE id = $1`,
              [access.organizationId],
            );
            return {
              status: 200,
              body: {
                ...toOrganizationDto(rows[0]!, access.role, access.mfaBlocked),
                ...(access.supportUntil
                  ? { supportAccessUntil: access.supportUntil.toISOString() }
                  : {}),
              },
            };
          },
          // A blocked Owner/Admin may read the profile: it tells them why and what to do.
          { allowMfaBlocked: true },
        );
      },
    }),
    defineRoute({
      method: 'PATCH',
      path: '/v1/organizations/:organizationId',
      operationId: 'updateOrganization',
      summary:
        'Update organization settings (ORG-04). Profile fields need organization.manage; the billing contact needs billing.manage.',
      tags: ['organizations'],
      requires: 'organization.read',
      idempotent: true,
      schemas: {
        params: orgParams,
        body: updateOrganizationBody,
        response: { status: 200, schema: organizationSchema },
      },
      async handler({ principal, params, body, correlationId, idempotencyKey, idempotencyScope }) {
        return withOrganization(
          pool,
          principal,
          params.organizationId,
          'organization.read',
          (client, access) =>
            runIdempotentCommand(
              client,
              { actorId: principal.userId, scope: idempotencyScope, key: idempotencyKey!, body },
              async () => {
                const fields = Object.keys(body).filter(
                  (k) => k !== 'expectedVersion' && body[k as keyof typeof body] !== undefined,
                );
                // Deny the whole request if any field needs a permission the caller lacks.
                const missing = [...new Set(fields.map((f) => FIELD_PERMISSIONS[f]!))].filter(
                  (perm) => !roleHasPermission(access.role, perm),
                );
                if (missing.length > 0) {
                  throw new AppError(
                    'forbidden',
                    'You do not have permission to change some of these settings.',
                    {
                      details: {
                        reason: 'missing_permission:' + missing[0],
                        fields: fields
                          .filter((f) => missing.includes(FIELD_PERMISSIONS[f]!))
                          .map((f): FieldIssue => ({
                            path: 'body.' + f,
                            message: 'Requires ' + FIELD_PERMISSIONS[f] + '.',
                          })),
                      },
                    },
                  );
                }
                const current = await client.query<{
                  version: number;
                  require_mfa_for_admins: boolean;
                  attendee_retention_months: number;
                }>(
                  'SELECT version, require_mfa_for_admins, attendee_retention_months FROM eventhub.organization WHERE id = $1 FOR UPDATE',
                  [access.organizationId],
                );
                const mfaRequirementChanged =
                  body.requireMfaForAdmins !== undefined &&
                  body.requireMfaForAdmins !== current.rows[0]!.require_mfa_for_admins;
                const currentVersion = current.rows[0]!.version;
                if (currentVersion !== body.expectedVersion) {
                  throw new AppError(
                    'conflict',
                    'The organization changed since you loaded it (now version ' +
                      currentVersion +
                      '). Reload and retry.',
                    { details: { reason: 'version_conflict' } },
                  );
                }
                // Nobody can require two-step verification without using it: that would lock the
                // caller out of the organization in the same request.
                if (body.requireMfaForAdmins === true) {
                  const mfa = await client.query<{ enrolled: boolean }>(
                    'SELECT eventhub.auth_mfa_required($1) AS enrolled',
                    [principal.userId],
                  );
                  if (!mfa.rows[0]!.enrolled) {
                    throw new AppError(
                      'conflict',
                      'Turn on two-step verification for your own account before requiring it.',
                      {
                        details: {
                          reason: 'actor_mfa_required',
                          fields: [
                            {
                              path: 'body.requireMfaForAdmins',
                              message: 'Set up two-step verification in your account first.',
                            },
                          ],
                        },
                      },
                    );
                  }
                }
                const columns: Array<[string, unknown]> = [];
                if (body.displayName !== undefined)
                  columns.push(['display_name', body.displayName]);
                if (body.legalName !== undefined) columns.push(['legal_name', body.legalName]);
                if (body.locale !== undefined) columns.push(['locale', body.locale]);
                if (body.timezone !== undefined) columns.push(['timezone', body.timezone]);
                if (body.publicHandle !== undefined)
                  columns.push(['public_handle', body.publicHandle]);
                if (body.requireMfaForAdmins !== undefined)
                  columns.push(['require_mfa_for_admins', body.requireMfaForAdmins]);
                if (body.attendeeRetentionMonths !== undefined)
                  columns.push(['attendee_retention_months', body.attendeeRetentionMonths]);
                if (body.billingContact !== undefined) {
                  columns.push(['billing_contact_name', body.billingContact?.name ?? null]);
                  columns.push(['billing_contact_email', body.billingContact?.email ?? null]);
                }
                const assignments = columns.map(([c], i) => c + ' = $' + String(i + 2)).join(', ');
                let rows: OrganizationRow[];
                try {
                  ({ rows } = await client.query<OrganizationRow>(
                    'UPDATE eventhub.organization SET ' +
                      assignments +
                      ' WHERE id = $1 RETURNING ' +
                      ORGANIZATION_COLUMNS,
                    [access.organizationId, ...columns.map(([, v]) => v)],
                  ));
                } catch (error) {
                  if (
                    pgErrorCode(error) === PG_UNIQUE_VIOLATION &&
                    pgConstraint(error) === 'organization_public_handle_key'
                  ) {
                    throw new AppError('conflict', 'This public address is already taken.', {
                      details: {
                        reason: 'handle_taken',
                        fields: [
                          { path: 'body.publicHandle', message: 'Already taken. Choose another.' },
                        ],
                      },
                    });
                  }
                  throw error;
                }
                const actor = { type: 'user' as const, id: principal.userId };
                // Field names only: the billing contact is personal data.
                await writeAudit(client, {
                  organizationId: access.organizationId,
                  actor,
                  action: 'organization.updated',
                  targetType: 'organization',
                  targetId: access.organizationId,
                  correlationId,
                  metadata: {
                    fields,
                    ...(body.requireMfaForAdmins !== undefined
                      ? { requireMfaForAdmins: body.requireMfaForAdmins }
                      : {}),
                    // ADR-0074: a shorter period erases data sooner, so both values are kept.
                    ...(body.attendeeRetentionMonths !== undefined
                      ? {
                          attendeeRetentionMonths: {
                            from: current.rows[0]!.attendee_retention_months,
                            to: body.attendeeRetentionMonths,
                          },
                        }
                      : {}),
                  },
                });
                await enqueueEvent(
                  client,
                  createDomainEvent({
                    eventType: 'organization.updated',
                    schemaVersion: 1,
                    actor,
                    organizationId: access.organizationId,
                    aggregateType: 'organization',
                    aggregateId: access.organizationId,
                    correlationId,
                    payload: { organizationId: access.organizationId, fields },
                  }),
                );
                // ADR-0026: Owners hear about security changes, so a misused Admin account or a
                // takeover does not change them quietly. Only real changes are announced.
                if (mfaRequirementChanged) {
                  await enqueueEvent(
                    client,
                    createDomainEvent({
                      eventType: 'organization.security_changed',
                      schemaVersion: 1,
                      actor,
                      organizationId: access.organizationId,
                      aggregateType: 'organization',
                      aggregateId: access.organizationId,
                      correlationId,
                      payload: {
                        organizationId: access.organizationId,
                        setting: 'requireMfaForAdmins',
                        value: body.requireMfaForAdmins,
                      },
                    }),
                  );
                }
                return { status: 200, body: toOrganizationDto(rows[0]!, access.role) };
              },
            ),
        );
      },
    }),
  ];
}
