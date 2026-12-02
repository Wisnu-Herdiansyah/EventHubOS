import type { PasskeyRelyingParty } from './passkeys.ts';
import { createHash, randomBytes } from 'node:crypto';
import { z } from 'zod';
import {
  AppError,
  createDomainEvent,
  type Actor,
  type BreachedPasswordChecker,
} from '@eventhub/kernel';
import {
  enqueueEvent,
  withTransaction,
  writeAudit,
  type Pool,
  type PoolClient,
} from '@eventhub/db';
import { legalDocumentSchema, pendingLegalDocuments } from '../legal/routes.ts';
import { runIdempotentCommand } from '../../http/idempotent-command.ts';
import { definePublicRoute, defineRoute, type AnyRoute } from '../../http/route.ts';
import { uuid } from '../../http/schemas.ts';
import { DEFAULT_SESSION_IDLE_SECONDS } from './authenticator.ts';
import { reauthenticate } from './reauth.ts';
import {
  emailSchema,
  loginPasswordSchema,
  passwordSchema,
  type PasswordHasher,
} from './password.ts';

export interface IdentitySettings {
  /** Seals authenticator secrets (ADR-0022); null or absent: two-step verification unavailable. */
  mfaEncryptionKey?: Buffer | null;
  /** Passkeys as a second step (ADR-0033); null or absent: passkeys unavailable. */
  passkeys?: PasskeyRelyingParty | null;
  sessionTtlSeconds: number;
  /** Idle timeout (ADR-0018); defaults to DEFAULT_SESSION_IDLE_SECONDS. */
  sessionIdleSeconds?: number;
  loginMaxFailures: number;
  loginLockSeconds: number;
  /** Screens new passwords against breached ones (ADR-0078); null or absent: length only. */
  breachedPasswords?: BreachedPasswordChecker | null;
}

/** Said when a new password appears in breach data; how often it appeared is not shown. */
export const BREACHED_PASSWORD_MESSAGE =
  'This password has appeared in a data breach. Choose a different one.';

/**
 * Refuses a new password that appears in breach data (ADR-0078). When the source cannot be
 * asked, the password is accepted on length alone: an outside outage never stops sign-up.
 */
async function refuseBreached(
  checker: BreachedPasswordChecker | null | undefined,
  password: string,
  path: string,
): Promise<void> {
  if (!checker || (await checker.check(password)) !== 'breached') return;
  throw new AppError('validation_failed', 'Invalid request body.', {
    details: { fields: [{ path, message: BREACHED_PASSWORD_MESSAGE }] },
  });
}

export const EMAIL_VERIFICATION_REQUESTED = 'identity.email_verification_requested';
export const PASSWORD_RESET_REQUESTED = 'identity.password_reset_requested'; // pragma: allowlist secret (event name)
export const PASSWORD_CHANGED = 'identity.password_changed'; // pragma: allowlist secret (event name)

/**
 * Per-account reset throttle (ADR-0015): at most 3 reset emails per 15 minutes per account, on top
 * of the per-IP limit, so nobody can flood an inbox by spreading requests across addresses.
 */
export const PASSWORD_RESET_MAX_PER_WINDOW = 3;
export const PASSWORD_RESET_WINDOW_SECONDS = 15 * 60;

const RESET_ACCEPTED_BODY = {
  status: 'accepted' as const,
  message: 'If an account uses this address, a password reset email is on its way.',
};

const AUTH_RATE_LIMIT = { max: 10, timeWindow: '1 minute' };
const VERIFY_RATE_LIMIT = { max: 20, timeWindow: '1 minute' };
const TOKEN_RE = /^[A-Za-z0-9_-]{43}$/; // 32 random bytes, base64url

const signupBody = z
  .object({ email: emailSchema, password: passwordSchema })
  .strict()
  .superRefine((b, ctx) => {
    if (b.password.toLowerCase() === b.email) {
      ctx.addIssue({
        code: 'custom',
        path: ['password'],
        message: 'Password must not be your email address.',
      });
    }
  })
  .meta({ id: 'SignUpRequest' });

const loginBody = z
  .object({ email: emailSchema, password: loginPasswordSchema })
  .strict()
  .meta({ id: 'LoginRequest' });

const resetRequestBody = z
  .object({ email: emailSchema })
  .strict()
  .meta({ id: 'PasswordResetRequest' });

const resetCompleteBody = z
  .object({ token: z.string().regex(TOKEN_RE, 'Malformed token.'), password: passwordSchema })
  .strict()
  .meta({ id: 'PasswordResetCompletion' });

const changePasswordBody = z
  .object({ currentPassword: loginPasswordSchema, newPassword: passwordSchema })
  .strict()
  .meta({ id: 'ChangePasswordRequest' });

const sessionParams = z.object({ sessionId: uuid }).strict();

const activeSessionSchema = z
  .object({
    id: uuid,
    createdAt: z.iso.datetime(),
    lastSeenAt: z.iso.datetime(),
    expiresAt: z.iso.datetime(),
    /** Self-reported by the browser at sign-in; for recognising devices only. */
    userAgent: z.string().nullable(),
    current: z.boolean(),
  })
  .meta({ id: 'ActiveSession' });

const verifyBody = z
  .object({ token: z.string().regex(TOKEN_RE, 'Malformed token.') })
  .strict()
  .meta({ id: 'VerifyEmailRequest' });

const acceptedSchema = z
  .object({ status: z.literal('accepted'), message: z.string() })
  .meta({ id: 'Accepted' });

const sessionSchema = z
  .object({
    token: z.string(),
    tokenType: z.literal('Bearer'),
    expiresAt: z.iso.datetime(),
    emailVerified: z.boolean(),
  })
  .meta({ id: 'Session' });

/** A correct password on an account with two-step verification (ADR-0022). */
export const MFA_CHALLENGE_TTL_SECONDS = 300;
const mfaChallengeSchema = z
  .object({
    mfaRequired: z.literal(true),
    /** Single use; send it back with a code to POST /v1/auth/login/mfa. */
    challengeToken: z.string(),
    expiresAt: z.iso.datetime(),
    /** The account has a passkey that can complete this sign-in (ADR-0033). */
    passkey: z.boolean(),
  })
  .meta({ id: 'MfaChallenge' });

export const loginResultSchema = z
  .union([sessionSchema, mfaChallengeSchema])
  .meta({ id: 'LoginResult' });

const meSchema = z
  .object({
    userId: uuid,
    email: z.string(),
    emailVerified: z.boolean(),
    /** Terms or Privacy Policy versions this Owner has not accepted yet (ADR-0075). */
    legalPending: z.array(legalDocumentSchema),
  })
  .meta({ id: 'CurrentUser' });

export function newSessionToken(): { token: string; hash: Buffer } {
  const token = randomBytes(32).toString('base64url');
  return { token, hash: createHash('sha256').update(token).digest() };
}

export async function audit(
  client: PoolClient,
  action: string,
  actor: Actor,
  targetId: string | null,
  correlationId: string,
  metadata: Record<string, unknown> = {},
): Promise<void> {
  await writeAudit(client, {
    organizationId: null,
    actor,
    action,
    targetType: 'user',
    targetId,
    correlationId,
    metadata,
  });
}

async function requestVerificationEmail(
  client: PoolClient,
  userId: string,
  credentialVersion: number | null,
  correlationId: string,
): Promise<void> {
  // Only identifiers travel through the outbox: the worker mints the single-use token at send
  // time, so raw tokens never touch the database, the outbox, or logs.
  await enqueueEvent(
    client,
    createDomainEvent({
      eventType: EMAIL_VERIFICATION_REQUESTED,
      schemaVersion: 1,
      actor: { type: 'user', id: userId },
      organizationId: null,
      aggregateType: 'user',
      aggregateId: userId,
      correlationId,
      payload: { userId, credentialVersion },
    }),
  );
}

const ACCEPTED_BODY = {
  status: 'accepted' as const,
  message: 'If this address can be registered, a verification email is on its way.',
};

export function identityRoutes(
  pool: Pool,
  hasher: PasswordHasher,
  settings: IdentitySettings,
): AnyRoute[] {
  const idleSeconds = settings.sessionIdleSeconds ?? DEFAULT_SESSION_IDLE_SECONDS;
  // Verifying against a real hash when the account is unknown keeps response timing uniform.
  const dummyHash = hasher.hash(randomBytes(24).toString('base64url'));

  return [
    definePublicRoute({
      method: 'POST',
      path: '/v1/auth/signup',
      operationId: 'signUp',
      summary:
        'Register with email and password. Always answers 202 to prevent account enumeration.',
      tags: ['identity'],
      idempotent: false,
      idempotencyExempt:
        'Keyed by email: repeating it cannot create a second account; it only replaces an unverified password and re-sends verification.',
      rateLimit: AUTH_RATE_LIMIT,
      schemas: { body: signupBody, response: { status: 202, schema: acceptedSchema } },
      async handler({ body, correlationId }) {
        // Before any account lookup: the answer depends on the password only, never the account.
        await refuseBreached(settings.breachedPasswords, body.password, 'body.password');
        // Hash before any lookup so every outcome costs the same.
        const passwordHash = await hasher.hash(body.password);
        await withTransaction(pool, {}, async (client) => {
          const { rows } = await client.query<{
            out_user_id: string;
            out_outcome: 'created' | 'replaced_unverified' | 'exists_verified';
            out_credential_version: number | null;
          }>(
            'SELECT out_user_id, out_outcome, out_credential_version FROM eventhub.auth_register($1, $2)',
            [body.email, passwordHash],
          );
          const r = rows[0]!;
          const actor: Actor = { type: 'user', id: r.out_user_id };
          if (r.out_outcome === 'exists_verified') {
            // TODO(D4): notify the owner that someone tried to register their address.
            await audit(
              client,
              'identity.signup_existing_verified',
              actor,
              r.out_user_id,
              correlationId,
            );
            return;
          }
          await audit(
            client,
            r.out_outcome === 'created'
              ? 'identity.signed_up'
              : 'identity.signup_replaced_unverified',
            actor,
            r.out_user_id,
            correlationId,
          );
          await requestVerificationEmail(
            client,
            r.out_user_id,
            r.out_credential_version,
            correlationId,
          );
        });
        return { status: 202, body: ACCEPTED_BODY };
      },
    }),

    definePublicRoute({
      method: 'POST',
      path: '/v1/auth/login',
      operationId: 'logIn',
      summary:
        'Exchange email and password for a bearer session token, or for a two-step verification challenge when the account has MFA on (ADR-0022).',
      tags: ['identity'],
      idempotent: false,
      idempotencyExempt:
        'Each call issues a fresh session; storing issued tokens for replay would persist secrets.',
      rateLimit: AUTH_RATE_LIMIT,
      schemas: { body: loginBody, response: { status: 200, schema: loginResultSchema } },
      async handler({ body, correlationId, userAgent }) {
        const { rows } = await pool.query<{
          out_user_id: string;
          out_password_hash: string;
          out_locked: boolean;
          out_email_verified: boolean;
        }>(
          'SELECT out_user_id, out_password_hash, out_locked, out_email_verified FROM eventhub.auth_login_lookup($1)',
          [body.email],
        );
        const account = rows[0];
        const passwordOk = await hasher.verify(
          account?.out_password_hash ?? (await dummyHash),
          body.password,
        );
        const upgradedHash =
          account &&
          passwordOk &&
          !account.out_locked &&
          hasher.needsRehash(account.out_password_hash)
            ? await hasher.hash(body.password)
            : null;

        // Failure evidence must commit, so the transaction returns an outcome instead of throwing.
        const outcome = await withTransaction(pool, {}, async (client) => {
          const actor: Actor = { type: 'user', id: account?.out_user_id ?? null };
          if (!account || account.out_locked || !passwordOk) {
            let lockedNow = account?.out_locked ?? false;
            if (account && !account.out_locked) {
              const r = await client.query<{ auth_record_login_failure: boolean }>(
                'SELECT eventhub.auth_record_login_failure($1, $2, $3)',
                [account.out_user_id, settings.loginMaxFailures, settings.loginLockSeconds],
              );
              lockedNow = r.rows[0]!.auth_record_login_failure;
            }
            await audit(
              client,
              'identity.login_failed',
              actor,
              account?.out_user_id ?? null,
              correlationId,
              {
                reason: !account
                  ? 'unknown_account'
                  : account.out_locked
                    ? 'locked'
                    : 'bad_password',
                locked: lockedNow,
              },
            );
            return null;
          }
          // Two-step verification: the password alone earns a short-lived challenge, not a session.
          // The failure counter is reset only when the second step succeeds.
          const mfa = await client.query<{ auth_mfa_required: boolean }>(
            'SELECT eventhub.auth_mfa_required($1)',
            [account.out_user_id],
          );
          if (mfa.rows[0]!.auth_mfa_required) {
            const challenge = newSessionToken();
            const c = await client.query<{ auth_mfa_create_challenge: Date }>(
              'SELECT eventhub.auth_mfa_create_challenge($1, $2, $3, $4, $5)',
              [
                account.out_user_id,
                challenge.hash,
                MFA_CHALLENGE_TTL_SECONDS,
                userAgent ?? null,
                upgradedHash,
              ],
            );
            await audit(
              client,
              'identity.mfa_challenge_issued',
              actor,
              account.out_user_id,
              correlationId,
            );
            const passkeys = settings.passkeys
              ? (
                  await client.query<{ n: number }>(
                    'SELECT count(*)::int AS n FROM eventhub.auth_passkey_list($1)',
                    [account.out_user_id],
                  )
                ).rows[0]!.n
              : 0;
            return {
              mfaRequired: true as const,
              challengeToken: challenge.token,
              expiresAt: c.rows[0]!.auth_mfa_create_challenge.toISOString(),
              passkey: passkeys > 0,
            };
          }
          const { token, hash } = newSessionToken();
          const s = await client.query<{ out_session_id: string; out_expires_at: Date }>(
            'SELECT out_session_id, out_expires_at FROM eventhub.auth_complete_login($1, $2, $3, $4, $5)',
            [
              account.out_user_id,
              hash,
              settings.sessionTtlSeconds,
              upgradedHash,
              userAgent ?? null,
            ],
          );
          const session = s.rows[0]!;
          await audit(client, 'identity.logged_in', actor, account.out_user_id, correlationId, {
            sessionId: session.out_session_id,
            hashUpgraded: upgradedHash !== null,
          });
          return {
            token,
            tokenType: 'Bearer' as const,
            expiresAt: session.out_expires_at.toISOString(),
            emailVerified: account.out_email_verified,
          };
        });
        // One message for unknown account, wrong password, and lockout: no enumeration signal.
        if (!outcome) throw new AppError('invalid_credentials', 'Email or password is incorrect.');
        return { status: 200, body: outcome };
      },
    }),

    definePublicRoute({
      method: 'POST',
      path: '/v1/auth/verify-email',
      operationId: 'verifyEmail',
      summary: 'Confirm mailbox control with the single-use token from the verification email.',
      tags: ['identity'],
      idempotent: false,
      idempotencyExempt:
        'Single-use token: a repeat has no side effects and reports the token as used.',
      rateLimit: VERIFY_RATE_LIMIT,
      schemas: {
        body: verifyBody,
        response: {
          status: 200,
          schema: z.object({ status: z.literal('verified') }).meta({ id: 'EmailVerified' }),
        },
      },
      async handler({ body, correlationId }) {
        const tokenHash = createHash('sha256').update(body.token).digest();
        const verified = await withTransaction(pool, {}, async (client) => {
          const { rows } = await client.query<{ out_user_id: string }>(
            'SELECT out_user_id FROM eventhub.auth_consume_verification($1)',
            [tokenHash],
          );
          const userId = rows[0]?.out_user_id;
          if (!userId) return false;
          const actor: Actor = { type: 'user', id: userId };
          await audit(client, 'identity.email_verified', actor, userId, correlationId, {
            sessionsRevoked: true,
          });
          await enqueueEvent(
            client,
            createDomainEvent({
              eventType: 'identity.email_verified',
              schemaVersion: 1,
              actor,
              organizationId: null,
              aggregateType: 'user',
              aggregateId: userId,
              correlationId,
              payload: { userId },
            }),
          );
          return true;
        });
        if (!verified) {
          throw new AppError(
            'validation_failed',
            'This verification link is invalid or has expired.',
            {
              details: { reason: 'invalid_or_expired_token' },
            },
          );
        }
        return { status: 200, body: { status: 'verified' } };
      },
    }),

    definePublicRoute({
      method: 'POST',
      path: '/v1/auth/password-reset/request',
      operationId: 'requestPasswordReset',
      summary:
        'Email a single-use password reset link. Always answers 202 to prevent account enumeration.',
      tags: ['identity'],
      idempotent: false,
      idempotencyExempt:
        'A repeat only sends another email, capped per account; there is no other side effect.',
      rateLimit: AUTH_RATE_LIMIT,
      schemas: { body: resetRequestBody, response: { status: 202, schema: acceptedSchema } },
      async handler({ body, correlationId }) {
        await withTransaction(pool, {}, async (client) => {
          const { rows } = await client.query<{
            out_user_id: string;
            out_credential_version: number;
            out_allowed: boolean;
          }>(
            'SELECT out_user_id, out_credential_version, out_allowed FROM eventhub.auth_request_password_reset($1, $2, $3)',
            [body.email, PASSWORD_RESET_MAX_PER_WINDOW, PASSWORD_RESET_WINDOW_SECONDS],
          );
          const account = rows[0];
          const outcome = !account ? 'unknown_account' : account.out_allowed ? 'sent' : 'throttled';
          // No address in the audit record (ADR-0007): unknown requests have no target at all.
          await audit(
            client,
            PASSWORD_RESET_REQUESTED,
            { type: 'user', id: account?.out_user_id ?? null },
            account?.out_user_id ?? null,
            correlationId,
            { outcome },
          );
          if (outcome !== 'sent') return;
          // Identifiers only: the worker mints the token at send time (ADR-0008).
          await enqueueEvent(
            client,
            createDomainEvent({
              eventType: PASSWORD_RESET_REQUESTED,
              schemaVersion: 1,
              actor: { type: 'user', id: account!.out_user_id },
              organizationId: null,
              aggregateType: 'user',
              aggregateId: account!.out_user_id,
              correlationId,
              payload: {
                userId: account!.out_user_id,
                credentialVersion: account!.out_credential_version,
              },
            }),
          );
        });
        return { status: 202, body: RESET_ACCEPTED_BODY };
      },
    }),

    definePublicRoute({
      method: 'POST',
      path: '/v1/auth/password-reset/complete',
      operationId: 'completePasswordReset',
      summary:
        'Set a new password with the single-use token from the reset email. Signs out every session.',
      tags: ['identity'],
      idempotent: false,
      idempotencyExempt:
        'Single-use token: a repeat after success reports the token as used and changes nothing.',
      rateLimit: AUTH_RATE_LIMIT,
      schemas: {
        body: resetCompleteBody,
        response: {
          status: 200,
          schema: z
            .object({ status: z.literal('password_reset') })
            .meta({ id: 'PasswordResetCompleted' }),
        },
      },
      async handler({ body, correlationId }) {
        // Before the link is used, so a refused password leaves the link working.
        await refuseBreached(settings.breachedPasswords, body.password, 'body.password');
        const tokenHash = createHash('sha256').update(body.token).digest();
        const passwordHash = await hasher.hash(body.password);
        const outcome = await withTransaction(pool, {}, async (client) => {
          const { rows } = await client.query<{ out_user_id: string; out_email: string }>(
            'SELECT out_user_id, out_email FROM eventhub.auth_complete_password_reset($1, $2)',
            [tokenHash, passwordHash],
          );
          const done = rows[0];
          if (!done) return 'invalid' as const;
          if (body.password.toLowerCase() === done.out_email) {
            // Same rule as sign-up. Throwing rolls everything back, so the link still works.
            throw new AppError('validation_failed', 'Invalid request body.', {
              details: {
                fields: [
                  { path: 'body.password', message: 'Password must not be your email address.' },
                ],
              },
            });
          }
          const actor: Actor = { type: 'user', id: done.out_user_id };
          await audit(
            client,
            'identity.password_reset_completed',
            actor,
            done.out_user_id,
            correlationId,
            {
              sessionsRevoked: true,
            },
          );
          await enqueueEvent(
            client,
            createDomainEvent({
              eventType: PASSWORD_CHANGED,
              schemaVersion: 1,
              actor,
              organizationId: null,
              aggregateType: 'user',
              aggregateId: done.out_user_id,
              correlationId,
              payload: { userId: done.out_user_id },
            }),
          );
          return 'done' as const;
        });
        if (outcome === 'invalid') {
          throw new AppError(
            'validation_failed',
            'This password reset link is invalid, used, or has expired.',
            { details: { reason: 'invalid_or_expired_token' } },
          );
        }
        return { status: 200, body: { status: 'password_reset' } };
      },
    }),

    defineRoute({
      method: 'POST',
      path: '/v1/auth/logout',
      operationId: 'logOut',
      summary: 'Revoke the current session.',
      tags: ['identity'],
      requires: 'authenticated',
      idempotent: false,
      idempotencyExempt: 'Revoking an already-revoked session is a no-op.',
      schemas: { response: { status: 204 } },
      async handler({ principal, correlationId }) {
        await withTransaction(pool, { userId: principal.userId }, async (client) => {
          await client.query('SELECT eventhub.auth_revoke_session($1, $2)', [
            principal.sessionId,
            principal.userId,
          ]);
          await audit(
            client,
            'identity.logged_out',
            { type: 'user', id: principal.userId },
            principal.userId,
            correlationId,
            {
              sessionId: principal.sessionId,
            },
          );
        });
        return { status: 204, body: null };
      },
    }),

    defineRoute({
      method: 'POST',
      path: '/v1/auth/password/change',
      operationId: 'changePassword',
      summary:
        'Change the password after re-entering the current one. Signs out every other session.',
      tags: ['identity'],
      requires: 'authenticated',
      idempotent: false,
      idempotencyExempt:
        'Re-authenticates with the current password: a repeat after success fails that check and changes nothing.',
      rateLimit: AUTH_RATE_LIMIT,
      schemas: {
        body: changePasswordBody,
        response: {
          status: 200,
          schema: z
            .object({ status: z.literal('password_changed'), otherSessionsSignedOut: z.number() })
            .meta({ id: 'PasswordChanged' }),
        },
      },
      async handler({ principal, body, correlationId }) {
        const credential = await reauthenticate(pool, hasher, settings, {
          userId: principal.userId,
          password: body.currentPassword,
          correlationId,
          failureAction: 'identity.password_change_failed',
          field: 'body.currentPassword',
        });
        const actor: Actor = { type: 'user', id: principal.userId };

        const policy: Array<{ path: string; message: string }> = [];
        if (body.newPassword.toLowerCase() === credential.email) {
          policy.push({
            path: 'body.newPassword',
            message: 'Password must not be your email address.',
          });
        } else if (await hasher.verify(credential.passwordHash, body.newPassword)) {
          policy.push({
            path: 'body.newPassword',
            message: 'Choose a password different from your current one.',
          });
        }
        if (policy.length > 0) {
          throw new AppError('validation_failed', 'Invalid request body.', {
            details: { fields: policy },
          });
        }
        await refuseBreached(settings.breachedPasswords, body.newPassword, 'body.newPassword');

        const passwordHash = await hasher.hash(body.newPassword);
        const revoked = await withTransaction(
          pool,
          { userId: principal.userId },
          async (client) => {
            const r = await client.query<{ out_other_sessions_revoked: number }>(
              'SELECT out_other_sessions_revoked FROM eventhub.auth_change_password($1, $2, $3)',
              [principal.userId, principal.sessionId, passwordHash],
            );
            const row = r.rows[0];
            if (!row) return null;
            await audit(
              client,
              'identity.password_changed',
              actor,
              principal.userId,
              correlationId,
              {
                otherSessionsRevoked: row.out_other_sessions_revoked,
              },
            );
            await enqueueEvent(
              client,
              createDomainEvent({
                eventType: PASSWORD_CHANGED,
                schemaVersion: 1,
                actor,
                organizationId: null,
                aggregateType: 'user',
                aggregateId: principal.userId,
                correlationId,
                payload: { userId: principal.userId },
              }),
            );
            return row.out_other_sessions_revoked;
          },
        );
        if (revoked === null) throw new AppError('unauthenticated', 'Sign in again.');
        return {
          status: 200,
          body: { status: 'password_changed', otherSessionsSignedOut: revoked },
        };
      },
    }),

    defineRoute({
      method: 'GET',
      path: '/v1/auth/sessions',
      operationId: 'listSessions',
      summary: 'Your signed-in sessions, most recently active first, with the current one marked.',
      tags: ['identity'],
      requires: 'authenticated',
      idempotent: false,
      schemas: {
        response: {
          status: 200,
          schema: z
            .object({
              data: z.array(activeSessionSchema),
              /** When sessions end, so the UI can tell people (ADR-0018). */
              policy: z.object({ idleMinutes: z.number().int(), maxHours: z.number() }),
            })
            .meta({ id: 'ActiveSessionList' }),
        },
      },
      async handler({ principal }) {
        const { rows } = await pool.query<{
          out_session_id: string;
          out_created_at: Date;
          out_last_seen_at: Date;
          out_expires_at: Date;
          out_user_agent: string | null;
        }>(
          'SELECT out_session_id, out_created_at, out_last_seen_at, out_expires_at, out_user_agent FROM eventhub.auth_list_sessions($1, $2)',
          [principal.userId, idleSeconds],
        );
        return {
          status: 200,
          body: {
            data: rows.map((r) => ({
              id: r.out_session_id,
              createdAt: r.out_created_at.toISOString(),
              lastSeenAt: r.out_last_seen_at.toISOString(),
              expiresAt: r.out_expires_at.toISOString(),
              userAgent: r.out_user_agent,
              current: r.out_session_id === principal.sessionId,
            })),
            policy: {
              idleMinutes: Math.round(idleSeconds / 60),
              maxHours: settings.sessionTtlSeconds / 3600,
            },
          },
        };
      },
    }),

    defineRoute({
      method: 'POST',
      path: '/v1/auth/sessions/:sessionId/revoke',
      operationId: 'revokeSession',
      summary: "Sign out one of your sessions. Another user's session is reported as not found.",
      tags: ['identity'],
      requires: 'authenticated',
      idempotent: false,
      idempotencyExempt:
        'Revoking an already-revoked session is reported as not found and changes nothing.',
      schemas: { params: sessionParams, response: { status: 204 } },
      async handler({ principal, params, correlationId }) {
        const revoked = await withTransaction(
          pool,
          { userId: principal.userId },
          async (client) => {
            const r = await client.query<{ auth_revoke_user_session: boolean }>(
              'SELECT eventhub.auth_revoke_user_session($1, $2)',
              [principal.userId, params.sessionId],
            );
            if (!r.rows[0]!.auth_revoke_user_session) return false;
            await audit(
              client,
              'identity.session_revoked',
              { type: 'user', id: principal.userId },
              principal.userId,
              correlationId,
              { sessionId: params.sessionId, current: params.sessionId === principal.sessionId },
            );
            return true;
          },
        );
        if (!revoked) throw new AppError('not_found', 'Session not found.');
        return { status: 204, body: null };
      },
    }),

    defineRoute({
      method: 'POST',
      path: '/v1/auth/sessions/revoke-others',
      operationId: 'revokeOtherSessions',
      summary: 'Sign out every session except this one.',
      tags: ['identity'],
      requires: 'authenticated',
      idempotent: false,
      idempotencyExempt: 'A repeat finds no other live sessions and changes nothing.',
      schemas: {
        response: {
          status: 200,
          schema: z
            .object({ signedOut: z.number().int().min(0) })
            .meta({ id: 'OtherSessionsRevoked' }),
        },
      },
      async handler({ principal, correlationId }) {
        const signedOut = await withTransaction(
          pool,
          { userId: principal.userId },
          async (client) => {
            const r = await client.query<{ auth_revoke_other_sessions: number }>(
              'SELECT eventhub.auth_revoke_other_sessions($1, $2)',
              [principal.userId, principal.sessionId],
            );
            const count = r.rows[0]!.auth_revoke_other_sessions;
            await audit(
              client,
              'identity.other_sessions_revoked',
              { type: 'user', id: principal.userId },
              principal.userId,
              correlationId,
              { count, keptSessionId: principal.sessionId },
            );
            return count;
          },
        );
        return { status: 200, body: { signedOut } };
      },
    }),

    defineRoute({
      method: 'GET',
      path: '/v1/me',
      operationId: 'getCurrentUser',
      summary: 'Identity of the session holder.',
      tags: ['identity'],
      requires: 'authenticated',
      idempotent: false,
      schemas: { response: { status: 200, schema: meSchema } },
      async handler({ principal }) {
        const row = await withTransaction(pool, { userId: principal.userId }, async (client) => {
          const { rows } = await client.query<{
            id: string;
            email: string;
            email_verified_at: Date | null;
          }>('SELECT id, email, email_verified_at FROM eventhub.app_user WHERE id = $1', [
            principal.userId,
          ]);
          return {
            ...rows[0]!,
            legalPending: await pendingLegalDocuments(client, principal.userId),
          };
        });
        return {
          status: 200,
          body: {
            userId: row.id,
            email: row.email,
            emailVerified: row.email_verified_at !== null,
            legalPending: row.legalPending,
          },
        };
      },
    }),

    defineRoute({
      method: 'POST',
      path: '/v1/auth/resend-verification',
      operationId: 'resendVerificationEmail',
      summary: 'Send a new verification email to the signed-in, unverified user.',
      tags: ['identity'],
      requires: 'authenticated',
      idempotent: true,
      rateLimit: AUTH_RATE_LIMIT,
      schemas: { response: { status: 202, schema: acceptedSchema } },
      async handler({ principal, correlationId, idempotencyKey, idempotencyScope }) {
        return withTransaction(pool, { userId: principal.userId }, (client) =>
          runIdempotentCommand(
            client,
            { actorId: principal.userId, scope: idempotencyScope, key: idempotencyKey!, body: {} },
            async () => {
              if (!principal.emailVerified) {
                await requestVerificationEmail(client, principal.userId, null, correlationId);
              }
              return {
                status: 202,
                body: {
                  status: 'accepted',
                  message: 'If your address is unverified, a new email is on its way.',
                },
              };
            },
          ),
        );
      },
    }),
  ];
}
