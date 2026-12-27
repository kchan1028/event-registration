// @covers src/web/ui.tsx
// @covers src/web/CategoryEditor.tsx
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

test('an invalid price or cap keeps the earlier value and says so', async ({ page }) => {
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
  await price.fill('62');
  const question = page.waitForEvent('dialog');
  await page.close({ runBeforeUnload: true });
  const dialog = await question;
  expect(dialog.type()).toBe('beforeunload');
  await dialog.dismiss();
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

test('a racing age out of range is not shortened to a different age', async ({ page }) => {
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
