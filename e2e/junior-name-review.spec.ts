// @covers src/shared/riderIdentity.ts
// @covers src/server/identity.ts
// @covers src/server/app.ts
// @covers src/web/api.ts
// @covers src/web/registrations/SameRider.tsx
import pg from 'pg';
import { expect, test, type Page } from './fixtures';
import { publishReviewed } from './support/publish';

function e2eDatabaseUrl(): string {
  const url = new URL(process.env.E2E_DATABASE_URL ?? 'postgres://cyclereg:cyclereg@127.0.0.1:5432/cyclereg_e2e');
  expect(['localhost', '127.0.0.1', '::1', '[::1]']).toContain(url.hostname);
  return url.toString();
}

async function withE2eDb<T>(run: (client: pg.Client) => Promise<T>): Promise<T> {
  const client = new pg.Client({ connectionString: e2eDatabaseUrl() });
  await client.connect();
  try {
    return await run(client);
  } finally {
    await client.end();
  }
}

async function openEvent(page: Page) {
  const { eventId } = await (await page.request.post('/api/demo')).json();
  expect((await publishReviewed(page.request, `/api/events/${eventId}`, { acknowledgeWarnings: true })).status()).toBe(200);
  const { config } = await (await page.request.get(`/api/events/${eventId}`)).json();
  const code = (timingCode: string) => config.categories.find((c: { timingCode: string }) => c.timingCode === timingCode).id as string;
  const waiverVersion = config.registration.waiverVersion as string;
  let n = 0;
  const postOrder = (account: string, data: Record<string, unknown>) =>
    page.request.post(`/api/rider/events/${eventId}/orders`, {
      headers: { Authorization: `Bearer test:${account}` },
      data: { clientRequestId: `junior-cover-${eventId}-${++n}`, ...data },
    });
  const orders = () => page.request.get(`/api/events/${eventId}/orders`).then(async (response) => {
    expect(response.status(), await response.text()).toBe(200);
    return response.json() as Promise<{ id: string; status: string; rider: { racingAge: number; guardian: { email: string } | null }; entries: { code: string; status: string }[] }[]>;
  });
  const suggestions = () => page.request.get(`/api/events/${eventId}/rider-identity`).then(async (response) => {
    expect(response.status(), await response.text()).toBe(200);
    return (await response.json()).suggestions as { a: string; b: string }[];
  });
  return { eventId, code, waiverVersion, postOrder, orders, suggestions };
}

test('an organizer reviews juniors with one name in one category that checkout could not match @smoke', async ({ page }) => {
  const { eventId } = await (await page.request.post('/api/demo')).json();
  expect((await publishReviewed(page.request, `/api/events/${eventId}`, { acknowledgeWarnings: true })).status()).toBe(200);
  const { config } = await (await page.request.get(`/api/events/${eventId}`)).json();
  const code = (timingCode: string) => config.categories.find((c: { timingCode: string }) => c.timingCode === timingCode).id as string;
  let n = 0;
  const enter = async (firstName: string, account: string, category = 'RR-45') => {
    const created = await page.request.post(`/api/rider/events/${eventId}/orders`, {
      headers: { Authorization: `Bearer test:${account}` },
      data: {
        clientRequestId: `junior-review-${eventId}-${++n}`,
        categoryIds: [code(category)],
        rider: {
          firstName, lastName: 'Fictional', email: '', team: '', racingAge: 17, licenseCategory: '5', licenseType: 'annual', competitionClass: 'men', collegiateDivision: null,
          guardian: { name: 'Fictional Parent', relationship: 'Parent', email: account, phone: '' }, emergencyContact: { name: 'Fictional Contact', phone: '555-555-0199' },
        },
        waiver: { version: config.registration.waiverVersion, read: true, agreed: true, signatureName: 'Fictional Parent', signerRole: 'guardian' },
      },
    });
    expect(created.status(), await created.text()).toBe(201);
    return (await created.json()) as { id: string; orderNumber: string };
  };
  const [one, two] = ['guardian.one@example.test', 'guardian.two@example.test'];
  const firstRobin = await enter('Robin', one);
  const robin = await enter('Robin', two);
  const caseyIds = [(await enter('Casey', one)).id, (await enter('CASEY', two)).id];
  const suggested = async () => ((await (await page.request.get(`/api/events/${eventId}/rider-identity`)).json()).suggestions as { a: string; b: string }[]).flatMap((s) => [s.a, s.b]);
  // One Riley order is paid now and the other later, so the advice has to change with payment.
  const firstRiley = await enter('Riley', one);
  const extra = await enter('Riley', two);
  const pay = async (id: string, account: string) => {
    const paid = await page.request.post(`/api/orders/${id}/payment`, { headers: { Authorization: `Bearer test:${account}` }, data: { attemptId: `junior-review-pay-${id}`, outcome: 'success' } });
    expect(paid.status(), await paid.text()).toBe(200);
  };
  await pay(firstRiley.id, one);

  // Not suggested: a different name, or one name in different categories.
  await enter('Jamie', one);
  await enter('Morgan', one);
  await enter('Morgan', two, 'CR-45');

  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto(`/#/events/${eventId}/registrations`);
  const review = page.getByRole('region', { name: 'Same rider?' });
  const pairs = review.getByRole('listitem').filter({ hasText: 'Same junior name in the same category' });
  await expect(pairs).toHaveCount(3);
  await expect(review).not.toContainText(/Jamie|Morgan/);

  // With one order paid, the advice protects the paid entry instead of asking for a withdrawal.
  const riley = pairs.filter({ hasText: 'Riley' });
  await expect(riley).toContainText('If the unpaid order has other races to keep, it needs to be paid before you withdraw any duplicate entry');
  await expect(riley).toContainText('keep the paid entry');
  await expect(riley.getByRole('listitem').filter({ hasText: 'not paid' })).toHaveCount(1);
  await expect(riley.getByRole('listitem').filter({ hasText: 'not paid' })).toContainText(extra.orderNumber);
  await expect(pairs.filter({ hasText: 'Casey' })).toContainText('If each order has races the other lacks, both need to be paid');

  // With both paid, withdrawing the extra entry clears the pair on the open page, without linking it.
  await pay(extra.id, two);
  await page.reload();
  await expect(riley).toContainText('withdraw one entry in each category the orders share');
  await expect(riley).not.toContainText('not paid');
  expect(await suggested()).toContain(extra.id);
  await page.getByRole('listitem').filter({ hasText: extra.orderNumber }).getByRole('button', { name: /^Withdraw RR-45 / }).click();
  await page.getByLabel('Reason for the withdrawal', { exact: true }).fill('Second entry for one junior');
  await page.getByRole('button', { name: 'Withdraw entry', exact: true }).click();
  await expect(pairs).toHaveCount(2);
  await expect(review).not.toContainText('Riley');
  expect(await suggested()).not.toContain(extra.id);
  const entryStatus = async (id: string) => ((await (await page.request.get(`/api/events/${eventId}/orders`)).json()) as { id: string; entries: { status: string }[] }[]).find((order) => order.id === id)?.entries[0].status;
  expect(await entryStatus(extra.id)).toBe('withdrawn');
  expect(await entryStatus(firstRiley.id)).toBe('confirmed');

  const casey = pairs.filter({ hasText: 'Casey' });
  const onlyRobinLeft = async () => {
    await expect(pairs).toHaveCount(1);
    await expect(pairs).toContainText(firstRobin.orderNumber);
    await expect(pairs).toContainText(robin.orderNumber);
  };
  await expect(casey).not.toContainText('marked as different riders before');
  await casey.getByRole('button', { name: 'Not the same rider' }).click();
  await onlyRobinLeft();

  // The decision holds until something new matches: here, both orders get one license number.
  for (const id of caseyIds) {
    const licensed = await page.request.post(`/api/orders/${id}/rider-corrections`, { data: { changes: { licenseNumber: 'FICTIONAL-77' }, reason: 'Fictional correction' } });
    expect(licensed.status(), await licensed.text()).toBe(200);
  }
  await page.reload();
  await expect(casey).toContainText('Same license number');
  await expect(casey).toContainText('marked as different riders before');
  await expect(casey).toContainText('They are listed again because a new match appeared.');
  await casey.getByRole('button', { name: 'Not the same rider' }).click();
  await onlyRobinLeft();
  await page.reload();
  await onlyRobinLeft();

  // Another organizer corrects a name while this page is open: neither choice is saved until the page is reloaded.
  const rename = async (firstName: string) => {
    const corrected = await page.request.post(`/api/orders/${robin.id}/rider-corrections`, { data: { changes: { firstName }, reason: 'Fictional correction' } });
    expect(corrected.status(), await corrected.text()).toBe(200);
  };
  await rename('Rowan');
  for (const name of ['Link as one rider', 'Not the same rider']) {
    const refused = page.waitForResponse((response) => response.request().method() === 'POST' && response.url().includes('/rider-identity/'));
    await pairs.getByRole('button', { name }).click();
    expect((await refused).status()).toBe(409);
    await expect(review.getByRole('alert')).toHaveText('These registrations changed since you opened this page. Reload and compare them again.');
  }
  await page.reload();
  await expect(page.getByText('Rowan Fictional').first()).toBeVisible();
  await expect(pairs).toHaveCount(0);
  await rename('Robin');
  await page.reload();
  await expect(pairs).toHaveCount(1);
  await pairs.getByRole('button', { name: 'Link as one rider' }).click();
  await expect(pairs).toHaveCount(0);
  await expect(review.getByRole('heading', { name: 'Linked riders' })).toBeVisible();

  await page.reload();
  await expect(review.getByRole('heading', { name: 'Linked riders' })).toBeVisible();
  await expect(pairs).toHaveCount(0);
});

const RELOAD_PAIR = 'Reload this page and compare the registrations again.';
const STALE_PAIR = 'These registrations changed since you opened this page. Reload and compare them again.';

test('a link or dismissal is refused when the match reason changed, or when the request omits what the page showed @smoke', async ({ page }) => {
  const { eventId } = await (await page.request.post('/api/demo')).json();
  const eventUrl = `/api/events/${eventId}`;
  expect((await publishReviewed(page.request, eventUrl, { acknowledgeWarnings: true })).status()).toBe(200);
  const { config } = await (await page.request.get(eventUrl)).json();
  const categoryId = (timingCode: string) => config.categories.find((row: { timingCode: string }) => row.timingCode === timingCode).id as string;
  const email = `pat.stale.${eventId}@example.test`;
  const enter = async (timingCode: string) => {
    const created = await page.request.post(`/api/rider/events/${eventId}/orders`, {
      data: {
        clientRequestId: `stale-reason-${timingCode}-${eventId}`,
        categoryIds: [categoryId(timingCode)],
        rider: {
          firstName: 'Pat', lastName: 'Fictional', email, team: '', racingAge: 40, licenseCategory: '3', licenseType: 'annual', licenseNumber: 'DEMO-900',
          competitionClass: 'men', collegiateDivision: null, guardian: null,
          emergencyContact: { name: 'Fictional Contact', phone: '555-555-0199' },
        },
        waiver: { version: config.registration.waiverVersion, read: true, agreed: true, signatureName: 'Pat Fictional', signerRole: 'rider' },
      },
    });
    expect(created.status(), await created.text()).toBe(201);
    return (await created.json()) as { id: string };
  };
  await enter('RR-M35-34');
  await enter('CR-M35-34');

  type Suggestion = { a: string; b: string; reasons: string[]; orders: { orderId: string; name: string }[] };
  const identity = async () => {
    const response = await page.request.get(`${eventUrl}/rider-identity`);
    expect(response.status(), await response.text()).toBe(200);
    return response.json() as Promise<{ suggestions: Suggestion[]; groups: { key: string }[] }>;
  };
  const loaded = await identity();
  expect(loaded.groups).toEqual([]);
  expect(loaded.suggestions).toHaveLength(1);
  const pair = loaded.suggestions[0];
  const shown = { names: pair.orders.map((order) => order.name) as [string, string], reasons: pair.reasons };
  expect(shown).toEqual({ names: ['Pat Fictional', 'Pat Fictional'], reasons: ['Same license number', 'Same name and email'] });
  const orderIds = pair.orders.map((order) => order.orderId) as [string, string];

  for (const path of ['link', 'dismiss']) {
    const missing = await page.request.post(`${eventUrl}/rider-identity/${path}`, { data: { orderIds } });
    expect(missing.status(), await missing.text()).toBe(400);
    expect((await missing.json()).details).toContainEqual({ path: 'shown', message: RELOAD_PAIR });
  }
  expect(await identity()).toEqual(loaded);

  await page.goto(`/#/events/${eventId}/registrations`);
  const review = page.getByRole('region', { name: 'Same rider?' });
  const item = review.getByRole('listitem').filter({ hasText: 'Same license number' });
  await expect(item).toHaveCount(1);
  const corrected = await page.request.post(`/api/orders/${orderIds[1]}/rider-corrections`, {
    data: { changes: { licenseNumber: 'DEMO-901' }, reason: 'Fictional correction' },
  });
  expect(corrected.status(), await corrected.text()).toBe(200);

  for (const name of ['Link as one rider', 'Not the same rider']) {
    const refused = page.waitForResponse((response) => response.request().method() === 'POST' && response.url().includes('/rider-identity/'));
    await item.getByRole('button', { name }).click();
    const response = await refused;
    expect(response.status()).toBe(409);
    expect(await response.json()).toMatchObject({ error: STALE_PAIR });
    expect(response.request().postDataJSON()).toEqual({ orderIds, shown });
    await expect(review.getByRole('alert')).toHaveText(STALE_PAIR);
  }
  const unchanged = await identity();
  expect(unchanged.groups).toEqual([]);
  expect(unchanged.suggestions).toEqual([{ ...pair, reasons: ['Same name and email'] }]);

  await page.reload();
  const updated = review.getByRole('listitem').filter({ hasText: 'Same name and email' });
  await expect(updated).toHaveCount(1);
  await expect(updated).not.toContainText('Same license number');
  const saved = page.waitForResponse((response) => response.request().method() === 'POST' && response.url().includes('/rider-identity/link'));
  await updated.getByRole('button', { name: 'Link as one rider' }).click();
  const linked = await saved;
  expect(linked.status()).toBe(200);
  expect(linked.request().postDataJSON()).toEqual({ orderIds, shown: { names: shown.names, reasons: ['Same name and email'] } });
  await expect(review.getByRole('heading', { name: 'Linked riders' })).toBeVisible();
  await expect(updated).toHaveCount(0);
  expect((await identity()).groups).toHaveLength(1);
});

test('adults with one name are not suggested for junior review even with a guardian recorded @smoke', async ({ page }) => {
  const { eventId, code, waiverVersion, postOrder, orders, suggestions } = await openEvent(page);
  const adult = async (account: string, licenseNumber: string) => {
    const created = await postOrder(account, {
      categoryIds: [code('RR-M35-34')],
      rider: {
        firstName: 'Avery', lastName: 'Fictional', email: account, team: '', racingAge: 40, licenseCategory: '3', licenseType: 'annual', licenseNumber,
        competitionClass: 'men', collegiateDivision: null,
        guardian: { name: 'Fictional Parent', relationship: 'Parent', email: `parent.${account}`, phone: '' },
        emergencyContact: { name: 'Fictional Contact', phone: '555-555-0199' },
      },
      waiver: { version: waiverVersion, read: true, agreed: true, signatureName: 'Avery Fictional', signerRole: 'rider' },
    });
    expect(created.status(), await created.text()).toBe(201);
  };
  await adult('adult.one@example.test', 'ADULT-9001');
  await adult('adult.two@example.test', 'ADULT-9002');

  const recorded = await orders();
  expect(recorded).toHaveLength(2);
  expect(recorded.every((order) => order.rider.racingAge > 18 && order.rider.guardian)).toBe(true);
  expect(await suggestions()).toEqual([]);

  await page.goto(`/#/events/${eventId}/registrations`);
  await expect(page.getByRole('heading', { name: 'Registrations' })).toBeVisible();
  await expect(page.getByRole('list', { name: 'Registrations' })).toContainText('Avery Fictional');
  await expect(page.getByRole('region', { name: 'Same rider?' })).toHaveCount(0);
});

test('an expired unpaid hold clears the junior pair and keeps the paid entry', async ({ page }) => {
  const { eventId, code, waiverVersion, postOrder, orders, suggestions } = await openEvent(page);
  const [one, two] = ['hold.one@example.test', 'hold.two@example.test'];
  const enter = async (account: string) => {
    const created = await postOrder(account, {
      categoryIds: [code('RR-45')],
      rider: {
        firstName: 'Quinn', lastName: 'Fictional', email: '', team: '', racingAge: 17, licenseCategory: '5', licenseType: 'annual', licenseNumber: '',
        competitionClass: 'men', collegiateDivision: null,
        guardian: { name: 'Fictional Parent', relationship: 'Parent', email: account, phone: '' },
        emergencyContact: { name: 'Fictional Contact', phone: '555-555-0199' },
      },
      waiver: { version: waiverVersion, read: true, agreed: true, signatureName: 'Fictional Parent', signerRole: 'guardian' },
    });
    expect(created.status(), await created.text()).toBe(201);
    return (await created.json()) as { id: string; orderNumber: string };
  };
  const paid = await enter(one);
  const unpaid = await enter(two);
  const payment = await page.request.post(`/api/orders/${paid.id}/payment`, {
    headers: { Authorization: `Bearer test:${one}` },
    data: { attemptId: `junior-hold-pay-${paid.id}`, outcome: 'success' },
  });
  expect(payment.status(), await payment.text()).toBe(200);
  const failed = await page.request.post(`/api/orders/${unpaid.id}/payment`, {
    headers: { Authorization: `Bearer test:${two}` },
    data: { attemptId: `junior-hold-fail-${unpaid.id}`, outcome: 'failure' },
  });
  expect(failed.status(), await failed.text()).toBe(200);
  expect((await failed.json()).status).toBe('payment_failed');

  await page.goto(`/#/events/${eventId}/registrations`);
  const review = page.getByRole('region', { name: 'Same rider?' });
  const pair = review.getByRole('listitem').filter({ hasText: 'Same junior name in the same category' });
  await expect(pair).toHaveCount(1);
  await expect(pair).toContainText('keep the paid entry');
  await expect(pair.getByRole('listitem').filter({ hasText: 'not paid' })).toHaveCount(1);
  await expect(pair.getByRole('listitem').filter({ hasText: 'not paid' })).toContainText(unpaid.orderNumber);
  const found = await suggestions();
  expect(found).toHaveLength(1);
  expect([found[0].a, found[0].b].sort()).toEqual([paid.id, unpaid.id].sort());

  await withE2eDb(async (client) => {
    const updated = await client.query(`UPDATE orders SET hold_expires_at = now() - interval '1 minute' WHERE id = $1`, [unpaid.id]);
    expect(updated.rowCount).toBe(1);
  });
  await page.reload();
  await expect(page.getByRole('heading', { name: 'Registrations' })).toBeVisible();
  await expect(page.getByRole('region', { name: 'Same rider?' })).toHaveCount(0);
  expect(await suggestions()).toEqual([]);
  const after = await orders();
  expect(after.find((order) => order.id === paid.id)?.entries[0].status).toBe('confirmed');
  expect(after.find((order) => order.id === unpaid.id)?.status).toBe('expired');
});

test('a junior pair stays on the page until the orders no longer share a category', async ({ page }) => {
  const { eventId, code, waiverVersion, postOrder, orders, suggestions } = await openEvent(page);
  const [one, two] = ['shared.one@example.test', 'shared.two@example.test'];
  const enter = async (account: string) => {
    const created = await postOrder(account, {
      categoryIds: [code('RR-45'), code('CR-45')],
      rider: {
        firstName: 'Skyler', lastName: 'Fictional', email: '', team: '', racingAge: 17, licenseCategory: '5', licenseType: 'annual', licenseNumber: '',
        competitionClass: 'men', collegiateDivision: null,
        guardian: { name: 'Fictional Parent', relationship: 'Parent', email: account, phone: '' },
        emergencyContact: { name: 'Fictional Contact', phone: '555-555-0199' },
      },
      waiver: { version: waiverVersion, read: true, agreed: true, signatureName: 'Fictional Parent', signerRole: 'guardian' },
    });
    expect(created.status(), await created.text()).toBe(201);
    return (await created.json()) as { id: string; orderNumber: string };
  };
  const kept = await enter(one);
  const extra = await enter(two);
  for (const [id, account] of [[kept.id, one], [extra.id, two]] as const) {
    const payment = await page.request.post(`/api/orders/${id}/payment`, {
      headers: { Authorization: `Bearer test:${account}` },
      data: { attemptId: `junior-shared-pay-${id}`, outcome: 'success' },
    });
    expect(payment.status(), await payment.text()).toBe(200);
  }

  await page.goto(`/#/events/${eventId}/registrations`);
  const review = page.getByRole('region', { name: 'Same rider?' });
  const pair = review.getByRole('listitem').filter({ hasText: 'Same junior name in the same category' });
  await expect(pair).toHaveCount(1);
  await expect(pair).toContainText('Skyler');
  await expect(pair).toContainText('The pair leaves this list when no shared category remains');
  await expect(pair).not.toContainText('not paid');
  const registrations = page.getByRole('list', { name: 'Registrations' });
  const extraRow = registrations.getByRole('listitem').filter({ hasText: extra.orderNumber });
  const keptRow = registrations.getByRole('listitem').filter({ hasText: kept.orderNumber });

  const withdraw = async (timingCode: string, reason: string) => {
    await extraRow.getByRole('button', { name: new RegExp(`^Withdraw ${timingCode} `) }).click();
    await extraRow.getByLabel('Reason for the withdrawal', { exact: true }).fill(reason);
    const saved = page.waitForResponse((response) => response.request().method() === 'POST' && response.url().includes('/withdraw'));
    await extraRow.getByRole('button', { name: 'Withdraw entry', exact: true }).click();
    expect((await saved).status()).toBe(200);
    await expect(extraRow).toContainText(`Reason: ${reason}`);
  };
  await withdraw('RR-45', 'Duplicate road entry');
  await expect(pair).toContainText(kept.orderNumber);
  await expect(pair).toContainText(extra.orderNumber);
  await expect(keptRow.getByRole('button', { name: /^Withdraw RR-45 / })).toBeVisible();
  await expect(keptRow.getByRole('button', { name: /^Withdraw CR-45 / })).toBeVisible();
  const midway = await orders();
  expect(midway.find((order) => order.id === extra.id)?.entries).toEqual(expect.arrayContaining([
    expect.objectContaining({ code: 'RR-45', status: 'withdrawn' }),
    expect.objectContaining({ code: 'CR-45', status: 'confirmed' }),
  ]));
  expect(midway.find((order) => order.id === kept.id)?.entries.every((entry) => entry.status === 'confirmed')).toBe(true);

  await withdraw('CR-45', 'Duplicate criterium entry');
  await expect(page.getByText('Same junior name in the same category')).toHaveCount(0);
  expect(await suggestions()).toEqual([]);
  const after = await orders();
  expect(after.find((order) => order.id === extra.id)?.entries.every((entry) => entry.status === 'withdrawn')).toBe(true);
  expect(after.find((order) => order.id === kept.id)?.entries.every((entry) => entry.status === 'confirmed')).toBe(true);
});

test('a dismissal recorded before match reasons stays hidden when a new reason appears @smoke', async ({ page }) => {
  const { eventId } = await (await page.request.post('/api/demo')).json();
  const eventUrl = `/api/events/${eventId}`;
  expect((await publishReviewed(page.request, eventUrl, { acknowledgeWarnings: true })).status()).toBe(200);
  const { config } = await (await page.request.get(eventUrl)).json();
  const categoryId = (timingCode: string) => config.categories.find((row: { timingCode: string }) => row.timingCode === timingCode).id as string;
  const email = `legacy.dismiss.${eventId}@example.test`;
  const enter = async (timingCode: string, licenseNumber: string) => {
    const created = await page.request.post(`/api/rider/events/${eventId}/orders`, {
      data: {
        clientRequestId: `legacy-dismiss-${timingCode}-${eventId}`,
        categoryIds: [categoryId(timingCode)],
        rider: {
          firstName: 'Pat', lastName: 'Fictional', email, team: '', racingAge: 40, licenseCategory: '3', licenseType: 'annual', licenseNumber,
          competitionClass: 'men', collegiateDivision: null, guardian: null,
          emergencyContact: { name: 'Fictional Contact', phone: '555-555-0199' },
        },
        waiver: { version: config.registration.waiverVersion, read: true, agreed: true, signatureName: 'Pat Fictional', signerRole: 'rider' },
      },
    });
    expect(created.status(), await created.text()).toBe(201);
    return (await created.json()) as { id: string };
  };
  await enter('RR-M35-34', 'DEMO-900');
  await enter('CR-M35-34', 'DEMO-901');

  type Suggestion = { a: string; b: string; reasons: string[]; dismissedBefore?: true; orders: { orderId: string; name: string }[] };
  const identity = async () => {
    const response = await page.request.get(`${eventUrl}/rider-identity`);
    expect(response.status(), await response.text()).toBe(200);
    return response.json() as Promise<{ suggestions: Suggestion[] }>;
  };
  const loaded = await identity();
  expect(loaded.suggestions).toHaveLength(1);
  const pair = loaded.suggestions[0];
  expect(pair.reasons).toEqual(['Same name and email']);
  expect(pair.dismissedBefore).toBeUndefined();
  const orderIds = pair.orders.map((order) => order.orderId) as [string, string];
  const names = pair.orders.map((order) => order.name) as [string, string];

  await page.goto(`/#/events/${eventId}/registrations`);
  const review = page.getByRole('region', { name: 'Same rider?' });
  const item = review.getByRole('listitem').filter({ hasText: 'Same name and email' });
  await expect(item).toHaveCount(1);
  await expect(item).not.toContainText('marked as different riders before');

  // A row from before reasons were stored: null keeps the pair hidden even after a later match.
  const [orderA, orderB] = [...orderIds].sort();
  await withE2eDb(async (client) => {
    const inserted = await client.query(
      `INSERT INTO rider_link_dismissals(event_id, order_a, order_b, dismissed_at, reasons) VALUES ($1, $2, $3, now(), NULL)`,
      [eventId, orderA, orderB],
    );
    expect(inserted.rowCount).toBe(1);
  });
  await page.reload();
  await expect(page.getByRole('heading', { name: 'Registrations' })).toBeVisible();
  await expect(page.getByRole('list', { name: 'Registrations' })).toContainText('Pat Fictional');
  await expect(page.getByRole('region', { name: 'Same rider?' })).toHaveCount(0);
  expect((await identity()).suggestions).toEqual([]);

  for (const id of orderIds) {
    const licensed = await page.request.post(`/api/orders/${id}/rider-corrections`, { data: { changes: { licenseNumber: 'FICTIONAL-77' }, reason: 'Fictional correction' } });
    expect(licensed.status(), await licensed.text()).toBe(200);
  }
  await page.reload();
  await expect(page.getByRole('region', { name: 'Same rider?' })).toHaveCount(0);
  await expect(page.getByText('They are listed again because a new match appeared.')).toHaveCount(0);
  expect((await identity()).suggestions).toEqual([]);

  const shown = { names, reasons: ['Same license number', 'Same name and email'] };
  const dismissed = await page.request.post(`${eventUrl}/rider-identity/dismiss`, { data: { orderIds, shown } });
  expect(dismissed.status(), await dismissed.text()).toBe(200);
  expect(await dismissed.json()).toEqual({ suggestions: [], groups: [] });
  await withE2eDb(async (client) => {
    const row = await client.query(`SELECT reasons FROM rider_link_dismissals WHERE event_id = $1 AND order_a = $2 AND order_b = $3`, [eventId, orderA, orderB]);
    expect(row.rows).toEqual([{ reasons: null }]);
  });
  expect((await identity()).suggestions).toEqual([]);
});

test('a dismissed pair returns only for a match reason not seen before, and a later dismissal remembers every reason @smoke', async ({ page }) => {
  const { eventId } = await (await page.request.post('/api/demo')).json();
  const eventUrl = `/api/events/${eventId}`;
  expect((await publishReviewed(page.request, eventUrl, { acknowledgeWarnings: true })).status()).toBe(200);
  const { config } = await (await page.request.get(eventUrl)).json();
  const categoryId = (timingCode: string) => config.categories.find((row: { timingCode: string }) => row.timingCode === timingCode).id as string;
  const email = `drew.reasons.${eventId}@example.test`;
  const enter = async (timingCode: string, licenseNumber: string) => {
    const created = await page.request.post(`/api/rider/events/${eventId}/orders`, {
      data: {
        clientRequestId: `seen-reasons-${timingCode}-${eventId}`,
        categoryIds: [categoryId(timingCode)],
        rider: {
          firstName: 'Drew', lastName: 'Fictional', email, team: '', racingAge: 40, licenseCategory: '3', licenseType: 'annual', licenseNumber,
          competitionClass: 'men', collegiateDivision: null, guardian: null,
          emergencyContact: { name: 'Fictional Contact', phone: '555-555-0199' },
        },
        waiver: { version: config.registration.waiverVersion, read: true, agreed: true, signatureName: 'Drew Fictional', signerRole: 'rider' },
      },
    });
    expect(created.status(), await created.text()).toBe(201);
    return (await created.json()) as { id: string };
  };
  const first = await enter('RR-M35-34', 'DEMO-900');
  const second = await enter('CR-M35-34', 'DEMO-901');

  type Suggestion = { a: string; b: string; reasons: string[]; dismissedBefore?: true };
  const identity = async () => {
    const response = await page.request.get(`${eventUrl}/rider-identity`);
    expect(response.status(), await response.text()).toBe(200);
    return response.json() as Promise<{ suggestions: Suggestion[] }>;
  };
  const correct = async (changes: Record<string, string>) => {
    const updated = await page.request.post(`/api/orders/${second.id}/rider-corrections`, { data: { changes, reason: 'Fictional correction' } });
    expect(updated.status(), await updated.text()).toBe(200);
  };
  const pairIds = [first.id, second.id].sort();
  const listed = async () => {
    const suggestions = (await identity()).suggestions;
    expect(suggestions.map((suggestion) => [suggestion.a, suggestion.b].sort())).toEqual([pairIds]);
    return suggestions[0];
  };

  await page.goto(`/#/events/${eventId}/registrations`);
  const review = page.getByRole('region', { name: 'Same rider?' });
  const dismiss = async (reason: string) => {
    const item = review.getByRole('listitem').filter({ hasText: reason });
    await expect(item).toHaveCount(1);
    const saved = page.waitForResponse((response) => response.request().method() === 'POST' && response.url().includes('/rider-identity/dismiss'));
    await item.getByRole('button', { name: 'Not the same rider' }).click();
    const response = await saved;
    expect(response.status()).toBe(200);
    const sent = response.request().postDataJSON() as { orderIds: string[]; shown: { reasons: string[] } };
    expect(sent.shown.reasons).toEqual([reason]);
    expect([...sent.orderIds].sort()).toEqual(pairIds);
    await expect(page.getByRole('region', { name: 'Same rider?' })).toHaveCount(0);
  };
  const hidden = async () => {
    await expect(page.getByRole('heading', { name: 'Registrations' })).toBeVisible();
    await expect(page.getByRole('list', { name: 'Registrations' })).toContainText('Drew Fictional');
    await expect(page.getByRole('region', { name: 'Same rider?' })).toHaveCount(0);
    expect((await identity()).suggestions).toEqual([]);
  };

  const nameOnly = review.getByRole('listitem').filter({ hasText: 'Same name and email' });
  await expect(nameOnly).toHaveCount(1);
  await expect(nameOnly).not.toContainText('Same license number');
  await expect(nameOnly).not.toContainText('marked as different riders before');
  expect((await listed()).reasons).toEqual(['Same name and email']);
  expect((await listed()).dismissedBefore).toBeUndefined();
  await dismiss('Same name and email');
  await hidden();

  // The license is new evidence. The name and email no longer match, so that earlier reason is not on the page.
  await correct({ licenseNumber: 'demo 900', email: 'other.seen@example.test' });
  await page.reload();
  const licenseOnly = review.getByRole('listitem').filter({ hasText: 'Same license number' });
  await expect(licenseOnly).toHaveCount(1);
  await expect(licenseOnly).toContainText('These orders were marked as different riders before. They are listed again because a new match appeared.');
  await expect(licenseOnly).not.toContainText('Same name and email');
  const again = await listed();
  expect(again.reasons).toEqual(['Same license number']);
  expect(again.dismissedBefore).toBe(true);
  await dismiss('Same license number');

  await withE2eDb(async (client) => {
    const row = await client.query<{ reasons: string[] }>(`SELECT reasons FROM rider_link_dismissals WHERE event_id = $1`, [eventId]);
    expect(row.rows).toHaveLength(1);
    expect(row.rows[0].reasons).toHaveLength(2);
    expect(row.rows[0].reasons).toEqual(expect.arrayContaining(['Same license number', 'Same name and email']));
  });

  // Both reasons have been seen, on separate dismissals, so together they are not a new match.
  await correct({ email });
  await page.reload();
  await hidden();

  // Dropping a reason the organizer already saw is not a new match.
  await correct({ licenseNumber: 'DEMO-902' });
  await page.reload();
  await hidden();
});
