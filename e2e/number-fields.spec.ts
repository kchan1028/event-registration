// @covers src/web/ui.tsx
// @covers src/web/CategoryEditor.tsx
// @covers src/web/Register.tsx
// @covers src/web/Coupons.tsx
// @covers src/web/Preview.tsx
// @covers src/web/EventSettings.tsx
import { expect, test, type Page } from './fixtures';
import { seedRegistrationCase } from './support/registration-case';

/* A number field keeps the whole typed value or none of it: never the part typed before the entry became invalid. */

async function openEditor(page: Page) {
  const org = await (await page.request.post('/api/organizations', { data: { name: 'Number field cases' } })).json();
  const event = await (await page.request.post(`/api/organizations/${org.id}/events`, { data: { name: 'Number fields', template: 'criterium', startDate: '2027-06-05', timeZone: 'America/Los_Angeles' } })).json();
  await page.goto(`/#/events/${event.id}`);
  await page.getByRole('button', { name: 'Add category' }).first().click();
  const saved = async () => (await (await page.request.get(`/api/events/${event.id}`)).json()).config.categories[0];
  return { editor: page.locator('.editor'), saved };
}

test('an invalid price or cap keeps the earlier value and says so', { tag: '@smoke' }, async ({ page }) => {
  const { editor, saved } = await openEditor(page);
  const price = editor.getByLabel('Entry price');
  const cap = editor.getByLabel('Category cap');
  await price.fill('45');
  await cap.fill('40');
  await cap.blur();
  await expect.poll(async () => { const c = await saved(); return [c?.pricing.baseCents, c?.cap]; }).toEqual([4500, 40]);

  for (const typed of ['1,200', '-5', '45.999', '20000']) {
    await price.fill('');
    await price.pressSequentially(typed);
    await price.blur();
    await expect(price).toHaveValue(typed);
    await expect(price).toHaveAttribute('aria-invalid', 'true');
    await expect(price).toHaveAccessibleDescription(/Enter dollars like 45 or 45\.50, up to 10000, without commas\. Still 45 until you change it\./);
  }
  await cap.fill('');
  await cap.pressSequentially('15000');
  await cap.blur();
  await expect(cap).toHaveAccessibleDescription(/Enter a whole number from 1 to 10000, digits only\. Still 40 until you change it\./);
  await expect(page.locator('.save')).toHaveText('All changes saved');
  await expect.poll(async () => { const c = await saved(); return [c.pricing.baseCents, c.cap]; }).toEqual([4500, 40]);

  await price.fill('1200');
  await price.blur();
  await expect(price).not.toHaveAttribute('aria-invalid');
  await expect(editor.getByText(/Enter dollars like/)).toHaveCount(0);
  await expect.poll(async () => (await saved()).pricing.baseCents).toBe(120_000);
});

test('a price is saved when the field is left, not while it is being typed', async ({ page }) => {
  const { editor, saved } = await openEditor(page);
  const price = editor.getByLabel('Entry price');
  await price.fill('45');
  await price.blur();
  await expect.poll(async () => (await saved())?.pricing.baseCents).toBe(4500);

  // Pausing longer than the autosave delay part way through a price sends nothing.
  let saves = 0;
  page.on('request', (r) => { if (r.method() !== 'GET') saves += 1; });
  await price.fill('');
  await price.pressSequentially('1');
  await page.waitForTimeout(1500);
  expect(saves).toBe(0);
  await price.pressSequentially('20');

  // Going to another page inside the app keeps the finished price even though the field never lost focus.
  await page.evaluate(() => { window.location.hash = '#/'; });
  await expect.poll(async () => (await saved()).pricing.baseCents).toBe(12_000);
});

test('closing the tab with a price still being typed asks first', async ({ page }) => {
  const { editor, saved } = await openEditor(page);
  const price = editor.getByLabel('Entry price');
  // Nothing else is unsaved, so only the typed price can ask.
  await expect.poll(saved).toBeTruthy();
  await expect(page.locator('.save')).toHaveText('All changes saved');
  await price.fill('62');
  const question = page.waitForEvent('dialog');
  await page.close({ runBeforeUnload: true });
  const dialog = await question;
  expect(dialog.type()).toBe('beforeunload');
  await dialog.dismiss();
  // Deciding to stay is not leaving the field, so nothing is saved yet.
  await page.waitForTimeout(1000);
  expect((await saved()).pricing.baseCents).not.toBe(6200);
  await price.blur();
  await expect.poll(async () => (await saved())?.pricing.baseCents).toBe(6200);
});

test('typing the first bib fills in the end of the range from the whole number', async ({ page }) => {
  const { editor, saved } = await openEditor(page);
  const first = editor.getByLabel('Bib range: first');
  await first.pressSequentially('300');
  await first.blur();
  await expect(editor.getByLabel('Bib range: last')).toHaveValue('399');
  await expect.poll(async () => (await saved())?.bibRange).toEqual({ first: 300, last: 399 });
  await first.fill('');
  await first.blur();
  await first.pressSequentially('99950');
  await first.blur();
  await expect(editor.getByLabel('Bib range: last')).toHaveValue('99999');
  // Escape closes the editor straight from the field.
  await first.fill('350');
  await first.press('Escape');
  await expect.poll(async () => (await saved()).bibRange).toEqual({ first: 350, last: 99999 });
});

test('a racing age out of range is not shortened to a different age', { tag: '@smoke' }, async ({ page }) => {
  const eventId = await seedRegistrationCase(page.request, 'criterium');
  await page.goto(`/#/register/${eventId}`);
  const age = page.getByLabel('Racing age', { exact: true });
  await age.pressSequentially('999');
  await age.blur();
  await expect(age).toHaveValue('999');
  await expect(age).toHaveAccessibleDescription('Enter a whole number from 5 to 110, digits only.');
  await page.getByRole('button', { name: 'Continue to racer details' }).click();
  await expect(page.locator('.error-summary')).toContainText('Enter your racing age.');
});

test('scrolling part way through a price does not save the part typed so far', async ({ page }) => {
  const { editor, saved } = await openEditor(page);
  const price = editor.getByLabel('Entry price');
  await price.fill('45');
  await price.blur();
  await expect.poll(async () => (await saved())?.pricing.baseCents).toBe(4500);
  let saves = 0;
  page.on('request', (r) => { if (r.method() !== 'GET') saves += 1; });
  await price.fill('1');
  // A touch scroll presses the page without moving focus out of the field.
  await editor.getByRole('heading').first().dispatchEvent('pointerdown');
  await page.waitForTimeout(1000);
  await price.pressSequentially(',200');
  await price.blur();
  await expect(price).toHaveAccessibleDescription(/Still 45 until you change it\./);
  await page.waitForTimeout(1000);
  expect(saves).toBe(0);
  // Using a button does leave the field, even where the phone keeps focus in it: a valid price is saved and an invalid entry explained.
  const add = editor.getByRole('button', { name: 'Add test entries' });
  await price.fill('70');
  await add.dispatchEvent('click');
  await expect.poll(async () => (await saved()).pricing.baseCents).toBe(7000);
  const cap = editor.getByLabel('Category cap');
  await cap.fill('15000');
  await expect(cap).not.toHaveAccessibleDescription(/digits only/);
  await add.dispatchEvent('click');
  await expect(cap).toBeFocused();
  // The added test entries raise the lowest cap allowed, so the first number is left open.
  await expect(cap).toHaveAccessibleDescription(/Enter a whole number from \d+ to 10000, digits only\./);
});

test('an action cannot use an earlier number while the field holds an invalid one', async ({ page }) => {
  const { editor } = await openEditor(page);
  const add = editor.getByRole('button', { name: 'Add test entries' });
  const count = editor.getByLabel('Number of test entries');
  await count.fill('501');
  await expect(add).toBeDisabled();
  await count.fill('3');
  await expect(add).toBeEnabled();

  await page.goto(page.url().replace(/(#\/events\/[^/]+).*/, '$1/registrations'));
  await page.getByRole('button', { name: 'Add a coupon code' }).click();
  const form = page.getByRole('form', { name: 'New coupon code' });
  let created = 0;
  page.on('request', (r) => { if (r.method() === 'POST' && r.url().includes('coupon')) created += 1; });
  await form.locator('.coupon-form__code').fill('FICTION10');
  const limit = form.getByLabel('Total uses (optional)');
  await limit.fill('0');
  await limit.press('Enter');
  await expect(form).toContainText('Enter a whole number from 1 to 100000, digits only.');
  await expect(limit).toBeFocused();
  expect(created).toBe(0);
});

test('Enter leaves a price unsaved, clicking elsewhere saves it, and cents save only when the amount is whole', async ({ page }) => {
  const { editor, saved } = await openEditor(page);
  const price = editor.getByLabel('Entry price');
  await price.fill('45');
  await price.blur();
  await expect.poll(async () => (await saved())?.pricing.baseCents).toBe(4500);

  let saves = 0;
  page.on('request', (r) => { if (r.method() !== 'GET') saves += 1; });
  await price.fill('45.50');
  await price.press('Enter');
  await page.waitForTimeout(1000);
  expect(saves).toBe(0);
  expect((await saved()).pricing.baseCents).toBe(4500);
  await expect(price).toHaveValue('45.50');

  // A real click on plain text takes focus out of the field, so the finished price is saved.
  await editor.getByRole('heading', { name: 'Price and registration window' }).click();
  await expect(price).not.toBeFocused();
  await expect(price).toHaveValue('45.50');
  await expect.poll(async () => (await saved()).pricing.baseCents).toBe(4550);

  await price.fill('45.');
  await price.blur();
  await expect(price).toHaveValue('45.');
  await expect(price).toHaveAccessibleDescription(/Enter dollars like 45 or 45\.50, up to 10000, without commas\. Still 45\.50 until you change it\./);
  expect((await saved()).pricing.baseCents).toBe(4550);
});

test('Escape in a field that stays open does not save a part of the number', async ({ page }) => {
  const org = await (await page.request.post('/api/organizations', { data: { name: 'Number field cases' } })).json();
  const event = await (await page.request.post(`/api/organizations/${org.id}/events`, { data: { name: 'Number fields', template: 'criterium', startDate: '2027-06-05', timeZone: 'America/Los_Angeles' } })).json();
  await page.goto(`/#/events/${event.id}/setup`);
  const season = page.getByLabel(/Season/).first();
  const before = await season.inputValue();
  let saves = 0;
  page.on('request', (r) => { if (r.method() === 'PUT') saves += 1; });
  await season.fill('2031');
  await season.press('Escape');
  await page.waitForTimeout(1000);
  await season.pressSequentially('9');
  await season.blur();
  await expect(season).toHaveAccessibleDescription(new RegExp(`Still ${before} until you change it`));
  await page.waitForTimeout(1000);
  expect(saves).toBe(0);
});

test('the rider preview uses the racing age as it is typed and does not keep a shorter age', { tag: '@smoke' }, async ({ page }) => {
  const { editor, saved } = await openEditor(page);
  await editor.getByLabel('Min racing age').fill('35');
  await editor.getByLabel('Max racing age').fill('44');
  await editor.getByLabel('Max racing age').blur();
  await expect.poll(async () => {
    const path = (await saved())?.eligibility.paths[0];
    return [path?.minAge, path?.maxAge];
  }).toEqual([35, 44]);

  await page.getByRole('link', { name: 'Rider preview' }).click();
  const age = page.getByLabel('Racing age', { exact: true });
  await age.pressSequentially('40');
  await expect(age).toBeFocused();
  await expect(page.locator('.status--eligible')).toHaveText('You qualify');

  // 99 is a valid age on the way to 999. The checker must not keep that shorter age.
  await age.fill('');
  await age.pressSequentially('999');
  await expect(age).toBeFocused();
  await expect(age).toHaveValue('999');
  await expect(page.locator('.pv-row .status')).toHaveCount(0);
  await expect(page.locator('.pv-row')).not.toContainText('racing age 99');
  await age.blur();
  await expect(age).toHaveValue('999');
  await expect(age).toHaveAccessibleDescription('Enter a whole number from 0 to 120, digits only.');
  await expect(page.locator('.pv-row .status')).toHaveCount(0);
});

test('a coupon saves the percent or amount that was typed, not an empty or partial one', async ({ page }) => {
  await openEditor(page);
  await page.goto(page.url().replace(/(#\/events\/[^/]+).*/, '$1/registrations'));
  await page.getByRole('button', { name: 'Add a coupon code' }).click();
  const form = page.getByRole('form', { name: 'New coupon code' });
  let created = 0;
  page.on('request', (r) => { if (r.method() === 'POST' && r.url().includes('coupon')) created += 1; });

  await form.locator('.coupon-form__code').fill('EMPTY');
  const percent = form.getByLabel('Percent off each eligible entry');
  await percent.fill('');
  await percent.press('Enter');
  await expect(form).toContainText('Enter a percentage from 1 to 100.');
  await expect(percent).toBeFocused();
  expect(created).toBe(0);

  await form.locator('.coupon-form__code').fill('QUARTER');
  await percent.pressSequentially('25');
  await percent.press('Enter');
  await expect(page.getByRole('row', { name: /QUARTER/ })).toContainText('25%');
  expect(created).toBe(1);

  await page.getByRole('button', { name: 'Add a coupon code' }).click();
  const again = page.getByRole('form', { name: 'New coupon code' });
  await again.getByRole('radio', { name: 'Fixed amount' }).check();
  const amount = again.getByLabel('Amount off the order');
  await again.locator('.coupon-form__code').fill('COMMA');
  await amount.fill('');
  await amount.pressSequentially('1,200');
  await amount.press('Enter');
  await expect(again).toContainText('Enter dollars like 45 or 45.50, up to 10000, without commas.');
  await expect(amount).toBeFocused();
  expect(created).toBe(1);

  await amount.fill('15.50');
  await amount.press('Enter');
  await expect(page.getByRole('row', { name: /COMMA/ })).toContainText('$15.50');
  expect(created).toBe(2);
});

test('a blank bundle price is saved only when the field is left', async ({ page }) => {
  const org = await (await page.request.post('/api/organizations', { data: { name: 'Number field cases' } })).json();
  const event = await (await page.request.post(`/api/organizations/${org.id}/events`, { data: { name: 'Number fields', template: 'criterium', startDate: '2027-06-05', timeZone: 'America/Los_Angeles' } })).json();
  await page.goto(`/#/events/${event.id}/setup`);
  await page.getByRole('button', { name: 'Add bundle' }).click();
  const price = page.getByLabel('Or a fixed bundle price');
  const saved = async () => (await (await page.request.get(`/api/events/${event.id}`)).json()).config.registration.bundles[0]?.priceCents;
  await expect.poll(saved).toBeNull();

  let saves = 0;
  page.on('request', (r) => { if (r.method() === 'PUT') saves += 1; });
  await price.pressSequentially('25');
  await page.waitForTimeout(1000);
  expect(saves).toBe(0);
  expect(await saved()).toBeNull();
  await price.blur();
  await expect.poll(saved).toBe(2500);

  await price.fill('');
  await page.waitForTimeout(1000);
  expect(await saved()).toBe(2500);
  await price.blur();
  await expect.poll(saved).toBeNull();
});
