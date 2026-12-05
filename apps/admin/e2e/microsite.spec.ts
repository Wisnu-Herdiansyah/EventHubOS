import { expect, type Page } from '@playwright/test';
import {
  apiCall,
  createEventViaApi,
  createOrgViaApi,
  expectAccessible,
  joinAs,
  signIn,
  signOut,
  test,
  verifiedAccount,
} from './support';

async function openMicrosite(page: Page, orgId: string, eventId: string) {
  await page.goto(`/orgs/${orgId}/events/${eventId}`);
  await page.getByRole('link', { name: /microsite$/ }).click();
  await expect(page.getByRole('heading', { level: 1, name: 'Microsite' })).toBeVisible();
}

test('an organizer edits, saves and publishes the event microsite', async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  const owner = await verifiedAccount('site-owner');
  const orgId = await createOrgViaApi(owner.token, 'Microsite Org');
  const eventId = await createEventViaApi(owner.token, orgId);
  await signIn(page, owner.email);
  await openMicrosite(page, orgId, eventId);
  await expect(page.getByText('This is a starting outline.')).toBeVisible();
  await expect(page.getByText('Not saved yet · not published')).toBeVisible();
  await expectAccessible(page);

  const editor = page.locator('.builder');
  const preview = editor.getByRole('region', { name: 'Preview' });
  // Edit the hero.
  await editor.getByRole('button', { name: /^Private Summit/ }).click();
  await editor.getByLabel('Heading').fill('Systematic Elegance Summit');
  await editor.getByLabel('Button label').fill('Reserve a place');
  await expect(preview.getByRole('heading', { name: 'Systematic Elegance Summit' })).toBeVisible();
  // ADR-0040: a speaker with a bio, then a session on the first day that names them.
  await editor
    .getByRole('button', { name: /^Speakers/ })
    .first()
    .click();
  await editor.getByRole('button', { name: 'Add speaker' }).click();
  await editor.getByLabel('Name (speaker 1)').fill('Ade Wisnu');
  await editor.getByLabel('Role (speaker 1)').fill('Host');
  await editor.getByLabel('Bio (speaker 1)').fill('Runs events with systematic elegance.');
  await expect(preview.getByText('Runs events with systematic elegance.')).toBeVisible();
  await editor.getByRole('button', { name: /^Agenda/ }).click();
  await editor.getByRole('button', { name: 'Add session' }).click();
  await editor.getByLabel('Day (session 1)').fill('2027-03-01');
  await editor.getByLabel('Starts (session 1)').fill('09:30');
  await editor.getByLabel('Ends (session 1)').fill('10:15');
  await editor.getByLabel('Title (session 1)').fill('Opening keynote');
  await editor.getByLabel('Room (session 1)').fill('Hall A');
  await editor.getByRole('checkbox', { name: 'Ade Wisnu' }).check();
  await expect(preview.getByText('Opening keynote')).toBeVisible();
  await expect(preview.getByText('09:30–10:15')).toBeVisible();
  await expect(preview.getByText('Hall A')).toBeVisible();
  await expect(preview.getByRole('heading', { name: 'Mon, 1 Mar 2027' })).toBeVisible();
  await expect(preview.getByText('Times are in Asia/Jakarta.')).toBeVisible();
  await expect(preview.getByRole('link', { name: 'Ade Wisnu' })).toHaveAttribute(
    'href',
    /#speaker-speaker-1$/,
  );
  await expectAccessible(page);
  await page.screenshot({ path: test.info().outputPath('program-editor.png'), fullPage: true });
  // Markup is just text.
  await editor.getByRole('button', { name: /^About/ }).click();
  const block1 = editor.getByLabel('Block 1 text');
  await block1.fill('<img src=x onerror=alert(1)> stays text');
  await expect(preview.getByText('<img src=x onerror=alert(1)> stays text')).toBeVisible();
  await expect(preview.locator('img')).toHaveCount(0);

  // ADR-0077: rich text. Select a word and make it bold with the toolbar.
  await block1.fill('Read the guide today');
  await block1.evaluate((el: HTMLTextAreaElement) => el.setSelectionRange(9, 14));
  await editor.getByRole('button', { name: 'Bold (block 1)' }).click();
  await expect(block1).toHaveValue('Read the **guide** today');
  await expect(preview.locator('.site-rich strong')).toHaveText('guide');
  // A link: only https: and mailto: are accepted, and the preview uses the address as given.
  await block1.fill(
    'See [the guide](https://example.com/guide) or [write](javascript:alert(1\\)).',
  );
  await expect(editor.getByText(/is not a link EventHub can show/)).toBeVisible();
  await expect(block1).toHaveAttribute('aria-invalid', 'true');
  await expect(preview.locator('.site-rich a')).toHaveCount(1);
  await block1.fill(
    'See [the guide](https://example.com/guide) or [write](mailto:hi@example.com).',
  );
  await expect(block1).not.toHaveAttribute('aria-invalid', 'true');
  const guide = preview.getByRole('link', { name: 'the guide' });
  await expect(guide).toHaveAttribute('href', 'https://example.com/guide');
  await expect(guide).toHaveAttribute('rel', 'noopener noreferrer');
  await expect(preview.getByRole('link', { name: 'write' })).toHaveAttribute(
    'href',
    'mailto:hi@example.com',
  );
  // A second block as a list, one item per line.
  await editor.getByRole('button', { name: 'Add block' }).click();
  await editor.getByLabel('Block 2 type').selectOption('bulleted');
  await editor.getByLabel('Block 2 items, one per line').fill('Tea\n*Coffee*');
  await expect(preview.locator('.site-rich ul li')).toHaveText(['Tea', 'Coffee']);
  await expect(preview.locator('.site-rich ul em')).toHaveText('Coffee');
  await expectAccessible(page);

  await expect(editor.getByText(/^Unsaved changes/)).toBeVisible();
  await expect(editor.getByRole('button', { name: 'Publish…' })).toBeDisabled();
  await editor.getByRole('button', { name: 'Save draft' }).click();
  await expect(page.getByText('Draft saved (version 1).')).toBeVisible();
  await expect(editor.getByText('Saved · version 1 · not published')).toBeVisible();

  // Saved for real.
  await page.reload();
  await expect(preview.getByRole('heading', { name: 'Systematic Elegance Summit' })).toBeVisible();
  await expect(preview.getByText('Opening keynote')).toBeVisible();
  await expect(preview.getByText('With Ade Wisnu')).toBeVisible();
  await expect(page.getByText('This is a starting outline.')).toHaveCount(0);
  // The rich text came back from the server as saved.
  await expect(preview.getByRole('link', { name: 'the guide' })).toBeVisible();
  await expect(preview.locator('.site-rich ul li')).toHaveText(['Tea', 'Coffee']);

  // Publish with confirmation.
  await editor.getByRole('button', { name: 'Publish…' }).click();
  const confirm = page.getByRole('dialog', { name: 'Publish revision 1?' });
  await expect(confirm).toBeVisible();
  await expectAccessible(page);
  await confirm.getByRole('button', { name: 'Publish revision 1' }).click();
  await expect(page.getByText('Published as revision 1.')).toBeVisible();
  await expect(editor.getByRole('button', { name: 'Publish…' })).toBeDisabled();
  const revisions = page.getByRole('region', { name: 'Published revisions' });
  await expect(revisions).toContainText('Revision 1');
  await expect(revisions).toContainText('You');

  // New edits are a draft until published again.
  await editor.getByRole('button', { name: 'Hide Speakers' }).click();
  await editor.getByRole('button', { name: 'Save draft' }).click();
  await expect(
    editor.getByText('Saved · version 2 · published revision 1, newer changes not published'),
  ).toBeVisible();

  // The audit log tells the story without the content.
  await page.goto(`/orgs/${orgId}/audit`);
  await expect(page.getByText('Published the microsite of Private Summit')).toBeVisible();
  await expect(page.getByText('Saved the microsite draft of Private Summit').first()).toBeVisible();
});

test('an older agenda opens upgraded, and is kept only once saved', async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  const owner = await verifiedAccount('site-upgrade');
  const orgId = await createOrgViaApi(owner.token, 'Upgrade Org');
  const eventId = await createEventViaApi(owner.token, orgId);
  // A draft saved before ADR-0040, with v1 agenda and speakers.
  await apiCall(
    'POST',
    `/v1/organizations/${orgId}/events/${eventId}/page/draft`,
    {
      expectedVersion: 0,
      sections: [
        {
          id: 'agenda',
          type: 'agenda',
          version: 1,
          visible: true,
          heading: 'Agenda',
          items: [{ time: '09:00', title: 'Doors open' }],
        },
        {
          id: 'speakers',
          type: 'speakers',
          version: 1,
          visible: true,
          heading: 'Speakers',
          items: [{ name: 'Rina', role: 'Host' }],
        },
      ],
    },
    owner.token,
  );
  await signIn(page, owner.email);
  await openMicrosite(page, orgId, eventId);
  const editor = page.locator('.builder');
  await expect(page.getByText('This page was updated to the new format')).toBeVisible();
  await expect(editor.getByText(/^Unsaved changes/)).toBeVisible();
  await editor.getByRole('button', { name: /^Agenda/ }).click();
  await expect(editor.getByLabel('Starts (session 1)')).toHaveValue('09:00');
  await expect(editor.getByLabel('Title (session 1)')).toHaveValue('Doors open');
  await editor
    .getByRole('button', { name: /^Speakers/ })
    .first()
    .click();
  await expect(editor.getByLabel('Name (speaker 1)')).toHaveValue('Rina');
  await editor.getByRole('button', { name: 'Save draft' }).click();
  await expect(page.getByText('Draft saved (version 2).')).toBeVisible();
  const saved = await apiCall<{ draft: { sections: Array<{ version: number }> } }>(
    'GET',
    `/v1/organizations/${orgId}/events/${eventId}/page`,
    undefined,
    owner.token,
  );
  // Agenda v2 (ADR-0040); speakers go straight to v3, which adds photos (ADR-0042).
  expect(saved.draft.sections.map((x) => x.version)).toEqual([2, 3]);
});

test('invalid content is explained per section and nothing is saved', async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  const owner = await verifiedAccount('site-invalid');
  const orgId = await createOrgViaApi(owner.token, 'Invalid Org');
  const eventId = await createEventViaApi(owner.token, orgId);
  await signIn(page, owner.email);
  await openMicrosite(page, orgId, eventId);
  const editor = page.locator('.builder');
  await editor.getByRole('button', { name: /^About/ }).click();
  await editor.getByLabel('Heading').fill('   ');
  await editor.getByRole('button', { name: 'Save draft' }).click();
  const alert = page.getByRole('main').getByRole('alert');
  await expect(alert).toContainText('Some sections need attention before saving.');
  await expect(alert).toContainText('Heading: Add a heading.');
  await expect(editor.getByText('Text · needs attention')).toBeVisible();
  await page.reload();
  await expect(editor.getByText('Not saved yet · not published')).toBeVisible();
});

test('Content editors save but cannot publish; Viewers only look', async ({ page }) => {
  const owner = await verifiedAccount('site-roles');
  const orgId = await createOrgViaApi(owner.token, 'Roles Site Org');
  const eventId = await createEventViaApi(owner.token, orgId);
  const editorUser = await joinAs(owner.token, orgId, 'site-editor', 'content_editor');
  const viewer = await joinAs(owner.token, orgId, 'site-viewer', 'viewer');

  await signIn(page, editorUser.email);
  await openMicrosite(page, orgId, eventId);
  const editor = page.locator('.builder');
  await editor.getByRole('button', { name: 'Hide Speakers' }).click();
  await editor.getByRole('button', { name: 'Save draft' }).click();
  await expect(page.getByText('Draft saved (version 1).')).toBeVisible();
  await expect(editor.getByRole('button', { name: 'Publish…' })).toHaveCount(0);
  await signOut(page);

  await signIn(page, viewer.email);
  await page.goto(`/orgs/${orgId}/events/${eventId}`);
  await page.getByRole('link', { name: 'View microsite' }).click();
  await expect(editor.getByText(/^View only/)).toBeVisible();
  await expect(editor.getByRole('button', { name: 'Save draft' })).toHaveCount(0);
  await expect(editor.getByRole('button', { name: /^Delete/ })).toHaveCount(0);
  await expectAccessible(page);
});

test("another organization's microsite is not found", async ({ page }) => {
  const owner = await verifiedAccount('site-tenant-a');
  const orgId = await createOrgViaApi(owner.token, 'Site Tenant A');
  const eventId = await createEventViaApi(owner.token, orgId);
  const outsider = await verifiedAccount('site-tenant-b');
  await signIn(page, outsider.email);
  const res = await page.goto(`/orgs/${orgId}/events/${eventId}/page`);
  expect(res?.status()).toBe(404);
  await expect(page.getByText('Private Summit')).toHaveCount(0);
});
