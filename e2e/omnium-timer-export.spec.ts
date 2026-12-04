// @covers src/server/startlists.ts
// @covers src/shared/startlist.ts
import { configFromTemplate, newCategory, newId } from '../src/shared/factory';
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
type HeldOrder = { id: string; totalCents: number; entries: { id: string; categoryId: string }[] };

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
      registration: { waiverVersion: string; bundles: { id: string; omnium?: { code: string; label: string } }[] };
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

type CheckoutEvent = Pick<Awaited<ReturnType<typeof publishedOmnium>>, 'eventId' | 'bundleId' | 'waiverVersion'>;

function reserve(page: Page, event: CheckoutEvent, key: string, categoryIds: string[], person: ReturnType<typeof rider>, bundle = true) {
  return page.request.post(`/api/rider/events/${event.eventId}/orders`, { data: {
    clientRequestId: `export-${key}`,
    categoryIds,
    ...(bundle ? { bundleIntent: event.bundleId } : {}),
    rider: person,
    waiver: { version: event.waiverVersion, read: true, agreed: true, signatureName: `${person.firstName} Fictional`, signerRole: 'rider' },
  } });
}

async function place(page: Page, event: CheckoutEvent, key: string, categoryIds: string[], person: ReturnType<typeof rider>, bundle = true) {
  const created = await reserve(page, event, key, categoryIds, person, bundle);
  expect(created.status(), await created.text()).toBe(201);
  const held = await created.json() as HeldOrder;
  const paid = await page.request.post(`/api/orders/${held.id}/payment`, { data: { attemptId: `export-pay-${key}-${held.id}`.slice(0, 64), outcome: 'success' } });
  expect(paid.status(), await paid.text()).toBe(200);
  return paid.json() as Promise<HeldOrder>;
}

function entryId(order: HeldOrder, categoryId: string) {
  const entry = order.entries.find((row) => row.categoryId === categoryId);
  expect(entry, categoryId).toBeTruthy();
  return entry!.id;
}

async function decide(page: Page, event: { nominationsUrl: string }, orderId: string, decision: 'accepted' | 'declined', reason: string) {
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

test('a fictional three-day $160 package reserves all stages and exports the reviewed overall code', async ({ page }) => {
  const input = {
    name: 'Fictional Three-Day Stage Race', template: 'road_race' as const,
    startDate: '2027-05-07', timeZone: 'America/Los_Angeles', venue: 'Fictional course',
  };
  const org = await page.request.post('/api/organizations', { data: { name: input.name } });
  expect(org.status(), await org.text()).toBe(201);
  const { id: organizationId } = await org.json() as { id: string };
  const draft = await page.request.post(`/api/organizations/${organizationId}/events`, { data: input });
  expect(draft.status(), await draft.text()).toBe(201);
  const { id: eventId, revision } = await draft.json() as { id: string; revision: number };
  const eventUrl = `/api/events/${eventId}`;

  const config = configFromTemplate(input);
  config.event.isDemo = true;
  config.registration.waiverText = 'Fictional waiver for automated verification.';
  config.registration.waiverVersion = 'stage-test-1';
  const stages = [
    { discipline: 'time_trial', name: 'Individual time trial', code: 'STAGE-TT', date: '2027-05-07', price: 5000, miles: 10 },
    { discipline: 'road_race', name: 'Road race', code: 'STAGE-RR', date: '2027-05-08', price: 8000, miles: 40 },
    { discipline: 'criterium', name: 'Criterium', code: 'STAGE-CR', date: '2027-05-09', price: 6000, miles: null },
  ] as const;
  config.days = [];
  config.races = [];
  config.displayGroups = [];
  for (const stage of stages) {
    const dayId = newId('day');
    const raceId = newId('race');
    const startGroupId = newId('sg');
    config.days.push({ id: dayId, date: stage.date, label: stage.name });
    config.races.push({ id: raceId, dayId, name: stage.name, discipline: stage.discipline, course: '' });
    config.startGroups.push({
      id: startGroupId, raceId, name: stage.name, startTime: '09:00', stagingTime: null,
      fieldLimit: stage.discipline === 'time_trial' ? 2 : 10,
      intervalSeconds: stage.discipline === 'time_trial' ? 30 : null,
    });
    const category = newCategory(config, raceId);
    config.categories.push({
      ...category, name: 'Open field', timingCode: stage.code, startGroupId,
      classifications: [{ code: stage.code, label: 'Open field' }],
      eligibility: stage.discipline === 'time_trial' ? {
        ...category.eligibility,
        paths: category.eligibility.paths.map((path) => ({ ...path, minAge: 19 })),
      } : category.eligibility,
      length: stage.miles === null ? category.length : {
        kind: 'distance', distance: stage.miles, unit: 'mi', laps: null, partialFinalLap: false,
      },
      pricing: { ...category.pricing, baseCents: stage.price },
    });
  }
  const stageCategoryIds = config.categories.map((category) => category.id);
  const road = config.categories[1];
  const alternateRoad = {
    ...newCategory(config, road.raceId),
    name: 'Alternate road field', timingCode: 'STAGE-RR-ALT', startGroupId: road.startGroupId,
    classifications: [{ code: 'STAGE-RR-ALT', label: 'Alternate road field' }],
    length: road.length,
    pricing: road.pricing,
  };
  config.categories.push(alternateRoad);
  const overallCode = 'FICTIONAL-STAGE';
  const bundleId = newId('bundle');
  config.registration.bundles.push({
    id: bundleId, name: 'Three-stage package', raceIds: config.races.map((race) => race.id),
    categoryCombinations: [stageCategoryIds],
    discountCents: 0, priceCents: 16000, omnium: { code: overallCode, label: 'Overall participation' },
  });
  const save = await page.request.put(`${eventUrl}/config`, { data: { config, revision } });
  expect(save.status(), await save.text()).toBe(200);
  const published = await publishReviewed(page.request, eventUrl, { acknowledgeWarnings: true });
  expect(published.status(), await published.text()).toBe(200);

  const event = { eventId, bundleId, waiverVersion: config.registration.waiverVersion, nominationsUrl: `${eventUrl}/omnium-nominations` };
  const categoryIds = stageCategoryIds;
  const [tt] = config.races;
  const [ttCategoryId, roadCategoryId, criteriumCategoryId] = categoryIds;
  const guardian = { name: 'Pat Fictional', relationship: 'Parent', email: 'pat.stage@example.test', phone: '' };
  const juniorRider = { ...rider('Sam', ''), racingAge: 16, guardian };
  const juniorWaiver = {
    version: event.waiverVersion, read: true, agreed: true, signatureName: guardian.name, signerRole: 'guardian',
  };
  const juniorCheckout = (key: string, selection: string[], bundleIntent?: string) =>
    page.request.post(`/api/rider/events/${eventId}/orders`, { data: {
      clientRequestId: key, categoryIds: selection, bundleIntent, rider: juniorRider, waiver: juniorWaiver,
    } });
  const juniorPackage = await juniorCheckout('junior-all-stages', categoryIds, bundleId);
  expect(juniorPackage.status(), await juniorPackage.text()).toBe(422);

  const unmatched = await reserve(page, event, 'stage-unmapped', [ttCategoryId, alternateRoad.id, criteriumCategoryId], rider('Morgan', 'morgan.stage@example.test'));
  expect(unmatched.status(), await unmatched.text()).toBe(422);
  expect(await unmatched.text()).toContain('Nothing was held');

  const single = await place(page, event, 'stage-single', [ttCategoryId], rider('Robin', 'robin.stage@example.test'), false);
  expect(single.totalCents).toBe(5000);
  const paid = await place(page, event, 'stage-package', categoryIds, rider('Avery', 'avery.stage@example.test'));
  expect(paid.totalCents).toBe(16000);
  expect(paid.entries.map((entry) => entry.categoryId).sort()).toEqual([...categoryIds].sort());

  const rejectedRider = rider('Casey', 'casey.stage@example.test');
  const rejected = await reserve(page, event, 'stage-full', categoryIds, rejectedRider);
  expect(rejected.status(), await rejected.text()).toBe(409);
  expect(await rejected.text()).toContain('Nothing was held');
  const roadOnly = await place(page, event, 'stage-road-only', [roadCategoryId], rejectedRider, false);
  expect(roadOnly.totalCents).toBe(8000);
  const critOnly = await place(page, event, 'stage-crit-only', [criteriumCategoryId], rider('Drew', 'drew.stage@example.test'), false);
  expect(critOnly.totalCents).toBe(6000);

  const schedule = await page.request.get(`${eventUrl}/start-lists/${tt.id}/csv`);
  expect(schedule.status(), await schedule.text()).toBe(200);
  const [header, ...rows] = parseCsv(await schedule.text());
  expect(rows.map((row) => row[header.indexOf('start_time')])).toEqual(['09:00:00', '09:00:30']);

  const exportRows = {
    [entryId(single, ttCategoryId)]: '',
    [entryId(roadOnly, roadCategoryId)]: '',
    [entryId(critOnly, criteriumCategoryId)]: '',
    ...Object.fromEntries(paid.entries.map((entry) => [entry.id, ''])),
  };
  expectRows(await fetchExport(page, eventId, 'all'), exportRows);
  await decide(page, event, paid.id, 'accepted', 'Reviewed all three stage entries');
  for (const [index, race] of config.races.entries()) {
    const standalone = [single, roadOnly, critOnly][index];
    const categoryId = categoryIds[index];
    expectRows(await fetchExport(page, eventId, race.id), {
      [entryId(standalone, categoryId)]: '',
      [entryId(paid, categoryId)]: overallCode,
    });
  }

  await place(page, event, 'stage-unmapped-standalone', [alternateRoad.id], rider('Morgan', 'morgan.stage@example.test'), false);

  const juniorDays = [roadCategoryId, criteriumCategoryId];
  const juniorHold = await juniorCheckout('junior-without-tt', juniorDays);
  expect(juniorHold.status(), await juniorHold.text()).toBe(201);
  const juniorOrder = await juniorHold.json() as HeldOrder;
  expect(juniorOrder.totalCents).toBe(14000);
  const juniorPaid = await page.request.post(`/api/orders/${juniorOrder.id}/payment`, {
    data: { attemptId: `junior-simulated-payment-${juniorOrder.id}`, outcome: 'success' },
  });
  expect(juniorPaid.status(), await juniorPaid.text()).toBe(200);
  const juniorEntries = (await juniorPaid.json() as HeldOrder).entries;
  expect(juniorEntries.map((entry) => entry.categoryId).sort()).toEqual([...juniorDays].sort());
  expectRows(await fetchExport(page, eventId, tt.id), {
    [entryId(single, ttCategoryId)]: '',
    [entryId(paid, ttCategoryId)]: overallCode,
  });
});
