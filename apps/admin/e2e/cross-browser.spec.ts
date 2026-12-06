import { randomBytes } from 'node:crypto';
import { expect } from '@playwright/test';
import {
  apiCall,
  axeScan,
  expectAccessible,
  mailMessage,
  publishedEvent,
  signIn,
  test,
  uniqueEmail,
} from './support';

/**
 * The journeys every supported browser must complete (ADR-0079). These run in Chromium, Firefox,
 * WebKit (Safari's engine), and phone-sized Chrome and Safari; the rest of the suite runs in
 * Chromium only.
 */

test('a visitor opens the event page, saves a seat and shows the ticket', async ({ browser }) => {
  const t = await publishedEvent('xb-visitor');
  // The project's own browser and device; only the visitor's address is set, as a proxy would.
  const context = await browser.newContext({
    extraHTTPHeaders: { 'x-forwarded-for': `198.18.${randomBytes(1)[0]}.${randomBytes(1)[0]}` },
  });
  const page = await context.newPage();
  await page.goto(t.url);
  await expect(page.getByRole('heading', { level: 1 })).toBeVisible();
  const form = page.getByRole('region', { name: 'Save your seat' });
  const attendee = uniqueEmail('xb-attendee');
  await form.getByLabel('Name', { exact: true }).fill('Ade Wisnu');
  await form.getByLabel('Email', { exact: true }).fill(attendee);
  await form.getByRole('checkbox').check();
  await form.getByRole('button', { name: 'Save my seat' }).click();
  await expect(form.getByRole('status')).toContainText('Check your email for your confirmation.');
  await axeScan(page);

  // The ticket page draws its QR code in the browser.
  const ticket = /https?:\/\/\S+\/ticket#id=[0-9a-f-]{36}/.exec(
    (await mailMessage(attendee, 'registration_confirmed')).text,
  )![0];
  await page.goto(ticket);
  await expect(
    page.getByRole('img', { name: /^Ticket QR code [0-9A-F]{4}-[0-9A-F]{4}$/ }),
  ).toBeVisible();
  await context.close();
});

test('an organizer signs in, opens the event and its registrations, and drafts an announcement', async ({
  page,
}) => {
  const t = await publishedEvent('xb-organizer');
  await apiCall('POST', `/v1/public/sites/${t.handle}/events/${t.slug}/registrations`, {
    name: 'Ade Wisnu',
    email: uniqueEmail('xb-registered'),
    privacyConsent: true,
    website: '',
  });
  await signIn(page, t.owner.email);
  await page.goto(`/orgs/${t.orgId}/events/${t.eventId}`);
  await expect(page.getByRole('region', { name: 'Registrations' })).toBeVisible();
  await page.getByRole('link', { name: 'Registrations' }).first().click();
  await expect(page.getByRole('heading', { level: 1, name: 'Registrations' })).toBeVisible();
  await expectAccessible(page);

  // The rich-text editor takes typing and its shorthand in every browser.
  await page.goto(`/orgs/${t.orgId}/events/${t.eventId}/announcements`);
  await expect(page.getByRole('heading', { level: 1, name: 'Announcements' })).toBeVisible();
  await page.getByLabel('Subject').fill('Doors open at 9');
  const block = page.getByLabel('Block 1 text');
  await block.fill('Bring **your badge** and a smile.');
  await expect(block).toHaveValue('Bring **your badge** and a smile.');
  await expect(page.getByRole('button', { name: 'Send…' })).toBeEnabled();
  await expectAccessible(page);
});
