// @covers src/server/app.ts
// @covers src/server/identity.ts
import type { APIRequestContext } from '@playwright/test';
import { expect, test } from './fixtures';
import { publishReviewed } from './support/publish';

import type { EventConfig } from '../src/shared/schema';
import { expectedRiderOf } from './support/license';

type Rider = {
  firstName: string;
  lastName: string;
  email: string;
  team?: string;
  emergencyName?: string;
  licenseCategory?: string;
  licenseNumber?: string;
};

async function publishedDemo(request: APIRequestContext) {
  const demo = await request.post('/api/demo');
  expect(demo.status()).toBe(201);
  const body = await demo.json() as { eventId: string; organizationId: string };
  const eventUrl = `/api/events/${body.eventId}`;
  expect((await publishReviewed(request, eventUrl, { acknowledgeWarnings: true })).status()).toBe(200);
  const { config } = await (await request.get(eventUrl)).json() as { config: EventConfig };
  return { ...body, eventUrl, config };
}

async function place(request: APIRequestContext, eventId: string, config: EventConfig, ref: string, rider: Rider, paid: boolean, timingCode = 'RR-M35-34') {
  const category = config.categories.find((row) => row.timingCode === timingCode);
  expect(category, timingCode).toBeTruthy();
  const headers = { Authorization: `Bearer test:${rider.email}` };
  const result = await request.post(`/api/rider/events/${eventId}/orders`, {
    headers,
    data: {
      clientRequestId: `participant-search-${ref}`,
      categoryIds: [category!.id],
      selfRegistrationConfirmed: true,
      rider: {
        firstName: rider.firstName, lastName: rider.lastName, email: rider.email, team: rider.team ?? '',
        licenseNumber: rider.licenseNumber ?? '', racingAge: 40, licenseCategory: rider.licenseCategory ?? '3', licenseType: 'annual', competitionClass: 'men',
        collegiateDivision: null, guardian: null,
        emergencyContact: { name: rider.emergencyName ?? 'Zelda Contactonly', phone: '555-555-0199' },
      },
      waiver: {
        version: config.registration.waiverVersion, read: true, agreed: true,
        signatureName: `${rider.firstName} ${rider.lastName}`, signerRole: 'rider',
      },
    },
  });
  expect(result.status(), await result.text()).toBe(201);
  const order = await result.json() as { id: string; orderNumber: string };
  if (paid) {
    expect((await request.post(`/api/orders/${order.id}/payment`, {
      headers, data: { attemptId: `participant-search-paid-${ref}`, outcome: 'success' },
    })).status()).toBe(200);
  }
  return order;
}

test('participant search matches every rider or team word, ignores unpaid and non-name fields, and rejects a bad query', async ({ page }) => {
  const { eventId, eventUrl, config } = await publishedDemo(page.request);
  const rider = { firstName: 'Nia', lastName: 'Searchbound', email: 'nia.searchbound@example.test', team: 'Veloteamunique', licenseNumber: 'FICT-1234' };
  const paid = await place(page.request, eventId, config, 'api-paid', rider, true);
  const held = await place(page.request, eventId, config, 'api-held', { ...rider, email: 'held.searchbound@example.test' }, false);
  const other = await place(page.request, eventId, config, 'api-other', {
    firstName: 'Nia', lastName: 'Othername', email: 'nia.othername@example.test', team: 'Unique Others',
    licenseNumber: 'FICT-12345',
  }, true);
  const searchUrl = `${eventUrl}/participant-search`;

  const found = await page.request.post(searchUrl, { data: { name: '  searchbound   nia  ' } });
  expect(found.status(), await found.text()).toBe(200);
  expect(found.headers()['cache-control']).toBe('no-store');
  expect(await found.json()).toEqual({
    more: false,
    orders: [{
      orderId: paid.id,
      eventId,
      eventName: config.event.name,
      riderName: 'Nia Searchbound',
      eventDemo: true,
      orderNumber: paid.orderNumber,
    }],
  });

  const unrelated = await publishedDemo(page.request);
  await place(page.request, unrelated.eventId, unrelated.config, 'api-unrelated', rider, true);
  const outsider = await page.request.post(searchUrl, {
    headers: { Authorization: 'Bearer test:participant-outsider@example.test' }, data: { name: 'Nia' },
  });
  expect(outsider.status()).toBe(404);
  expect((await page.request.post(searchUrl, {
    headers: { Authorization: 'Bearer test:participant-outsider@example.test' }, data: { team: 'Veloteamunique' },
  })).status()).toBe(404);
  expect((await page.request.post(searchUrl, {
    headers: { Authorization: 'Bearer test:participant-outsider@example.test' }, data: { orderNumber: paid.orderNumber },
  })).status()).toBe(404);
  expect((await page.request.post(searchUrl, {
    headers: { Authorization: 'Bearer test:participant-outsider@example.test' }, data: { eventName: 'Valley' },
  })).status()).toBe(404);
  expect((await page.request.post(searchUrl, {
    headers: { Authorization: 'Bearer test:participant-outsider@example.test' }, data: { categoryName: 'Masters' },
  })).status()).toBe(404);
  expect((await page.request.post(searchUrl, {
    headers: { Authorization: 'Bearer test:participant-outsider@example.test' }, data: { bib: 7 },
  })).status()).toBe(404);
  expect((await page.request.post(searchUrl, {
    headers: { Authorization: 'Bearer test:participant-outsider@example.test' }, data: { licenseNumber: 'FICT-1234' },
  })).status()).toBe(404);

  const teamOrder = {
    orderId: paid.id,
    eventId,
    eventName: config.event.name,
    riderName: 'Nia Searchbound',
    team: 'Veloteamunique',
    eventDemo: true,
    orderNumber: paid.orderNumber,
  };
  const byTeam = await page.request.post(searchUrl, { data: { team: 'veloteam' } });
  expect(byTeam.status(), await byTeam.text()).toBe(200);
  expect(byTeam.headers()['cache-control']).toBe('no-store');
  expect(await byTeam.json()).toMatchObject({ more: false, orders: [{ orderId: paid.id, team: 'Veloteamunique' }] });
  expect(await byTeam.json()).toEqual({ more: false, orders: [teamOrder] });
  expect(await (await page.request.post(searchUrl, { data: { team: '  UNIQUE   velo  ' } })).json()).toEqual({ more: false, orders: [teamOrder] });
  expect((await (await page.request.post(searchUrl, { data: { team: 'unique' } })).json() as { orders: { orderId: string; team?: string }[] }).orders).toEqual([
    expect.objectContaining({ orderId: other.id, team: 'Unique Others', riderName: 'Nia Othername' }),
    expect.objectContaining({ orderId: paid.id, team: 'Veloteamunique' }),
  ]);
  for (const team of ['Searchbound', 'Contactonly', 'nia.searchbound@example.test', 'veloteam nomatch', 'Nia Veloteam', 'others velo']) {
    const empty = await page.request.post(searchUrl, { data: { team } });
    expect(await empty.json(), team).toEqual({ more: false, orders: [] });
  }
  expect(JSON.stringify(await (await page.request.post(searchUrl, { data: { team: 'Veloteamunique' } })).json())).not.toContain(held.id);
  expect((await page.request.post(searchUrl, { data: { name: 'Nia', team: 'veloteam' } })).status()).toBe(400);
  const both = await page.request.post(searchUrl, { data: { name: 'Nia', team: 'veloteam' } });
  expect(both.status()).toBe(400);
  expect(await both.json()).toEqual({
    error: 'Some fields are not valid.',
    details: [{ path: '', message: 'Enter one search term.' }],
  });
  const neither = await page.request.post(searchUrl, { data: {} });
  expect(neither.status()).toBe(400);
  expect(await neither.json()).toEqual({
    error: 'Some fields are not valid.',
    details: [{ path: '', message: 'Enter one search term.' }],
  });

  const byLicense = await page.request.post(searchUrl, { data: { licenseNumber: 'fict 1234' } });
  expect(byLicense.status(), await byLicense.text()).toBe(200);
  expect(byLicense.headers()['cache-control']).toBe('no-store');
  const licenseBody = {
    more: false,
    orders: [{
      orderId: paid.id,
      eventId,
      eventName: config.event.name,
      riderName: 'Nia Searchbound',
      eventDemo: true,
      orderNumber: paid.orderNumber,
    }],
  };
  expect(await byLicense.json()).toMatchObject({ more: false, orders: [{ orderId: paid.id }] });
  expect(await byLicense.json()).toEqual(licenseBody);
  expect(await byLicense.text()).not.toContain('FICT-1234');
  expect(await byLicense.text()).not.toContain('FICT1234');
  expect(await byLicense.text()).not.toContain(held.id);
  expect(await byLicense.text()).not.toContain(other.id);
  const byPunctuation = await page.request.post(searchUrl, { data: { licenseNumber: 'fict/1234' } });
  expect(byPunctuation.status(), await byPunctuation.text()).toBe(200);
  expect(await byPunctuation.json()).toEqual(licenseBody);
  const partialLicense = await page.request.post(searchUrl, { data: { licenseNumber: '1234' } });
  expect(await partialLicense.json()).toEqual({ more: false, orders: [] });
  const byLongerLicense = await page.request.post(searchUrl, { data: { licenseNumber: 'fict-12345' } });
  expect(byLongerLicense.status(), await byLongerLicense.text()).toBe(200);
  expect(await byLongerLicense.json()).toEqual({
    more: false,
    orders: [{
      orderId: other.id,
      eventId,
      eventName: config.event.name,
      riderName: 'Nia Othername',
      eventDemo: true,
      orderNumber: other.orderNumber,
    }],
  });
  expect(await byLongerLicense.text()).not.toContain('FICT-12345');
  expect(await byLongerLicense.text()).not.toContain('FICT12345');
  expect(await byLongerLicense.text()).not.toContain(paid.id);

  const byFirstName = await page.request.post(searchUrl, { data: { name: 'Nia' } });
  expect((await byFirstName.json() as { orders: { orderId: string }[] }).orders.map((order) => order.orderId)).toEqual([other.id, paid.id]);

  for (const name of ['Nia Nomatch', 'Contactonly', 'Veloteamunique', "Nia's", '%%%%']) {
    const empty = await page.request.post(searchUrl, { data: { name } });
    expect(await empty.json(), name).toEqual({ more: false, orders: [] });
  }
  expect(JSON.stringify(await (await page.request.post(searchUrl, { data: { name: 'Searchbound' } })).json())).not.toContain(held.id);

  const longest = await page.request.post(searchUrl, { data: { name: 'q'.repeat(100) } });
  expect(await longest.json()).toEqual({ more: false, orders: [] });
  for (const name of ['ab', 'a'.repeat(101), 'Nia\u0000Searchbound']) {
    const rejected = await page.request.post(searchUrl, { data: { name } });
    expect(rejected.status(), name).toBe(400);
    expect(await rejected.json()).toMatchObject({
      error: 'Some fields are not valid.',
      details: [expect.objectContaining({ path: 'name' })],
    });
  }
  for (const team of ['ab', '   ', 'a'.repeat(101), 'Velo\u0000team']) {
    const rejected = await page.request.post(searchUrl, { data: { team } });
    expect(rejected.status(), team).toBe(400);
    expect(await rejected.json(), team).toMatchObject({
      error: 'Some fields are not valid.',
      details: expect.arrayContaining([expect.objectContaining({ path: 'team' })]),
    });
  }
  for (const eventName of ['ab', '   ', 'a'.repeat(101), 'Val\u0000ley']) {
    const rejected = await page.request.post(searchUrl, { data: { eventName } });
    expect(rejected.status(), eventName).toBe(400);
    expect(await rejected.json(), eventName).toMatchObject({
      error: 'Some fields are not valid.',
      details: expect.arrayContaining([expect.objectContaining({ path: 'eventName' })]),
    });
  }
  for (const categoryName of ['ab', '   ', 'a'.repeat(101), 'Mas\u0000ters']) {
    const rejected = await page.request.post(searchUrl, { data: { categoryName } });
    expect(rejected.status(), categoryName).toBe(400);
    expect(await rejected.json(), categoryName).toMatchObject({
      error: 'Some fields are not valid.',
      details: expect.arrayContaining([expect.objectContaining({ path: 'categoryName' })]),
    });
  }
  expect(await (await page.request.post(searchUrl, { data: { eventName: '  valley  ' } })).json()).toEqual({
    more: false,
    orders: [
      {
        orderId: other.id,
        eventId,
        eventName: config.event.name,
        riderName: 'Nia Othername',
        eventDemo: true,
        orderNumber: other.orderNumber,
      },
      {
        orderId: paid.id,
        eventId,
        eventName: config.event.name,
        riderName: 'Nia Searchbound',
        eventDemo: true,
        orderNumber: paid.orderNumber,
      },
    ],
  });
  for (const eventName of ['Searchbound', 'Veloteamunique', 'nia.searchbound@example.test', 'Valley Nomatch', 'Contactonly']) {
    const empty = await page.request.post(searchUrl, { data: { eventName } });
    expect(await empty.json(), eventName).toEqual({ more: false, orders: [] });
  }
  const byCategory = await page.request.post(searchUrl, { data: { categoryName: '  35+   cat  ' } });
  expect(byCategory.status(), await byCategory.text()).toBe(200);
  expect(byCategory.headers()['cache-control']).toBe('no-store');
  expect(await byCategory.json()).toEqual({
    more: false,
    orders: [
      {
        orderId: other.id,
        eventId,
        eventName: config.event.name,
        riderName: 'Nia Othername',
        eventDemo: true,
        orderNumber: other.orderNumber,
      },
      {
        orderId: paid.id,
        eventId,
        eventName: config.event.name,
        riderName: 'Nia Searchbound',
        eventDemo: true,
        orderNumber: paid.orderNumber,
      },
    ],
  });
  expect(JSON.stringify(await (await page.request.post(searchUrl, { data: { categoryName: 'Masters 35' } })).json())).not.toContain(held.id);
  for (const categoryName of ['Searchbound', 'Veloteamunique', 'nia.searchbound@example.test', 'Masters 50', 'Contactonly']) {
    const empty = await page.request.post(searchUrl, { data: { categoryName } });
    expect(await empty.json(), categoryName).toEqual({ more: false, orders: [] });
  }

  const byReference = await page.request.post(searchUrl, { data: { orderNumber: `  ${paid.orderNumber.toLowerCase()}  ` } });
  expect(byReference.status(), await byReference.text()).toBe(200);
  expect(byReference.headers()['cache-control']).toBe('no-store');
  expect(await byReference.json()).toEqual({
    more: false,
    orders: [{
      orderId: paid.id,
      eventId,
      eventName: config.event.name,
      riderName: 'Nia Searchbound',
      eventDemo: true,
      orderNumber: paid.orderNumber,
    }],
  });
  expect(await (await page.request.post(searchUrl, { data: { orderNumber: held.orderNumber } })).json()).toEqual({ more: false, orders: [] });
  const wrongPrefix = `${paid.orderNumber.startsWith('DEMO-') ? 'CR-' : 'DEMO-'}${paid.orderNumber.slice(paid.orderNumber.indexOf('-') + 1)}`;
  expect(await (await page.request.post(searchUrl, { data: { orderNumber: wrongPrefix } })).json()).toEqual({ more: false, orders: [] });
  for (const data of [
    { name: 'Nia', orderNumber: paid.orderNumber },
    { team: 'Veloteamunique', orderNumber: paid.orderNumber },
    { name: 'Nia', team: 'Veloteamunique', orderNumber: paid.orderNumber },
    { eventName: 'Valley', name: 'Nia' },
    { eventName: 'Valley', team: 'Veloteamunique' },
    { eventName: 'Valley', orderNumber: paid.orderNumber },
    { categoryName: 'Masters', name: 'Nia' },
    { categoryName: 'Masters', team: 'Veloteamunique' },
    { categoryName: 'Masters', eventName: 'Valley' },
    { categoryName: 'Masters', orderNumber: paid.orderNumber },
    { bib: 7, name: 'Nia' },
    { bib: 7, team: 'Veloteamunique' },
    { bib: 7, eventName: 'Valley' },
    { bib: 7, categoryName: 'Masters' },
    { bib: 7, orderNumber: paid.orderNumber },
    { licenseNumber: 'FICT-1234', name: 'Nia' },
    { licenseNumber: 'FICT-1234', team: 'Veloteamunique' },
    { licenseNumber: 'FICT-1234', eventName: 'Valley' },
    { licenseNumber: 'FICT-1234', categoryName: 'Masters' },
    { licenseNumber: 'FICT-1234', orderNumber: paid.orderNumber },
    { licenseNumber: 'FICT-1234', bib: 7 },
  ]) {
    const mixed = await page.request.post(searchUrl, { data });
    expect(mixed.status(), JSON.stringify(data)).toBe(400);
    expect(await mixed.json()).toEqual({
      error: 'Some fields are not valid.',
      details: [{ path: '', message: 'Enter one search term.' }],
    });
  }
  for (const orderNumber of ['ab', 'CR-1234567', 'DEMO-1234567', 'XX-ABCDEF01', 'CR-GGGGGGGG', 'cr-zzzzzzzz', 'DEMO-ABCDEFGH', '  CR-12  ', 'CR-ABCDEF012']) {
    const rejected = await page.request.post(searchUrl, { data: { orderNumber } });
    expect(rejected.status(), orderNumber).toBe(400);
    expect(await rejected.json(), orderNumber).toEqual({
      error: 'Some fields are not valid.',
      details: [{ path: 'orderNumber', message: 'Enter the full order reference.' }],
    });
  }
  for (const orderNumber of ['', '   ']) {
    const rejected = await page.request.post(searchUrl, { data: { orderNumber } });
    expect(rejected.status(), JSON.stringify(orderNumber)).toBe(400);
    expect(await rejected.json(), JSON.stringify(orderNumber)).toEqual({
      error: 'Some fields are not valid.',
      details: [
        { path: 'orderNumber', message: 'Enter the full order reference.' },
        { path: '', message: 'Enter one search term.' },
      ],
    });
  }
  for (const [bib, details] of [
    [0, [
      { path: 'bib', message: 'Too small: expected number to be >=1' },
      { path: '', message: 'Enter one search term.' },
    ]],
    [-1, [{ path: 'bib', message: 'Too small: expected number to be >=1' }]],
    [1.5, [{ path: 'bib', message: 'Invalid input: expected int, received number' }]],
    [100000, [{ path: 'bib', message: 'Too big: expected number to be <=99999' }]],
    ['7', [{ path: 'bib', message: 'Invalid input: expected number, received string' }]],
    [null, [{ path: 'bib', message: 'Invalid input: expected number, received null' }]],
    [true, [{ path: 'bib', message: 'Invalid input: expected number, received boolean' }]],
  ] as const) {
    const rejected = await page.request.post(searchUrl, { data: { bib } });
    expect(rejected.status(), JSON.stringify(bib)).toBe(400);
    expect(await rejected.json(), JSON.stringify(bib)).toEqual({ error: 'Some fields are not valid.', details });
  }
  for (const licenseNumber of ['', '   ', '---', '!!']) {
    const rejected = await page.request.post(searchUrl, { data: { licenseNumber } });
    expect(rejected.status(), JSON.stringify(licenseNumber)).toBe(400);
    expect(await rejected.json(), JSON.stringify(licenseNumber)).toEqual({
      error: 'Some fields are not valid.',
      details: [
        { path: 'licenseNumber', message: 'Enter the full license number.' },
        { path: '', message: 'Enter one search term.' },
      ],
    });
  }
  const tooLongLicense = await page.request.post(searchUrl, { data: { licenseNumber: 'a'.repeat(31) } });
  expect(tooLongLicense.status()).toBe(400);
  expect(await tooLongLicense.json()).toEqual({
    error: 'Some fields are not valid.',
    details: [{ path: 'licenseNumber', message: 'Too big: expected string to have <=30 characters' }],
  });
  expect(await (await page.request.post(searchUrl, { data: { licenseNumber: 'a'.repeat(30) } })).json()).toEqual({ more: false, orders: [] });
  for (const [licenseNumber, message] of [
    [null, 'Invalid input: expected string, received null'],
    [1234, 'Invalid input: expected string, received number'],
    [true, 'Invalid input: expected string, received boolean'],
  ] as const) {
    const rejected = await page.request.post(searchUrl, { data: { licenseNumber } });
    expect(rejected.status(), JSON.stringify(licenseNumber)).toBe(400);
    expect(await rejected.json(), JSON.stringify(licenseNumber)).toEqual({
      error: 'Some fields are not valid.',
      details: [{ path: 'licenseNumber', message }],
    });
  }
});

test('registration managers can search, and finance and check-in cannot', async ({ page, browser, baseURL }) => {
  const { eventId, organizationId, eventUrl, config } = await publishedDemo(page.request);
  const paid = await place(page.request, eventId, config, 'role-paid', {
    firstName: 'Nia', lastName: 'Searchbound', email: 'nia.searchbound@example.test', team: 'Roleclubunique',
    licenseNumber: 'ROLE-77',
  }, true);
  const searchUrl = `${eventUrl}/participant-search`;
  const openAs = async (email: string, role: string) => {
    const context = await browser.newContext({ baseURL, extraHTTPHeaders: { Authorization: `Bearer test:${email}` } });
    await context.request.get('/api/me');
    expect((await page.request.post(`/api/organizations/${organizationId}/members`, { data: { email, role } })).status()).toBe(200);
    return context;
  };
  const managerEmail = `search-manager-${eventId}@example.test`;
  const financeEmail = `search-finance-${eventId}@example.test`;
  const volunteerEmail = `search-volunteer-${eventId}@example.test`;
  const managerContext = await openAs(managerEmail, 'registration_manager');
  const financeContext = await openAs(financeEmail, 'finance');
  const volunteerContext = await openAs(volunteerEmail, 'check_in_volunteer');
  try {
    const allowed = await managerContext.request.post(searchUrl, { data: { name: 'Searchbound' } });
    expect(allowed.status(), await allowed.text()).toBe(200);
    expect(await allowed.json()).toMatchObject({ orders: [{ orderId: paid.id, orderNumber: paid.orderNumber }] });
    const allowedTeam = await managerContext.request.post(searchUrl, { data: { team: '  roleclub  ' } });
    expect(allowedTeam.status(), await allowedTeam.text()).toBe(200);
    expect(await allowedTeam.json()).toEqual({
      more: false,
      orders: [{
        orderId: paid.id,
        eventId,
        eventName: config.event.name,
        riderName: 'Nia Searchbound',
        team: 'Roleclubunique',
        eventDemo: true,
        orderNumber: paid.orderNumber,
      }],
    });
    const allowedReference = await managerContext.request.post(searchUrl, { data: { orderNumber: ` ${paid.orderNumber.toLowerCase()} ` } });
    expect(allowedReference.status(), await allowedReference.text()).toBe(200);
    expect(allowedReference.headers()['cache-control']).toBe('no-store');
    expect(await allowedReference.json()).toEqual({
      more: false,
      orders: [{
        orderId: paid.id,
        eventId,
        eventName: config.event.name,
        riderName: 'Nia Searchbound',
        eventDemo: true,
        orderNumber: paid.orderNumber,
      }],
    });
    const allowedEvent = await managerContext.request.post(searchUrl, { data: { eventName: '  VALLEY   omnium  ' } });
    expect(allowedEvent.status(), await allowedEvent.text()).toBe(200);
    expect(allowedEvent.headers()['cache-control']).toBe('no-store');
    expect(await allowedEvent.json()).toEqual({
      more: false,
      orders: [{
        orderId: paid.id,
        eventId,
        eventName: config.event.name,
        riderName: 'Nia Searchbound',
        eventDemo: true,
        orderNumber: paid.orderNumber,
      }],
    });
    const allowedCategory = await managerContext.request.post(searchUrl, { data: { categoryName: '  masters   35+  ' } });
    expect(allowedCategory.status(), await allowedCategory.text()).toBe(200);
    expect(allowedCategory.headers()['cache-control']).toBe('no-store');
    expect(await allowedCategory.json()).toEqual({
      more: false,
      orders: [{
        orderId: paid.id,
        eventId,
        eventName: config.event.name,
        riderName: 'Nia Searchbound',
        eventDemo: true,
        orderNumber: paid.orderNumber,
      }],
    });
    const allowedBib = await managerContext.request.post(searchUrl, { data: { bib: 7 } });
    expect(allowedBib.status(), await allowedBib.text()).toBe(200);
    expect(allowedBib.headers()['cache-control']).toBe('no-store');
    expect(await allowedBib.json()).toEqual({ more: false, orders: [] });
    const allowedLicense = await managerContext.request.post(searchUrl, { data: { licenseNumber: ' role-77 ' } });
    expect(allowedLicense.status(), await allowedLicense.text()).toBe(200);
    expect(allowedLicense.headers()['cache-control']).toBe('no-store');
    expect(await allowedLicense.json()).toEqual({
      more: false,
      orders: [{
        orderId: paid.id,
        eventId,
        eventName: config.event.name,
        riderName: 'Nia Searchbound',
        eventDemo: true,
        orderNumber: paid.orderNumber,
      }],
    });
    expect(await allowedLicense.text()).not.toContain('ROLE-77');
    expect(await allowedLicense.text()).not.toContain('ROLE77');
    const financeDenied = await financeContext.request.post(searchUrl, { data: { name: 'Searchbound' } });
    expect(financeDenied.status()).toBe(403);
    expect((await financeContext.request.post(searchUrl, { data: { eventName: config.event.name } })).status()).toBe(403);
    expect((await financeContext.request.post(searchUrl, { data: { orderNumber: paid.orderNumber } })).status()).toBe(403);
    expect((await financeContext.request.post(searchUrl, { data: { team: 'Veloteamunique' } })).status()).toBe(403);
    expect((await financeContext.request.post(searchUrl, { data: { categoryName: 'Masters 35' } })).status()).toBe(403);
    const financeBib = await financeContext.request.post(searchUrl, { data: { bib: 7 } });
    expect(financeBib.status()).toBe(403);
    const financeLicense = await financeContext.request.post(searchUrl, { data: { licenseNumber: 'ROLE-77' } });
    expect(financeLicense.status()).toBe(403);
    expect(await financeDenied.json()).toEqual({ error: 'Your role in this organization does not allow this.' });
    expect(await financeBib.json()).toEqual({ error: 'Your role in this organization does not allow this.' });
    expect(await financeLicense.json()).toEqual({ error: 'Your role in this organization does not allow this.' });

    const volunteerDenied = await volunteerContext.request.post(searchUrl, { data: { name: 'Searchbound' } });
    expect(volunteerDenied.status()).toBe(403);
    expect(await volunteerDenied.json()).toEqual({ error: 'Your role in this organization does not allow this.' });
    const volunteerTeam = await volunteerContext.request.post(searchUrl, { data: { team: 'Roleclubunique' } });
    expect(volunteerTeam.status()).toBe(403);
    expect(await volunteerTeam.json()).toEqual({ error: 'Your role in this organization does not allow this.' });
    const volunteerReference = await volunteerContext.request.post(searchUrl, { data: { orderNumber: paid.orderNumber } });
    expect(volunteerReference.status()).toBe(403);
    expect(await volunteerReference.json()).toEqual({ error: 'Your role in this organization does not allow this.' });
    const volunteerEvent = await volunteerContext.request.post(searchUrl, { data: { eventName: config.event.name } });
    expect(volunteerEvent.status()).toBe(403);
    expect(await volunteerEvent.json()).toEqual({ error: 'Your role in this organization does not allow this.' });
    const volunteerCategory = await volunteerContext.request.post(searchUrl, { data: { categoryName: 'Masters 35' } });
    expect(volunteerCategory.status()).toBe(403);
    expect(await volunteerCategory.json()).toEqual({ error: 'Your role in this organization does not allow this.' });
    const volunteerBib = await volunteerContext.request.post(searchUrl, { data: { bib: 7 } });
    expect(volunteerBib.status()).toBe(403);
    expect(await volunteerBib.json()).toEqual({ error: 'Your role in this organization does not allow this.' });
    const volunteerLicense = await volunteerContext.request.post(searchUrl, { data: { licenseNumber: 'ROLE-77' } });
    expect(volunteerLicense.status()).toBe(403);
    expect(await volunteerLicense.json()).toEqual({ error: 'Your role in this organization does not allow this.' });
  } finally {
    await managerContext.close();
    await financeContext.close();
    await volunteerContext.close();
  }
});

test('participant search shows the newest 25 confirmed orders', async ({ page }) => {
  test.setTimeout(90_000);
  const { eventId, eventUrl, config } = await publishedDemo(page.request);
  const orders = [];
  for (let i = 0; i < 26; i += 1) {
    const firstName = `Quota${String(i).padStart(2, '0')}`;
    orders.push(await place(page.request, eventId, config, `quota-${i}`, {
      firstName, lastName: 'Quotafound', email: `${firstName.toLowerCase()}@example.test`, licenseCategory: '4', team: 'Quotasquadunique',
    }, true, 'RR-45'));
  }
  const oldest = orders[0];
  const newest = orders[25];
  const searchUrl = `${eventUrl}/participant-search`;
  const capped = await page.request.post(searchUrl, { data: { name: 'Quotafound' } });
  expect(capped.status(), await capped.text()).toBe(200);
  const body = await capped.json() as { more: boolean; orders: { orderId: string; orderNumber: string }[] };
  expect(body.more).toBe(true);
  expect(body.orders).toHaveLength(25);
  expect(body.orders[0].orderId).toBe(newest.id);
  expect(body.orders.map((order) => order.orderId)).not.toContain(oldest.id);
  expect(JSON.stringify(body)).not.toContain('Quotasquadunique');

  const cappedTeam = await page.request.post(searchUrl, { data: { team: 'Quotasquad' } });
  expect(cappedTeam.status(), await cappedTeam.text()).toBe(200);
  const teamBody = await cappedTeam.json() as { more: boolean; orders: { orderId: string; team?: string }[] };
  expect(teamBody.more).toBe(true);
  expect(teamBody.orders).toHaveLength(25);
  expect(teamBody.orders[0]).toMatchObject({ orderId: newest.id, team: 'Quotasquadunique' });
  expect(teamBody.orders.map((order) => order.orderId)).not.toContain(oldest.id);
  expect(teamBody.orders.every((order) => order.team === 'Quotasquadunique')).toBe(true);

  const cappedCategory = await page.request.post(searchUrl, { data: { categoryName: 'cat 4/5' } });
  expect(cappedCategory.status(), await cappedCategory.text()).toBe(200);
  const categoryBody = await cappedCategory.json() as { more: boolean; orders: { orderId: string; team?: string }[] };
  expect(categoryBody.more).toBe(true);
  expect(categoryBody.orders).toHaveLength(25);
  expect(categoryBody.orders[0].orderId).toBe(newest.id);
  expect(categoryBody.orders.map((order) => order.orderId)).not.toContain(oldest.id);
  expect(categoryBody.orders.every((order) => order.team === undefined)).toBe(true);

  const narrowed = await page.request.post(searchUrl, { data: { name: 'Quota00' } });
  expect(await narrowed.json()).toEqual({
    more: false,
    orders: [expect.objectContaining({ orderId: oldest.id, orderNumber: oldest.orderNumber, riderName: 'Quota00 Quotafound' })],
  });
});

test('participant search includes a confirmed order from another event in the organization', { tag: '@smoke' }, async ({ page }) => {
  const { eventId, organizationId, eventUrl, config } = await publishedDemo(page.request);
  const source = await (await page.request.get(eventUrl)).json() as { config: EventConfig };
  const created = await page.request.post(`/api/organizations/${organizationId}/events`, {
    data: { name: 'Second fictional event', template: 'road_race', startDate: '2027-04-04', timeZone: 'America/Los_Angeles' },
  });
  expect(created.status(), await created.text()).toBe(201);
  const same = await created.json() as { id: string; revision: number };
  const copied = await page.request.put(`/api/events/${same.id}/config`, {
    data: {
      revision: same.revision,
      config: {
        ...source.config,
        event: { ...source.config.event, name: 'Second fictional event', isDemo: false },
        categories: source.config.categories.map((category) => ({
          ...category,
          name: category.timingCode === 'RR-M35-34' ? 'Fictional Category Masters' : category.name,
          registration: { ...category.registration, opensAt: null, closesAt: null },
        })),
      },
    },
  });
  expect(copied.status(), await copied.text()).toBe(200);
  expect((await publishReviewed(page.request, `/api/events/${same.id}`, { acknowledgeWarnings: true })).status()).toBe(200);
  const secondConfig = (await (await page.request.get(`/api/events/${same.id}`)).json() as { config: EventConfig }).config;

  const rider = { firstName: 'Ada', lastName: 'Crossorg', email: 'ada.crossorg@example.test', team: 'Crossclubunique', licenseNumber: 'CROSS-55' };
  const here = await place(page.request, eventId, config, 'cross-here', rider, true);
  const there = await place(page.request, same.id, secondConfig, 'cross-there', { ...rider, email: 'ada.crossorg.there@example.test' }, true);
  const outside = await publishedDemo(page.request);
  const outsideOrder = await place(page.request, outside.eventId, outside.config, 'cross-outside', { ...rider, email: 'ada.crossorg.outside@example.test' }, true);

  expect(here.orderNumber).toMatch(/^DEMO-[A-F0-9]{8}$/);
  expect(there.orderNumber).toMatch(/^CR-[A-F0-9]{8}$/);
  expect(outsideOrder.orderNumber).toMatch(/^DEMO-[A-F0-9]{8}$/);
  for (const order of [here, there]) {
    const byReference = await page.request.post(`${eventUrl}/participant-search`, {
      data: { orderNumber: order.orderNumber.toLowerCase() },
    });
    expect(byReference.status(), await byReference.text()).toBe(200);
    expect(byReference.headers()['cache-control']).toBe('no-store');
    const referenceBody = await byReference.json();
    expect(referenceBody).toMatchObject({ more: false, orders: [{ orderId: order.id }] });
    expect(referenceBody).toEqual({
      more: false,
      orders: [{
        orderId: order.id,
        eventId: order.id === here.id ? eventId : same.id,
        eventName: order.id === here.id ? config.event.name : 'Second fictional event',
        riderName: 'Ada Crossorg',
        eventDemo: order.id === here.id,
        orderNumber: order.orderNumber,
      }],
    });
  }
  const foreignReference = await page.request.post(`${eventUrl}/participant-search`, {
    data: { orderNumber: outsideOrder.orderNumber },
  });
  expect(foreignReference.status()).toBe(200);
  expect(await foreignReference.json()).toEqual({ more: false, orders: [] });
  const byCategory = await page.request.post(`${eventUrl}/participant-search`, { data: { categoryName: 'masters Category' } });
  expect(byCategory.status(), await byCategory.text()).toBe(200);
  expect(await byCategory.json()).toMatchObject({ more: false, orders: [{ orderId: there.id }] });
  expect(await byCategory.json()).toEqual({
    more: false,
    orders: [{
      orderId: there.id,
      eventId: same.id,
      eventName: 'Second fictional event',
      riderName: 'Ada Crossorg',
      eventDemo: false,
      orderNumber: there.orderNumber,
    }],
  });

  const byEvent = await page.request.post(`${eventUrl}/participant-search`, { data: { eventName: 'FICTIONAL Second' } });
  expect(byEvent.status(), await byEvent.text()).toBe(200);
  expect(await byEvent.json()).toMatchObject({ more: false, orders: [{ orderId: there.id, eventName: 'Second fictional event' }] });
  expect(await byEvent.json()).toEqual({
    more: false,
    orders: [{
      orderId: there.id,
      eventId: same.id,
      eventName: 'Second fictional event',
      riderName: 'Ada Crossorg',
      eventDemo: false,
      orderNumber: there.orderNumber,
    }],
  });
  const byDemoEvent = await page.request.post(`${eventUrl}/participant-search`, { data: { eventName: outside.config.event.name } });
  expect(byDemoEvent.status(), await byDemoEvent.text()).toBe(200);
  expect(await byDemoEvent.json()).toMatchObject({ more: false, orders: [{ orderId: here.id }] });
  expect(await byDemoEvent.json()).toEqual({
    more: false,
    orders: [{
      orderId: here.id,
      eventId,
      eventName: config.event.name,
      riderName: 'Ada Crossorg',
      eventDemo: true,
      orderNumber: here.orderNumber,
    }],
  });

  const partialReference = await page.request.post(`${eventUrl}/participant-search`, {
    data: { orderNumber: there.orderNumber.slice(0, -1) },
  });
  expect(partialReference.status()).toBe(400);
  expect(await partialReference.json()).toEqual({
    error: 'Some fields are not valid.',
    details: [{ path: 'orderNumber', message: 'Enter the full order reference.' }],
  });

  const found = await page.request.post(`${eventUrl}/participant-search`, { data: { name: 'crossorg ada' } });
  expect(found.status(), await found.text()).toBe(200);
  expect(await found.json()).toEqual({
    more: false,
    orders: [
      {
        orderId: there.id,
        eventId: same.id,
        eventName: 'Second fictional event',
        riderName: 'Ada Crossorg',
        eventDemo: false,
        orderNumber: there.orderNumber,
      },
      {
        orderId: here.id,
        eventId,
        eventName: config.event.name,
        riderName: 'Ada Crossorg',
        eventDemo: true,
        orderNumber: here.orderNumber,
      },
    ],
  });
  const byLicense = await page.request.post(`${eventUrl}/participant-search`, { data: { licenseNumber: 'cross 55' } });
  expect(byLicense.status(), await byLicense.text()).toBe(200);
  expect(byLicense.headers()['cache-control']).toBe('no-store');
  expect(await byLicense.json()).toEqual(await found.json());
  expect(JSON.stringify(await byLicense.json())).not.toContain(outsideOrder.id);
  expect(await byLicense.text()).not.toContain('CROSS-55');
  expect(await byLicense.text()).not.toContain('CROSS55');

  const byTeam = await page.request.post(`${eventUrl}/participant-search`, { data: { team: 'crossclub' } });
  expect(byTeam.status(), await byTeam.text()).toBe(200);
  expect(await byTeam.json()).toEqual({
    more: false,
    orders: [
      {
        orderId: there.id,
        eventId: same.id,
        eventName: 'Second fictional event',
        riderName: 'Ada Crossorg',
        team: 'Crossclubunique',
        eventDemo: false,
        orderNumber: there.orderNumber,
      },
      {
        orderId: here.id,
        eventId,
        eventName: config.event.name,
        riderName: 'Ada Crossorg',
        team: 'Crossclubunique',
        eventDemo: true,
        orderNumber: here.orderNumber,
      },
    ],
  });

  const unpaid = await place(page.request, same.id, secondConfig, 'cross-unpaid', { ...rider, email: 'ada.crossorg.unpaid@example.test' }, false);
  expect(JSON.stringify(await (await page.request.post(`${eventUrl}/participant-search`, { data: { categoryName: 'masters Category' } })).json())).not.toContain(unpaid.id);
  const current = await (await page.request.get(`/api/events/${same.id}`)).json() as { revision: number; config: EventConfig };
  // A draft rename stays unpublished, so search still uses the published event name.
  const renamed = await page.request.put(`/api/events/${same.id}/config`, {
    data: {
      revision: current.revision,
      config: { ...current.config, event: { ...current.config.event, name: 'Harbor criterium unpublished' } },
    },
  });
  expect(renamed.status(), await renamed.text()).toBe(200);
  const publishedName = await page.request.post(`${eventUrl}/participant-search`, { data: { eventName: '  FICTIONAL   second  ' } });
  expect(publishedName.status(), await publishedName.text()).toBe(200);
  expect(await publishedName.json()).toEqual({
    more: false,
    orders: [{
      orderId: there.id,
      eventId: same.id,
      eventName: 'Second fictional event',
      riderName: 'Ada Crossorg',
      eventDemo: false,
      orderNumber: there.orderNumber,
    }],
  });
  expect(JSON.stringify(await publishedName.json())).not.toContain(unpaid.id);
  for (const eventName of ['Harbor criterium', 'unpublished', 'Crossorg', 'Crossclubunique', 'Second missingword']) {
    const empty = await page.request.post(`${eventUrl}/participant-search`, { data: { eventName } });
    expect(await empty.json(), eventName).toEqual({ more: false, orders: [] });
  }
});

test('category search uses the published category name and a confirmed entry in this organization', async ({ page }) => {
  const { eventId, eventUrl, config } = await publishedDemo(page.request);
  const rider = { firstName: 'Nia', lastName: 'Searchbound', email: 'nia.category@example.test', team: 'Categoryclubunique' };
  const paid = await place(page.request, eventId, config, 'category-paid', rider, true);
  const held = await place(page.request, eventId, config, 'category-held', { ...rider, email: 'held.category@example.test' }, false);
  const searchUrl = `${eventUrl}/participant-search`;
  const order = {
    orderId: paid.id,
    eventId,
    eventName: config.event.name,
    riderName: 'Nia Searchbound',
    eventDemo: true,
    orderNumber: paid.orderNumber,
  };
  const search = async (categoryName: string) => {
    const response = await page.request.post(searchUrl, { data: { categoryName } });
    expect(response.status(), `${categoryName}: ${await response.text()}`).toBe(200);
    expect(response.headers()['cache-control']).toBe('no-store');
    return response.json();
  };

  expect(await search('  masters   35+  ')).toEqual({ more: false, orders: [order] });
  expect(JSON.stringify(await search('Masters 35'))).not.toContain(held.id);
  expect(await search('Masters 50')).toEqual({ more: false, orders: [] });
  expect(await search('Categoryclubunique')).toEqual({ more: false, orders: [] });

  const outside = await publishedDemo(page.request);
  const outsideCurrent = await (await page.request.get(outside.eventUrl)).json() as { revision: number; config: EventConfig };
  const outsideRenamed = await page.request.put(`${outside.eventUrl}/config`, {
    data: {
      revision: outsideCurrent.revision,
      config: {
        ...outsideCurrent.config,
        categories: outsideCurrent.config.categories.map((category) => (
          category.timingCode === 'RR-M35-34' ? { ...category, name: 'Foreignonly Category Name' } : category
        )),
      },
    },
  });
  expect(outsideRenamed.status(), await outsideRenamed.text()).toBe(200);
  expect((await publishReviewed(page.request, outside.eventUrl, { acknowledgeWarnings: true })).status()).toBe(200);
  const outsideConfig = (await (await page.request.get(outside.eventUrl)).json() as { config: EventConfig }).config;
  const foreign = await place(page.request, outside.eventId, outsideConfig, 'category-foreign', {
    ...rider, email: 'foreign.category@example.test',
  }, true);
  const foreignFound = await page.request.post(`${outside.eventUrl}/participant-search`, { data: { categoryName: 'Foreignonly Category' } });
  expect(foreignFound.status(), await foreignFound.text()).toBe(200);
  expect(await foreignFound.json()).toEqual({
    more: false,
    orders: [{
      orderId: foreign.id,
      eventId: outside.eventId,
      eventName: outside.config.event.name,
      riderName: 'Nia Searchbound',
      eventDemo: true,
      orderNumber: foreign.orderNumber,
    }],
  });
  expect(await search('Foreignonly Category')).toEqual({ more: false, orders: [] });

  const current = await (await page.request.get(eventUrl)).json() as { revision: number; config: EventConfig };
  const drafted = await page.request.put(`${eventUrl}/config`, {
    data: {
      revision: current.revision,
      config: {
        ...current.config,
        categories: current.config.categories.map((category) => (
          category.timingCode === 'RR-M35-34' ? { ...category, name: 'Draftonly Category Name' } : category
        )),
      },
    },
  });
  expect(drafted.status(), await drafted.text()).toBe(200);
  expect(await search('Draftonly Category')).toEqual({ more: false, orders: [] });
  expect(await search('Masters 35')).toEqual({ more: false, orders: [order] });

  expect((await publishReviewed(page.request, eventUrl, { acknowledgeWarnings: true })).status()).toBe(200);
  expect(await search('  draftonly   category  ')).toEqual({ more: false, orders: [order] });
  expect(await search('Masters 35')).toEqual({ more: false, orders: [] });
  expect(await search('Draftonly missingword')).toEqual({ more: false, orders: [] });

  const withdrawn = await page.request.get(`/api/orders/${paid.id}`);
  expect(withdrawn.status()).toBe(200);
  const entryId = (await withdrawn.json() as { entries: { id: string; status: string }[] }).entries.find((entry) => entry.status === 'confirmed')?.id;
  expect(entryId).toBeTruthy();
  const removed = await page.request.post(`/api/order-entries/${entryId}/withdraw`, { data: { reason: 'Fictional withdrawal for category search' } });
  expect(removed.status(), await removed.text()).toBe(200);
  const after = await removed.json() as { status: string; entries: { status: string }[] };
  expect(after.status).toBe('confirmed');
  expect(after.entries.every((entry) => entry.status === 'withdrawn')).toBe(true);
  expect(await search('Draftonly Category')).toEqual({ more: false, orders: [] });
});

async function assignActiveBib(request: APIRequestContext, eventUrl: string, orderId: string, bib: number) {
  const order = await (await request.get(`/api/orders/${orderId}`)).json() as { entries: { id: string; status: string }[] };
  const entry = order.entries.find((row) => row.status === 'confirmed');
  expect(entry, orderId).toBeTruthy();
  expect((await request.post(`/api/order-entries/${entry!.id}/license-review`, {
    data: { note: 'Fictional license reviewed for bib search', expectedRider: await expectedRiderOf(request, orderId) },
  })).status()).toBe(200);
  const desk = await (await request.get(`${eventUrl}/check-in`)).json() as {
    dayId: string;
    riders: { orderId: string; result: { ready: boolean }; entries: { id: string }[] }[];
  };
  const rider = desk.riders.find((row) => row.orderId === orderId);
  expect(rider?.result.ready, orderId).toBe(true);
  expect((await request.post(`${eventUrl}/check-in/${orderId}/walk-up`, {
    data: { dayId: desk.dayId, entryId: rider!.entries[0].id },
  })).status()).toBe(200);
  const checkedIn = await request.post(`${eventUrl}/check-in/${orderId}`, { data: { dayId: desk.dayId, bib } });
  expect(checkedIn.ok(), await checkedIn.text()).toBe(true);
  return { dayId: desk.dayId, checkInUrl: `${eventUrl}/check-in/${orderId}` };
}

test('bib search returns the exact active number for confirmed orders in the organization', { tag: '@smoke' }, async ({ page }) => {
  const { eventId, organizationId, eventUrl, config } = await publishedDemo(page.request);
  const source = await (await page.request.get(eventUrl)).json() as { config: EventConfig };
  const created = await page.request.post(`/api/organizations/${organizationId}/events`, {
    data: { name: 'Second fictional event', template: 'road_race', startDate: '2027-04-04', timeZone: 'America/Los_Angeles' },
  });
  expect(created.status(), await created.text()).toBe(201);
  const same = await created.json() as { id: string; revision: number };
  const copied = await page.request.put(`/api/events/${same.id}/config`, {
    data: {
      revision: same.revision,
      config: {
        ...source.config,
        event: { ...source.config.event, name: 'Second fictional event', isDemo: false },
        categories: source.config.categories.map((category) => ({
          ...category,
          registration: { ...category.registration, opensAt: null, closesAt: null },
        })),
      },
    },
  });
  expect(copied.status(), await copied.text()).toBe(200);
  const sameUrl = `/api/events/${same.id}`;
  expect((await publishReviewed(page.request, sameUrl, { acknowledgeWarnings: true })).status()).toBe(200);
  const secondConfig = (await (await page.request.get(sameUrl)).json() as { config: EventConfig }).config;
  const outside = await publishedDemo(page.request);

  for (const url of [eventUrl, sameUrl, outside.eventUrl]) {
    expect((await page.request.put(`${url}/bib-settings`, {
      data: { scope: 'weekend', ranges: [{ scope: 'weekend', first: 1, last: 99 }] },
    })).ok()).toBe(true);
  }

  const rider = { firstName: 'Ada', lastName: 'Bibfound', email: 'ada.bibfound@example.test', team: 'Bibclubunique' };
  const here = await place(page.request, eventId, config, 'bib-here', rider, true);
  const there = await place(page.request, same.id, secondConfig, 'bib-there', { ...rider, email: 'ada.bibfound.there@example.test' }, true);
  const seventeen = await place(page.request, eventId, config, 'bib-seventeen', {
    firstName: 'Nia', lastName: 'Bibother', email: 'nia.bibother@example.test', team: 'Bibclubunique',
  }, true);
  const unpaid = await place(page.request, eventId, config, 'bib-unpaid', { ...rider, email: 'ada.bibfound.unpaid@example.test' }, false);
  const foreign = await place(page.request, outside.eventId, outside.config, 'bib-foreign', { ...rider, email: 'ada.bibfound.foreign@example.test' }, true);
  const hereBib = await assignActiveBib(page.request, eventUrl, here.id, 7);
  await assignActiveBib(page.request, sameUrl, there.id, 7);
  await assignActiveBib(page.request, eventUrl, seventeen.id, 17);
  await assignActiveBib(page.request, outside.eventUrl, foreign.id, 7);
  const refused = await page.request.post(`${eventUrl}/check-in/${unpaid.id}`, { data: { dayId: hereBib.dayId, bib: 19 } });
  expect(refused.status()).toBe(409);

  const searchUrl = `${eventUrl}/participant-search`;
  const byBib = async (bib: number) => {
    const response = await page.request.post(searchUrl, { data: { bib } });
    expect(response.status(), await response.text()).toBe(200);
    expect(response.headers()['cache-control']).toBe('no-store');
    return response.json();
  };
  const hereOrder = {
    orderId: here.id, eventId, eventName: config.event.name, riderName: 'Ada Bibfound', eventDemo: true, orderNumber: here.orderNumber,
  };
  const thereOrder = {
    orderId: there.id, eventId: same.id, eventName: 'Second fictional event', riderName: 'Ada Bibfound', eventDemo: false, orderNumber: there.orderNumber,
  };
  expect(await byBib(7)).toEqual({ more: false, orders: [thereOrder, hereOrder] });
  expect(JSON.stringify(await byBib(7))).not.toContain(seventeen.id);
  expect(JSON.stringify(await byBib(7))).not.toContain(unpaid.id);
  expect(JSON.stringify(await byBib(7))).not.toContain(foreign.id);
  expect(JSON.stringify(await byBib(7))).not.toContain('Bibclubunique');
  expect(await byBib(17)).toEqual({
    more: false,
    orders: [{
      orderId: seventeen.id, eventId, eventName: config.event.name, riderName: 'Nia Bibother', eventDemo: true, orderNumber: seventeen.orderNumber,
    }],
  });
  expect(await byBib(70)).toEqual({ more: false, orders: [] });
  expect(await byBib(1)).toEqual({ more: false, orders: [] });
  const foreignFound = await page.request.post(`${outside.eventUrl}/participant-search`, { data: { bib: 7 } });
  expect(foreignFound.status(), await foreignFound.text()).toBe(200);
  expect(await foreignFound.json()).toEqual({
    more: false,
    orders: [{
      orderId: foreign.id,
      eventId: outside.eventId,
      eventName: outside.config.event.name,
      riderName: 'Ada Bibfound',
      eventDemo: true,
      orderNumber: foreign.orderNumber,
    }],
  });

  const data = { dayId: hereBib.dayId, bib: 8, reason: 'Replace fictional bib', acknowledgeCheckedIn: true };
  const preview = await page.request.post(`${hereBib.checkInUrl}/bib/preview`, { data });
  expect(preview.ok(), await preview.text()).toBe(true);
  const { fingerprint } = await preview.json();
  const changed = await page.request.post(`${hereBib.checkInUrl}/bib`, { data: { ...data, fingerprint } });
  expect(changed.ok(), await changed.text()).toBe(true);
  expect(await byBib(7)).toEqual({ more: false, orders: [thereOrder] });
  expect(await byBib(8)).toEqual({ more: false, orders: [hereOrder] });
});
