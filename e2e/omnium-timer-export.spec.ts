// @covers src/server/startlists.ts
// @covers src/shared/startlist.ts
import { parseCsv } from '../src/shared/csv';
import { expect, test, type Page } from './fixtures';
import { publishReviewed } from './support/publish';

/**
 * Start-list timer export (product.md "Omnium and stage-race setup"). overall_code is the nomination code
 * on the nominated entries of an order whose latest review accepted it, and blank otherwise. A saved snapshot
 * keeps the value from when it was saved. No points or results are written.
 */

const CODE = 'BERKELEY-OMNIUM';

type ExportRow = { overall: string; checkedIn: string };
type HeldOrder = { id: string; entries: { id: string; categoryId: string }[] };

const rider = (firstName: string, email: string) => ({
  firstName,
  lastName: 'Fictional',
  email,
  team: '',
  racingAge: 40,
  licenseCategory: '3',
  licenseType: 'annual',
  competitionClass: 'men',
  collegiateDivision: null,
  guardian: null,
  emergencyContact: { name: 'Pat Fictional', phone: '555-555-0199' },
});

async function publishedOmnium(page: Page) {
  const created = await page.request.post('/api/demo/berkeley-omnium');
  expect(created.status(), await created.text()).toBe(201);
  const { eventId, organizationId } = await created.json() as { eventId: string; organizationId: string };
  const eventUrl = `/api/events/${eventId}`;
  expect((await publishReviewed(page.request, eventUrl, { acknowledgeWarnings: true })).status()).toBe(200);
  const { config } = await (await page.request.get(eventUrl)).json() as {
    config: {
      categories: { id: string; timingCode: string }[];
      races: { id: string; name: string; discipline: string }[];
      registration: { waiverVersion: number; bundles: { id: string; omnium?: { code: string; label: string } }[] };
    };
  };
  const bundle = config.registration.bundles[0];
  expect(bundle?.omnium).toEqual({ code: CODE, label: 'Berkeley Omnium podium' });
  const categoryId = (code: string) => {
    const category = config.categories.find((row) => row.timingCode === code);
    expect(category, code).toBeTruthy();
    return category!.id;
  };
  const race = (discipline: string) => {
    const match = config.races.find((row) => row.discipline === discipline);
    expect(match, discipline).toBeTruthy();
    return match!;
  };
  return { eventId, organizationId, nominationsUrl: `${eventUrl}/omnium-nominations`, waiverVersion: config.registration.waiverVersion, bundleId: bundle.id, categoryId, race };
}

async function place(page: Page, event: Awaited<ReturnType<typeof publishedOmnium>>, key: string, categoryIds: string[], person: ReturnType<typeof rider>, bundle = true) {
  const created = await page.request.post(`/api/rider/events/${event.eventId}/orders`, { data: {
    clientRequestId: `export-${key}`,
    categoryIds,
    ...(bundle ? { bundleIntent: event.bundleId } : {}),
    rider: person,
    waiver: { version: event.waiverVersion, read: true, agreed: true, signatureName: `${person.firstName} Fictional`, signerRole: 'rider' },
  } });
  expect(created.status(), await created.text()).toBe(201);
  const held = await created.json() as HeldOrder;
  const paid = await page.request.post(`/api/orders/${held.id}/payment`, { data: { attemptId: `export-pay-${key}`, outcome: 'success' } });
  expect(paid.status(), await paid.text()).toBe(200);
  return paid.json() as Promise<HeldOrder>;
}

function entryId(order: HeldOrder, categoryId: string) {
  const entry = order.entries.find((row) => row.categoryId === categoryId);
  expect(entry, categoryId).toBeTruthy();
  return entry!.id;
}

async function decide(page: Page, event: Awaited<ReturnType<typeof publishedOmnium>>, orderId: string, decision: 'accepted' | 'declined', reason: string) {
  const response = await page.request.post(`${event.nominationsUrl}/${orderId}/review`, { data: { decision, reason } });
  expect(response.status(), await response.text()).toBe(200);
}

function parseExport(body: string) {
  const [header, ...rows] = parseCsv(body);
  const overall = header.indexOf('overall_code');
  expect(header.join(',')).toContain('overall_code');
  expect(overall).toBe(header.indexOf('checked_in') + 1);
  expect(header.indexOf('entry_id')).toBe(overall + 1);
  const entry = header.indexOf('entry_id');
  const checked = header.indexOf('checked_in');
  return new Map(rows.map((row) => [row[entry], { overall: row[overall], checkedIn: row[checked] } satisfies ExportRow]));
}

async function fetchExport(page: Page, eventId: string, raceId: string, options?: { snapshot?: number; email?: string }) {
  const query = options?.snapshot === undefined ? '' : `?snapshot=${options.snapshot}`;
  const headers = options?.email ? { Authorization: `Bearer test:${options.email}` } : undefined;
  const response = await page.request.get(`/api/events/${eventId}/start-lists/${raceId}/csv${query}`, { headers });
  const body = await response.text();
  expect(response.status(), body).toBe(200);
  return parseExport(body);
}

/** Current start-list rows, shaped like the CSV so the screen's data and the file can be compared. */
async function listed(page: Page, eventId: string, raceId: string) {
  const response = await page.request.get(`/api/events/${eventId}/start-lists`);
  const body = await response.text();
  expect(response.status(), body).toBe(200);
  const overview = JSON.parse(body) as { races: { raceId: string; rows: { entryId: string; overallCode?: string; checkedIn: boolean }[] }[] };
  const race = overview.races.find((row) => row.raceId === raceId);
  expect(race, raceId).toBeTruthy();
  return new Map(race!.rows.map((row) => [row.entryId, { overall: row.overallCode === undefined ? 'missing' : row.overallCode, checkedIn: row.checkedIn ? 'Y' : 'N' } satisfies ExportRow]));
}

function expectRows(rows: Map<string, ExportRow>, ours: Record<string, string>) {
  for (const [entryId, code] of Object.entries(ours)) {
    expect(rows.get(entryId), entryId).toEqual({ overall: code, checkedIn: 'N' });
  }
  const stamped = [...rows].filter(([, row]) => row.overall !== '').map(([id]) => id).sort();
  expect(stamped).toEqual(Object.entries(ours).filter(([, code]) => code !== '').map(([id]) => id).sort());
}

test('the timer export carries the omnium code only for an accepted nomination', { tag: '@smoke' }, async ({ page }) => {
  const event = await publishedOmnium(page);
  const roadCategory = event.categoryId('RR-M35-34');
  const critCategory = event.categoryId('CR-M35-34');
  const road = event.race('road_race');
  const crit = event.race('criterium');
  const accepted = await place(page, event, 'accepted', [roadCategory, critCategory], rider('Avery', 'avery.export@example.test'));
  const waiting = await place(page, event, 'waiting', [roadCategory, critCategory], rider('Casey', 'casey.export@example.test'));
  const single = await place(page, event, 'single', [event.categoryId('RR-E3')], rider('Blake', 'blake.export@example.test'), false);
  const averyRoad = entryId(accepted, roadCategory);
  const averyCrit = entryId(accepted, critCategory);
  const caseyRoad = entryId(waiting, roadCategory);
  const caseyCrit = entryId(waiting, critCategory);
  const blake = entryId(single, event.categoryId('RR-E3'));
  const blank = { [averyRoad]: '', [caseyRoad]: '', [blake]: '' };
  const acceptedRoad = { ...blank, [averyRoad]: CODE };
  const blankCrit = { [averyCrit]: '', [caseyCrit]: '' };
  const acceptedCrit = { ...blankCrit, [averyCrit]: CODE };

  expectRows(await fetchExport(page, event.eventId, road.id), blank);
  expectRows(await fetchExport(page, event.eventId, crit.id), blankCrit);
  expectRows(await fetchExport(page, event.eventId, 'all'), { ...blank, ...blankCrit });
  expectRows(await listed(page, event.eventId, road.id), blank);

  await decide(page, event, accepted.id, 'accepted', 'Both races entered in the masters field');
  expectRows(await fetchExport(page, event.eventId, road.id), acceptedRoad);
  expectRows(await fetchExport(page, event.eventId, crit.id), acceptedCrit);
  expectRows(await fetchExport(page, event.eventId, 'all'), { ...acceptedRoad, ...acceptedCrit });
  expectRows(await listed(page, event.eventId, road.id), acceptedRoad);
  expectRows(await listed(page, event.eventId, crit.id), acceptedCrit);

  await page.goto(`/#/events/${event.eventId}/startlists`);
  await expect(page.getByRole('heading', { name: 'Start lists and timer export', exact: true })).toBeVisible();
  await page.getByRole('radio', { name: road.name, exact: true }).check();
  const download = page.waitForResponse((response) => response.url().includes(`/start-lists/${road.id}/csv`) && !response.url().includes('snapshot=') && response.request().method() === 'GET');
  await page.getByRole('link', { name: `Download ${road.name} CSV`, exact: true }).click();
  const downloaded = await download;
  const file = await downloaded.text();
  expect(downloaded.status(), file).toBe(200);
  expectRows(parseExport(file), acceptedRoad);

  const timer = 'omnium.timer.export@example.test';
  expect((await page.request.post(`/api/organizations/${event.organizationId}/members`, { data: { email: timer, role: 'timer_export' } })).status()).toBe(200);
  expectRows(await fetchExport(page, event.eventId, 'all', { email: timer }), { ...acceptedRoad, ...acceptedCrit });

  await decide(page, event, accepted.id, 'declined', 'Nomination withdrawn after review');
  expectRows(await fetchExport(page, event.eventId, 'all'), { ...blank, ...blankCrit });
  expectRows(await listed(page, event.eventId, crit.id), blankCrit);
});

test('a saved start list keeps the omnium code from when it was saved', async ({ page }) => {
  const event = await publishedOmnium(page);
  const roadCategory = event.categoryId('RR-M35-34');
  const critCategory = event.categoryId('CR-M35-34');
  const road = event.race('road_race');
  const crit = event.race('criterium');
  const accepted = await place(page, event, 'snapshot', [roadCategory, critCategory], rider('Avery', 'avery.snapshot@example.test'));
  const other = await place(page, event, 'snapshot-other', [roadCategory, critCategory], rider('Casey', 'casey.snapshot@example.test'));
  const averyRoad = entryId(accepted, roadCategory);
  const averyCrit = entryId(accepted, critCategory);
  const caseyRoad = entryId(other, roadCategory);
  const caseyCrit = entryId(other, critCategory);
  const before = { [averyRoad]: '', [caseyRoad]: '' };
  const after = { ...before, [averyRoad]: CODE };

  const first = await page.request.post(`/api/events/${event.eventId}/start-lists/${road.id}/snapshots`);
  const firstBody = await first.text();
  expect(first.status(), firstBody).toBe(201);
  const savedBefore = (JSON.parse(firstBody) as { version: number }).version;

  await decide(page, event, accepted.id, 'accepted', 'Both races entered');
  expectRows(await fetchExport(page, event.eventId, road.id), after);
  expectRows(await fetchExport(page, event.eventId, road.id, { snapshot: savedBefore }), before);

  const withdrawn = await page.request.post(`/api/order-entries/${averyCrit}/withdraw`, { data: { reason: 'Fictional criterium withdrawal after the nomination was accepted' } });
  expect(withdrawn.status(), await withdrawn.text()).toBe(200);
  const critNow = await fetchExport(page, event.eventId, crit.id);
  expect(critNow.has(averyCrit)).toBe(false);
  expectRows(critNow, { [caseyCrit]: '' });
  expectRows(await fetchExport(page, event.eventId, road.id), after);
  const everyRace = await fetchExport(page, event.eventId, 'all');
  expect(everyRace.has(averyCrit)).toBe(false);
  expectRows(everyRace, { ...after, [caseyCrit]: '' });

  const second = await page.request.post(`/api/events/${event.eventId}/start-lists/${road.id}/snapshots`);
  const secondBody = await second.text();
  expect(second.status(), secondBody).toBe(201);
  const savedAccepted = (JSON.parse(secondBody) as { version: number }).version;

  await decide(page, event, accepted.id, 'declined', 'Changed after the list was saved');
  expectRows(await fetchExport(page, event.eventId, road.id), before);
  expectRows(await fetchExport(page, event.eventId, road.id, { snapshot: savedAccepted }), after);
  expectRows(await fetchExport(page, event.eventId, road.id, { snapshot: savedBefore }), before);

  await decide(page, event, accepted.id, 'accepted', 'Accepted again for the road race');
  expectRows(await fetchExport(page, event.eventId, road.id), after);
  expectRows(await fetchExport(page, event.eventId, road.id, { snapshot: savedBefore }), before);
  expectRows(await listed(page, event.eventId, road.id), after);
});
