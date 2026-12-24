import { createHmac, randomBytes, randomUUID } from 'node:crypto';
import { expect } from '@playwright/test';
import {
  ageOrder,
  API_URL,
  apiCall,
  axeScan,
  expectAccessible,
  joinAs,
  mailMessage,
  publishedEvent,
  refundOf,
  signIn,
  test,
  uniqueEmail,
  visitor,
  enableMfaViaApi,
  makeStaff,
  verifiedAccount,
} from './support';

/** The payment provider sends a webhook, signed as the in-memory gateway signs (ADR-0081). */
async function providerSends(event: Record<string, unknown>) {
  const key = process.env.E2E_PAYMENT_SIGNING_KEY ?? '';
  const body = JSON.stringify({
    id: `evt_${randomBytes(8).toString('hex')}`,
    occurred_at: new Date().toISOString(),
    ...event,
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

/** The payment provider reports a payment's outcome. */
const providerReports = (
  outcome: 'paid' | 'expired',
  reference: string,
  checkoutId: string,
  amount: number,
  paymentId?: string,
) =>
  providerSends({
    type: outcome,
    reference,
    checkout_id: checkoutId,
    amount,
    payment_id: paymentId,
  });

test('an organizer sells tickets, a buyer pays, gets a ticket per seat, each admits one person at the door, and a refund takes it all back (ADR-0081, ADR-0082, ADR-0083)', async ({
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

  // ADR-0082: the buyer gets one email with a link per ticket, each drawing its own QR code.
  const mail = await mailMessage(email, 'tickets_issued');
  expect(mail.subject).toMatch(/^Your 2 tickets: /);
  const links = [...mail.text.matchAll(/https?:\/\/\S+\/ticket#id=[0-9a-f-]{36}/g)].map(
    (m) => m[0],
  );
  expect(links).toHaveLength(2);
  expect(new Set(links).size).toBe(2);
  const holder = await visitor(browser);
  await holder.page.goto(links[1]!);
  await expect(holder.page.getByRole('heading', { level: 1 })).toBeVisible();
  await expect(holder.page.getByRole('img', { name: /Ticket QR code/ })).toBeVisible();
  await axeScan(holder.page);
  await holder.context.close();

  // The buyer is now on the attendee list, with their tickets.
  await page.goto(`/orgs/${t.orgId}/events/${t.eventId}/registrations`);
  const attendees = page.getByRole('table', { name: 'Attendees' });
  await expect(attendees).toContainText('Ayu Lestari');
  await expect(attendees).toContainText('2 paid tickets');

  // At the door: a scanned ticket admits one person, once.
  await page.goto(`/orgs/${t.orgId}/events/${t.eventId}/check-in`);
  await expect(page.getByText('0 of 2', { exact: true })).toBeVisible();
  const search = page.getByRole('searchbox', { name: 'Find an attendee' });
  await search.fill(links[1]!);
  await page.getByRole('button', { name: 'Find' }).click();
  await expect(page.getByText('Ayu Lestari: ticket 2 of 2 checked in.')).toBeVisible();
  await expect(page.getByText('1 of 2', { exact: true })).toBeVisible();
  await search.fill(links[1]!);
  await page.getByRole('button', { name: 'Find' }).click();
  await expect(page.getByText(/Ayu Lestari’s ticket 2 of 2 was already used at/)).toBeVisible();
  await expect(page.getByText('1 of 2 tickets used')).toBeVisible();
  await expectAccessible(page);
  // The second guest comes by name: staff check in one more ticket.
  await page.getByRole('button', { name: 'Check in one ticket of Ayu Lestari' }).click();
  await expect(page.getByText('All tickets used')).toBeVisible();
  await expect(page.getByText('2 of 2', { exact: true })).toBeVisible();

  // ADR-0083: the organizer refunds the order, confirmed in a dialog.
  await page.goto(`/orgs/${t.orgId}/events/${t.eventId}/tickets`);
  await orders.getByRole('button', { name: 'Refund Ayu Lestari’s order' }).click();
  const dialog = page.getByRole('dialog', { name: 'Refund Ayu Lestari’s order?' });
  await expect(dialog).toContainText('Rp 300.000 goes back to the buyer');
  await expect(dialog).toContainText('All 2 tickets stop working');
  await expectAccessible(page);
  await dialog.getByRole('button', { name: 'Refund Rp 300.000' }).click();
  await expect(page.getByText('Refund sent to the payment provider.')).toBeVisible();
  await expect(orders).toContainText('Refund under way');
  await expect(orders.getByRole('button', { name: /Refund/ })).toHaveCount(0);
  await expectAccessible(page);

  // Its tickets admit nobody from then on.
  await page.goto(`/orgs/${t.orgId}/events/${t.eventId}/check-in`);
  await search.fill(links[0]!);
  await page.getByRole('button', { name: 'Find' }).click();
  await expect(page.getByText('Ayu Lestari’s ticket 1 of 2 was refunded.')).toBeVisible();
  await expect(page.getByText('No tickets left')).toBeVisible();
  await expectAccessible(page);

  // The provider confirms: the seats go back on sale and the buyer is told.
  const refund = await refundOf(reference);
  await providerSends({
    type: 'refund_succeeded',
    reference: refund.reference,
    refund_id: refund.providerRefundId,
    amount: refund.amount,
  });
  await page.goto(`/orgs/${t.orgId}/events/${t.eventId}/tickets`);
  await expect(orders).toContainText('Refunded');
  await expect(types).toContainText('0 of 3');
  expect((await mailMessage(email, 'order_refunded')).text).toContain('Rp 300.000');
  const after = await visitor(browser);
  await after.page.goto(new URL(statusPath, t.url).toString());
  await expect(after.page.getByRole('heading', { name: 'This order was refunded' })).toBeVisible();
  await axeScan(after.page);
  await after.context.close();
});

test('an Owner refunds every order of a cancelled event in one go (ADR-0084)', async ({ page }) => {
  const t = await publishedEvent('refund-all');
  const org = `/v1/organizations/${t.orgId}`;
  const evt = `${org}/events/${t.eventId}`;
  await apiCall('POST', `${org}/payments/seller-account`, {}, t.owner.token);
  const type = await apiCall<{ id: string }>(
    'POST',
    `${evt}/ticket-types`,
    { name: 'Regular', priceRupiah: 150_000, quantity: 20 },
    t.owner.token,
  );
  // More than one step of the run (10 orders).
  const buyers: string[] = [];
  for (let i = 0; i < 11; i++) {
    const email = uniqueEmail(`refund-all-${i}`);
    buyers.push(email);
    const o = await apiCall<{ reference: string; paymentUrl: string }>(
      'POST',
      `/v1/public/sites/${t.handle}/events/${t.slug}/orders`,
      {
        checkoutKey: randomUUID(),
        name: `Buyer ${i + 1}`,
        email,
        privacyConsent: true,
        lines: [{ ticketTypeId: type.id, quantity: 1 }],
      },
      t.owner.token,
    );
    await providerReports('paid', o.reference, o.paymentUrl.split('/').pop() ?? '', 150_000);
  }

  await signIn(page, t.owner.email);
  await page.goto(`/orgs/${t.orgId}/events/${t.eventId}`);
  await page.getByRole('button', { name: 'Cancel event' }).click();
  const cancel = page.getByRole('dialog', { name: 'Cancel this event?' });
  await cancel.getByLabel('Reason').fill('The venue flooded. We are sorry.');
  await cancel.getByRole('button', { name: 'Cancel event' }).click();
  await page.getByRole('link', { name: 'Refund paid orders' }).click();

  const card = page.getByRole('region', { name: 'Refund everyone' });
  await expect(card).toContainText('11 (Rp 1.650.000)');
  await card.getByRole('button', { name: 'Refund all 11 orders' }).click();
  const dialog = page.getByRole('dialog', { name: 'Refund all 11 orders?' });
  await expectAccessible(page);
  await dialog.getByRole('button', { name: 'Refund Rp 1.650.000' }).click();
  await expect(card.getByRole('status')).toContainText('All refunds were sent.');
  await expect(card).toContainText('0 (Rp 0)');
  await expect(card.getByRole('button')).toHaveCount(0);
  await expect(page.getByRole('table', { name: 'Orders' })).toContainText('Refund under way');
  await expectAccessible(page);
});

test('a buyer names a guest, who gets their own ticket and is on the door list (ADR-0085)', async ({
  page,
  browser,
}) => {
  const t = await publishedEvent('guests');
  const org = `/v1/organizations/${t.orgId}`;
  await apiCall('POST', `${org}/payments/seller-account`, {}, t.owner.token);
  const type = await apiCall<{ id: string }>(
    'POST',
    `${org}/events/${t.eventId}/ticket-types`,
    { name: 'Regular', priceRupiah: 150_000, quantity: 5 },
    t.owner.token,
  );
  const email = uniqueEmail('guests-buyer');
  const o = await apiCall<{ reference: string; paymentUrl: string }>(
    'POST',
    `/v1/public/sites/${t.handle}/events/${t.slug}/orders`,
    {
      checkoutKey: randomUUID(),
      name: 'Ayu Lestari',
      email,
      privacyConsent: true,
      lines: [{ ticketTypeId: type.id, quantity: 2 }],
    },
    t.owner.token,
  );
  const checkout = o.paymentUrl.split('/').pop() ?? '';
  await providerReports('paid', o.reference, checkout, 300_000, 'pay_first');

  // Paid a second time by mistake: the buyer is told, and nothing else changes (ADR-0094).
  await providerReports('paid', o.reference, checkout, 300_000, `pay_${o.reference}`);
  const twice = await mailMessage(email, 'second_payment');
  expect(twice.text).toContain('another payment of Rp 300.000');
  expect(twice.text).toContain('Please do not pay again.');
  // The organizer sees it on the order, and what not to do about it (ADR-0095).
  await signIn(page, t.owner.email);
  await page.goto(`/orgs/${t.orgId}/events/${t.eventId}/tickets`);
  const twiceRow = page.getByRole('table', { name: 'Orders' });
  await expect(twiceRow).toContainText('Paid twice');
  await expect(twiceRow).toContainText('Another Rp 300.000 arrived');
  await expect(twiceRow).toContainText('EventHub is looking into it.');
  await expect(twiceRow).toContainText('Do not repay the buyer or refund the order');
  await expectAccessible(page);

  // Staff return it: the buyer is told, and the organizer sees it (ADR-0098).
  const staff = await verifiedAccount('returns-staff');
  await makeStaff(staff.email);
  await enableMfaViaApi(staff.token);
  const open = await apiCall<{ data: Array<{ id: string; reference: string }> }>(
    'GET',
    '/v1/platform/payment-alerts',
    undefined,
    staff.token,
  );
  const alert = open.data.find((a) => a.reference === o.reference)!;
  await apiCall(
    'POST',
    `/v1/platform/payment-alerts/${alert.id}/resolve`,
    { note: 'Sent back', moneyReturned: true },
    staff.token,
  );
  const returned = await mailMessage(email, 'second_payment_returned');
  expect(returned.text).toContain('returned your second payment of Rp 300.000');
  await page.reload();
  await expect(twiceRow).toContainText('EventHub returned it to the buyer.');
  await expect(twiceRow).not.toContainText('Do not repay the buyer');

  // The buyer's email leads to the order page.
  const link = /https?:\/\/\S+\/orders\/ord-[0-9a-f]{32}/.exec(
    (await mailMessage(email, 'tickets_issued')).text,
  )?.[0];
  const buyer = await visitor(browser);
  await buyer.page.goto(link!);
  const second = buyer.page.getByRole('listitem').filter({ hasText: 'Ticket 2: Regular' });
  await expect(second).toContainText('Yours');
  await second.getByText('Give to a guest').click();
  const form = buyer.page.getByRole('form', { name: 'Guest for ticket 2' });
  const guest = uniqueEmail('guest');
  await form.getByLabel('Guest’s name').fill('Budi Santoso');
  await form.getByLabel('Guest’s email').fill(guest);
  await form.getByRole('button', { name: 'Send ticket 2' }).click();
  await expect(form.getByText('Confirm that your guest agreed to this.')).toBeVisible();
  await expect(form.getByLabel('Guest’s name')).toHaveValue('Budi Santoso');
  await axeScan(buyer.page);
  await form.getByRole('checkbox').check();
  await form.getByRole('button', { name: 'Send ticket 2' }).click();
  await expect(second.getByRole('status')).toContainText(`on its way to ${guest}`);
  await expect(second).toContainText('Sent to a guest');
  await axeScan(buyer.page);
  // Opened again, the page never says who the guest is.
  await buyer.page.reload();
  await expect(second).toContainText('Sent to a guest');
  await expect(buyer.page.locator('main')).not.toContainText('Budi');
  await buyer.context.close();

  // The guest's own ticket admits them under their own name.
  const ticket = /https?:\/\/\S+\/ticket#id=[0-9a-f-]{36}/.exec(
    (await mailMessage(guest, 'guest_ticket')).text,
  )?.[0];
  await page.goto(`/orgs/${t.orgId}/events/${t.eventId}/registrations`);
  await expect(page.getByRole('table', { name: 'Attendees' })).toContainText('Budi Santoso');
  await page.goto(`/orgs/${t.orgId}/events/${t.eventId}/check-in`);
  await page.getByRole('searchbox', { name: 'Find an attendee' }).fill(ticket!);
  await page.getByRole('button', { name: 'Find' }).click();
  await expect(page.getByText('Budi Santoso: ticket 2 of 2 checked in.')).toBeVisible();
  await expect(page.getByText('1 of 2', { exact: true })).toBeVisible();
});

test('a buyer’s details leave an order after five years, the amount stays (ADR-0086)', async ({
  page,
}) => {
  const t = await publishedEvent('order-retention');
  const org = `/v1/organizations/${t.orgId}`;
  await apiCall('POST', `${org}/payments/seller-account`, {}, t.owner.token);
  const type = await apiCall<{ id: string }>(
    'POST',
    `${org}/events/${t.eventId}/ticket-types`,
    { name: 'Regular', priceRupiah: 150_000, quantity: 5 },
    t.owner.token,
  );
  const o = await apiCall<{ reference: string; paymentUrl: string }>(
    'POST',
    `/v1/public/sites/${t.handle}/events/${t.slug}/orders`,
    {
      checkoutKey: randomUUID(),
      name: 'Ayu Lestari',
      email: uniqueEmail('old-buyer'),
      privacyConsent: true,
      lines: [{ ticketTypeId: type.id, quantity: 1 }],
    },
    t.owner.token,
  );
  await providerReports('paid', o.reference, o.paymentUrl.split('/').pop() ?? '', 150_000);

  await signIn(page, t.owner.email);
  await page.goto(`/orgs/${t.orgId}/events/${t.eventId}/tickets`);
  const orders = page.getByRole('table', { name: 'Orders' });
  await expect(orders).toContainText('Ayu Lestari');
  await ageOrder(t.eventId, o.reference, 5);
  await page.reload();
  await expect(orders).toContainText('Buyer removed');
  await expect(orders).toContainText('Details are deleted 5 years after payment.');
  await expect(orders).toContainText('Rp 150.000');
  await expect(orders).not.toContainText('Ayu Lestari');
  await expectAccessible(page);

  await page.goto(`/orgs/${t.orgId}/settings`);
  await expect(page.getByText('Ticket orders are separate', { exact: false })).toBeVisible();
});

test('an order the provider can never refund says to repay the buyer directly (ADR-0091)', async ({
  page,
}) => {
  const t = await publishedEvent('repay-directly');
  const org = `/v1/organizations/${t.orgId}`;
  await apiCall('POST', `${org}/payments/seller-account`, {}, t.owner.token);
  // The in-memory gateway refuses to refund exactly this amount.
  const type = await apiCall<{ id: string }>(
    'POST',
    `${org}/events/${t.eventId}/ticket-types`,
    { name: 'Regular', priceRupiah: 13_000, quantity: 5 },
    t.owner.token,
  );
  for (const name of ['Ayu Lestari', 'Budi Santoso']) {
    const o = await apiCall<{ reference: string; paymentUrl: string }>(
      'POST',
      `/v1/public/sites/${t.handle}/events/${t.slug}/orders`,
      {
        checkoutKey: randomUUID(),
        name,
        email: uniqueEmail('repay'),
        privacyConsent: true,
        lines: [{ ticketTypeId: type.id, quantity: 1 }],
      },
      t.owner.token,
    );
    await providerReports('paid', o.reference, o.paymentUrl.split('/').pop() ?? '', 13_000);
  }

  await signIn(page, t.owner.email);
  await page.goto(`/orgs/${t.orgId}/events/${t.eventId}/tickets`);
  const orders = page.getByRole('table', { name: 'Orders' });
  await orders.getByRole('button', { name: 'Refund Ayu Lestari’s order' }).click();
  await page.getByRole('dialog').getByRole('button', { name: 'Refund Rp 13.000' }).click();
  await expect(page.getByText('The payment provider cannot refund that order')).toBeVisible();
  const row = orders.getByRole('row').filter({ hasText: 'Ayu Lestari' });
  await expect(row).toContainText('Repay directly');
  await expect(row).toContainText('its tickets still work');
  await expect(row.getByRole('button', { name: /^Refund/ })).toHaveCount(0);
  await expectAccessible(page);

  // A cancelled event: the run asks for the other one, then neither is left to refund.
  await page.goto(`/orgs/${t.orgId}/events/${t.eventId}`);
  await page.getByRole('button', { name: 'Cancel event' }).click();
  const cancel = page.getByRole('dialog', { name: 'Cancel this event?' });
  await cancel.getByLabel('Reason').fill('The venue flooded. We are sorry.');
  await cancel.getByRole('button', { name: 'Cancel event' }).click();
  await page.getByRole('link', { name: 'Refund paid orders' }).click();
  const card = page.getByRole('region', { name: 'Refund everyone' });
  await expect(card).toContainText('1 (Rp 13.000): the payment provider cannot refund these');
  await card.getByRole('button', { name: 'Refund 1 order' }).click();
  await page.getByRole('dialog').getByRole('button', { name: 'Refund Rp 13.000' }).click();
  await expect(card.getByRole('status')).toContainText('Repay 2 orders directly.');
  await expect(card).toContainText('2 (Rp 26.000)');
  await expect(card.getByRole('button')).toHaveCount(0);
  await expectAccessible(page);

  // ADR-0092: after repaying Ayu, the Owner says so; the note is required.
  await row.getByRole('button', { name: 'Mark as repaid for Ayu Lestari’s order' }).click();
  const repaid = page.getByRole('dialog', { name: 'Did you repay Ayu Lestari?' });
  await expectAccessible(page);
  await repaid.getByRole('button', { name: 'Mark Rp 13.000 as repaid' }).click();
  await expect(repaid).toContainText('Say how and when you repaid the buyer.');
  await repaid.getByLabel('How you repaid them').fill('Bank transfer, 24 December');
  await repaid.getByRole('button', { name: 'Mark Rp 13.000 as repaid' }).click();
  await expect(page.getByText('Marked as repaid. The tickets no longer work')).toBeVisible();
  await expect(row).toContainText('Refunded');
  await expect(row).toContainText('Bank transfer, 24 December');
  await expect(row.getByRole('button')).toHaveCount(0);
  await expect(card).toContainText('1 (Rp 13.000): the payment provider cannot refund these');
  await expectAccessible(page);
});

test('a billing admin finds an order and refunds it, without the attendee list (ADR-0087)', async ({
  page,
}) => {
  const t = await publishedEvent('billing-refund');
  const org = `/v1/organizations/${t.orgId}`;
  await apiCall('POST', `${org}/payments/seller-account`, {}, t.owner.token);
  const type = await apiCall<{ id: string }>(
    'POST',
    `${org}/events/${t.eventId}/ticket-types`,
    { name: 'Regular', priceRupiah: 150_000, quantity: 5 },
    t.owner.token,
  );
  const o = await apiCall<{ reference: string; paymentUrl: string }>(
    'POST',
    `/v1/public/sites/${t.handle}/events/${t.slug}/orders`,
    {
      checkoutKey: randomUUID(),
      name: 'Ayu Lestari',
      email: uniqueEmail('billing-buyer'),
      privacyConsent: true,
      lines: [{ ticketTypeId: type.id, quantity: 1 }],
    },
    t.owner.token,
  );
  await providerReports('paid', o.reference, o.paymentUrl.split('/').pop() ?? '', 150_000);
  const billing = await joinAs(t.owner.token, t.orgId, 'billing-refunder', 'billing_admin');

  await signIn(page, billing.email);
  await page.goto(`/orgs/${t.orgId}/events/${t.eventId}`);
  await expect(page.getByRole('button', { name: 'Cancel event' })).toHaveCount(0);
  await expectAccessible(page);
  await page.getByRole('main').getByRole('link', { name: 'Tickets', exact: true }).click();
  const orders = page.getByRole('table', { name: 'Orders' });
  await expect(orders).toContainText('Ayu Lestari');
  await expect(page.getByRole('button', { name: 'Add ticket type' })).toHaveCount(0);
  await expectAccessible(page);
  await orders.getByRole('button', { name: /^Refund/ }).click();
  await page
    .getByRole('dialog')
    .getByRole('button', { name: /^Refund/ })
    .click();
  await expect(orders).toContainText('Refund under way');

  // Attendees stay out of reach: counts only.
  await page.goto(`/orgs/${t.orgId}/events/${t.eventId}/registrations`);
  await expect(page.getByRole('heading', { level: 1 })).toBeVisible();
  await expect(page.getByRole('main')).not.toContainText('Ayu Lestari');
  await expectAccessible(page);
});
