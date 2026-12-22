import { createHmac, randomUUID } from 'node:crypto';
import type { FastifyInstance, InjectOptions } from 'fastify';
import {
  addFixtureMembership,
  createFixtureEvent,
  createFixtureOrganization,
  createFixtureUser,
  createTestPools,
  type FixtureUser,
} from '@eventhub/db/testing';
import { InMemoryEmailSender, InMemoryPaymentGateway } from '@eventhub/kernel';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Argon2idPasswordHasher } from '../../apps/api/src/adapters/argon2id-password-hasher.ts';
import { buildApp } from '../../apps/api/src/app.ts';
import { DatabaseSessionAuthenticator } from '../../apps/api/src/modules/identity/authenticator.ts';
import { sendTicketsIssuedConsumer } from '../../apps/worker/src/consumers/send-ticket-email.ts';
import { OutboxDispatchPublisher } from '../../apps/worker/src/outbox-dispatch-publisher.ts';
import { relayOnce } from '../../apps/worker/src/outbox-relay.ts';

// A test-only signing key for the in-memory gateway: not a secret of any environment.
const SIGNING_KEY = 'in-memory-gateway-test-signing-key-0082';
const SITE = 'https://{handle}.events.example.test';

interface Registration {
  id: string;
  name: string;
  email: string;
  status: string;
  checkedInAt: string | null;
  tickets: { total: number; checkedIn: number } | null;
}
interface DoorList {
  confirmed: number;
  checkedIn: number;
  data: Registration[];
  ticket?: { id: string; number: number; of: number; checkedInAt: string | null };
}

/** Paid buyers become attendees with one ticket per seat (ADR-0082). */
describe('paid attendees', () => {
  const pools = createTestPools();
  const gateway = new InMemoryPaymentGateway(SIGNING_KEY);
  const inbox = new InMemoryEmailSender();
  const publisher = new OutboxDispatchPublisher(pools.worker, [
    sendTicketsIssuedConsumer(inbox, { publicSiteUrl: SITE }),
  ]);
  let app: FastifyInstance;
  let ip = 0;
  const call = (opts: InjectOptions) =>
    app.inject({ ...opts, remoteAddress: `10.82.${Math.floor(++ip / 250)}.${ip % 250}` });
  const auth = (u: FixtureUser) => ({ authorization: `Bearer ${u.token}` });
  const idem = () => ({ 'idempotency-key': `k-${randomUUID()}` });
  const mails = (to: string) => inbox.sent.filter((m) => m.to === to);
  async function drain(until: () => boolean) {
    for (let i = 0; i < 30 && !until(); i++) {
      await relayOnce(pools.worker, publisher, { batchSize: 100, maxAttempts: 5 });
    }
  }

  beforeAll(async () => {
    app = await buildApp({
      pool: pools.app,
      authenticator: new DatabaseSessionAuthenticator(pools.app),
      passwordHasher: new Argon2idPasswordHasher(),
      identity: { sessionTtlSeconds: 3600, loginMaxFailures: 5, loginLockSeconds: 900 },
      logger: false,
      validateResponses: true,
      rateLimitPerMinute: 10_000,
      ticketing: {
        gateway,
        platformFee: { basisPoints: 250, flatRupiahPerTicket: 1_000 },
        refundPlatformFee: null,
        publicSiteUrl: SITE,
      },
    });
  });
  afterAll(async () => {
    await app.close();
    await pools.end();
  });

  /** A published public event selling tickets, with members by role. */
  async function event(roles: string[] = [], registration: Record<string, unknown> = {}) {
    const owner = await createFixtureUser(pools.migrator);
    const orgId = await createFixtureOrganization(pools.migrator, owner.id);
    const eventId = await createFixtureEvent(pools.migrator, orgId, owner.id);
    const handle = `p-${randomUUID().slice(0, 8)}`;
    await pools.migrator.query(
      'UPDATE eventhub.organization SET public_handle = $2 WHERE id = $1',
      [orgId, handle],
    );
    const { rows } = await pools.migrator.query<{ slug: string }>(
      `UPDATE eventhub.event SET lifecycle = 'published', settings = $2 WHERE id = $1 RETURNING slug`,
      [
        eventId,
        JSON.stringify({
          visibility: 'public',
          legal: { privacyPolicyUrl: 'https://example.com/privacy' },
          registration,
        }),
      ],
    );
    const members: Record<string, FixtureUser> = {};
    for (const role of roles) {
      members[role] = await createFixtureUser(pools.migrator);
      await addFixtureMembership(pools.migrator, orgId, members[role].id, role);
    }
    const slug = rows[0]!.slug;
    const base = `/v1/organizations/${orgId}/events/${eventId}`;
    return {
      owner,
      orgId,
      eventId,
      handle,
      slug,
      members,
      base,
      publicBase: `/v1/public/sites/${handle}/events/${slug}`,
    };
  }
  type E = Awaited<ReturnType<typeof event>>;

  async function selling(e: E) {
    const res = await call({
      method: 'POST',
      url: `/v1/organizations/${e.orgId}/payments/seller-account`,
      headers: { ...auth(e.owner), ...idem() },
    });
    expect(res.statusCode).toBe(200);
  }

  async function addType(e: E, name: string, priceRupiah: number, quantity: number) {
    const res = await call({
      method: 'POST',
      url: `${e.base}/ticket-types`,
      headers: { ...auth(e.owner), ...idem() },
      payload: { name, priceRupiah, quantity },
    });
    expect(res.statusCode, res.body).toBe(201);
    return res.json<{ id: string }>();
  }

  async function order(
    e: E,
    lines: Array<{ ticketTypeId: string; quantity: number }>,
    email = `buyer-${randomUUID().slice(0, 6)}@example.test`,
  ) {
    const res = await call({
      method: 'POST',
      url: `${e.publicBase}/orders`,
      payload: {
        checkoutKey: randomUUID(),
        name: 'Ayu Lestari',
        email,
        privacyConsent: true,
        lines,
      },
    });
    expect(res.statusCode, res.body).toBe(201);
    return { reference: res.json<{ reference: string }>().reference, email };
  }

  /** A webhook body signed as the in-memory gateway signs (test key, `${ts}.${body}`). */
  async function pay(reference: string, amount?: number, eventId = `evt_${randomUUID()}`) {
    const { rows } = await pools.migrator.query<{
      provider_checkout_id: string;
      amount_rupiah: string;
    }>(
      'SELECT provider_checkout_id, amount_rupiah FROM eventhub.ticket_order WHERE reference = $1',
      [reference],
    );
    const body = JSON.stringify({
      id: eventId,
      type: 'paid',
      reference,
      checkout_id: rows[0]!.provider_checkout_id,
      amount: amount ?? Number(rows[0]!.amount_rupiah),
      occurred_at: new Date().toISOString(),
    });
    const ts = String(Math.floor(Date.now() / 1000));
    const sig = createHmac('sha256', SIGNING_KEY).update(`${ts}.${body}`).digest('hex');
    const res = await call({
      method: 'POST',
      url: '/v1/webhooks/payments',
      headers: {
        'content-type': 'application/json',
        'x-in-memory-signature': sig,
        'x-in-memory-timestamp': ts,
      },
      payload: body,
    });
    expect(res.statusCode, res.body).toBe(204);
  }

  async function ticketsOf(reference: string) {
    const { rows } = await pools.migrator.query<{
      id: string;
      number: number;
      registration_id: string;
    }>(
      `SELECT t.id, t.number, t.registration_id FROM eventhub.admission_ticket t
         JOIN eventhub.ticket_order o ON o.id = t.order_id
        WHERE o.reference = $1 ORDER BY t.number`,
      [reference],
    );
    return rows;
  }

  async function registrations(e: E, as = e.owner) {
    const res = await call({ method: 'GET', url: `${e.base}/registrations`, headers: auth(as) });
    expect(res.statusCode, res.body).toBe(200);
    return res.json<{ data: Registration[] }>().data;
  }

  const door = async (e: E, ticket?: string, as = e.owner) => {
    const res = await call({
      method: 'GET',
      url: `${e.base}/check-in${ticket ? `?ticket=${ticket}` : ''}`,
      headers: auth(as),
    });
    expect(res.statusCode, res.body).toBe(200);
    return res.json<DoorList>();
  };

  const ticketAction = (
    e: E,
    ticketId: string,
    action: 'check-in' | 'undo-check-in',
    as = e.owner,
  ) =>
    call({
      method: 'POST',
      url: `${e.base}/tickets/${ticketId}/${action}`,
      headers: { ...auth(as), ...idem() },
    });

  const regAction = (e: E, registrationId: string, action: 'check-in' | 'undo-check-in') =>
    call({
      method: 'POST',
      url: `${e.base}/registrations/${registrationId}/${action}`,
      headers: { ...auth(e.owner), ...idem() },
    });

  it('makes a paid buyer an attendee with one ticket per seat, once', async () => {
    const e = await event();
    await selling(e);
    const vip = await addType(e, 'VIP', 500_000, 5);
    const reg = await addType(e, 'Regular', 150_000, 20);
    const { reference, email } = await order(e, [
      { ticketTypeId: reg.id, quantity: 2 },
      { ticketTypeId: vip.id, quantity: 1 },
    ]);
    // Not paid yet: no attendee, no tickets.
    expect(await ticketsOf(reference)).toEqual([]);
    expect(await registrations(e)).toEqual([]);

    const paymentEvent = `evt_${randomUUID()}`;
    await pay(reference, undefined, paymentEvent);
    // A retried delivery of the same payment, and a second distinct "paid" event: no second set.
    await pay(reference, undefined, paymentEvent);
    await pay(reference);

    const tickets = await ticketsOf(reference);
    expect(tickets.map((t) => t.number)).toEqual([1, 2, 3]);
    expect(new Set(tickets.map((t) => t.registration_id)).size).toBe(1);
    const [buyer, ...rest] = await registrations(e);
    expect(rest).toEqual([]);
    expect(buyer).toMatchObject({
      name: 'Ayu Lestari',
      email,
      status: 'confirmed',
      tickets: { total: 3, checkedIn: 0 },
    });

    const actions = await pools.migrator.query<{ action: string; metadata: unknown }>(
      `SELECT action, metadata FROM eventhub.audit_event
        WHERE organization_id = $1 AND target_type = 'ticket_order' ORDER BY occurred_at, id`,
      [e.orgId],
    );
    // Written in one transaction with the payment: same time, so compare without order.
    expect(actions.rows.map((r) => r.action).sort()).toEqual([
      'ticket_order.created',
      'ticket_order.paid',
      'ticket_order.tickets_issued',
    ]);
    expect(
      actions.rows.find((r) => r.action === 'ticket_order.tickets_issued')!.metadata,
    ).toMatchObject({ tickets: 3, registrationCreated: true });
    expect(JSON.stringify(actions.rows)).not.toMatch(/Ayu|@example\.test/);

    // One email, one link per ticket, each to its own QR page.
    await drain(() => mails(email).length > 0);
    await drain(() => false);
    const sent = mails(email);
    expect(sent).toHaveLength(1);
    expect(sent[0]!.template).toBe('tickets_issued');
    expect(sent[0]!.subject).toBe('Your 3 tickets: Fixture event');
    const site = `https://${e.handle}.events.example.test/${e.slug}`;
    for (const t of tickets) {
      expect(sent[0]!.text).toContain(`${site}/ticket#id=${t.id}`);
    }
    // Numbered in the organizer's ticket-type order: VIP was added first.
    expect(sent[0]!.text).toMatch(/Ticket 1 of 3 \(VIP\)/);
    expect(sent[0]!.text).toMatch(/Ticket 3 of 3 \(Regular\)/);
  });

  it('joins a buyer who already registered, and confirms one who was waiting', async () => {
    const e = await event([], {});
    // Free sign-ups from before the event sold tickets stay valid.
    const before = await call({
      method: 'POST',
      url: `${e.publicBase}/registrations`,
      payload: { privacyConsent: true, name: 'Budi Santoso', email: 'budi@example.test' },
    });
    expect(before.statusCode).toBe(202);
    await pools.migrator.query(
      `INSERT INTO eventhub.registration (organization_id, event_id, email, name, privacy_policy_url, status)
       VALUES ($1, $2, 'sari@example.test', 'Sari', 'https://example.com/privacy', 'waitlisted')`,
      [e.orgId, e.eventId],
    );
    await selling(e);
    const t = await addType(e, 'Regular', 100_000, 10);
    const budi = await order(e, [{ ticketTypeId: t.id, quantity: 2 }], 'budi@example.test');
    const sari = await order(e, [{ ticketTypeId: t.id, quantity: 1 }], 'sari@example.test');
    await pay(budi.reference);
    await pay(sari.reference);

    const list = await registrations(e);
    expect(list).toHaveLength(2);
    expect(list.find((r) => r.email === 'budi@example.test')).toMatchObject({
      name: 'Budi Santoso',
      status: 'confirmed',
      tickets: { total: 2, checkedIn: 0 },
    });
    expect(list.find((r) => r.email === 'sari@example.test')).toMatchObject({
      status: 'confirmed',
      tickets: { total: 1, checkedIn: 0 },
    });
  });

  it('issues no tickets for a payment that needs review; a late payment still gets them', async () => {
    const e = await event();
    await selling(e);
    const t = await addType(e, 'Regular', 100_000, 10);
    const wrong = await order(e, [{ ticketTypeId: t.id, quantity: 1 }]);
    await pay(wrong.reference, 1_000);
    expect(await ticketsOf(wrong.reference)).toEqual([]);

    const late = await order(e, [{ ticketTypeId: t.id, quantity: 2 }]);
    await pools.migrator.query(
      `UPDATE eventhub.ticket_order SET expires_at = now() - interval '1 hour',
              hold_until = now() - interval '1 minute' WHERE reference = $1`,
      [late.reference],
    );
    await pay(late.reference);
    expect(await ticketsOf(late.reference)).toHaveLength(2);
    expect(await registrations(e)).toHaveLength(1);
  });

  it('closes free sign-up once the event has ticket types, even when not on sale', async () => {
    const e = await event();
    const t = await addType(e, 'Regular', 100_000, 10);
    const free = () =>
      call({
        method: 'POST',
        url: `${e.publicBase}/registrations`,
        payload: {
          privacyConsent: true,
          name: 'X',
          email: `x-${randomUUID().slice(0, 6)}@example.test`,
        },
      });
    // No seller account yet: tickets are not on sale, and free sign-up is closed all the same.
    const refused = await free();
    expect(refused.statusCode).toBe(409);
    expect(refused.json().error.details.reason).toBe('tickets_only');

    // Stopping the only ticket type opens free sign-up again.
    const archived = await call({
      method: 'POST',
      url: `${e.base}/ticket-types/${t.id}/archive`,
      headers: { ...auth(e.owner), ...idem() },
    });
    expect([200, 204]).toContain(archived.statusCode);
    expect((await free()).statusCode).toBe(202);
  });

  it('admits one person per ticket at the door, and says when a ticket was used', async () => {
    const e = await event(['registration_manager']);
    await selling(e);
    const t = await addType(e, 'Regular', 100_000, 10);
    const { reference } = await order(e, [{ ticketTypeId: t.id, quantity: 3 }]);
    await pay(reference);
    const free = await call({
      method: 'POST',
      url: `${e.publicBase}/registrations`,
      payload: { privacyConsent: true, name: 'Free', email: 'free@example.test' },
    });
    // Free sign-up is closed now; the door still counts the buyer's 3 tickets.
    expect(free.statusCode).toBe(409);
    const [t1, t2, t3] = await ticketsOf(reference);
    const staff = e.members.registration_manager!;

    const scanned = await door(e, t2!.id, staff);
    expect(scanned).toMatchObject({
      confirmed: 3,
      checkedIn: 0,
      ticket: { id: t2!.id, number: 2, of: 3, checkedInAt: null },
    });
    expect(scanned.data[0]).toMatchObject({
      name: 'Ayu Lestari',
      tickets: { total: 3, checkedIn: 0 },
    });
    expect(scanned.data[0]).not.toHaveProperty('answers');

    const first = await ticketAction(e, t2!.id, 'check-in', staff);
    expect(first.statusCode, first.body).toBe(200);
    expect(first.json()).toMatchObject({
      status: 'confirmed',
      checkedInAt: expect.any(String),
      tickets: { total: 3, checkedIn: 1 },
      ticket: { id: t2!.id, number: 2, of: 3 },
    });
    const again = await ticketAction(e, t2!.id, 'check-in', staff);
    expect(again.statusCode).toBe(409);
    expect(again.json().error.details.reason).toBe('already_checked_in');
    expect((await door(e, t2!.id, staff)).ticket?.checkedInAt).toEqual(expect.any(String));

    // Checking the holder in by name uses their next unused ticket (1, then 3), then refuses.
    const regId = t1!.registration_id;
    const byName = await regAction(e, regId, 'check-in');
    expect(byName.json()).toMatchObject({ ticket: { number: 1 }, tickets: { checkedIn: 2 } });
    expect((await regAction(e, regId, 'check-in')).json()).toMatchObject({ ticket: { number: 3 } });
    expect((await regAction(e, regId, 'check-in')).statusCode).toBe(409);
    expect(await door(e, undefined, staff)).toMatchObject({ confirmed: 3, checkedIn: 3 });

    // Undo goes back one ticket at a time; the holder stays checked in until the last one.
    expect((await ticketAction(e, t3!.id, 'undo-check-in', staff)).statusCode).toBe(200);
    expect((await ticketAction(e, t3!.id, 'undo-check-in', staff)).statusCode).toBe(409);
    await regAction(e, regId, 'undo-check-in');
    const last = await regAction(e, regId, 'undo-check-in');
    expect(last.json()).toMatchObject({ checkedInAt: null, tickets: { total: 3, checkedIn: 0 } });

    const audit = await pools.migrator.query<{ action: string }>(
      `SELECT action FROM eventhub.audit_event
        WHERE organization_id = $1 AND action LIKE 'registration.ticket_%'`,
      [e.orgId],
    );
    // Three check-ins and three undos; refused attempts record nothing.
    expect(audit.rows.length).toBe(6);

    // A cancelled registration's tickets are refused at the door.
    const cancel = await call({
      method: 'POST',
      url: `${e.base}/registrations/${regId}/cancel`,
      headers: { ...auth(e.owner), ...idem() },
    });
    expect(cancel.statusCode, cancel.body).toBe(200);
    const refused = await ticketAction(e, t1!.id, 'check-in', staff);
    expect(refused.statusCode).toBe(409);
    expect(refused.json().error.details.reason).toBe('registration_cancelled');
  });

  it('never shows or admits another organization’s ticket', async () => {
    const a = await event();
    await selling(a);
    const t = await addType(a, 'Regular', 100_000, 10);
    const { reference } = await order(a, [{ ticketTypeId: t.id, quantity: 1 }]);
    await pay(reference);
    const [ticket] = await ticketsOf(reference);

    const b = await event(['registration_manager']);
    expect((await door(b, ticket!.id)).data).toEqual([]);
    expect((await door(b, ticket!.id)).ticket).toBeUndefined();
    expect((await ticketAction(b, ticket!.id, 'check-in')).statusCode).toBe(404);
    // Nor through another event of the same organization.
    const otherEvent = await createFixtureEvent(pools.migrator, a.orgId, a.owner.id);
    const res = await call({
      method: 'POST',
      url: `/v1/organizations/${a.orgId}/events/${otherEvent}/tickets/${ticket!.id}/check-in`,
      headers: { ...auth(a.owner), ...idem() },
    });
    expect(res.statusCode).toBe(404);

    // Row security alone keeps the tickets apart.
    const client = await pools.app.connect();
    try {
      await client.query('BEGIN');
      await client.query("SELECT set_config('app.organization_id', $1, true)", [b.orgId]);
      const seen = await client.query('SELECT id FROM eventhub.admission_ticket WHERE id = $1', [
        ticket!.id,
      ]);
      expect(seen.rows).toEqual([]);
      await client.query('ROLLBACK');
    } finally {
      client.release();
    }

    // Staff without attendee.checkin cannot use the ticket routes.
    const viewer = await event(['viewer']);
    expect(
      (await ticketAction(viewer, ticket!.id, 'check-in', viewer.members.viewer)).statusCode,
    ).toBe(403);
  });
});
