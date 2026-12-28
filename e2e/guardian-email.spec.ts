// @covers src/server/orders.ts
// @covers src/shared/checkout.ts
import pg from 'pg';
import { expect, test } from './fixtures';
import { publishReviewed } from './support/publish';

const FORMAT = 'This email address is missing an @ or a domain. Check it and try again.';

function databaseUrl(): string {
  const url = new URL(process.env.E2E_DATABASE_URL ?? 'postgres://cyclereg:cyclereg@127.0.0.1:5432/cyclereg_e2e');
  expect(['localhost', '127.0.0.1', '::1', '[::1]']).toContain(url.hostname);
  return url.toString();
}

/** An older order can already store a guardian email that a new registration would refuse. */
async function storeGuardianEmail(orderId: string, email: string) {
  const client = new pg.Client({ connectionString: databaseUrl() });
  await client.connect();
  try {
    const updated = await client.query(
      `UPDATE orders SET rider_json = jsonb_set(rider_json, '{guardian,email}', to_jsonb($2::text)) WHERE id = $1 RETURNING rider_json #>> '{guardian,email}' AS email`,
      [orderId, email],
    );
    expect(updated.rows[0]?.email).toBe(email);
  } finally {
    await client.end();
  }
}

test('a new registration refuses an unusable guardian email, and an older order with one can still be corrected', { tag: '@smoke' }, async ({ page }) => {
  const demo = await page.request.post('/api/demo');
  expect(demo.status()).toBe(201);
  const { eventId } = await demo.json();
  expect((await publishReviewed(page.request, `/api/events/${eventId}`, { acknowledgeWarnings: true })).status()).toBe(200);
  const { config } = await (await page.request.get(`/api/events/${eventId}`)).json();
  const categoryId = config.categories.find((category: { timingCode: string }) => category.timingCode === 'RR-J1516').id as string;
  const rider = {
    firstName: 'Ana', lastName: 'Fictional', email: 'ana.fictional@example.test', phone: '', team: '',
    racingAge: 16, licenseCategory: '5', licenseType: 'annual', competitionClass: 'men', collegiateDivision: null,
    emergencyContact: { name: 'Pat Fictional', phone: '555-555-0199' },
    guardian: { name: 'Pat Fictional', relationship: 'Parent', email: 'not an email', phone: '' },
  };
  const waiver = { version: config.registration.waiverVersion, read: true, agreed: true, signatureName: 'Pat Fictional', signerRole: 'guardian' };
  const reserve = (email: string, key: string) => page.request.post(`/api/rider/events/${eventId}/orders`, {
    data: { clientRequestId: `guardian-email-${key}-${eventId}`, categoryIds: [categoryId], rider: { ...rider, guardian: { ...rider.guardian, email } }, waiver },
  });

  const refused = await reserve('not an email', 'refused');
  expect(refused.status(), await refused.text()).toBe(400);
  expect(await refused.json()).toMatchObject({
    error: 'Some fields are not valid.',
    details: [{ path: 'guardian.email', message: FORMAT }],
  });

  const accepted = await reserve('', 'accepted');
  expect(accepted.status(), await accepted.text()).toBe(201);
  const order = await accepted.json() as { id: string; rider: { email: string; guardian: { email: string } } };
  expect(order.rider.email).toBe(rider.email);
  expect(order.rider.guardian.email).toBe('');

  await storeGuardianEmail(order.id, 'not an email');
  const corrected = await page.request.post(`/api/orders/${order.id}/rider-corrections`, {
    data: { changes: { team: 'Fictional Club' }, reason: 'Rider emailed a team name' },
  });
  expect(corrected.status(), await corrected.text()).toBe(200);
  const saved = await corrected.json();
  expect(saved.rider.team).toBe('Fictional Club');
  expect(saved.rider.email).toBe(rider.email);
  expect(saved.rider.guardian.email).toBe('not an email');
});
