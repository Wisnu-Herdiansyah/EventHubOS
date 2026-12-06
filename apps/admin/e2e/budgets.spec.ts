import { randomBytes } from 'node:crypto';
import { expect, type Page } from '@playwright/test';
import { publishedEvent, signIn, test } from './support';

/** What a page downloads, compressed, as the browser counted it (Resource Timing). */
async function pageWeight(page: Page) {
  return page.evaluate(() => {
    const entries = [
      ...performance.getEntriesByType('navigation'),
      ...performance.getEntriesByType('resource'),
    ] as PerformanceResourceTiming[];
    const kb = (n: number) => Math.round(n / 102.4) / 10;
    const sum = (list: PerformanceResourceTiming[]) =>
      kb(list.reduce((n, e) => n + (e.encodedBodySize || e.transferSize || 0), 0));
    return {
      totalKb: sum(entries),
      scriptKb: sum(entries.filter((e) => e.initiatorType === 'script')),
      cssKb: sum(entries.filter((e) => e.initiatorType === 'link' && /\.css(\?|$)/.test(e.name))),
      requests: entries.length,
    };
  });
}

/**
 * Page-weight budgets (ADR-0079), measured when D12 closed: public event page 140 KB (128 KB
 * JavaScript, 9 requests); admin event and page-builder pages about 330 KB. Budgets leave about
 * 20% for growth; going over them is a decision to make, not to drift into. Chromium only: the
 * other browsers download the same files.
 */
const BUDGETS = {
  publicPage: { totalKb: 170, scriptKb: 155, requests: 15 },
  adminPage: { totalKb: 400, scriptKb: 350, requests: 50 },
};

test('the public event page stays within its weight budget', async ({ browser }) => {
  const t = await publishedEvent('budget-public');
  const context = await browser.newContext({
    extraHTTPHeaders: { 'x-forwarded-for': `198.18.${randomBytes(1)[0]}.${randomBytes(1)[0]}` },
  });
  const page = await context.newPage();
  await page.goto(t.url, { waitUntil: 'networkidle' });
  const weight = await pageWeight(page);
  test.info().annotations.push({ type: 'weight', description: JSON.stringify(weight) });
  expect(weight.totalKb).toBeGreaterThan(0);
  expect(weight.totalKb).toBeLessThanOrEqual(BUDGETS.publicPage.totalKb);
  expect(weight.scriptKb).toBeLessThanOrEqual(BUDGETS.publicPage.scriptKb);
  expect(weight.requests).toBeLessThanOrEqual(BUDGETS.publicPage.requests);
  await context.close();
});

test('the heaviest admin pages stay within their weight budget', async ({ page }) => {
  const t = await publishedEvent('budget-admin');
  await signIn(page, t.owner.email);
  for (const path of [
    `/orgs/${t.orgId}/events/${t.eventId}`,
    `/orgs/${t.orgId}/events/${t.eventId}/page`,
  ]) {
    await page.goto(path, { waitUntil: 'networkidle' });
    const weight = await pageWeight(page);
    test.info().annotations.push({ type: path, description: JSON.stringify(weight) });
    expect(weight.totalKb, path).toBeGreaterThan(0);
    expect(weight.totalKb, path).toBeLessThanOrEqual(BUDGETS.adminPage.totalKb);
    expect(weight.scriptKb, path).toBeLessThanOrEqual(BUDGETS.adminPage.scriptKb);
    expect(weight.requests, path).toBeLessThanOrEqual(BUDGETS.adminPage.requests);
  }
});
