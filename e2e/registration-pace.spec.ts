// @covers src/server/registrationPace.ts
// @covers src/server/app.ts
import type { Browser, BrowserContext } from '@playwright/test';
import { expect, test, type Page } from './fixtures';
import { publishReviewed } from './support/publish';

test('an organizer compares confirmed pace with the previous calendar year', { tag: '@smoke' }, async ({ page, browser, baseURL }) => {
  const demo = await page.request.post('/api/demo');
  expect(demo.status()).toBe(201);
  const { eventId, organizationId } = await demo.json();
  const currentUrl = `/api/events/${eventId}`;
  expect((await publishReviewed(page.request, currentUrl, { acknowledgeWarnings: true })).status()).toBe(200);
  const source = await (await page.request.get(currentUrl)).json();
  const currentFirst = source.config.days.map((day: { date: string }) => day.date).sort()[0] as string;
  const currentYear = Number(currentFirst.slice(0, 4));
  const priorYear = currentYear - 1;
  const early = await publishCopy(page, organizationId, source.config, 'Fictional Pace Early', `${priorYear}${currentFirst.slice(4)}`, true);
  const later = await publishCopy(page, organizationId, source.config, 'Fictional Pace Later', `${priorYear}-09-12`, false);
  const also = await publishCopy(page, organizationId, source.config, 'Fictional Pace Also', early.firstDay, false);
  const older = await publishCopy(page, organizationId, source.config, 'Fictional Pace Older', `${priorYear - 1}-04-24`, false);
  const sibling = await publishCopy(page, organizationId, source.config, 'Fictional Pace Sibling', `${currentYear}-06-01`, false);
  const draft = await page.request.post(`/api/organizations/${organizationId}/events`, {
    data: { name: 'Fictional Pace Draft', template: 'road_race', startDate: `${priorYear}-08-01`, timeZone: 'America/Los_Angeles' },
  });
  expect(draft.status()).toBe(201);
  const draftId = (await draft.json()).id as string;
  const other = await page.request.post('/api/organizations', { data: { name: 'Other Pace Club' } });
  expect(other.status()).toBe(201);
  const outside = await publishCopy(page, (await other.json()).id, source.config, 'Fictional Pace Outside', `${priorYear}-05-01`, false);

  const priorPaid = await placeOrder(page, early.id, 'prior');
  const withdrawn = await page.request.post(`/api/order-entries/${priorPaid.entryId}/withdraw`, { data: { reason: 'Fictional schedule change' } });
  const withdrawnText = await withdrawn.text();
  expect(withdrawn.status(), withdrawnText).toBe(200);
  const withdrawnOrder = JSON.parse(withdrawnText);
  expect(withdrawnOrder.entries[0].status).toBe('withdrawn');
  expect(withdrawnOrder.confirmedAt).toBe(priorPaid.confirmedAt);
  const priorHeld = await placeOrder(page, early.id, 'held', false);
  const currentEarly = await placeOrder(page, eventId, 'current-early');
  const currentLate = await placeOrder(page, eventId, 'current-late');

  const path = `${currentUrl}/registration-pace`;
  const response = await page.request.get(`${path}?priorEventId=${early.id}`);
  const text = await response.text();
  expect(response.status(), text).toBe(200);
  expect(response.headers()['cache-control']).toBe('no-store');
  const body = JSON.parse(text);
  const current = paceEvent(eventId, source.config);
  const prior = { id: early.id, name: early.name, demo: true, firstDay: early.firstDay, timeZone: source.config.event.timeZone };
  expect(body).toEqual({
    generatedAt: body.generatedAt,
    current: series(current, [currentEarly.confirmedAt, currentLate.confirmedAt], body.generatedAt),
    prior: series(prior, [priorPaid.confirmedAt], body.generatedAt),
  });
  expect(body.prior.days.reduce((sum: number, day: { confirmedOrders: number }) => sum + day.confirmedOrders, 0)).toBe(1);
  expect(body.current.days.reduce((sum: number, day: { confirmedOrders: number }) => sum + day.confirmedOrders, 0)).toBe(2);
  for (const secret of [priorPaid.email, priorHeld.email, currentEarly.email, currentLate.email, priorPaid.phone, 'Quinlan', 'Fictionalrider', 'Pat Example']) {
    expect(text).not.toContain(secret);
  }

  const options = await page.request.get(`${path}/options`);
  const optionsText = await options.text();
  expect(options.status(), optionsText).toBe(200);
  expect(options.headers()['cache-control']).toBe('no-store');
  expect(JSON.parse(optionsText)).toEqual([
    { id: later.id, name: 'Fictional Pace Later', firstDay: later.firstDay, demo: false },
    { id: also.id, name: 'Fictional Pace Also', firstDay: also.firstDay, demo: false },
    { id: early.id, name: 'Fictional Pace Early', firstDay: early.firstDay, demo: true },
  ]);

  const financeEmail = `pace-finance-${organizationId}@example.test`;
  const volunteerEmail = `pace-volunteer-${organizationId}@example.test`;
  const finance = await signedIn(browser, baseURL, financeEmail);
  const volunteer = await signedIn(browser, baseURL, volunteerEmail);
  const outsider = await signedIn(browser, baseURL, `pace-outsider-${organizationId}@example.test`);
  const anonymous = await browser.newContext({ baseURL, extraHTTPHeaders: {} });
  try {
    expect((await page.request.post(`/api/organizations/${organizationId}/members`, { data: { email: financeEmail, role: 'finance' } })).status()).toBe(200);
    expect((await page.request.post(`/api/organizations/${organizationId}/members`, { data: { email: volunteerEmail, role: 'check_in_volunteer' } })).status()).toBe(200);
    const financePace = await finance.request.get(`${path}?priorEventId=${early.id}`);
    expect(financePace.status()).toBe(200);
    expect(financePace.headers()['cache-control']).toBe('no-store');
    expect((await financePace.json()).current.days).toEqual(body.current.days);
    expect((await finance.request.get(`${path}/options`)).status()).toBe(200);
    expect((await volunteer.request.get(`${path}?priorEventId=${early.id}`)).status()).toBe(403);
    expect((await volunteer.request.get(`${path}/options`)).status()).toBe(403);
    expect((await outsider.request.get(`${path}?priorEventId=${early.id}`)).status()).toBe(404);
    expect((await outsider.request.get(`${path}/options`)).status()).toBe(404);
    expect((await anonymous.request.get(`${path}?priorEventId=${early.id}`)).status()).toBe(401);
    expect((await anonymous.request.get(`${path}/options`)).status()).toBe(401);
  } finally {
    await finance.close();
    await volunteer.close();
    await outsider.close();
    await anonymous.close();
  }

  const outsidePace = await page.request.get(`${path}?priorEventId=${outside.id}`);
  expect(outsidePace.status(), await outsidePace.text()).toBe(404);
  const siblingPace = await page.request.get(`${path}?priorEventId=${sibling.id}`);
  const siblingText = await siblingPace.text();
  expect(siblingPace.status(), siblingText).toBe(400);
  expect(JSON.parse(siblingText).error).toBe('Choose a published event from the previous calendar year.');
  expect((await page.request.get(`${path}?priorEventId=${older.id}`)).status()).toBe(400);
  expect((await page.request.get(path)).status()).toBe(400);
  expect((await page.request.get(`${path}?priorEventId=missing-event`)).status()).toBe(404);
  expect((await page.request.get(`${path}?priorEventId=${draftId}`)).status()).toBe(409);
  expect((await page.request.get(`/api/events/${draftId}/registration-pace/options`)).status()).toBe(409);
});

function paceEvent(id: string, config: { event: { name: string; isDemo: boolean; timeZone: string }; days: { date: string }[] }) {
  return {
    id,
    name: config.event.name,
    demo: config.event.isDemo,
    firstDay: config.days.map((day) => day.date).sort()[0],
    timeZone: config.event.timeZone,
  };
}

function localDate(iso: string, timeZone: string) {
  return new Intl.DateTimeFormat('en-CA', { timeZone, year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date(iso));
}

function dayOffset(firstDay: string, iso: string, timeZone: string) {
  return (Date.parse(localDate(iso, timeZone)) - Date.parse(firstDay)) / 86_400_000;
}

function series(event: ReturnType<typeof paceEvent>, confirmedAt: string[], generatedAt: string) {
  const counts = new Map<number, number>();
  for (const at of confirmedAt) counts.set(dayOffset(event.firstDay, at, event.timeZone), (counts.get(dayOffset(event.firstDay, at, event.timeZone)) ?? 0) + 1);
  let cumulative = 0;
  const days = [...counts.entries()].sort((a, b) => a[0] - b[0]).map(([offset, confirmedOrders]) => {
    cumulative += confirmedOrders;
    return { dayOffset: offset, confirmedOrders, cumulativeConfirmedOrders: cumulative };
  });
  return { ...event, asOfDayOffset: dayOffset(event.firstDay, generatedAt, event.timeZone), days };
}

function addDays(iso: string, days: number) {
  const [year, month, day] = iso.split('-').map(Number);
  return new Date(Date.UTC(year, month - 1, day + days)).toISOString().slice(0, 10);
}

async function publishCopy(page: Page, organizationId: string, source: { event: { name: string; isDemo: boolean; timeZone: string }; days: { date: string }[] }, name: string, firstDay: string, demo: boolean) {
  const created = await page.request.post(`/api/organizations/${organizationId}/events`, {
    data: { name, template: 'weekend', startDate: firstDay, timeZone: source.event.timeZone },
  });
  expect(created.status(), await created.text()).toBe(201);
  const draft = await created.json();
  const currentFirst = source.days.map((day) => day.date).sort()[0];
  const delta = (Date.parse(firstDay) - Date.parse(currentFirst)) / 86_400_000;
  const config = {
    ...source,
    event: { ...source.event, name, isDemo: demo },
    days: source.days.map((day) => ({ ...day, date: addDays(day.date, delta) })),
  };
  const saved = await page.request.put(`/api/events/${draft.id}/config`, { data: { revision: draft.revision, config } });
  expect(saved.status(), await saved.text()).toBe(200);
  const published = await publishReviewed(page.request, `/api/events/${draft.id}`, { acknowledgeWarnings: true });
  expect(published.status(), await published.text()).toBe(200);
  return { id: draft.id as string, name, firstDay: config.days.map((day) => day.date).sort()[0] };
}

async function placeOrder(page: Page, eventId: string, ref: string, pay = true) {
  const { config } = await (await page.request.get(`/api/events/${eventId}`)).json();
  const category = config.categories.find((row: { timingCode: string }) => row.timingCode === 'RR-M35-34');
  const email = `pace-${ref}@example.test`;
  const phone = '202-555-0174';
  const created = await page.request.post(`/api/rider/events/${eventId}/orders`, {
    data: {
      clientRequestId: `pace-${ref}-${eventId}`.slice(0, 64),
      categoryIds: [category.id],
      rider: {
        firstName: 'Quinlan', lastName: 'Fictionalrider', email, team: '',
        racingAge: 40, licenseCategory: '3', licenseType: 'annual', competitionClass: 'men',
        collegiateDivision: null, guardian: null,
        emergencyContact: { name: 'Pat Example', phone },
      },
      waiver: { version: config.registration.waiverVersion, read: true, agreed: true, signatureName: 'Quinlan Fictionalrider', signerRole: 'rider' },
    },
  });
  expect(created.status(), await created.text()).toBe(201);
  const order = await created.json();
  if (!pay) return { email, phone, confirmedAt: '', entryId: '', id: order.id as string };
  const paid = await page.request.post(`/api/orders/${order.id}/payment`, { data: { attemptId: `pace-pay-${ref}-${eventId}`.slice(0, 64), outcome: 'success' } });
  expect(paid.status(), await paid.text()).toBe(200);
  const confirmed = await paid.json();
  return { email, phone, confirmedAt: confirmed.confirmedAt as string, entryId: confirmed.entries[0].id as string, id: confirmed.id as string };
}

async function signedIn(browser: Browser, baseURL: string | undefined, email: string): Promise<BrowserContext> {
  const context = await browser.newContext({ baseURL, extraHTTPHeaders: { Authorization: `Bearer test:${email}` } });
  expect((await context.request.get('/api/me')).status()).toBe(200);
  return context;
}
