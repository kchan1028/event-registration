// @covers src/web/Register.tsx
// @covers src/web/registrations/Waitlists.tsx
// @covers src/web/api.ts
import AxeBuilder from '@axe-core/playwright';
import { expect, test, type Page } from './fixtures';
import type { EventConfig } from '../src/shared/schema';
import { publishReviewed } from './support/publish';

/** A published demo event whose Masters 50+ road race is full, with its waitlist on. `room` adds free places. */
async function fullCategory(page: Page) {
  const { eventId } = (await (await page.request.post('/api/demo')).json()) as { eventId: string };
  const url = `/api/events/${eventId}`;
  const read = async () => (await (await page.request.get(url)).json()) as { config: EventConfig; revision: number; entries: { categoryId: string }[] };
  const cat = (config: EventConfig) => config.categories.find((c) => c.timingCode === 'RR-M50')!;
  const id = cat((await read()).config).id;
  if (!(await read()).entries.some((e) => e.categoryId === id)) expect((await page.request.post(`${url}/test-entries`, { data: { categoryId: id, count: 1 } })).ok()).toBe(true);
  const used = (await read()).entries.filter((e) => e.categoryId === id).length;
  const setRoom = async (room: number) => {
    const { config, revision } = await read();
    Object.assign(cat(config), { cap: used + room, waitlistEnabled: true });
    expect((await page.request.put(`${url}/config`, { data: { config, revision } })).ok()).toBe(true);
    expect((await publishReviewed(page.request, url, { acknowledgeWarnings: true, acknowledgeImpact: true })).ok()).toBe(true);
  };
  await setRoom(0);
  return { eventId, categoryId: id, name: cat((await read()).config).name, setRoom };
}

test('the waitlist form names each problem beside its field and moves focus to the result', { tag: '@smoke' }, async ({ page }) => {
  const { eventId, name } = await fullCategory(page);
  await page.goto(`/#/register/${eventId}`);
  await page.getByLabel('Racing age').fill('55');
  await page.getByLabel('License category').selectOption({ label: 'Cat 4' });
  await page.getByRole('button', { name: 'Join the waitlist', exact: true }).click();
  const form = page.getByRole('form', { name: `Join the waitlist for ${name}` });
  await form.getByRole('button', { name: 'Join the waitlist' }).click();
  await expect(form.getByLabel('First name')).toBeFocused();
  await expect(form.getByLabel('First name')).toHaveAccessibleDescription('Enter your first name.');
  await expect(form.getByLabel('Last name')).toHaveAccessibleDescription('Enter your last name.');
  await expect(form.getByLabel('Email')).toHaveAccessibleDescription('Enter an email so the organizer can offer you a place.');
  expect((await new AxeBuilder({ page }).include('.waitlist-form').analyze()).violations).toEqual([]);

  await form.getByLabel('First name').fill('A'.repeat(61));
  await form.getByLabel('Last name').fill('Example');
  await form.getByLabel('Email').fill('ruth@example.test');
  await form.getByRole('button', { name: 'Join the waitlist' }).click();
  await expect(form.getByLabel('First name')).toBeFocused();
  await expect(form.getByLabel('First name')).toHaveAccessibleDescription('Use 60 characters or fewer.');
  await expect(form.getByLabel('Last name')).not.toHaveAttribute('aria-invalid', 'true');
  await expect(form.getByLabel('Email')).not.toHaveAttribute('aria-invalid', 'true');

  await form.getByLabel('First name').fill('Ruth');
  await form.getByLabel('Last name').fill('Example');
  await form.getByLabel('Email').fill('ruth@example');
  await form.getByRole('button', { name: 'Join the waitlist' }).click();
  await expect(form.getByLabel('Email')).toBeFocused();
  await expect(form.getByLabel('Email')).toHaveAccessibleDescription('This email address is missing an @ or a domain. Check it and try again.');
  await expect(form.getByLabel('First name')).not.toHaveAttribute('aria-invalid', 'true');
  await form.getByLabel('Email').fill('ruth@example.test');
  await form.getByRole('button', { name: 'Join the waitlist' }).click();
  await expect(page.getByText(`You are number 1 on the waitlist for ${name}.`)).toBeFocused();
});

test('a coupon code that is too long says so, and focus follows applying and removing a code', { tag: '@smoke' }, async ({ page }) => {
  const { eventId } = await fullCategory(page);
  expect((await page.request.post(`/api/events/${eventId}/coupons`, { data: { code: 'SAVE20', kind: 'percent', percent: 20, categoryIds: [], validFrom: null, validUntil: null, maxRedemptions: null, maxPerRider: null } })).status()).toBe(201);
  await page.goto(`/#/register/${eventId}`);
  await page.getByLabel('Racing age').fill('55');
  await page.getByLabel('License category').selectOption({ label: 'Cat 4' });
  await page.getByRole('checkbox', { name: /RR-M35-34/ }).click();
  const code = page.getByLabel('Coupon code');
  await code.fill('nope');
  await page.getByRole('button', { name: 'Apply' }).click();
  await expect(code).toHaveAccessibleDescription('NOPE is not a code for this event.');
  await expect(code).toHaveValue('nope');
  await expect(page.getByText('off eligible entries')).toHaveCount(0);
  await code.fill('A'.repeat(33));
  await page.getByRole('button', { name: 'Apply' }).click();
  await expect(code).toHaveAccessibleDescription('Use 32 characters or fewer.');
  await code.fill('save20');
  await page.getByRole('button', { name: 'Apply' }).click();
  await expect(page.locator('#f-coupon')).toContainText('20% off eligible entries');
  await expect(page.locator('#f-coupon')).toBeFocused();
  await page.locator('#f-coupon').getByRole('button', { name: 'Remove' }).click();
  await expect(code).toBeFocused();
});

test('removing a rider from the waitlist asks first, and the offer reads as one sentence on a phone', async ({ page }) => {
  const { eventId, categoryId, setRoom } = await fullCategory(page);
  const joined = await page.request.post(`/api/rider/events/${eventId}/waitlist`, {
    data: { categoryId, firstName: 'Ruth', lastName: 'Example', email: 'ruth@example.test', racingAge: 55, licenseCategory: '4', licenseType: 'annual', competitionClass: 'men', collegiateDivision: null },
  });
  const { id } = (await joined.json()) as { id: string };
  const second = await page.request.post(`/api/rider/events/${eventId}/waitlist`, {
    data: { categoryId, firstName: 'Sol', lastName: 'Example', email: 'sol@example.test', racingAge: 55, licenseCategory: '4', licenseType: 'annual', competitionClass: 'men', collegiateDivision: null },
  });
  expect(second.status()).toBe(201);
  await setRoom(1);
  const { offerToken } = (await (await page.request.post(`/api/events/${eventId}/waitlist/${id}/offer`)).json()) as { offerToken: string };

  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto(`/#/register/${eventId}?offer=${offerToken}`);
  const banner = page.getByRole('note').filter({ hasText: 'Waitlist offer:' });
  await expect(banner).toBeVisible();
  // The label and the sentence start on the same line edge instead of sitting in two narrow columns.
  const [box, text] = [(await banner.boundingBox())!, (await banner.locator('> span').boundingBox())!];
  expect(text.width).toBeGreaterThan(box.width * 0.85);

  await page.goto(`/#/events/${eventId}/registrations`);
  const list = page.getByRole('region', { name: 'Waitlists' });
  const remove = list.getByRole('button', { name: 'Remove Ruth Example' });
  await remove.click();
  const question = list.getByRole('group', { name: 'Remove Ruth Example from the waitlist' });
  await expect(question).toBeFocused();
  await expect(question).toContainText('the offer link stops working');
  await question.getByRole('button', { name: 'Keep on the waitlist' }).click();
  await expect(remove).toBeFocused();
  await expect(list.getByText('Offer open', { exact: true })).toBeVisible();
  await remove.click();
  // While one removal is being saved, no other can be started.
  let finish = () => {};
  const saving = new Promise<void>((resolve) => { finish = resolve; });
  await page.route('**/waitlist/*/remove', async (route) => { await saving; await route.continue(); });
  await question.getByRole('button', { name: 'Remove from the waitlist' }).click();
  await expect(question.getByRole('button', { name: 'Remove from the waitlist' })).toBeDisabled();
  await expect(question.getByRole('button', { name: 'Keep on the waitlist' })).toBeDisabled();
  await expect(list.getByRole('button', { name: 'Remove Sol Example' })).toBeDisabled();
  await expect(list.getByRole('button', { name: 'Offer a place' })).toBeDisabled();
  finish();
  await expect(list.getByText('Removed', { exact: true })).toBeVisible();
  await expect(list.getByRole('heading', { name: 'Waitlists' })).toBeFocused();
  const removeSol = list.getByRole('button', { name: 'Remove Sol Example' });
  await expect(removeSol).toBeEnabled();

  // A rider cannot be offered a place while the removal question is open, or removed while an offer is being saved.
  const offer = list.getByRole('button', { name: 'Offer a place' });
  await removeSol.click();
  await expect(offer).toBeDisabled();
  await list.getByRole('button', { name: 'Keep on the waitlist' }).click();
  let sent = () => {};
  const offering = new Promise<void>((resolve) => { sent = resolve; });
  await page.route('**/waitlist/*/offer', async (route) => { await offering; await route.continue(); });
  await offer.click();
  await expect(removeSol).toBeDisabled();
  sent();
  await expect(list.getByText('Offer open', { exact: true })).toBeVisible();
  await expect(removeSol).toBeEnabled();
});

test('a full category cannot be offered, and removing a waiting rider asks without mentioning an offer link', async ({ page }) => {
  const { eventId, categoryId, name } = await fullCategory(page);
  const joined = await page.request.post(`/api/rider/events/${eventId}/waitlist`, {
    data: { categoryId, firstName: 'Ruth', lastName: 'Example', email: 'ruth@example.test', racingAge: 55, licenseCategory: '4', licenseType: 'annual', competitionClass: 'men', collegiateDivision: null },
  });
  expect(joined.status()).toBe(201);

  await page.goto(`/#/events/${eventId}/registrations`);
  const list = page.getByRole('region', { name: 'Waitlists' });
  const offer = list.getByRole('button', { name: 'Offer a place' });
  await offer.click();
  await expect(list.getByRole('alert')).toHaveText(`${name} has no free place to offer. Raise its limit or wait until a place frees up.`);
  await expect(list.getByRole('heading', { name: 'Waitlists' })).toBeFocused();
  await expect(offer).toBeEnabled();
  await expect(list.getByText('Waiting', { exact: true })).toBeVisible();

  const remove = list.getByRole('button', { name: 'Remove Ruth Example' });
  await remove.click();
  const question = list.getByRole('group', { name: 'Remove Ruth Example from the waitlist' });
  await expect(question).toBeFocused();
  await expect(question).toContainText('Ruth Example loses their place in line. You cannot undo this. To wait again, they join at the end.');
  await expect(question).not.toContainText('offer link');
  await expect(offer).toBeDisabled();
  await question.getByRole('button', { name: 'Keep on the waitlist' }).click();
  await expect(remove).toBeFocused();
  await expect(list.getByText('Waiting', { exact: true })).toBeVisible();

  await remove.click();
  await page.route('**/waitlist/*/remove', (route) => route.fulfill({ status: 409, json: { error: 'This rider already registered from the waitlist.' } }));
  await question.getByRole('button', { name: 'Remove from the waitlist' }).click();
  await expect(list.getByRole('alert')).toHaveText('This rider already registered from the waitlist.');
  await expect(list.getByRole('heading', { name: 'Waitlists' })).toBeFocused();
  await expect(list.getByRole('group', { name: 'Remove Ruth Example from the waitlist' })).toHaveCount(0);
  await expect(list.getByText('Waiting', { exact: true })).toBeVisible();
  await expect(remove).toBeEnabled();
});
