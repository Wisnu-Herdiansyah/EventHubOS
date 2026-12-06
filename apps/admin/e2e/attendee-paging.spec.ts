import { expect } from '@playwright/test';
import { expectAccessible, publishedEvent, seedRegistrations, signIn, test } from './support';

test('an organizer pages through a long attendee list, and search pages too (ADR-0080)', async ({
  page,
}) => {
  const t = await publishedEvent('paging');
  await seedRegistrations(t.eventId, 130);
  await signIn(page, t.owner.email);
  await page.goto(`/orgs/${t.orgId}/events/${t.eventId}/registrations`);

  const table = page.getByRole('table', { name: 'Attendees' });
  const rows = table.getByRole('row');
  const pager = page.getByRole('navigation', { name: 'Attendee pages' });

  // The first page: the newest 100, and a way on.
  await expect(rows).toHaveCount(101); // header row included
  await expect(table).toContainText('Guest 130');
  await expect(table).not.toContainText('Guest 030');
  await expect(pager.getByRole('link', { name: 'First page' })).toHaveCount(0);
  await expectAccessible(page);

  // The second page: the oldest 30, and a way back.
  await pager.getByRole('link', { name: 'Next page' }).click();
  await expect(rows).toHaveCount(31);
  await expect(table).toContainText('Guest 030');
  await expect(table).toContainText('Guest 001');
  await expect(table).not.toContainText('Guest 031');
  await expect(pager.getByRole('link', { name: 'Next page' })).toHaveCount(0);
  await expectAccessible(page);
  await pager.getByRole('link', { name: 'First page' }).click();
  await expect(table).toContainText('Guest 130');
  await expect(rows).toHaveCount(101);

  // Search narrows the list: "Guest 1" finds Guest 100 to Guest 130, all on one page.
  await page.getByLabel('Find an attendee').fill('Guest 1');
  await page.getByRole('button', { name: 'Search' }).click();
  await expect(page.getByRole('status').filter({ hasText: 'match' })).toHaveText(
    '31 people match “Guest 1”.',
  );
  await expect(rows).toHaveCount(32);
  await expect(pager).toHaveCount(0);

  // A new filter starts from the first page, and a hand-edited cursor is ignored, not an error.
  await page.goto(`/orgs/${t.orgId}/events/${t.eventId}/registrations?cursor=not%20a%20cursor`);
  await expect(rows).toHaveCount(101);
  await expect(table).toContainText('Guest 130');
});
