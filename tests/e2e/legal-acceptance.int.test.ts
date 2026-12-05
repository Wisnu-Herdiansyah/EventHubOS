import { randomUUID } from 'node:crypto';
import type { FastifyInstance, InjectOptions } from 'fastify';
import {
  addFixtureMembership,
  createFixtureOrganization,
  createFixtureUser,
  createTestPools,
  type FixtureUser,
} from '@eventhub/db/testing';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { Argon2idPasswordHasher } from '../../apps/api/src/adapters/argon2id-password-hasher.ts';
import { buildApp } from '../../apps/api/src/app.ts';
import { DatabaseSessionAuthenticator } from '../../apps/api/src/modules/identity/authenticator.ts';
import {
  LegalPublishError,
  publishLegalDocument,
} from '../../apps/api/src/modules/legal/publish.ts';

/** Terms of Service and Privacy Policy acceptance (ADR-0075), on the real schema. */
describe('legal acceptance', () => {
  const pools = createTestPools();
  let app: FastifyInstance;
  let remote: FastifyInstance;
  let ip = 0;
  const on = (a: () => FastifyInstance) => (opts: InjectOptions) =>
    a().inject({ ...opts, remoteAddress: `10.79.${Math.floor(++ip / 250)}.${ip % 250}` });
  const call = on(() => app);
  const auth = (u: FixtureUser) => ({ authorization: `Bearer ${u.token}` });
  const idem = () => ({ 'idempotency-key': `k-${randomUUID()}` });
  const createOrg = (
    u: FixtureUser,
    acceptLegal?: { termsVersion: string; privacyVersion: string },
    via = call,
  ) =>
    via({
      method: 'POST',
      url: '/v1/organizations',
      headers: { ...auth(u), ...idem() },
      payload: {
        displayName: 'Legal Test Org',
        locale: 'en',
        timezone: 'Asia/Jakarta',
        ...(acceptLegal ? { acceptLegal } : {}),
      },
    });
  const me = (u: FixtureUser) => call({ method: 'GET', url: '/v1/me', headers: auth(u) });
  const accept = (u: FixtureUser, termsVersion: string, privacyVersion: string) =>
    call({
      method: 'POST',
      url: '/v1/me/legal-acceptance',
      headers: { ...auth(u), ...idem() },
      payload: { termsVersion, privacyVersion },
    });
  const publish = (kind: string, version: string) =>
    publishLegalDocument(pools.migrator, {
      kind,
      version,
      url: `https://eventhub.example/${kind}/${version}`,
      operator: 'Test Operator',
    });
  /** Publishes a fresh pair and returns its versions. */
  async function publishPair(label = randomUUID().slice(0, 8)) {
    const v = { terms: `t-${label}`, privacy: `p-${label}` };
    await publish('terms', v.terms);
    await publish('privacy', v.privacy);
    return { termsVersion: v.terms, privacyVersion: v.privacy };
  }
  const acceptances = async (userId: string) =>
    (
      await pools.migrator.query<{
        kind: string;
        version: string;
        organization_id: string | null;
        context: string;
      }>(
        `SELECT d.kind, d.version, a.organization_id, a.context
           FROM eventhub.legal_acceptance a JOIN eventhub.legal_document d ON d.id = a.document_id
          WHERE a.user_id = $1 ORDER BY a.accepted_at, d.kind`,
        [userId],
      )
    ).rows;

  beforeAll(async () => {
    const deps = {
      pool: pools.app,
      authenticator: new DatabaseSessionAuthenticator(pools.app),
      passwordHasher: new Argon2idPasswordHasher(),
      identity: { sessionTtlSeconds: 3600, loginMaxFailures: 5, loginLockSeconds: 900 },
      logger: false as const,
      validateResponses: true,
    };
    app = await buildApp(deps);
    remote = await buildApp({ ...deps, requireLegalDocuments: true });
  });
  // Documents are platform-wide and append-only. Later test files share this database, so each
  // test removes what it published: as the tables' owner, with the append-only guard off briefly.
  afterEach(async () => {
    const c = await pools.migrator.connect();
    try {
      await c.query('BEGIN');
      await c.query(
        'ALTER TABLE eventhub.legal_acceptance DISABLE TRIGGER legal_acceptance_append_only',
      );
      await c.query(
        'ALTER TABLE eventhub.legal_document DISABLE TRIGGER legal_document_append_only',
      );
      await c.query('DELETE FROM eventhub.legal_acceptance');
      await c.query('DELETE FROM eventhub.legal_document');
      await c.query(
        'ALTER TABLE eventhub.legal_document ENABLE TRIGGER legal_document_append_only',
      );
      await c.query(
        'ALTER TABLE eventhub.legal_acceptance ENABLE TRIGGER legal_acceptance_append_only',
      );
      await c.query('COMMIT');
    } finally {
      c.release();
    }
  });
  afterAll(async () => {
    await app.close();
    await remote.close();
    await pools.end();
  });

  it('before anything is published, local runs create organizations without acceptance', async () => {
    const u = await createFixtureUser(pools.migrator);
    expect((await createOrg(u)).statusCode).toBe(201);
    expect(await acceptances(u.id)).toEqual([]);
    expect(
      (await call({ method: 'GET', url: '/v1/legal/documents', headers: auth(u) })).json(),
    ).toEqual({ data: [] });
    expect((await me(u)).json().legalPending).toEqual([]);
  });

  it('staging and production refuse new organizations until both documents are published', async () => {
    const u = await createFixtureUser(pools.migrator);
    const via = on(() => remote);
    const refused = await createOrg(u, undefined, via);
    expect(refused.statusCode).toBe(409);
    expect(refused.json().error.details.reason).toBe('legal_documents_unpublished');
    // One document alone is not enough.
    await publish('terms', 't-only');
    expect((await createOrg(u, undefined, via)).statusCode).toBe(409);
    // Nothing is offered for acceptance until both are published.
    expect(
      (await call({ method: 'GET', url: '/v1/legal/documents', headers: auth(u) })).json(),
    ).toEqual({ data: [] });
    await publish('privacy', 'p-now');
    const ok = await createOrg(u, { termsVersion: 't-only', privacyVersion: 'p-now' }, via);
    expect(ok.statusCode, ok.body).toBe(201);
  });

  it('creating an organization needs the current versions, and records them', async () => {
    const v = await publishPair();
    const u = await createFixtureUser(pools.migrator);
    const docs = await call({ method: 'GET', url: '/v1/legal/documents', headers: auth(u) });
    expect(docs.json().data).toEqual([
      {
        kind: 'terms',
        version: v.termsVersion,
        url: `https://eventhub.example/terms/${v.termsVersion}`,
      },
      {
        kind: 'privacy',
        version: v.privacyVersion,
        url: `https://eventhub.example/privacy/${v.privacyVersion}`,
      },
    ]);

    const missing = await createOrg(u);
    expect(missing.statusCode).toBe(400);
    expect(missing.json().error.details.fields).toEqual([
      {
        path: 'body.acceptLegal',
        message: 'Accept the Terms of Service and Privacy Policy to continue.',
      },
    ]);
    const stale = await createOrg(u, { ...v, termsVersion: 'an-older-one' });
    expect(stale.statusCode).toBe(409);
    expect(stale.json().error.details.reason).toBe('legal_versions_changed');
    // Nothing was created by the refused attempts.
    const orgs = await pools.migrator.query(
      'SELECT 1 FROM eventhub.organization WHERE created_by = $1',
      [u.id],
    );
    expect(orgs.rowCount).toBe(0);

    const ok = await createOrg(u, v);
    expect(ok.statusCode, ok.body).toBe(201);
    const orgId = ok.json().id as string;
    expect(await acceptances(u.id)).toEqual([
      {
        kind: 'privacy',
        version: v.privacyVersion,
        organization_id: orgId,
        context: 'organization_created',
      },
      {
        kind: 'terms',
        version: v.termsVersion,
        organization_id: orgId,
        context: 'organization_created',
      },
    ]);
    const audit = await pools.migrator.query<{ metadata: Record<string, unknown> }>(
      `SELECT metadata FROM eventhub.audit_event WHERE organization_id = $1 AND action = 'organization.created'`,
      [orgId],
    );
    expect(audit.rows[0]!.metadata).toEqual({
      ownerMembership: true,
      legal: { terms: v.termsVersion, privacy: v.privacyVersion },
    });
    expect((await me(u)).json().legalPending).toEqual([]);
  });

  it('a new version asks Owners again, not other members; accepting clears it', async () => {
    const first = await publishPair();
    const owner = await createFixtureUser(pools.migrator);
    expect((await createOrg(owner, first)).statusCode).toBe(201);
    const orgId = (
      await pools.migrator.query<{ id: string }>(
        'SELECT id FROM eventhub.organization WHERE created_by = $1',
        [owner.id],
      )
    ).rows[0]!.id;
    const editor = await createFixtureUser(pools.migrator);
    await addFixtureMembership(pools.migrator, orgId, editor.id, 'admin');

    await publish('terms', `${first.termsVersion}-2`);
    const pending = (await me(owner)).json().legalPending;
    expect(pending).toEqual([
      {
        kind: 'terms',
        version: `${first.termsVersion}-2`,
        url: `https://eventhub.example/terms/${first.termsVersion}-2`,
      },
    ]);
    // An Admin is not asked: Owners hold the relationship with EventHub.
    expect((await me(editor)).json().legalPending).toEqual([]);

    // Accepting what was current before is refused; the current versions clear it.
    expect((await accept(owner, first.termsVersion, first.privacyVersion)).statusCode).toBe(409);
    const ok = await accept(owner, `${first.termsVersion}-2`, first.privacyVersion);
    expect(ok.statusCode, ok.body).toBe(200);
    expect(ok.json()).toEqual({ legalPending: [] });
    expect((await me(owner)).json().legalPending).toEqual([]);
    // Only the new terms were added; the privacy policy accepted at creation is not repeated.
    expect((await acceptances(owner.id)).filter((a) => a.context === 'new_version')).toEqual([
      {
        kind: 'terms',
        version: `${first.termsVersion}-2`,
        organization_id: null,
        context: 'new_version',
      },
    ]);
    const audit = await pools.migrator.query<{ organization_id: string | null; metadata: unknown }>(
      `SELECT organization_id, metadata FROM eventhub.audit_event
        WHERE action = 'identity.legal_accepted' AND target_id = $1`,
      [owner.id],
    );
    expect(audit.rows).toEqual([
      {
        organization_id: null,
        metadata: { terms: `${first.termsVersion}-2`, privacy: first.privacyVersion },
      },
    ]);
  });

  it('the API itself refuses organization routes until a pending version is accepted', async () => {
    const first = await publishPair();
    const owner = await createFixtureUser(pools.migrator);
    expect((await createOrg(owner, first)).statusCode).toBe(201);
    const orgId = (
      await pools.migrator.query<{ id: string }>(
        'SELECT id FROM eventhub.organization WHERE created_by = $1',
        [owner.id],
      )
    ).rows[0]!.id;
    const editor = await createFixtureUser(pools.migrator);
    await addFixtureMembership(pools.migrator, orgId, editor.id, 'admin');
    // The same Owner is an Admin elsewhere: the refusal is about the person, not one organization.
    const otherOwner = await createFixtureUser(pools.migrator);
    const otherOrg = await createFixtureOrganization(pools.migrator, otherOwner.id);
    await addFixtureMembership(pools.migrator, otherOrg, owner.id, 'admin');
    const get = (u: FixtureUser, url: string) => call({ method: 'GET', url, headers: auth(u) });
    const orgRoutes = [
      `/v1/organizations/${orgId}`,
      `/v1/organizations/${orgId}/events`,
      `/v1/organizations/${orgId}/members`,
      `/v1/organizations/${otherOrg}`,
    ];
    for (const url of orgRoutes) expect((await get(owner, url)).statusCode, url).toBe(200);

    await publish('terms', `${first.termsVersion}-2`);
    for (const url of orgRoutes) {
      const res = await get(owner, url);
      expect(res.statusCode, url).toBe(403);
      expect(res.json().error.details.reason).toBe('legal_acceptance_required');
    }
    const write = await call({
      method: 'PATCH',
      url: `/v1/organizations/${orgId}`,
      headers: { ...auth(owner), ...idem() },
      payload: { expectedVersion: 1, displayName: 'Renamed while pending' },
    });
    expect(write.statusCode).toBe(403);
    expect(write.json().error.details.reason).toBe('legal_acceptance_required');
    // What is needed to accept stays open.
    expect((await me(owner)).statusCode).toBe(200);
    expect((await get(owner, '/v1/legal/documents')).statusCode).toBe(200);
    expect((await get(owner, '/v1/me/organizations')).statusCode).toBe(200);
    // Members who are not asked (not Owners) carry on.
    expect((await get(editor, `/v1/organizations/${orgId}`)).statusCode).toBe(200);
    // Every Owner who has not accepted the current versions is refused, whoever they are.
    expect((await get(otherOwner, `/v1/organizations/${otherOrg}`)).statusCode).toBe(403);

    expect((await accept(owner, `${first.termsVersion}-2`, first.privacyVersion)).statusCode).toBe(
      200,
    );
    for (const url of orgRoutes) expect((await get(owner, url)).statusCode, url).toBe(200);
  });

  it('an Owner of an organization created before publishing is asked too', async () => {
    const owner = await createFixtureUser(pools.migrator);
    await createFixtureOrganization(pools.migrator, owner.id);
    const v = await publishPair();
    expect((await me(owner)).json().legalPending.map((d: { kind: string }) => d.kind)).toEqual([
      'terms',
      'privacy',
    ]);
    expect((await accept(owner, v.termsVersion, v.privacyVersion)).statusCode).toBe(200);
    expect((await me(owner)).json().legalPending).toEqual([]);
  });

  it('validates what is accepted', async () => {
    await publishPair();
    const u = await createFixtureUser(pools.migrator);
    for (const payload of [
      {},
      { termsVersion: 'a' },
      { termsVersion: 'a b', privacyVersion: 'c' },
      { termsVersion: 'a', privacyVersion: 'c', extra: true },
    ]) {
      const res = await call({
        method: 'POST',
        url: '/v1/me/legal-acceptance',
        headers: { ...auth(u), ...idem() },
        payload,
      });
      expect(res.statusCode, JSON.stringify(payload)).toBe(400);
    }
    expect((await call({ method: 'GET', url: '/v1/legal/documents' })).statusCode).toBe(401);
  });

  it('only an operator publishes, with checks; the runtime roles cannot touch the tables', async () => {
    const bad: [string, string, string, string, string][] = [
      ['contracts', 'v1', 'https://e.example/x', 'Op', 'terms or privacy'],
      ['terms', 'has space', 'https://e.example/x', 'Op', 'version'],
      ['terms', 'v1', 'http://e.example/x', 'Op', 'https'],
      ['terms', 'v1', 'not a url', 'Op', 'https'],
      ['terms', 'v1', 'https://e.example/x', 'x', '--by'],
    ];
    for (const [kind, version, url, operator, message] of bad) {
      await expect(
        publishLegalDocument(pools.migrator, { kind, version, url, operator }),
      ).rejects.toThrow(LegalPublishError);
      await expect(
        publishLegalDocument(pools.migrator, { kind, version, url, operator }),
      ).rejects.toThrow(message);
    }
    await publish('terms', 'once');
    await expect(publish('terms', 'once')).rejects.toThrow('already published');
    const audit = await pools.migrator.query<{ metadata: unknown }>(
      `SELECT metadata FROM eventhub.audit_event WHERE action = 'platform.legal_document_published'
        ORDER BY occurred_at DESC LIMIT 1`,
    );
    expect(audit.rows[0]!.metadata).toEqual({
      kind: 'terms',
      version: 'once',
      operator: 'Test Operator',
    });

    for (const pool of [pools.app, pools.worker]) {
      await expect(pool.query('SELECT * FROM eventhub.legal_document')).rejects.toThrow(
        /permission denied/,
      );
      await expect(
        pool.query(`INSERT INTO eventhub.legal_document (kind, version, url, published_by)
                    VALUES ('terms', 'x', 'https://e.example', 'me')`),
      ).rejects.toThrow(/permission denied/);
      await expect(pool.query('SELECT * FROM eventhub.legal_acceptance')).rejects.toThrow(
        /permission denied/,
      );
    }
    // Append-only, even for the owner of the tables.
    await expect(
      pools.migrator.query(`UPDATE eventhub.legal_document SET url = 'https://other.example'`),
    ).rejects.toThrow();
    await expect(pools.migrator.query('DELETE FROM eventhub.legal_document')).rejects.toThrow();
    // The worker role cannot record acceptances either.
    await expect(
      pools.worker.query(`SELECT eventhub.legal_record_acceptance($1, 'once', 'x', NULL)`, [
        randomUUID(),
      ]),
    ).rejects.toThrow(/permission denied/);
  });
});
