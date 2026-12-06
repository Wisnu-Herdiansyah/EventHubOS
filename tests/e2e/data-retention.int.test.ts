import { createHash, randomUUID } from 'node:crypto';
import type { FastifyInstance, InjectOptions } from 'fastify';
import {
  addFixtureMembership,
  createFixtureEvent,
  createFixtureOrganization,
  createFixtureUser,
  createTestPools,
  type FixtureUser,
} from '@eventhub/db/testing';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Argon2idPasswordHasher } from '../../apps/api/src/adapters/argon2id-password-hasher.ts';
import { buildApp } from '../../apps/api/src/app.ts';
import { DatabaseSessionAuthenticator } from '../../apps/api/src/modules/identity/authenticator.ts';
import { runRetentionOnce } from '../../apps/worker/src/retention.ts';

const sha = (s: string) => createHash('sha256').update(s).digest();

/** Data retention (ADR-0074) on the real schema: the setting, the erasure and the purges. */
describe('data retention', () => {
  const pools = createTestPools();
  let app: FastifyInstance;
  let ip = 0;
  const call = (opts: InjectOptions) =>
    app.inject({ ...opts, remoteAddress: `10.81.${Math.floor(++ip / 250)}.${ip % 250}` });
  const auth = (u: FixtureUser) => ({ authorization: `Bearer ${u.token}` });
  const idem = () => ({ 'idempotency-key': `k-${randomUUID()}` });

  beforeAll(async () => {
    app = await buildApp({
      pool: pools.app,
      authenticator: new DatabaseSessionAuthenticator(pools.app),
      passwordHasher: new Argon2idPasswordHasher(),
      identity: { sessionTtlSeconds: 3600, loginMaxFailures: 5, loginLockSeconds: 900 },
      logger: false,
      validateResponses: true,
      rateLimitPerMinute: 10_000,
    });
  });
  afterAll(async () => {
    await app.close();
    await pools.end();
  });

  async function organization(months?: number) {
    const owner = await createFixtureUser(pools.migrator);
    const orgId = await createFixtureOrganization(pools.migrator, owner.id);
    if (months !== undefined) {
      await pools.migrator.query(
        'UPDATE eventhub.organization SET attendee_retention_months = $2 WHERE id = $1',
        [orgId, months],
      );
    }
    return { owner, orgId };
  }

  /** An event that ended `monthsAgo` months ago, with `people` registrations full of data. */
  async function endedEvent(
    orgId: string,
    ownerId: string,
    monthsAgo: number,
    people = 2,
    status = 'confirmed',
  ) {
    const eventId = await createFixtureEvent(pools.migrator, orgId, ownerId);
    await pools.migrator.query(
      `UPDATE eventhub.event SET lifecycle = 'ended',
              starts_at = now() - make_interval(months => $2) - interval '1 day',
              ends_at = now() - make_interval(months => $2)
        WHERE id = $1`,
      [eventId, monthsAgo],
    );
    const ids: string[] = [];
    for (let i = 0; i < people; i++) {
      const id = randomUUID();
      const asked = i === 0;
      await pools.migrator.query(
        `INSERT INTO eventhub.registration
           (id, organization_id, event_id, email, name, privacy_policy_url, answers, staff_note,
            staff_note_updated_at, staff_note_updated_by, cancel_token_hash,
            feedback_requested_at, feedback_token_hash, checked_in_at, checked_in_by, status)
         VALUES ($1, $2, $3, $4, $5, 'https://example.com/privacy', '{"company":"Acme"}',
                 'Needs a ramp', now(), $6, $7, $8, $9,
                 CASE WHEN $10 = 'confirmed' THEN now() END,
                 CASE WHEN $10 = 'confirmed' THEN $6::uuid END, $10)`,
        [
          id,
          orgId,
          eventId,
          `p${i}-${randomUUID()}@example.test`,
          `Person ${i}`,
          ownerId,
          sha(`cancel-${id}`),
          asked ? new Date() : null,
          asked ? sha(`feedback-${id}`) : null,
          status,
        ],
      );
      if (asked) {
        await pools.migrator.query(
          `INSERT INTO eventhub.event_feedback (organization_id, event_id, registration_id, rating, comment)
           VALUES ($1, $2, $3, 4, 'Loved the coffee, ask for Budi')`,
          [orgId, eventId, id],
        );
      }
      ids.push(id);
    }
    return { eventId, ids };
  }

  const registration = async (id: string) =>
    (
      await pools.migrator.query<{
        email: string | null;
        name: string | null;
        answers: Record<string, unknown>;
        staff_note: string | null;
        cancel_token_hash: Buffer | null;
        feedback_token_hash: Buffer | null;
        feedback_requested_at: Date | null;
        personal_data_erased_at: Date | null;
        status: string;
        checked_in_at: Date | null;
        created_at: Date;
      }>('SELECT * FROM eventhub.registration WHERE id = $1', [id])
    ).rows[0]!;

  /** Runs passes until nothing is left to erase (other test files may leave due rows). */
  async function sweep() {
    for (let i = 0; i < 20; i++) {
      const pass = await runRetentionOnce(pools.worker, { batchSize: 500 });
      if (pass.erased === 0) return;
    }
  }

  describe('the organization setting', () => {
    const patch = (u: FixtureUser, orgId: string, payload: Record<string, unknown>) =>
      call({
        method: 'PATCH',
        url: `/v1/organizations/${orgId}`,
        headers: { ...auth(u), ...idem() },
        payload,
      });
    const get = (u: FixtureUser, orgId: string) =>
      call({ method: 'GET', url: `/v1/organizations/${orgId}`, headers: auth(u) });

    it('is 12 months until chosen; an Owner changes it, and the change is audited', async () => {
      const { owner, orgId } = await organization();
      const before = await get(owner, orgId);
      expect(before.json()).toMatchObject({ attendeeRetentionMonths: 12, version: 1 });
      const res = await patch(owner, orgId, { expectedVersion: 1, attendeeRetentionMonths: 3 });
      expect(res.statusCode).toBe(200);
      expect(res.json()).toMatchObject({ attendeeRetentionMonths: 3 });
      const { rows } = await pools.migrator.query<{ metadata: Record<string, unknown> }>(
        `SELECT metadata FROM eventhub.audit_event
          WHERE organization_id = $1 AND action = 'organization.updated'`,
        [orgId],
      );
      expect(rows[0]!.metadata).toMatchObject({
        fields: ['attendeeRetentionMonths'],
        attendeeRetentionMonths: { from: 12, to: 3 },
      });
    });

    it('accepts only 3, 6, 12 or 24 months', async () => {
      const { owner, orgId } = await organization();
      for (const months of [0, 1, 5, 18, 36, '12', null]) {
        const res = await patch(owner, orgId, {
          expectedVersion: 1,
          attendeeRetentionMonths: months,
        });
        expect(res.statusCode, String(months)).toBe(400);
      }
      for (const [i, months] of [6, 24].entries()) {
        const res = await patch(owner, orgId, {
          expectedVersion: i + 1,
          attendeeRetentionMonths: months,
        });
        expect(res.statusCode).toBe(200);
      }
    });

    it('needs organization.manage, and another organization cannot change it', async () => {
      const { orgId } = await organization();
      const manager = await createFixtureUser(pools.migrator);
      await addFixtureMembership(pools.migrator, orgId, manager.id, 'event_manager');
      const denied = await patch(manager, orgId, {
        expectedVersion: 1,
        attendeeRetentionMonths: 3,
      });
      expect(denied.statusCode).toBe(403);
      expect(denied.json().error.details.reason).toBe('missing_permission:organization.manage');

      const other = await organization();
      const cross = await patch(other.owner, orgId, {
        expectedVersion: 1,
        attendeeRetentionMonths: 3,
      });
      expect([403, 404]).toContain(cross.statusCode);
      const { rows } = await pools.migrator.query<{ m: number }>(
        'SELECT attendee_retention_months AS m FROM eventhub.organization WHERE id = $1',
        [orgId],
      );
      expect(rows[0]!.m).toBe(12);
    });
  });

  describe('erasing attendee data', () => {
    it("erases personal data once the organization's period has passed, keeping what reports need", async () => {
      const { owner, orgId } = await organization(3);
      const past = await endedEvent(orgId, owner.id, 4);
      const recent = await endedEvent(orgId, owner.id, 2);
      const before = await registration(past.ids[0]!);
      await sweep();

      for (const id of past.ids) {
        const r = await registration(id);
        expect(r).toMatchObject({
          email: null,
          name: null,
          answers: {},
          staff_note: null,
          cancel_token_hash: null,
          feedback_token_hash: null,
          status: 'confirmed',
        });
        expect(r.personal_data_erased_at).toBeInstanceOf(Date);
        expect(r.checked_in_at).toBeInstanceOf(Date);
      }
      // The feedback request keeps its time; the rating stays, the comment goes.
      const asked = await registration(past.ids[0]!);
      expect(asked.feedback_requested_at).toEqual(before.feedback_requested_at);
      expect(asked.created_at).toEqual(before.created_at);
      const fb = await pools.migrator.query<{ rating: number; comment: string | null }>(
        'SELECT rating, comment FROM eventhub.event_feedback WHERE registration_id = $1',
        [past.ids[0]],
      );
      expect(fb.rows[0]).toEqual({ rating: 4, comment: null });

      // Within the period: untouched.
      for (const id of recent.ids) {
        const r = await registration(id);
        expect(r.email).not.toBeNull();
        expect(r.personal_data_erased_at).toBeNull();
      }

      // One audit entry per event, counts only.
      const audit = await pools.migrator.query<{
        actor_type: string;
        target_id: string;
        metadata: Record<string, unknown>;
      }>(
        `SELECT actor_type, target_id, metadata FROM eventhub.audit_event
          WHERE organization_id = $1 AND action = 'retention.attendee_data_erased'`,
        [orgId],
      );
      expect(audit.rows).toEqual([
        {
          actor_type: 'system',
          target_id: past.eventId,
          metadata: { registrations: 2, retentionMonths: 3 },
        },
      ]);
    });

    it("follows each organization's own setting, and a change applies to past events", async () => {
      const a = await organization(3);
      const b = await organization(); // 12 months
      const aEvent = await endedEvent(a.orgId, a.owner.id, 4, 1);
      const bEvent = await endedEvent(b.orgId, b.owner.id, 4, 1);
      await sweep();
      expect((await registration(aEvent.ids[0]!)).email).toBeNull();
      expect((await registration(bEvent.ids[0]!)).email).not.toBeNull();

      await pools.migrator.query(
        'UPDATE eventhub.organization SET attendee_retention_months = 3 WHERE id = $1',
        [b.orgId],
      );
      await sweep();
      expect((await registration(bEvent.ids[0]!)).email).toBeNull();
    });

    it('a sweep running while the period is lengthened uses the new period', async () => {
      const { owner, orgId } = await organization(3);
      const { ids } = await endedEvent(orgId, owner.id, 4, 1);
      // The Owner's change is in progress (organization row locked, not yet committed)...
      const change = await pools.migrator.connect();
      try {
        await change.query('BEGIN');
        await change.query(
          'UPDATE eventhub.organization SET attendee_retention_months = 24 WHERE id = $1',
          [orgId],
        );
        // ...when a sweep starts. It must wait for the change instead of using the old period.
        let settled = false;
        const pass = runRetentionOnce(pools.worker, { batchSize: 500 }).finally(() => {
          settled = true;
        });
        await new Promise((r) => setTimeout(r, 300));
        expect(settled).toBe(false);
        await change.query('COMMIT');
        await pass;
      } finally {
        change.release();
      }
      expect((await registration(ids[0]!)).email).not.toBeNull();
    });

    it('counts erased registrations in the summary, and keeps them out of every list', async () => {
      const { owner, orgId } = await organization(3);
      const { eventId, ids } = await endedEvent(orgId, owner.id, 4, 2);
      await sweep();
      const base = `/v1/organizations/${orgId}/events/${eventId}/registrations`;

      const summary = await call({ method: 'GET', url: `${base}/summary`, headers: auth(owner) });
      expect(summary.statusCode).toBe(200);
      expect(summary.json()).toMatchObject({ confirmed: 2, checkedIn: 2, erased: 2 });

      const list = await call({ method: 'GET', url: base, headers: auth(owner) });
      expect(list.statusCode).toBe(200);
      expect(list.json().data).toEqual([]);

      const exported = await call({
        method: 'POST',
        url: `${base}/export`,
        headers: auth(owner),
        payload: {},
      });
      expect(exported.statusCode).toBe(200);
      expect(exported.json().data).toEqual([]);

      const note = await call({
        method: 'PATCH',
        url: `${base}/${ids[0]}/note`,
        headers: { ...auth(owner), ...idem() },
        payload: { note: 'Back again' },
      });
      expect(note.statusCode).toBe(404);
      const cancel = await call({
        method: 'POST',
        url: `${base}/${ids[0]}/cancel`,
        headers: { ...auth(owner), ...idem() },
        payload: {},
      });
      expect(cancel.statusCode).toBe(404);

      const checkInBase = `/v1/organizations/${orgId}/events/${eventId}/check-in`;
      const ticket = await call({
        method: 'GET',
        url: `${checkInBase}?ticket=${ids[0]}`,
        headers: auth(owner),
      });
      expect(ticket.statusCode === 404 || ticket.json().data?.length === 0).toBe(true);
      const door = await call({ method: 'GET', url: checkInBase, headers: auth(owner) });
      expect(door.statusCode).toBe(200);
      expect(door.json().data).toEqual([]);
      for (const action of ['check-in', 'undo-check-in']) {
        const res = await call({
          method: 'POST',
          url: `${base}/${ids[1]}/${action}`,
          headers: { ...auth(owner), ...idem() },
          payload: {},
        });
        expect(res.statusCode, action).toBe(404);
      }
    });

    it('cannot approve, decline or promote an erased request or waiting place', async () => {
      const { owner, orgId } = await organization(3);
      const pending = await endedEvent(orgId, owner.id, 4, 1, 'pending');
      const waiting = await endedEvent(orgId, owner.id, 4, 1, 'waitlisted');
      await sweep();
      const url = (eventId: string, id: string, action: string) =>
        `/v1/organizations/${orgId}/events/${eventId}/registrations/${id}/${action}`;
      for (const action of ['approve', 'decline']) {
        const res = await call({
          method: 'POST',
          url: url(pending.eventId, pending.ids[0]!, action),
          headers: { ...auth(owner), ...idem() },
          payload: {},
        });
        expect(res.statusCode, `${action}: ${res.body}`).toBe(404);
      }
      const promote = await call({
        method: 'POST',
        url: url(waiting.eventId, waiting.ids[0]!, 'promote'),
        headers: { ...auth(owner), ...idem() },
        payload: {},
      });
      expect(promote.statusCode, promote.body).toBe(404);
      expect((await registration(pending.ids[0]!)).status).toBe('pending');
      expect((await registration(waiting.ids[0]!)).status).toBe('waitlisted');
    });

    it('leaves erased people out of new announcements', async () => {
      const { owner, orgId } = await organization(3);
      const allErased = await endedEvent(orgId, owner.id, 4, 2);
      const mixed = await endedEvent(orgId, owner.id, 4, 1);
      await sweep();
      // Someone whose details are still held (inserted after the sweep, for the test).
      await pools.migrator.query(
        `INSERT INTO eventhub.registration (organization_id, event_id, email, name, privacy_policy_url)
         VALUES ($1, $2, $3, 'Still Here', 'https://example.com/privacy')`,
        [orgId, mixed.eventId, `here-${randomUUID()}@example.test`],
      );
      const announce = (eventId: string) =>
        call({
          method: 'POST',
          url: `/v1/organizations/${orgId}/events/${eventId}/announcements`,
          headers: { ...auth(owner), ...idem() },
          payload: { subject: 'Photos are up', body: 'See the gallery.', audience: 'registered' },
        });
      const none = await announce(allErased.eventId);
      expect(none.statusCode).toBe(409);
      expect(none.json().error.details.reason).toBe('no_recipients');
      const one = await announce(mixed.eventId);
      expect(one.statusCode).toBe(201);
      const recipients = await pools.migrator.query<{ registration_id: string }>(
        'SELECT registration_id FROM eventhub.announcement_recipient WHERE announcement_id = $1',
        [one.json().id],
      );
      expect(recipients.rows).toHaveLength(1);
      expect(recipients.rows[0]!.registration_id).not.toBe(mixed.ids[0]);
    });

    it('never picks an erased person for an announcement still being delivered', async () => {
      const { owner, orgId } = await organization(3);
      const { eventId, ids } = await endedEvent(orgId, owner.id, 4, 1);
      const { rows } = await pools.migrator.query<{ id: string }>(
        `INSERT INTO eventhub.announcement (organization_id, event_id, subject, body, audience, created_by)
         VALUES ($1, $2, 'Photos are up', 'See the gallery.', 'registered', $3) RETURNING id`,
        [orgId, eventId, owner.id],
      );
      await pools.migrator.query(
        `INSERT INTO eventhub.announcement_recipient (organization_id, announcement_id, registration_id)
         VALUES ($1, $2, $3)`,
        [orgId, rows[0]!.id, ids[0]],
      );
      await sweep();
      const pending = await pools.migrator.query<{ out_active: boolean; out_email: string | null }>(
        'SELECT out_active, out_email FROM eventhub.announcement_pending($1, $2)',
        [rows[0]!.id, orgId],
      );
      expect(pending.rows).toEqual([{ out_active: false, out_email: null }]);
    });

    it('keeps the erased shape: no name or address without the erasure, none with it', async () => {
      const { owner, orgId } = await organization();
      const { ids } = await endedEvent(orgId, owner.id, 1, 1);
      await expect(
        pools.migrator.query('UPDATE eventhub.registration SET email = NULL WHERE id = $1', [
          ids[0],
        ]),
      ).rejects.toThrow(/registration_erasure_shape/);
      await expect(
        pools.migrator.query(
          'UPDATE eventhub.registration SET personal_data_erased_at = now() WHERE id = $1',
          [ids[0]],
        ),
      ).rejects.toThrow(/registration_erasure_shape/);
    });
  });

  describe('platform records', () => {
    it('deletes processed outbox events, dedupe entries, idempotency records and closed invitations after 30 days', async () => {
      const { owner, orgId } = await organization();
      const outbox = (status: string, daysAgo: number) => {
        const id = randomUUID();
        return pools.migrator
          .query(
            `INSERT INTO eventhub.outbox_event (id, organization_id, event_type, schema_version,
               aggregate_type, aggregate_id, actor_type, correlation_id, payload, occurred_at,
               status, published_at)
             VALUES ($1, $2, 'test.retention', 1, 'organization', $2, 'system', 'c', '{}',
                     now() - make_interval(days => $4), $3,
                     CASE WHEN $3 = 'published' THEN now() - make_interval(days => $4) END)`,
            [id, orgId, status, daysAgo],
          )
          .then(() => id);
      };
      const oldPublished = await outbox('published', 40);
      const newPublished = await outbox('published', 5);
      const oldDead = await outbox('dead', 40);

      const processed = randomUUID();
      await pools.migrator.query(
        `INSERT INTO eventhub.processed_event (consumer, event_id, processed_at)
         VALUES ('retention-test', $1, now() - interval '40 days'),
                ('retention-test', $2, now())`,
        [processed, oldPublished],
      );

      const idemOld = `old-${randomUUID()}`;
      const idemNew = `new-${randomUUID()}`;
      const idemRecentlyExpired = `exp-${randomUUID()}`;
      const idemOldStillValid = `valid-${randomUUID()}`;
      await pools.migrator.query(
        `INSERT INTO eventhub.idempotency_key (actor_id, scope, key, request_hash, created_at, expires_at)
         VALUES ($1, 'retention-test', $2, repeat('a', 64), now() - interval '40 days', now() - interval '39 days'),
                ($1, 'retention-test', $3, repeat('a', 64), now() - interval '1 day', now() + interval '1 day'),
                ($1, 'retention-test', $4, repeat('a', 64), now() - interval '2 days', now() - interval '1 day'),
                ($1, 'retention-test', $5, repeat('a', 64), now() - interval '40 days', now() + interval '1 day')`,
        [owner.id, idemOld, idemNew, idemRecentlyExpired, idemOldStillValid],
      );

      const invite = async (status: string, createdDaysAgo: number, expiresInDays: number) =>
        (
          await pools.migrator.query<{ id: string }>(
            `INSERT INTO eventhub.invitation (organization_id, email, role, status, invited_by,
               created_at, expires_at, accepted_at, accepted_by, revoked_at, revoked_by)
             VALUES ($1, $2, 'analyst', $3, $4, now() - make_interval(days => $5),
                     now() - make_interval(days => $5) + make_interval(days => $5 + $6),
                     CASE WHEN $3 = 'accepted' THEN now() - make_interval(days => $5) END,
                     CASE WHEN $3 = 'accepted' THEN $4::uuid END,
                     CASE WHEN $3 = 'revoked' THEN now() - make_interval(days => $5) END,
                     CASE WHEN $3 = 'revoked' THEN $4::uuid END)
             RETURNING id`,
            [
              orgId,
              `i-${randomUUID()}@example.test`,
              status,
              owner.id,
              createdDaysAgo,
              expiresInDays,
            ],
          )
        ).rows[0]!.id;
      const acceptedOld = await invite('accepted', 40, 1);
      const revokedNew = await invite('revoked', 10, 1);
      const expiredOld = await invite('pending', 60, -40); // expired 40 days ago
      const pendingLive = await invite('pending', 40, 30); // still valid

      const pass = await runRetentionOnce(pools.worker, { batchSize: 5000 });
      expect(pass.purged.outbox_events).toBeGreaterThanOrEqual(1);

      const exists = async (sql: string, params: unknown[]) =>
        ((await pools.migrator.query(sql, params)).rowCount ?? 0) > 0;
      const outboxExists = (id: string) =>
        exists('SELECT 1 FROM eventhub.outbox_event WHERE id = $1', [id]);
      expect(await outboxExists(oldPublished)).toBe(false);
      expect(await outboxExists(newPublished)).toBe(true);
      expect(await outboxExists(oldDead)).toBe(true);
      expect(
        await exists('SELECT 1 FROM eventhub.processed_event WHERE event_id = $1', [processed]),
      ).toBe(false);
      expect(
        await exists('SELECT 1 FROM eventhub.processed_event WHERE event_id = $1', [oldPublished]),
      ).toBe(true);
      const idemExists = (key: string) =>
        exists('SELECT 1 FROM eventhub.idempotency_key WHERE key = $1', [key]);
      expect(await idemExists(idemOld)).toBe(false);
      expect(await idemExists(idemNew)).toBe(true);
      expect(await idemExists(idemRecentlyExpired)).toBe(true);
      expect(await idemExists(idemOldStillValid)).toBe(true);
      const inviteExists = (id: string) =>
        exists('SELECT 1 FROM eventhub.invitation WHERE id = $1', [id]);
      expect(await inviteExists(acceptedOld)).toBe(false);
      expect(await inviteExists(expiredOld)).toBe(false);
      expect(await inviteExists(revokedNew)).toBe(true);
      expect(await inviteExists(pendingLive)).toBe(true);

      const audit = await pools.migrator.query<{
        organization_id: string | null;
        metadata: object;
      }>(
        `SELECT organization_id, metadata FROM eventhub.audit_event
          WHERE action = 'retention.platform_records_purged' ORDER BY occurred_at DESC LIMIT 1`,
      );
      expect(audit.rows[0]!.organization_id).toBeNull();
      expect(Object.keys(audit.rows[0]!.metadata).sort()).toEqual([
        'auditEntries',
        'emailFeedbackEvents',
        'idempotencyRecords',
        'invitations',
        'outboxEvents',
        'processedEvents',
        'suppressedBounces',
        'suppressedComplaints',
      ]);
    });

    it('deletes audit entries after 24 months, and only through the retention function', async () => {
      const { orgId } = await organization();
      const insert = async (monthsAgo: number) =>
        (
          await pools.migrator.query<{ id: string }>(
            `INSERT INTO eventhub.audit_event (organization_id, actor_type, action, target_type,
               correlation_id, occurred_at)
             VALUES ($1, 'system', 'test.retention', 'organization', 'c',
                     now() - make_interval(months => $2))
             RETURNING id`,
            [orgId, monthsAgo],
          )
        ).rows[0]!.id;
      const old = await insert(25);
      const recent = await insert(23);

      // Append-only everywhere else, the migrator included.
      await expect(
        pools.migrator.query('DELETE FROM eventhub.audit_event WHERE id = $1', [old]),
      ).rejects.toThrow(/append-only/);
      await expect(
        pools.migrator.query(
          "UPDATE eventhub.audit_event SET action = 'test.changed' WHERE id = $1",
          [old],
        ),
      ).rejects.toThrow(/append-only/);

      await runRetentionOnce(pools.worker, { batchSize: 5000 });
      const left = await pools.migrator.query<{ id: string }>(
        'SELECT id FROM eventhub.audit_event WHERE id = ANY($1)',
        [[old, recent]],
      );
      expect(left.rows.map((r) => r.id)).toEqual([recent]);
    });

    it('a recent audit entry stays even with the purge flag set; runtime roles cannot purge', async () => {
      const { orgId } = await organization();
      const { rows } = await pools.migrator.query<{ id: string }>(
        `INSERT INTO eventhub.audit_event (organization_id, actor_type, action, target_type, correlation_id)
         VALUES ($1, 'system', 'test.retention', 'organization', 'c') RETURNING id`,
        [orgId],
      );
      const client = await pools.migrator.connect();
      try {
        await client.query('BEGIN');
        await client.query("SELECT set_config('eventhub.retention_purge', 'on', true)");
        await expect(
          client.query('DELETE FROM eventhub.audit_event WHERE id = $1', [rows[0]!.id]),
        ).rejects.toThrow(/append-only/);
        await client.query('ROLLBACK');
      } finally {
        client.release();
      }
      for (const pool of [pools.app]) {
        await expect(
          pool.query('SELECT * FROM eventhub.retention_purge_platform_records(10)'),
        ).rejects.toThrow(/permission denied/);
        await expect(
          pool.query('SELECT * FROM eventhub.retention_erase_attendee_data(10)'),
        ).rejects.toThrow(/permission denied/);
      }
      await expect(
        pools.worker.query('DELETE FROM eventhub.audit_event WHERE id = $1', [rows[0]!.id]),
      ).rejects.toThrow(/permission denied/);
    });

    it('forgets suppressed addresses: bounces after 12 months (30 days once lifted), complaints after 24', async () => {
      const tag = randomUUID().slice(0, 8);
      const addr = (name: string) => `${name}-${tag}@example.test`;
      const suppress = (
        name: string,
        reason: 'bounce' | 'complaint',
        lastEventAgo: string,
        liftedAgo: string | null = null,
      ) =>
        pools.migrator.query(
          `INSERT INTO eventhub.email_suppression (address, reason, first_event_at, last_event_at, lifted_at)
           VALUES ($1, $2, now() - $3::interval - interval '1 month', now() - $3::interval,
                   now() - $4::interval)`,
          [addr(name), reason, lastEventAgo, liftedAgo],
        );
      await suppress('bounce-old', 'bounce', '13 months');
      await suppress('bounce-recent', 'bounce', '11 months');
      await suppress('lifted-old', 'bounce', '3 months', '40 days');
      await suppress('lifted-recent', 'bounce', '3 months', '20 days');
      await suppress('complaint-old', 'complaint', '25 months');
      await suppress('complaint-recent', 'complaint', '23 months');
      // A complaint is never forgotten after 12 months, as a bounce would be.
      await suppress('complaint-13m', 'complaint', '13 months');

      const feedback = (id: string, ago: string) =>
        pools.migrator.query(
          `INSERT INTO eventhub.email_feedback_event (provider, event_id, kind, provider_message_id,
             recipient_count, occurred_at, received_at)
           VALUES ('retention_test', $1, 'bounce', 'm', 1, now() - $2::interval, now() - $2::interval)`,
          [id, ago],
        );
      await feedback(`old-${tag}`, '40 days');
      await feedback(`new-${tag}`, '20 days');

      const pass = await runRetentionOnce(pools.worker, { batchSize: 5000 });
      expect(pass.purged.suppressed_bounces).toBeGreaterThanOrEqual(2);
      expect(pass.purged.suppressed_complaints).toBeGreaterThanOrEqual(1);
      expect(pass.purged.email_feedback_events).toBeGreaterThanOrEqual(1);

      const left = await pools.migrator.query<{ address: string }>(
        'SELECT address FROM eventhub.email_suppression WHERE address LIKE $1 ORDER BY address',
        [`%-${tag}@example.test`],
      );
      expect(left.rows.map((r) => r.address)).toEqual(
        ['bounce-recent', 'complaint-13m', 'complaint-recent', 'lifted-recent'].map(addr),
      );
      const events = await pools.migrator.query<{ event_id: string }>(
        `SELECT event_id FROM eventhub.email_feedback_event
          WHERE provider = 'retention_test' AND event_id LIKE $1`,
        [`%-${tag}`],
      );
      expect(events.rows.map((r) => r.event_id)).toEqual([`new-${tag}`]);

      // The audit entry has counts only: never an address.
      const audit = await pools.migrator.query<{ metadata: Record<string, unknown> }>(
        `SELECT metadata FROM eventhub.audit_event
          WHERE action = 'retention.platform_records_purged' ORDER BY occurred_at DESC LIMIT 1`,
      );
      const metadata = audit.rows[0]!.metadata;
      expect(metadata.suppressedBounces).toBeGreaterThanOrEqual(2);
      expect(metadata.suppressedComplaints).toBeGreaterThanOrEqual(1);
      expect(JSON.stringify(metadata)).not.toContain(tag);
    });

    it('a forgotten address is mailed again; a remembered one is still left out', async () => {
      const { owner, orgId } = await organization();
      const eventId = await createFixtureEvent(pools.migrator, orgId, owner.id);
      const tag = randomUUID().slice(0, 8);
      const forgotten = `forgotten-${tag}@example.test`;
      const remembered = `remembered-${tag}@example.test`;
      for (const [email, name] of [
        [forgotten, 'Bounced Long Ago'],
        [remembered, 'Complained Recently'],
      ]) {
        await pools.migrator.query(
          `INSERT INTO eventhub.registration (organization_id, event_id, email, name, privacy_policy_url)
           VALUES ($1, $2, $3, $4, 'https://example.com/privacy')`,
          [orgId, eventId, email, name],
        );
      }
      await pools.migrator.query(
        `INSERT INTO eventhub.email_suppression (address, reason, first_event_at, last_event_at)
         VALUES ($1, 'bounce', now() - interval '14 months', now() - interval '13 months'),
                ($2, 'complaint', now() - interval '2 months', now() - interval '1 month')`,
        [forgotten, remembered],
      );

      await runRetentionOnce(pools.worker, { batchSize: 5000 });

      const res = await call({
        method: 'POST',
        url: `/v1/organizations/${orgId}/events/${eventId}/announcements`,
        headers: { ...auth(owner), ...idem() },
        payload: { subject: 'Doors open at 9', body: 'See you there.', audience: 'registered' },
      });
      expect(res.statusCode).toBe(201);
      // Suppression is applied when the email is sent: what the worker would deliver now.
      const pending = await pools.worker.query<{ out_email: string; out_active: boolean }>(
        'SELECT out_email, out_active FROM eventhub.announcement_pending($1, $2) ORDER BY out_email',
        [res.json().id, orgId],
      );
      expect(pending.rows.map((r) => [r.out_email, r.out_active])).toEqual([
        [forgotten, true],
        [remembered, false],
      ]);
    });
  });
});
