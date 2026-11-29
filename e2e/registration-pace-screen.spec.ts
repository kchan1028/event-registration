// @covers src/server/registrationPace.ts
// @covers src/server/app.ts
// @covers src/web/registrations/RegistrationPace.tsx
// @covers src/web/Registrations.tsx
// @covers src/web/api.ts
import type { APIRequestContext, Browser, Locator, Page } from '@playwright/test';
import { buildBerkeleyOmniumEvent } from '../src/shared/berkeleyOmnium';
import { expect, test } from './fixtures';
import { publishReviewed } from './support/publish';

type PaceEvent = { id: string; config: ReturnType<typeof buildBerkeleyOmniumEvent>['config'] };

async function publishWeekend(request: APIRequestContext, orgId: string, year: number, name = `Fictional Spring Weekend ${year}`): Promise<PaceEvent> {
  const { config } = buildBerkeleyOmniumEvent();
  config.event.name = name;
  config.days[0].date = `${year}-05-01`;
  config.days[1].date = `${year}-05-02`;
  const draft = await request.post(`/api/organizations/${orgId}/events`, {
    data: { name, template: 'weekend', startDate: config.days[0].date, timeZone: config.event.timeZone },
  });
  expect(draft.status(), await draft.text()).toBe(201);
  const { id, revision } = await draft.json() as { id: string; revision: number };
  const url = `/api/events/${id}`;
  const saved = await request.put(`${url}/config`, { data: { config, revision } });
  expect(saved.status(), await saved.text()).toBe(200);
  const published = await publishReviewed(request, url, { acknowledgeWarnings: true });
  expect(published.status(), await published.text()).toBe(200);
  return { id, config };
}

async function holdOrder(request: APIRequestContext, event: PaceEvent, reference: string, firstName: string, email: string) {
  const held = await request.post(`/api/rider/events/${event.id}/orders`, {
    data: {
      categoryIds: [event.config.categories.find((category) => category.timingCode === 'RR-M35-34')!.id],
      clientRequestId: reference,
      rider: {
        firstName, lastName: 'Example', email, team: '', racingAge: 40,
        licenseType: 'annual', licenseCategory: '3', competitionClass: 'men', collegiateDivision: null, guardian: null,
        emergencyContact: { name: 'Pat Example', phone: '202-555-0188' },
      },
      waiver: { version: event.config.registration.waiverVersion, read: true, agreed: true, signatureName: `${firstName} Example`, signerRole: 'rider' },
    },
  });
  expect(held.status(), await held.text()).toBe(201);
  return held.json() as Promise<{ id: string; entries: { id: string }[] }>;
}

function paceSection(page: Page) {
  return page.locator('details').filter({ has: page.getByText('Registration pace', { exact: true }) });
}

async function openPace(page: Page) {
  const pace = paceSection(page);
  await pace.locator('summary').click();
  return pace;
}

async function expectCountedPace(pace: Locator) {
  const table = pace.getByRole('table', { name: 'Confirmed orders through each day' });
  await expect(table.getByRole('columnheader', { name: 'Day relative to event' })).toBeVisible();
  await expect(table.getByRole('columnheader', { name: 'Fictional Spring Weekend 2028 (demo)' })).toBeVisible();
  await expect(table.getByRole('columnheader', { name: 'Fictional Spring Weekend 2027 (demo)' })).toBeVisible();
  const body = table.getByRole('row').filter({ has: pace.page().getByRole('rowheader') });
  await expect(body).toHaveCount(2);
  const upcoming = body.filter({ hasText: 'Upcoming' });
  await expect(upcoming).toHaveCount(1);
  await expect(upcoming.getByRole('cell').nth(0)).toHaveText('Upcoming');
  await expect(upcoming.getByRole('cell').nth(1)).toHaveText('1');
  const earlier = body.filter({ has: pace.page().getByRole('cell', { name: '0', exact: true }) });
  await expect(earlier).toHaveCount(1);
  await expect(earlier.getByRole('cell').nth(0)).toHaveText('1');
  await expect(earlier.getByRole('cell').nth(1)).toHaveText('0');
  await expect(table.getByRole('cell', { name: '2', exact: true })).toHaveCount(0);
  await expect(pace.getByText('Totals count confirmed orders, including orders later withdrawn or refunded. Day 0 is the first race day of each event.')).toBeVisible();
  await expect(pace).not.toContainText('@example.test');
}

test('staff compare confirmed order totals with a prior-year event in Registrations', { tag: '@smoke' }, async ({ page }) => {
  const organization = await page.request.post('/api/organizations', { data: { name: 'Fictional Pace Club' } });
  expect(organization.status(), await organization.text()).toBe(201);
  const { id: orgId } = await organization.json() as { id: string };
  const prior = await publishWeekend(page.request, orgId, 2027);
  const current = await publishWeekend(page.request, orgId, 2028);
  const held = await holdOrder(page.request, current, 'pace-example-reservation', 'Chris', 'chris.pace@example.test');
  const paid = await page.request.post(`/api/orders/${held.id}/payment`, { data: { attemptId: 'pace-example-payment', outcome: 'success' } });
  expect(paid.status(), await paid.text()).toBe(200);

  await page.setViewportSize({ width: 390, height: 850 });
  await page.goto(`/#/events/${current.id}/registrations`);
  const pace = paceSection(page);
  await expect(pace.getByLabel('Compare with last year')).toHaveCount(0);
  await pace.locator('summary').click();
  const compare = pace.getByLabel('Compare with last year');
  await expect(compare.locator('option')).toHaveText([
    'Choose an event',
    'Fictional Spring Weekend 2027 · Saturday, May 1, 2027 (demo)',
  ]);
  await expect(pace.getByRole('table')).toHaveCount(0);
  await compare.selectOption(prior.id);
  const table = pace.getByRole('table', { name: 'Confirmed orders through each day' });
  await expect(table.getByRole('columnheader', { name: 'Fictional Spring Weekend 2027 (demo)' })).toBeVisible();
  await expect(table.getByRole('columnheader', { name: 'Fictional Spring Weekend 2028 (demo)' })).toBeVisible();
  await expect(table.getByRole('columnheader', { name: 'Day relative to event' })).toBeVisible();
  await expect(table.getByRole('cell', { name: '1', exact: true })).toBeVisible();
  await expect(table.getByRole('cell', { name: '0', exact: true })).toBeVisible();
  await expect(pace.getByRole('region', { name: 'Registration pace comparison' })).toBeVisible();
  await expect(pace.getByText('Totals count confirmed orders, including orders later withdrawn or refunded. Day 0 is the first race day of each event.')).toBeVisible();
  await expect(pace).not.toContainText('chris.pace@example.test');
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(390);
});

test('an unpublished event does not offer registration pace', { tag: '@smoke' }, async ({ page }) => {
  const organization = await page.request.post('/api/organizations', { data: { name: 'Fictional Unpublished Pace Club' } });
  expect(organization.status(), await organization.text()).toBe(201);
  const { id: orgId } = await organization.json() as { id: string };
  const draft = await page.request.post(`/api/organizations/${orgId}/events`, {
    data: { name: 'Fictional Unpublished Pace', template: 'weekend', startDate: '2028-05-01', timeZone: 'America/Los_Angeles' },
  });
  expect(draft.status(), await draft.text()).toBe(201);
  const { id } = await draft.json() as { id: string };
  await page.goto(`/#/events/${id}/registrations`);
  await expect(page.getByText('Riders can register once the event is published.')).toBeVisible();
  await expect(page.getByText('Registration pace', { exact: true })).toHaveCount(0);
});

test('registration pace offers only a published event from the previous calendar year in this organization', async ({ page }) => {
  const organization = await page.request.post('/api/organizations', { data: { name: 'Fictional Pace Choices' } });
  expect(organization.status(), await organization.text()).toBe(201);
  const { id: orgId } = await organization.json() as { id: string };
  const current = await publishWeekend(page.request, orgId, 2028, 'Fictional Current Pace 2028');
  await publishWeekend(page.request, orgId, 2026, 'Fictional Old Pace 2026');
  await publishWeekend(page.request, orgId, 2028, 'Fictional Same Year Pace 2028');
  const draft = await page.request.post(`/api/organizations/${orgId}/events`, {
    data: { name: 'Fictional Draft Pace 2027', template: 'weekend', startDate: '2027-05-01', timeZone: 'America/Los_Angeles' },
  });
  expect(draft.status(), await draft.text()).toBe(201);
  const other = await page.request.post('/api/organizations', { data: { name: 'Fictional Other Pace Club' } });
  expect(other.status(), await other.text()).toBe(201);
  const { id: otherId } = await other.json() as { id: string };
  await publishWeekend(page.request, otherId, 2027, 'Fictional Other Club Pace 2027');

  await page.goto(`/#/events/${current.id}/registrations`);
  const pace = await openPace(page);
  await expect(pace.getByText('No published events from last year in this organization.')).toBeVisible();
  await expect(pace.getByLabel('Compare with last year')).toHaveCount(0);
  await expect(pace).not.toContainText('Fictional Old Pace 2026');
  await expect(pace).not.toContainText('Fictional Same Year Pace 2028');
  await expect(pace).not.toContainText('Fictional Draft Pace 2027');
  await expect(pace).not.toContainText('Fictional Other Club Pace 2027');
});

test('registration pace counts a withdrawn order, leaves out an unpaid hold, and recovers from a failed load', async ({ page, browser }) => {
  const organization = await page.request.post('/api/organizations', { data: { name: 'Fictional Pace Totals' } });
  expect(organization.status(), await organization.text()).toBe(201);
  const { id: orgId } = await organization.json() as { id: string };
  const prior = await publishWeekend(page.request, orgId, 2027);
  const current = await publishWeekend(page.request, orgId, 2028);
  await holdOrder(page.request, current, 'pace-unpaid-hold', 'Unpaid', 'unpaid.pace@example.test');

  await page.goto(`/#/events/${current.id}/registrations`);
  let pace = await openPace(page);
  await pace.getByLabel('Compare with last year').selectOption(prior.id);
  await expect(pace.getByText('No confirmed orders in either event.')).toBeVisible();
  await expect(pace.getByRole('table')).toHaveCount(0);
  await expect(pace).not.toContainText('unpaid.pace@example.test');

  const currentOrder = await holdOrder(page.request, current, 'pace-current-paid', 'Current', 'current.pace@example.test');
  const currentPaid = await page.request.post(`/api/orders/${currentOrder.id}/payment`, { data: { attemptId: 'pace-current-payment', outcome: 'success' } });
  expect(currentPaid.status(), await currentPaid.text()).toBe(200);
  const priorOrder = await holdOrder(page.request, prior, 'pace-prior-paid', 'Prior', 'prior.pace@example.test');
  const priorPaid = await page.request.post(`/api/orders/${priorOrder.id}/payment`, { data: { attemptId: 'pace-prior-payment', outcome: 'success' } });
  expect(priorPaid.status(), await priorPaid.text()).toBe(200);

  let failPace = true;
  await page.route(/\/registration-pace\?/, (route) => failPace
    ? route.fulfill({ status: 503, contentType: 'application/json', body: JSON.stringify({ error: 'Pace is unavailable.' }) })
    : route.continue());
  await page.reload();
  pace = await openPace(page);
  const compare = pace.getByLabel('Compare with last year');
  await compare.selectOption(prior.id);
  await expect(pace.getByRole('alert')).toHaveText('Pace is unavailable.');
  await expect(pace.getByRole('table')).toHaveCount(0);
  failPace = false;
  await compare.selectOption('');
  await compare.selectOption(prior.id);
  await expectCountedPace(pace);

  const withdrawn = await page.request.post(`/api/order-entries/${priorOrder.entries[0].id}/withdraw`, { data: { reason: 'Fictional schedule change.' } });
  expect(withdrawn.status(), await withdrawn.text()).toBe(200);
  await page.reload();
  pace = await openPace(page);
  await pace.getByLabel('Compare with last year').selectOption(prior.id);
  await expectCountedPace(pace);

  await openAs(browser, page.request, orgId, 'pace.finance@example.test', 'finance', async (finance) => {
    await finance.goto(`/#/events/${current.id}/registrations`);
    const financePace = await openPace(finance);
    await financePace.getByLabel('Compare with last year').selectOption(prior.id);
    await expectCountedPace(financePace);
  });
  await openAs(browser, page.request, orgId, 'pace.volunteer@example.test', 'check_in_volunteer', async (volunteer) => {
    await volunteer.goto(`/#/events/${current.id}/registrations`);
    await expect(volunteer.getByText('Registrations need a registration manager, finance, or owner role.')).toBeVisible();
    await expect(volunteer.getByText('Registration pace', { exact: true })).toHaveCount(0);
  });
});

async function openAs(browser: Browser, organizer: APIRequestContext, organizationId: string, email: string, role: 'finance' | 'check_in_volunteer', run: (page: Page) => Promise<void>) {
  const context = await browser.newContext({ extraHTTPHeaders: { Authorization: `Bearer test:${email}` } });
  try {
    expect((await context.request.get('/api/me')).ok()).toBe(true);
    expect((await organizer.post(`/api/organizations/${organizationId}/members`, { data: { email, role } })).status()).toBe(200);
    await context.addInitScript((address) => sessionStorage.setItem('cyclereg.test-session', address), email);
    await run(await context.newPage());
  } finally {
    await context.close();
  }
}
