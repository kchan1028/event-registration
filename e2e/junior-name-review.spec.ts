// @covers src/shared/riderIdentity.ts
// @covers src/server/identity.ts
// @covers src/web/registrations/SameRider.tsx
import { expect, test } from './fixtures';
import { publishReviewed } from './support/publish';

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
    return (await created.json()) as { id: string; orderNumber: string; entries: { id: string }[] };
  };
  const [one, two] = ['guardian.one@example.test', 'guardian.two@example.test'];
  const firstRobin = await enter('Robin', one);
  const robin = await enter('Robin', two);
  await enter('Casey', one);
  await enter('CASEY', two);
  // Withdrawing the extra entry settles the pair without linking it.
  await enter('Riley', one);
  const extra = await enter('Riley', two);
  const paid = await page.request.post(`/api/orders/${extra.id}/payment`, { headers: { Authorization: `Bearer test:${two}` }, data: { attemptId: `junior-review-pay-${extra.id}`, outcome: 'success' } });
  expect(paid.status(), await paid.text()).toBe(200);
  const suggested = async () => ((await (await page.request.get(`/api/events/${eventId}/rider-identity`)).json()).suggestions as { a: string; b: string }[]).flatMap((s) => [s.a, s.b]);
  expect(await suggested()).toContain(extra.id);
  const withdrawn = await page.request.post(`/api/order-entries/${extra.entries[0].id}/withdraw`, { data: { reason: 'Second entry for one junior' } });
  expect(withdrawn.status(), await withdrawn.text()).toBe(200);
  expect(await suggested()).not.toContain(extra.id);

  // Not suggested: a different name, or one name in different categories.
  await enter('Jamie', one);
  await enter('Morgan', one);
  await enter('Morgan', two, 'CR-45');

  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto(`/#/events/${eventId}/registrations`);
  const review = page.getByRole('region', { name: 'Same rider?' });
  const pairs = review.getByRole('listitem').filter({ hasText: 'Same junior name in the same category' });
  await expect(pairs).toHaveCount(2);
  await expect(review).not.toContainText(/Jamie|Morgan|Riley/);

  const casey = pairs.filter({ hasText: 'Casey' });
  await expect(casey).toContainText('If this is one junior, link the orders, then withdraw the extra entry');
  await casey.getByRole('button', { name: 'Not the same rider' }).click();
  await expect(pairs).toHaveCount(1);

  await expect(pairs).toContainText(firstRobin.orderNumber);
  await expect(pairs).toContainText(robin.orderNumber);
  await pairs.getByRole('button', { name: 'Link as one rider' }).click();
  await expect(pairs).toHaveCount(0);
  await expect(review.getByRole('heading', { name: 'Linked riders' })).toBeVisible();

  await page.reload();
  await expect(review.getByRole('heading', { name: 'Linked riders' })).toBeVisible();
  await expect(pairs).toHaveCount(0);
});
