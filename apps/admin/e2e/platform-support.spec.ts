import { randomBytes } from 'node:crypto';
import { expect } from '@playwright/test';
import {
  axeScan,
  createEventViaApi,
  createOrgViaApi,
  enableMfaViaApi,
  expectAccessible,
  makeStaff,
  mailMessage,
  signIn,
  signInWithCode,
  test,
  verifiedAccount,
} from './support';

/** Makes an account platform staff, as the operator command does (test database only). */
test('an Owner lets EventHub support look at the organization, then turns it off (ADR-0045)', async ({
  page,
  browser,
}) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  const owner = await verifiedAccount('support-owner');
  // Unique per run: the Platform page lists every organization.
  const name = `Support Org ${randomBytes(3).toString('hex')}`;
  const orgId = await createOrgViaApi(owner.token, name);
  await createEventViaApi(owner.token, orgId);
  const staff = await verifiedAccount('support-staff');
  await makeStaff(staff.email);

  // Staff without two-step verification see the Platform page but not its tools.
  const staffContext = await browser.newContext();
  const sp = await staffContext.newPage();
  await sp.setViewportSize({ width: 1440, height: 900 });
  await signIn(sp, staff.email);
  await sp.getByRole('link', { name: 'Platform' }).click();
  await expect(sp.getByText('Platform tools need two-step verification.')).toBeVisible();

  // With it, they see the organization, but cannot open it yet.
  const key = await enableMfaViaApi(staff.token);
  await signInWithCode(sp, staff.email, key);
  await sp.goto('/platform');
  const orgs = sp.getByRole('table', { name: 'Organizations' });
  const row = orgs.getByRole('row').filter({ hasText: name });
  await expect(row).toContainText('Not granted');
  await expect(row.getByRole('link')).toHaveCount(0);
  expect((await sp.goto(`/orgs/${orgId}`))?.status()).toBe(404);
  await sp.goto('/platform');
  await expectAccessible(sp);

  // The Owner turns support access on for 8 hours.
  await signIn(page, owner.email);
  await page.goto(`/orgs/${orgId}/settings`);
  const card = page.getByRole('region', { name: 'Support access' });
  await expect(card).toContainText('cannot change anything or see attendee details');
  await card.getByLabel('For how long').selectOption('8');
  await card.getByRole('button', { name: 'Turn on support access' }).click();
  await expect(card.getByText(/^On/)).toBeVisible();
  await axeScan(page);

  // Staff open it, read-only, with the banner on every page.
  await sp.goto('/platform');
  await row.getByRole('link', { name }).click();
  await expect(
    sp.getByText(`You are viewing ${name} as EventHub support`, { exact: false }),
  ).toBeVisible();
  await expect(sp.getByRole('heading', { level: 1, name })).toBeVisible();
  await expect(sp.getByRole('button', { name: /New event|Create event/ })).toHaveCount(0);
  await axeScan(sp);
  // Support can read the audit log but not take a copy of it (ADR-0047).
  await sp.goto(`/orgs/${orgId}/audit`);
  await expect(sp.getByText('Created the organization')).toBeVisible();
  await expect(sp.getByRole('button', { name: 'Download CSV' })).toHaveCount(0);

  // The Owner sees the visit in the audit log.
  await page.goto(`/orgs/${orgId}/audit`);
  await expect(page.getByRole('main')).toContainText(/support/i);

  // The Owner turns it off; staff are out.
  await page.goto(`/orgs/${orgId}/settings`);
  await card.getByRole('button', { name: 'Turn off support access' }).click();
  await page
    .getByRole('dialog', { name: 'Turn off support access?' })
    .getByRole('button', { name: 'Turn off' })
    .click();
  await expect(card.getByRole('button', { name: 'Turn on support access' })).toBeVisible();
  expect((await sp.goto(`/orgs/${orgId}`))?.status()).toBe(404);
  await staffContext.close();
});

test('people who are not staff have no Platform link and no Platform page', async ({ page }) => {
  const someone = await verifiedAccount('not-staff');
  await signIn(page, someone.email);
  await expect(page.getByRole('link', { name: 'Platform' })).toHaveCount(0);
  expect((await page.goto('/platform'))?.status()).toBe(404);
});

test('staff see when a suppressed address will be forgotten (ADR-0074)', async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  const staff = await verifiedAccount('suppression-staff');
  await makeStaff(staff.email);
  const key = await enableMfaViaApi(staff.token);
  await signInWithCode(page, staff.email, key);

  const tag = randomBytes(4).toString('hex');
  const bounced = `bounced-${tag}@example.test`;
  const complained = `complained-${tag}@example.test`;
  const { default: pg } = await import('pg');
  const client = new pg.Client({ connectionString: process.env.E2E_FIXTURE_DATABASE_URL });
  await client.connect();
  try {
    await client.query(
      `INSERT INTO eventhub.email_suppression (address, reason, first_event_at, last_event_at)
       VALUES ($1, 'bounce', '2026-03-01T00:00:00Z', '2026-03-15T10:00:00Z'),
              ($2, 'complaint', '2026-03-01T00:00:00Z', '2026-03-15T10:00:00Z')`,
      [bounced, complained],
    );
  } finally {
    await client.end();
  }

  const card = page.getByRole('region', { name: 'Email delivery' });
  await page.goto(`/platform?address=${encodeURIComponent(bounced)}`);
  await expect(card.getByRole('status')).toContainText(
    'EventHub forgets this address on 15 March 2027, then tries email to it again.',
  );
  await page.goto(`/platform?address=${encodeURIComponent(complained)}`);
  await expect(card.getByRole('status')).toContainText(
    'EventHub forgets this address on 15 March 2028',
  );
  await expectAccessible(page);
});

test('staff see a payment that needs a person and mark it as handled (ADR-0089)', async ({
  page,
}) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  const staff = await verifiedAccount('alert-staff');
  await makeStaff(staff.email);
  const key = await enableMfaViaApi(staff.token);
  const reference = `ord-${randomBytes(16).toString('hex')}`;
  const unsplit = `ord-${randomBytes(16).toString('hex')}`;
  const twice = `ord-${randomBytes(16).toString('hex')}`;
  const { default: pg } = await import('pg');
  const client = new pg.Client({ connectionString: process.env.E2E_FIXTURE_DATABASE_URL });
  await client.connect();
  try {
    await client.query(
      `SELECT eventhub.raise_payment_alert('payment_without_order', 'in_memory', $1, 75000, 'e2e')`,
      [reference],
    );
    // An order paid twice (ADR-0093): both payments share its reference, so the ID is shown.
    await client.query(
      `INSERT INTO eventhub.payment_alert (kind, organization_id, order_id, provider, reference,
                                           provider_payment_id, expected_amount_rupiah,
                                           reported_amount_rupiah)
       SELECT 'second_payment', id, gen_random_uuid(), 'in_memory', $1, $2, 50000, 50000
         FROM eventhub.organization LIMIT 1`,
      [twice, `pay_${twice}`],
    );
    // EventHub's fee stayed with the organizer (ADR-0097).
    await client.query(
      `SELECT eventhub.raise_fee_split_alert('in_memory', $1, $1, $2, 7000, 'e2e')`,
      [unsplit, `pay_${unsplit}`],
    );
  } finally {
    await client.end();
  }

  const mail = await mailMessage(staff.email, 'payment_alert');
  expect(mail.subject).toMatch(
    /^Payment alert: (Payment for an order that is not here|EventHub fee not received)$/,
  );

  await signInWithCode(page, staff.email, key);
  await page.goto('/platform');
  const open = page.getByRole('table', { name: 'Open payment alerts' });
  const row = open.getByRole('row').filter({ hasText: reference });
  await expect(row).toContainText('Rp 75.000');
  await expect(row).toContainText('return the money there');
  const second = open.getByRole('row').filter({ hasText: twice });
  await expect(second).toContainText('Order paid twice');
  await expect(second).toContainText(`Payment ID: pay_${twice}`);
  await expect(second).toContainText('Return the second payment at the provider');
  const split = open.getByRole('row').filter({ hasText: unsplit });
  await expect(split).toContainText('EventHub fee not received');
  await expect(split).toContainText(`Payment ID: pay_${unsplit}`);
  await expect(split).toContainText('settle the fee with the organizer');
  await expect(row).toContainText(/\d{2}:\d{2} UTC(?! UTC)/);
  await expectAccessible(page);

  await row.getByRole('button', { name: 'Mark as handled' }).click();
  const dialog = page.getByRole('dialog', { name: 'Mark this alert as handled?' });
  await dialog.getByRole('button', { name: 'Mark as handled' }).click();
  await expect(dialog.getByText('Say what was done.')).toBeVisible();
  await dialog.getByLabel('What was done').fill('Returned at the provider');
  await dialog.getByRole('button', { name: 'Mark as handled' }).click();
  await expect(page.getByText(reference)).toHaveCount(0);

  // A second payment also asks whether the money went back (ADR-0098).
  await second.getByRole('button', { name: 'Mark as handled' }).click();
  await expect(
    dialog.getByRole('group', { name: 'Was the second payment returned?' }),
  ).toBeVisible();
  await dialog.getByLabel('What was done').fill('Sent back at the provider');
  await dialog.getByRole('button', { name: 'Mark as handled' }).click();
  await expect(dialog.getByText('Say whether the payment was returned.')).toBeVisible();
  await expect(dialog.getByLabel('What was done')).toHaveValue('Sent back at the provider');
  await expectAccessible(page);
  await dialog.getByRole('radio', { name: /^Yes\./ }).check();
  await dialog.getByRole('button', { name: 'Mark as handled' }).click();
  await expect(page.getByText(twice, { exact: true })).toHaveCount(0);

  await page.getByRole('link', { name: 'Show handled alerts' }).click();
  const handled = page.getByRole('table', { name: 'Handled payment alerts' });
  await expect(handled.getByRole('row').filter({ hasText: reference })).toContainText(
    `Returned at the provider (${staff.email})`,
  );
  await expect(handled.getByRole('row').filter({ hasText: twice })).toContainText(
    `Returned.Sent back at the provider (${staff.email})`,
  );
  await expectAccessible(page);
});
