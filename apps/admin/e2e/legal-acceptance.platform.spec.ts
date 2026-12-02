import { randomUUID } from 'node:crypto';
import { expect } from '@playwright/test';
import { expectAccessible, publishLegalDocument, signIn, test, verifiedAccount } from './support';

// ADR-0075. Runs in the 'platform-wide' project, after every other test: publishing documents
// changes what every organizer is asked, so it must not run beside them.
test('an organizer accepts the terms to create an organization, and again when they change', async ({
  page,
}) => {
  const run = randomUUID().slice(0, 8);
  await publishLegalDocument('terms', `t1-${run}`);
  await publishLegalDocument('privacy', `p1-${run}`);

  const owner = await verifiedAccount('legal-owner');
  await signIn(page, owner.email);
  await page.getByLabel('Organization name').fill('Elegant Terms Co');

  const tick = page.getByRole('checkbox', { name: /I accept the Terms of Service/ });
  await expect(tick).not.toBeChecked();
  const terms = page.getByRole('link', { name: `Terms of Service (version t1-${run})` });
  await expect(terms).toHaveAttribute('href', `https://legal.example.test/terms/t1-${run}`);
  await expect(terms).toHaveAttribute('target', '_blank');
  await expect(
    page.getByRole('link', { name: `Privacy Policy (version p1-${run})` }),
  ).toBeVisible();
  await expectAccessible(page);

  // Not ticked: nothing is created, and the box says why.
  await page.getByRole('button', { name: 'Create organization' }).click();
  await expect(
    page.getByText('Accept the Terms of Service and Privacy Policy to continue.'),
  ).toBeVisible();
  await expect(tick).toHaveAttribute('aria-invalid', 'true');
  await expect(page.getByLabel('Organization name')).toHaveValue('Elegant Terms Co');

  await tick.check();
  await page.getByRole('button', { name: 'Create organization' }).click();
  await expect(page.getByRole('heading', { level: 1, name: 'Elegant Terms Co' })).toBeVisible();
  const orgPage = new URL(page.url()).pathname;

  // A new Terms version: the Owner is asked again before anything else.
  await publishLegalDocument('terms', `t2-${run}`);
  // An organization page, which the API now refuses until acceptance, shows the same screen.
  await page.goto(`${orgPage}/settings`);
  await expect(page.getByRole('heading', { level: 1, name: 'Updated terms' })).toBeVisible();
  await page.goto('/');
  await expect(page.getByRole('heading', { level: 1, name: 'Updated terms' })).toBeVisible();
  await expect(page.getByText('a new version of its Terms of Service.')).toBeVisible();
  await expect(
    page.getByRole('list').getByRole('link', { name: `Terms of Service (version t2-${run})` }),
  ).toBeVisible();
  await expectAccessible(page);

  await page.getByRole('button', { name: 'Accept and continue' }).click();
  await expect(
    page.getByText('Accept the Terms of Service and Privacy Policy to continue.'),
  ).toBeVisible();
  await page.getByRole('checkbox', { name: /I accept the Terms of Service/ }).check();
  await page.getByRole('button', { name: 'Accept and continue' }).click();
  await expect(page.getByRole('heading', { level: 1, name: 'Updated terms' })).toBeHidden();
  await expect(
    page.getByRole('main').getByRole('link', { name: 'Elegant Terms Co', exact: true }),
  ).toBeVisible();
  // Accepted: the organization opens again.
  await page.goto(`${orgPage}/settings`);
  await expect(
    page.getByRole('heading', { level: 1, name: 'Settings', exact: true }),
  ).toBeVisible();
});
