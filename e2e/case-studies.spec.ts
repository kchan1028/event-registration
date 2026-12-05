import { expect, test, type Page } from './fixtures';
import { parseCsv } from '../src/shared/csv';
import type { CheckInList, CheckInRider } from '../src/shared/checkin';
import type { StartLists } from '../src/server/startlists';
import type { OrderView } from '../src/server/orders';
import { buildBerkeleyOmniumEvent } from '../src/shared/berkeleyOmnium';
import { rolePage } from './rehearsals/roles';
import { publishReviewed } from './support/publish';
import { expectedRider } from './support/license';

interface WeekendCase {
  eventId: string;
  roadCode: string;
  criteriumCode: string;
  total: string;
  prepareCloseOut?: (order: OrderView) => Promise<void>;
}

async function closeOutWeekend(page: Page, { eventId, roadCode, criteriumCode, total, prepareCloseOut }: WeekendCase) {
  await page.goto(`/#/register/${eventId}`);
  await page.getByLabel('Racing age').fill('40');
  await page.getByLabel('License category').selectOption('3');
  await page.getByLabel(/I want the/).check();
  await page.getByRole('checkbox', { name: new RegExp(roadCode) }).click();
  await expect(page.locator('.error-summary')).toHaveCount(0);
  await page.getByRole('button', { name: 'Continue to racer details' }).click();
  await expect(page.locator('.error-summary')).toContainText('needs an entry in every included race');
  await page.getByRole('checkbox', { name: new RegExp(criteriumCode) }).click();
  await expect(page.locator('.tray .quote__total')).toHaveText(`Total${total}`);
  await page.getByRole('button', { name: 'Continue to racer details' }).click();

  await page.getByLabel('First name (required)').fill('Ávery');
  await page.getByLabel('Last name (required)').fill('Example-Longname');
  await page.getByLabel('Email for the receipt (required)').fill('avery@example.test');
  await page.getByLabel('Contact name').fill('Jordan Example');
  await page.getByLabel('Contact phone').fill('202-555-0188');
  await page.getByRole('button', { name: 'Continue to the waiver' }).click();
  const waiverRead = page.getByLabel('I have read the whole waiver');
  const waiverText = page.getByLabel('Waiver text. Scroll to the end to enable signing.');
  const needsScroll = await waiverText.evaluate((element) => element.scrollHeight > element.clientHeight + 4);
  if (needsScroll) await waiverText.press('End');
  await expect(waiverRead).toBeChecked();
  await page.getByLabel(/Type your full name to sign/).fill('Ávery Example-Longname');
  await page.getByLabel(/agree to this waiver/).check();
  await page.getByRole('button', { name: 'Sign and review the order' }).click();
  await page.getByRole('button', { name: 'Simulate a declined payment' }).click();
  await expect(page.getByRole('alert')).toContainText('declined');
  await page.getByRole('button', { name: /Complete simulated payment/ }).click();
  await expect(page.getByRole('heading', { name: 'You’re entered' })).toBeVisible();
  await expect(page.locator('.done__entry').first()).toContainText('License needs review');

  await page.goto(`/#/events/${eventId}/registrations`);
  await expect(page.getByRole('link', { name: 'Download entries (CSV)' })).toBeVisible();
  await expect(page.getByRole('link', { name: 'Download ledger (CSV)' })).toBeVisible();
  const order = page.getByRole('list', { name: 'Registrations', exact: true })
    .getByRole('listitem').filter({ hasText: 'Ávery Example-Longname' });
  await order.getByRole('button', { name: 'Review license' }).first().click();
  await order.getByRole('button', { name: 'Mark reviewed' }).click();
  await page.getByRole('button', { name: /^All/ }).click();
  await expect(order).toContainText('License reviewed');

  await test.step('close out the fictional weekend', async () => {
    const orders: OrderView[] = await (await page.request.get(`/api/events/${eventId}/orders`)).json();
    const weekend = orders.find((o) => o.rider.firstName === 'Ávery')!;
    expect(weekend.entries).toHaveLength(2);
    await prepareCloseOut?.(weekend);
    for (const entry of weekend.entries.filter((e) => !e.licenseReviewed)) {
      expect((await page.request.post(`/api/order-entries/${entry.id}/license-review`, { data: { note: 'Fictional second-day license review for local rehearsal', expectedRider: expectedRider(weekend.rider) } })).status()).toBe(200);
    }
    expect((await page.request.put(`/api/events/${eventId}/bib-settings`, { data: { scope: 'weekend', ranges: [{ scope: 'weekend', first: 100, last: 199 }] } })).status()).toBe(200);
    const first: CheckInList = await (await page.request.get(`/api/events/${eventId}/check-in`)).json();
    expect(new Set(weekend.entries.map((entry) => entry.dayId)).size).toBe(2);
    expect(first.days).toHaveLength(2);
    const batch = { dayId: first.dayId, orderIds: [weekend.id] };
    const preview = await page.request.post(`/api/events/${eventId}/bibs/preview`, { data: batch });
    expect(preview.ok()).toBe(true);
    const { fingerprint } = await preview.json();
    expect((await page.request.post(`/api/events/${eventId}/bibs/apply`, { data: { ...batch, fingerprint } })).ok()).toBe(true);
    for (const day of first.days) {
      const list: CheckInList = await (await page.request.get(`/api/events/${eventId}/check-in?day=${day.id}`)).json();
      expect(list.riders.find((r) => r.orderId === weekend.id)).toMatchObject({ bib: 100, result: { ready: true } });
      const checked = await page.request.post(`/api/events/${eventId}/check-in/${weekend.id}`, { data: { dayId: day.id, bib: null } });
      expect(checked.status()).toBe(200);
      const original: CheckInRider = await checked.json();
      expect(original.bib).toBe(100);
      const repeated = await page.request.post(`/api/events/${eventId}/check-in/${weekend.id}`, { data: { dayId: day.id, bib: null } });
      expect(repeated.status()).toBe(200);
      expect(await repeated.json()).toMatchObject({ bib: 100, checkedInAt: original.checkedInAt });
    }
    const currentCsv = await page.request.get(`/api/events/${eventId}/start-lists/all/csv`);
    expect(currentCsv.status()).toBe(200);
    const [header, ...rows] = parseCsv(await currentCsv.text());
    const ours = rows.filter((r) => r[header.indexOf('rider_id')] === weekend.id);
    expect(ours.map((row) => row[header.indexOf('entry_id')]).sort()).toEqual(weekend.entries.map((entry) => entry.id).sort());
    for (const row of ours) {
      expect(row[header.indexOf('bib')]).toBe('100');
      expect(row[header.indexOf('checked_in')]).toBe('Y');
    }
    const overviewUrl = `/api/events/${eventId}/start-lists`;
    const overviewResponse = await page.request.get(overviewUrl);
    expect(overviewResponse.status()).toBe(200);
    const overview: Awaited<ReturnType<StartLists['overview']>> = await overviewResponse.json();
    const riderRaces = overview.races.filter((race) => race.rows.some((row) => row.riderId === weekend.id));
    expect(riderRaces).toHaveLength(2);
    const copies = [];
    for (const race of riderRaces) {
      const path = `${overviewUrl}/${race.raceId}`;
      const snapshot = await page.request.post(`${path}/lock`);
      expect(snapshot.status()).toBe(201);
      const { version } = await snapshot.json();
      const url = `${path}/csv?snapshot=${version}`;
      const csv = await page.request.get(url);
      expect(csv.status()).toBe(200);
      const contents = await csv.text();
      const [columns, ...snapshotRows] = parseCsv(contents);
      const entryRows = snapshotRows.filter((row) => row[columns.indexOf('rider_id')] === weekend.id);
      expect(entryRows.map((row) => row[columns.indexOf('bib')])).toEqual(['100']);
      copies.push({ url, contents });
    }

    const [, secondDay] = [...first.days].sort((a, b) => a.date.localeCompare(b.date));
    const withdrawn = weekend.entries.find((entry) => entry.dayId === secondDay.id)!;
    const retained = weekend.entries.find((entry) => entry.id !== withdrawn.id)!;
    expect((await page.request.post(`/api/order-entries/${withdrawn.id}/withdraw`, { data: { reason: 'Fictional second-day withdrawal after desk rehearsal' } })).status()).toBe(200);
    const refund = await page.request.post(`/api/orders/${weekend.id}/refunds`, { data: { clientRequestId: crypto.randomUUID(), entryId: withdrawn.id, amountCents: 1000, reason: 'Fictional partial refund for local close-out' } });
    expect(refund.status()).toBe(200);
    const refunded: OrderView = await refund.json();
    expect(refunded.entries.find((e) => e.id === withdrawn.id)?.status).toBe('withdrawn');
    expect(refunded.entries.find((e) => e.id === retained.id)?.status).toBe('confirmed');
    const latest = await page.request.get(`/api/events/${eventId}/start-lists/all/csv`);
    expect(latest.status()).toBe(200);
    const [latestHeader, ...latestRows] = parseCsv(await latest.text());
    const remaining = latestRows.filter((row) => row[latestHeader.indexOf('rider_id')] === weekend.id);
    expect(remaining.map((row) => ({
      entryId: row[latestHeader.indexOf('entry_id')],
      bib: row[latestHeader.indexOf('bib')],
      checkedIn: row[latestHeader.indexOf('checked_in')],
    }))).toEqual([{ entryId: retained.id, bib: '100', checkedIn: 'Y' }]);
    const revisedResponse = await page.request.get(overviewUrl);
    expect(revisedResponse.status()).toBe(200);
    const revised: typeof overview = await revisedResponse.json();
    expect(revised.races.flatMap((race) => race.changesSinceLock?.removed.map((row) => row.entryId) ?? [])).toEqual([withdrawn.id]);
    for (const race of revised.races.filter((race) => riderRaces.some((original) => original.raceId === race.raceId))) {
      expect(race.changesSinceLock).toMatchObject({ added: [], changed: [] });
    }
    const ledger = await page.request.get(`/api/events/${eventId}/exports/ledger.csv`);
    expect(ledger.status()).toBe(200);
    const [ledgerHeader, ...ledgerRows] = parseCsv(await ledger.text());
    expect(ledgerRows.filter((r) => r[ledgerHeader.indexOf('order_number')] === weekend.orderNumber && r[ledgerHeader.indexOf('kind')] === 'refund').map((r) => r[ledgerHeader.indexOf('amount')])).toEqual(['-10']);
    const reconciliation = await page.request.get(`/api/events/${eventId}/exports/reconciliation.csv`);
    expect(reconciliation.status()).toBe(200);
    const [reconciliationHeader, ...reconciliationRows] = parseCsv(await reconciliation.text());
    const evidence = reconciliationRows
      .filter((row) => row[reconciliationHeader.indexOf('order_id')] === weekend.id)
      .map((row) => Object.fromEntries(reconciliationHeader.map((column, index) => [column, row[index]])));
    expect(evidence).toHaveLength(3);
    for (const record of evidence) {
      expect(record).toMatchObject({
        basis: 'local_record_not_provider_settlement',
        order_number: weekend.orderNumber,
        order_total_cents: String(weekend.totalCents),
        provider: 'simulated',
      });
    }
    expect(evidence.filter((record) => record.record_kind === 'payment_attempt').map((record) => record.result_status).sort())
      .toEqual(['confirmed', 'payment_failed']);
    expect(evidence.find((record) => record.record_kind === 'refund')).toMatchObject({
      entry_id: withdrawn.id, amount_cents: '1000', result_status: 'succeeded',
    });
    for (const copy of copies) {
      const frozen = await page.request.get(copy.url);
      expect(frozen.status()).toBe(200);
      expect(await frozen.text()).toBe(copy.contents);
    }
  });
}

test('generated omnium supports a complete rider purchase and organizer recovery journey', async ({ page }) => {
  const seeded = await page.request.post('/api/demo/case-studies/omnium');
  expect([200, 201]).toContain(seeded.status());
  await closeOutWeekend(page, {
    eventId: 'evt_demo_case_omnium', roadCode: 'DRW-RR-M35', criteriumCode: 'DRW-CR-M35', total: '$80.25',
  });
});

test('Berkeley $130 package closes out across both race days', async ({ page, browser, baseURL }, testInfo) => {
  const org = await page.request.post('/api/organizations', { data: { name: 'Fictional Berkeley Rehearsal' } });
  expect(org.status()).toBe(201);
  const { id: organizationId } = await org.json();
  const draft = await page.request.post(`/api/organizations/${organizationId}/events`, {
    data: { name: 'Fictional Berkeley Rehearsal', template: 'road_race', startDate: '2027-04-04', timeZone: 'America/Los_Angeles' },
  });
  expect(draft.status()).toBe(201);
  const { id: eventId, revision } = await draft.json();
  const eventUrl = `/api/events/${eventId}`;
  const { config } = buildBerkeleyOmniumEvent();
  const category = (code: string) => config.categories.find((row) => row.timingCode === code)!;
  const road = category('RR-M35-34');
  const criterium = category('CR-M35-34');
  const alternate = category('CR-M50-34');
  expect(alternate.startGroupId).toBe(criterium.startGroupId);
  config.startGroups.find((group) => group.id === criterium.startGroupId)!.fieldLimit = 2;
  const save = await page.request.put(`${eventUrl}/config`, { data: { config, revision } });
  expect(save.status(), await save.text()).toBe(200);
  expect((await publishReviewed(page.request, eventUrl, { acknowledgeWarnings: true })).status()).toBe(200);

  await closeOutWeekend(page, {
    eventId, roadCode: road.timingCode, criteriumCode: criterium.timingCode, total: '$130',
    prepareCloseOut: async (weekend) => {
      await test.step('admit separate day entries, enforce the shared start limit, and move the road entry', async () => {
        async function reserve(firstName: string, categoryIds: string[], bundleIntent?: string) {
          const email = `${firstName.toLowerCase()}@example.test`;
          const headers = { Authorization: `Bearer test:${email}` };
          const result = await page.request.post(`/api/rider/events/${eventId}/orders`, {
            headers,
            data: {
              categoryIds, bundleIntent, clientRequestId: crypto.randomUUID(),
              rider: {
                firstName, lastName: 'Example', email, team: '', racingAge: 52,
                licenseCategory: '3', licenseType: 'annual', competitionClass: 'men',
                collegiateDivision: null, guardian: null, emergencyContact: { name: 'Pat Example', phone: '202-555-0188' },
              },
              waiver: { version: config.registration.waiverVersion, read: true, agreed: true, signatureName: `${firstName} Example`, signerRole: 'rider' },
            },
          });
          return { result, headers };
        }

        for (const [firstName, categoryId, totalCents] of [['Saturday', road.id, 8000], ['Sunday', alternate.id, 6000]] as const) {
          const { result, headers } = await reserve(firstName, [categoryId]);
          expect(result.status(), await result.text()).toBe(201);
          const { id } = await result.json();
          const paid = await page.request.post(`/api/orders/${id}/payment`, {
            headers, data: { attemptId: crypto.randomUUID(), outcome: 'success' },
          });
          expect(paid.ok(), await paid.text()).toBe(true);
          expect(await paid.json()).toMatchObject({ status: 'confirmed', totalCents, entries: [expect.objectContaining({ categoryId })] });
        }

        const { result, headers } = await reserve('Overflow', [road.id, criterium.id], config.registration.bundles[0].id);
        expect(result.status(), await result.text()).toBe(409);
        expect(await result.text()).toContain('Nothing was held');
        expect(await (await page.request.get('/api/rider/registrations', { headers })).json()).toEqual([]);

        const entry = weekend.entries.find((row) => row.categoryId === road.id)!;
        const target = category('RR-M35-123');
        const transfer = await page.request.post(`/api/order-entries/${entry.id}/transfer`, {
          data: { toCategoryId: target.id, reason: 'Fictional rider requested the earlier field' },
        });
        expect(transfer.ok(), await transfer.text()).toBe(true);
        const moved = (await (await page.request.get(`${eventUrl}/orders`)).json() as OrderView[]).find((order) => order.id === weekend.id);
        expect(moved).toMatchObject({
          totalCents: 13000,
          entries: expect.arrayContaining([expect.objectContaining({ id: entry.id, categoryId: target.id, amountPaidCents: entry.amountPaidCents })]),
        });
      });
    },
  });

  const finance = await page.request.get(`${eventUrl}/exports/finance-summary.csv`);
  expect(finance.ok()).toBe(true);
  const [, ...rows] = parseCsv(await finance.text());
  const dayEntries = rows.filter((row) => row[2] === 'day' && row[5] === 'entries');
  expect(dayEntries.map((row) => [row[3], row[6]])).toEqual(config.days.map((day, index) => [day.id, index === 0 ? '2' : '1']));
  const money = Object.fromEntries(rows.filter((row) => row[7] === 'usd_cents').map((row) => [row[5], row[6]]));
  expect(money).toMatchObject({ discount: '1000', received: '27000', refunded: '1000', net: '26000' });
  const purchaseDays = rows.filter((row) => row[2] === 'purchase_day' && row[5] === 'confirmed_entry_charges');
  expect(purchaseDays.map((row) => row[3]).sort()).toEqual(config.days.map((day) => day.id).sort());
  expect(purchaseDays.reduce((sum, row) => sum + Number(row[6]), 0)).toBe(27000);
  expect(rows.filter((row) => row[2] === 'purchase_day' && row[5] === 'confirmed_entry_discounts')
    .reduce((sum, row) => sum + Number(row[6]), 0)).toBe(1000);
  expect(rows.filter((row) => row[2] === 'purchase_day' && row[5] === 'linked_entry_refunds')
    .map((row) => [row[3], row[6]]).sort()).toEqual([[config.days[0].id, '0'], [config.days[1].id, '1000']].sort());

  for (const scope of ['purchase_day', 'purchase_race']) {
    const byScope = rows.filter((row) => row[2] === scope && row[5] === 'entry_charges_less_linked_refunds');
    expect(byScope.length).toBeGreaterThan(1);
    expect(byScope.reduce((sum, row) => sum + Number(row[6]), 0)).toBe(Number(money.net));
  }

  await test.step('hand the closed-out Berkeley event to a successor and publish its next edition', async () => {
    const email = 'berkeley.successor@example.test';
    const successor = await rolePage(browser, baseURL, email);
    const team = `/api/organizations/${organizationId}`;
    try {
      const next = successor.page;
      await next.goto('/');
      await expect(next.getByRole('heading', { name: 'Your organizations' })).toBeVisible();
      expect((await next.request.get(`${eventUrl}/exports/finance-summary.csv`)).status()).toBe(404);
      expect((await page.request.post(`${team}/members`, { data: { email, role: 'registration_manager' } })).ok()).toBe(true);
      expect((await page.request.post(`${team}/ownership-transfer`, { data: { email } })).ok()).toBe(true);

      const inherited = await next.request.get(`${eventUrl}/exports/finance-summary.csv`);
      expect(inherited.ok()).toBe(true);
      expect(parseCsv(await inherited.text()).slice(1).map((row) => row.slice(1))).toEqual(rows.map((row) => row.slice(1)));

      await next.goto(`/#/events/${eventId}/setup`);
      await next.getByLabel('Name of the new event').fill('Fictional Berkeley Next Edition');
      await next.getByRole('button', { name: 'Copy as next edition' }).click();
      await expect(next.getByLabel('Event name')).toHaveValue('Fictional Berkeley Next Edition');
      await expect(next.getByRole('region', { name: 'Review this copy before publishing' })).toBeVisible();
      const copyId = /#\/events\/([^/]+)\/setup$/.exec(next.url())![1];
      const copyUrl = `/api/events/${copyId}`;
      expect(await (await next.request.get(`${copyUrl}/orders`)).json()).toEqual([]);
      await next.getByLabel('Venue').fill('Fictional next-edition venue');
      await expect.poll(async () => {
        const { config: draft } = await (await next.request.get(copyUrl)).json();
        return draft.event.venue;
      }).toBe('Fictional next-edition venue');
      await next.goto(`/#/events/${copyId}/publish`);
      await expect(next.getByRole('region', { name: 'Review this copy before publishing' })).toBeVisible();
      await next.screenshot({ path: testInfo.outputPath('berkeley-successor-review.png') });
      const publication = await publishReviewed(next.request, copyUrl, { acknowledgeWarnings: true, acknowledgeCopiedReview: true });
      expect(publication.status(), await publication.text()).toBe(200);
      const { config: original } = await (await next.request.get(eventUrl)).json();
      expect(original.event.venue).toBe(config.event.venue);
    } finally {
      await successor.close();
    }
  });
});

test('generated empty and large cases remain usable organizer states', async ({ page }) => {
  expect([200, 201]).toContain((await page.request.post('/api/demo/case-studies/empty-event')).status());
  expect([200, 201]).toContain((await page.request.post('/api/demo/case-studies/large-event')).status());

  await page.goto('/#/events/evt_demo_case_empty/schedule');
  await expect(page.getByRole('button', { name: 'Add category' })).toBeVisible();
  await expect(page.locator('.cat-row')).toHaveCount(0);

  await page.goto('/#/events/evt_demo_case_large/schedule');
  await expect(page.locator('.cat-row')).toHaveCount(120);
  await expect(page.getByRole('button', { name: 'Élite women, novice riders, collegiate riders, and open field with a deliberately long category name', exact: true })).toBeVisible();
});
