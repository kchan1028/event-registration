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
    return (await created.json()) as { id: string; orderNumber: string };
  };
  const [one, two] = ['guardian.one@example.test', 'guardian.two@example.test'];
  const firstRobin = await enter('Robin', one);
  const robin = await enter('Robin', two);
  await enter('Casey', one);
  await enter('CASEY', two);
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
