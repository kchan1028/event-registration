// @covers src/web/Reports.tsx
// @covers src/web/App.tsx
// @covers src/web/Builder.tsx
import { expect, test } from './fixtures';
import { publishReviewed } from './support/publish';

test('event reports show registration counts and reserve finance reports for ledger roles', async ({ page, browser, baseURL }) => {
  const created = await page.request.post('/api/demo');
  expect(created.status()).toBe(201);
  const { eventId, organizationId } = await created.json();
  const event = `/api/events/${eventId}`;
  const reports = `/#/events/${eventId}/reports`;
  await page.goto(reports);
  await expect(page.getByText('Reports are available after the event is published.')).toBeVisible();
  expect((await publishReviewed(page.request, event, { acknowledgeWarnings: true })).status()).toBe(200);
  await page.reload();
  await expect(page.getByRole('heading', { name: 'Summary', exact: true })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Download finance summary (CSV)' })).toBeVisible();

  for (const role of ['registration_manager', 'finance', 'check_in_volunteer'] as const) {
    const email = `reports-${role}-${eventId}@example.test`;
    const context = await browser.newContext({ baseURL, viewport: { width: 390, height: 844 }, extraHTTPHeaders: { Authorization: `Bearer test:${email}` } });
    try {
      await context.request.get('/api/me');
      const membership = await page.request.post(`/api/organizations/${organizationId}/members`, { data: { email, role } });
      expect(membership.status(), await membership.text()).toBe(200);
      await context.addInitScript((address) => sessionStorage.setItem('cyclereg.test-session', address), email);
      const reportPage = await context.newPage();
      await reportPage.goto(reports);
      if (role === 'check_in_volunteer') {
        await expect(reportPage.getByText('Reports need a registration manager, finance, or owner role.')).toBeVisible();
        await expect(reportPage.getByRole('link', { name: 'Reports', exact: true })).toHaveCount(0);
        expect((await context.request.get(`${event}/summary`)).status()).toBe(403);
      } else {
        await expect(reportPage.getByRole('heading', { name: 'Summary', exact: true })).toBeVisible();
        await expect(reportPage.getByRole('link', { name: 'Reports', exact: true })).toHaveAttribute('aria-current', 'page');
        await reportPage.locator('summary', { hasText: 'Registration pace' }).click();
        await expect(reportPage.getByText('No published events from last year in this organization.')).toBeVisible();
      }
      await expect(reportPage.getByRole('button', { name: 'Download finance summary (CSV)' })).toHaveCount(role === 'finance' ? 1 : 0);
      expect((await context.request.get(`${event}/exports/finance-summary.csv`)).status()).toBe(role === 'finance' ? 200 : 403);
    } finally {
      await context.close();
    }
  }
});

test('an owner opens Reports from the event rail and sees the summary and pace reports', { tag: '@smoke' }, async ({ page }) => {
  const created = await page.request.post('/api/demo');
  expect(created.status()).toBe(201);
  const { eventId } = await created.json();
  expect((await publishReviewed(page.request, `/api/events/${eventId}`, { acknowledgeWarnings: true })).status()).toBe(200);
  await page.goto(`/#/events/${eventId}/registrations`);
  await page.getByRole('link', { name: 'Reports', exact: true }).click();
  await expect(page).toHaveURL(new RegExp(`#/events/${eventId}/reports$`));
  await expect(page).toHaveTitle('Reports | CycleReg');
  await expect(page.getByRole('heading', { name: 'Reports', exact: true })).toBeVisible();
  await expect(page.getByRole('link', { name: 'Reports', exact: true })).toHaveAttribute('aria-current', 'page');
  await expect(page.getByRole('heading', { name: 'Summary', exact: true })).toBeVisible();
  await page.locator('summary', { hasText: 'Registration pace' }).click();
  await expect(page.getByText('No published events from last year in this organization.')).toBeVisible();
  await expect(page.getByRole('heading', { name: 'Finance summary', exact: true })).toBeVisible();
});
