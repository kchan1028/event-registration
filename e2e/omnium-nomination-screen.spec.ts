// @covers src/web/registrations/OmniumNominations.tsx
// @covers src/web/Registrations.tsx
import AxeBuilder from '@axe-core/playwright';
import { expect, test } from './fixtures';
import { publishReviewed } from './support/publish';

const RIDER = { firstName: 'Nomi', lastName: 'Fictional', email: 'nomi.screen@example.test', team: '', racingAge: 40, licenseCategory: '3', licenseType: 'annual', competitionClass: 'men', collegiateDivision: null, guardian: null, emergencyContact: { name: 'Pat Fictional', phone: '555-555-0199' } };

test('an organizer accepts and later declines an omnium nomination in Registrations', { tag: '@smoke' }, async ({ page }) => {
  const { eventId } = await (await page.request.post('/api/demo/berkeley-omnium')).json();
  const eventUrl = `/api/events/${eventId}`;
  expect((await publishReviewed(page.request, eventUrl, { acknowledgeWarnings: true })).status()).toBe(200);
  const { config } = await (await page.request.get(eventUrl)).json();
  const id = (code: string) => config.categories.find((c: { timingCode: string }) => c.timingCode === code).id;
  const held = await (await page.request.post(`/api/rider/events/${eventId}/orders`, { data: {
    clientRequestId: `screen-${eventId}`, categoryIds: [id('RR-M35-34'), id('CR-M35-34')], bundleIntent: config.registration.bundles[0].id, rider: RIDER,
    waiver: { version: config.registration.waiverVersion, read: true, agreed: true, signatureName: 'Nomi Fictional', signerRole: 'rider' },
  } })).json();
  const paid = await (await page.request.post(`/api/orders/${held.id}/payment`, { data: { attemptId: `screen-pay-${eventId}`, outcome: 'success' } })).json();

  await page.goto(`/#/events/${eventId}/registrations`);
  const section = page.getByRole('region', { name: /^Omnium nominations/ });
  await expect(section.getByRole('heading', { level: 3 })).toHaveText('Omnium nominations (1 to review)');
  const row = section.getByRole('listitem').filter({ hasText: paid.orderNumber });
  await expect(row).toContainText('Awaiting review');
  await expect(row).toContainText('Berkeley Omnium podium');

  await row.getByRole('button', { name: `Accept the nomination for Nomi Fictional, order ${paid.orderNumber}` }).click();
  await row.getByLabel('Reason').fill('Entered both races in the masters field');
  await row.getByRole('button', { name: 'Accept nomination' }).click();
  await expect(row).toContainText('Accepted by');
  await expect(row).toContainText('Entered both races in the masters field');
  await expect(section.getByRole('heading', { level: 3 })).toHaveText('Omnium nominations');
  expect((await new AxeBuilder({ page }).include('[aria-labelledby="omnium-nominations-title"]').withTags(['wcag2a', 'wcag2aa', 'wcag21aa']).analyze()).violations).toEqual([]);

  // A later withdrawal flags the nomination; the acceptance stays until a new review.
  expect((await page.request.post(`/api/order-entries/${paid.entries[1].id}/withdraw`, { data: { reason: 'Fictional withdrawal for the screen test' } })).ok()).toBe(true);
  await page.reload();
  await expect(row).toContainText('A nominated race entry is no longer active. Review this nomination again.');
  await expect(section.getByRole('heading', { level: 3 })).toHaveText('Omnium nominations (1 to review)');
  await expect(row).toContainText('Accepted');
  await row.getByRole('button', { name: /^Decline the nomination/ }).click();
  await row.getByLabel('Reason').fill('Withdrew from the criterium');
  await row.getByRole('button', { name: 'Decline nomination' }).click();
  await expect(row.getByText('Declined', { exact: true })).toBeVisible();
  // Reviewed after the change: no longer counted, and the warning says so.
  await expect(section.getByRole('heading', { level: 3 })).toHaveText('Omnium nominations');
  await expect(row).toContainText('A nominated race entry is no longer active. Reviewed since that change.');
  await row.getByText('Earlier reviews (1)').click();
  await expect(row).toContainText('Entered both races in the masters field');

  await page.setViewportSize({ width: 390, height: 900 });
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(390);
});
