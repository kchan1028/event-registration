import { expect, test } from './fixtures';
import type { EventConfig } from '../src/shared/schema';
import { seedRegistrationCase } from './support/registration-case';

test('a public criterium purchase leaves a separate invitational draft empty', async ({ page }) => {
  const publicId = await seedRegistrationCase(page.request, 'criterium');
  const publicUrl = `/api/events/${publicId}`;
  const { config } = await (await page.request.get(publicUrl)).json() as { config: EventConfig };
  const category = config.categories.find((item) => item.name === 'Women Cat 3/4/5')!;
  const copy = await page.request.post(`${publicUrl}/copy`, { data: { name: 'Fictional invitational program draft' } });
  expect(copy.status(), await copy.text()).toBe(201);
  const draft = await copy.json() as { id: string; config: EventConfig };
  const draftCategory = draft.config.categories.find((item) => item.timingCode === category.timingCode)!;
  const publicEvents = await (await page.request.get('/api/public/events')).json() as { id: string }[];
  expect(publicEvents.some((event) => event.id === publicId)).toBe(true);
  expect(publicEvents.some((event) => event.id === draft.id)).toBe(false);

  const headers = { Authorization: 'Bearer test:public-program-rider@example.test' };
  const place = (eventId: string, categoryIds: string[], clientRequestId: string) => page.request.post(
    `/api/rider/events/${eventId}/orders`, {
      headers,
      data: {
        clientRequestId, categoryIds, selfRegistrationConfirmed: true,
        rider: {
          firstName: 'Fictional', lastName: 'Rider', email: 'public-program-rider@example.test', team: '',
          racingAge: 40, licenseCategory: '3', licenseType: 'annual', competitionClass: 'women',
          collegiateDivision: null, guardian: null, emergencyContact: { name: 'Fictional Contact', phone: '555-555-0180' },
        },
        waiver: { version: config.registration.waiverVersion, read: true, agreed: true, signatureName: 'Fictional Rider', signerRole: 'rider' },
      },
    },
  );
  const draftOrder = await place(draft.id, [draftCategory.id], 'fictional-draft-checkout');
  expect(draftOrder.status()).toBe(409);
  expect((await draftOrder.json()).error).toContain('no published version');
  const mixedOrder = await place(publicId, [category.id, draftCategory.id], 'fictional-mixed-program');
  expect(mixedOrder.status()).toBe(422);
  expect(await (await page.request.get(`${publicUrl}/orders`)).json()).toEqual([]);

  const publicOrder = await place(publicId, [category.id], 'fictional-public-criterium');
  expect(publicOrder.status(), await publicOrder.text()).toBe(201);
  const held = await publicOrder.json();
  const paid = await page.request.post(`/api/orders/${held.id}/payment`, {
    headers, data: { attemptId: `fictional-public-criterium-payment-${held.id}`, outcome: 'success' },
  });
  expect(paid.status(), await paid.text()).toBe(200);
  expect(await paid.json()).toMatchObject({
    eventId: publicId, status: 'confirmed', entries: [{ categoryId: category.id, status: 'confirmed' }],
  });
  expect(await (await page.request.get(`/api/events/${draft.id}/orders`)).json()).toEqual([]);
});
