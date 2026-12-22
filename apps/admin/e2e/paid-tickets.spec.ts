import { createHmac, randomBytes } from 'node:crypto';
import { expect } from '@playwright/test';
import {
  API_URL,
  axeScan,
  expectAccessible,
  publishedEvent,
  signIn,
  test,
  uniqueEmail,
  visitor,
} from './support';

/** The payment provider reports an outcome: signed as the in-memory gateway signs (ADR-0081). */
async function providerReports(
  outcome: 'paid' | 'expired',
  reference: string,
  checkoutId: string,
  amount: number,
) {
  const key = process.env.E2E_PAYMENT_SIGNING_KEY ?? '';
  const body = JSON.stringify({
    id: `evt_${randomBytes(8).toString('hex')}`,
    type: outcome,
    reference,
    checkout_id: checkoutId,
    amount,
    occurred_at: new Date().toISOString(),
  });
  const ts = String(Math.floor(Date.now() / 1000));
  const res = await fetch(`${API_URL}/v1/webhooks/payments`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'x-in-memory-signature': createHmac('sha256', key).update(`${ts}.${body}`).digest('hex'),
      'x-in-memory-timestamp': ts,
    },
    body,
  });
  expect(res.status).toBe(204);
}

test('an organizer sells tickets, a buyer orders and pays, and the order shows as paid (ADR-0081)', async ({
  page,
  browser,
}) => {
  const t = await publishedEvent('tickets');
  await signIn(page, t.owner.email);
  await page.goto(`/orgs/${t.orgId}/events/${t.eventId}`);
  await page.getByRole('link', { name: 'Tickets', exact: true }).click();
  await expect(page.getByRole('heading', { name: 'Tickets', level: 1 })).toBeVisible();

  // Turn sales on, then add two ticket types; prices are typed the way organizers write them.
  await page.getByRole('button', { name: 'Turn on ticket sales' }).click();
  await expect(page.getByText('Ticket sales are on.')).toBeVisible();
  const add = page.getByRole('form', { name: 'Add a ticket type' });
  await add.getByLabel('Name').fill('Regular');
  await add.getByLabel('Price (Rp)').fill('150.000');
  await add.getByLabel('How many').fill('3');
  await add.getByRole('button', { name: 'Add ticket type' }).click();
  const types = page.getByRole('table', { name: 'Ticket types' });
  await expect(types).toContainText('Rp 150.000');
  // The form says so and is fresh again, ready for the next type.
  await expect(add.getByText('Ticket type added.')).toBeVisible();
  await expect(add.getByLabel('Name')).toHaveValue('');
  await add.getByLabel('Name').fill('VIP');
  await add.getByLabel('Price (Rp)').fill('Rp 500.000');
  await add.getByLabel('How many').fill('1');
  await add.getByRole('button', { name: 'Add ticket type' }).click();
  await expect(types).toContainText('Rp 500.000');
  await expect(add.getByLabel('Name')).toHaveValue('');
  // A price that is not whole rupiah is explained next to the field.
  await add.getByLabel('Name').fill('Odd');
  await add.getByLabel('Price (Rp)').fill('12,5');
  await add.getByLabel('How many').fill('1');
  await add.getByRole('button', { name: 'Add ticket type' }).click();
  await expect(add.getByText('Enter a whole amount in rupiah')).toBeVisible();
  await expect(types).not.toContainText('Odd');
  await expectAccessible(page);

  // A buyer on the public page: two Regular tickets.
  const buyer = await visitor(browser);
  await buyer.page.goto(t.url);
  const tickets = buyer.page.getByRole('group', { name: 'Tickets' });
  await expect(tickets).toContainText('Rp 150.000');
  await tickets.getByLabel(/Regular/).selectOption('2');
  const email = uniqueEmail('buyer');
  await buyer.page.getByRole('textbox', { name: 'Name', exact: true }).fill('Ayu Lestari');
  await buyer.page.getByRole('textbox', { name: 'Email', exact: true }).fill(email);
  await buyer.page.getByRole('checkbox').check();
  await axeScan(buyer.page);
  await buyer.page.getByRole('button', { name: 'Continue to payment' }).click();

  const held = buyer.page.getByRole('status').filter({ hasText: 'Your tickets are held' });
  await expect(held).toContainText('Rp 300.000');
  const pay = buyer.page.getByRole('link', { name: 'Pay now' });
  const paymentUrl = (await pay.getAttribute('href')) ?? '';
  expect(paymentUrl).toMatch(/^https:\/\/payments\.example\.test\/checkout\/chk_/);
  const statusPath =
    (await buyer.page.getByRole('link', { name: 'Check your order' }).getAttribute('href')) ?? '';
  const reference = /^\/orders\/(ord-[0-9a-f]{32})$/.exec(statusPath)?.[1] ?? '';
  expect(reference).not.toBe('');
  await axeScan(buyer.page);

  // Before paying: the order waits, and its page offers the payment link again.
  await buyer.page.goto(new URL(statusPath, buyer.page.url()).toString());
  await expect(buyer.page.getByRole('heading', { name: 'Waiting for your payment' })).toBeVisible();
  await expect(buyer.page.getByRole('link', { name: 'Pay now' })).toHaveAttribute(
    'href',
    paymentUrl,
  );

  // The provider takes the payment and says so; the buyer comes back to their order.
  await providerReports('paid', reference, paymentUrl.split('/').pop() ?? '', 300_000);
  await buyer.page.reload();
  await expect(buyer.page.getByRole('heading', { name: 'Payment received' })).toBeVisible();
  await expect(buyer.page.locator('main')).not.toContainText('Ayu');
  await axeScan(buyer.page);
  await buyer.context.close();

  // The organizer sees the paid order and the seats taken.
  await page.reload();
  const orders = page.getByRole('table', { name: 'Orders' });
  await expect(orders).toContainText('Ayu Lestari');
  await expect(orders).toContainText('2 × Regular');
  await expect(orders).toContainText('Paid');
  await expect(types).toContainText('2 of 3');
  await expectAccessible(page);
});
