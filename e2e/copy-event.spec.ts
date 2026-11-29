// @covers src/web/CopyEdition.tsx
// @covers src/web/EventSettings.tsx
// @covers src/web/Publish.tsx
// @covers src/web/api.ts
// @covers src/server/app.ts
import AxeBuilder from '@axe-core/playwright';
import { expect, test } from './fixtures';
import { publishReviewed } from './support/publish';

test('an organizer copies a published event as its next edition and sees what to review', { tag: '@smoke' }, async ({ page }) => {
  const { eventId } = await (await page.request.post('/api/demo')).json();
  const eventUrl = `/api/events/${eventId}`;
  expect((await publishReviewed(page.request, eventUrl, { acknowledgeWarnings: true })).status()).toBe(200);
  expect((await page.request.post(`${eventUrl}/check-in-demo-riders`)).ok()).toBe(true);
  const { config } = await (await page.request.get(eventUrl)).json();

  await page.goto(`/#/events/${eventId}/setup`);
  const copyButton = page.getByRole('button', { name: 'Copy as next edition' });
  await expect(copyButton).toBeDisabled();
  await page.getByLabel('Name of the new event').fill('Valley Weekend 2027');
  await copyButton.click();

  // The new draft opens on its own setup page, with where it came from and what to review.
  await expect(page).not.toHaveURL(new RegExp(eventId));
  await expect(page).toHaveURL(/#\/events\/[^/]+\/setup$/);
  const checklist = page.getByRole('region', { name: 'Review this copy before publishing' });
  await expect(checklist).toContainText(`Copied from ${config.event.name} (published version 1)`);
  await expect(checklist).toContainText('No riders, registrations, payments or signatures were copied.');
  await expect(checklist.getByRole('listitem').first()).toContainText('Race day dates');
  await expect(page.getByLabel('Event name')).toHaveValue('Valley Weekend 2027');
  expect((await new AxeBuilder({ page }).include('[aria-labelledby="copied-from-heading"]').withTags(['wcag2a', 'wcag2aa', 'wcag21aa']).analyze()).violations).toEqual([]);

  // The copy has no registrations of its own.
  const newId = /#\/events\/([^/]+)\/setup$/.exec(page.url())![1];
  expect(await (await page.request.get(`/api/events/${newId}/orders`)).json()).toEqual([]);

  // The same checklist sits on Review and publish, and the page fits a phone.
  await page.goto(`/#/events/${newId}/publish`);
  await expect(page.getByRole('region', { name: 'Review this copy before publishing' })).toBeVisible();
  await page.setViewportSize({ width: 390, height: 900 });
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(390);
  const publish = page.getByRole('button', { name: 'Publish version 1' });
  const reviewed = page.getByRole('checkbox', { name: 'I reviewed the copied setup checklist' });
  const warnings = page.getByRole('checkbox', { name: /I have reviewed the \d+ warnings?/ });
  if (await warnings.isVisible()) await warnings.check();
  await expect(reviewed).toBeEnabled();
  await expect(publish).toBeDisabled();
  await reviewed.check();
  await publish.click();
  await expect(page.getByText(/Published as version 1/)).toBeVisible();
  await expect(reviewed).toHaveCount(0);
});

test('leaving Event setup while a copy is being made does not pull the organizer to the copy', async ({ page }) => {
  const { eventId } = await (await page.request.post('/api/demo')).json();
  let release!: () => void;
  const held = new Promise<void>((resolve) => { release = resolve; });
  await page.route('**/copy', async (route) => {
    await held;
    await route.continue();
  });
  await page.goto(`/#/events/${eventId}/setup`);
  await page.getByLabel('Name of the new event').fill('Elsewhere 2027');
  const done = page.waitForResponse((r) => r.url().endsWith('/copy'));
  await page.getByRole('button', { name: 'Copy as next edition' }).click();
  await expect(page.getByRole('button', { name: 'Copying…' })).toBeDisabled();
  await page.goto(`/#/events/${eventId}/registrations`);
  // Coming back to the same setup page before the copy is ready does not revive the earlier request.
  await page.goto(`/#/events/${eventId}/setup`);
  await expect(page.getByRole('heading', { name: 'Event setup', level: 2 })).toBeVisible();
  release();
  expect((await done).status()).toBe(201);
  // Give the page time to act on the answer before checking that it stayed put.
  await page.waitForTimeout(500);
  await expect(page).toHaveURL(new RegExp(`#/events/${eventId}/setup$`));

  // The copy is kept either way, and shows up with the organization's other events.
  await page.getByRole('link', { name: 'CycleReg, back to organizations' }).click();
  const copyLink = page.getByRole('link', { name: /Elsewhere 2027/ });
  await expect(copyLink).toBeVisible();
  await expect(copyLink).toContainText('Draft');
});

test('a failed copy stays on Event setup, shows the error, and can be tried again', { tag: '@smoke' }, async ({ page }) => {
  const { eventId } = await (await page.request.post('/api/demo')).json();
  await page.route('**/copy', (route) =>
    route.fulfill({ status: 400, contentType: 'application/json', body: JSON.stringify({ error: 'The copy could not be started.' }) }),
  );
  await page.goto(`/#/events/${eventId}/setup`);
  const nextEdition = page.locator('section', { has: page.getByRole('heading', { name: 'Start the next edition', level: 3 }) });
  await page.getByLabel('Name of the new event').fill('   ');
  await expect(nextEdition.getByRole('button', { name: 'Copy as next edition' })).toBeDisabled();
  await page.getByLabel('Name of the new event').fill('Retry 2027');
  await nextEdition.getByRole('button', { name: 'Copy as next edition' }).click();
  await expect(nextEdition.getByRole('alert')).toHaveText('The copy could not be started.');
  await expect(page).toHaveURL(new RegExp(`#/events/${eventId}/setup$`));
  const copyButton = nextEdition.getByRole('button', { name: 'Copy as next edition' });
  await expect(copyButton).toBeEnabled();

  await page.unroute('**/copy');
  await copyButton.click();
  await expect(page).not.toHaveURL(new RegExp(eventId));
  await expect(page).toHaveURL(/#\/events\/[^/]+\/setup$/);
  await expect(page.getByLabel('Event name')).toHaveValue('Retry 2027');
  await expect(page.getByRole('region', { name: 'Review this copy before publishing' })).toBeVisible();
});

test('a failed copy does not show its error after the organizer leaves the setup section', async ({ page }) => {
  const { eventId } = await (await page.request.post('/api/demo')).json();
  let release!: () => void;
  const held = new Promise<void>((resolve) => { release = resolve; });
  await page.route('**/copy', async (route) => {
    await held;
    await route.fulfill({ status: 500, contentType: 'application/json', body: JSON.stringify({ error: 'The copy could not be started.' }) });
  });
  await page.goto(`/#/events/${eventId}/setup`);
  await page.getByLabel('Name of the new event').fill('Lost 2027');
  const done = page.waitForResponse((r) => r.url().endsWith('/copy'));
  await page.getByRole('button', { name: 'Copy as next edition' }).click();
  await page.goto(`/#/events/${eventId}/registrations`);
  // A new setup section is on screen when the refusal arrives, so the earlier request must not fill it in.
  await page.goto(`/#/events/${eventId}/setup`);
  await expect(page.getByRole('heading', { name: 'Event setup', level: 2 })).toBeVisible();
  release();
  expect((await done).status()).toBe(500);
  await page.waitForTimeout(500);
  await expect(page).toHaveURL(new RegExp(`#/events/${eventId}/setup$`));
  const nextEdition = page.locator('section', { has: page.getByRole('heading', { name: 'Start the next edition', level: 3 }) });
  await expect(nextEdition.getByRole('alert')).toHaveCount(0);
  await expect(nextEdition.getByLabel('Name of the new event')).toHaveValue('');
  await expect(nextEdition.getByRole('button', { name: 'Copy as next edition' })).toBeDisabled();
});

test('copying a never-published draft says it came from that draft', { tag: '@smoke' }, async ({ page }) => {
  const { eventId } = await (await page.request.post('/api/demo')).json();
  const source = await (await page.request.get(`/api/events/${eventId}`)).json();
  expect(source.publishedVersion).toBeNull();

  await page.goto(`/#/events/${eventId}/setup`);
  await expect(page.getByRole('region', { name: 'Review this copy before publishing' })).toHaveCount(0);
  const nextEdition = page.locator('section', { has: page.getByRole('heading', { name: 'Start the next edition', level: 3 }) });
  await expect(nextEdition).toContainText('It copies the saved draft, not unsaved changes.');
  await expect(nextEdition.getByLabel('Name of the new event')).toHaveAttribute('maxlength', '120');
  await nextEdition.getByLabel('Name of the new event').fill('Draft edition 2027');
  await nextEdition.getByRole('button', { name: 'Copy as next edition' }).click();

  await expect(page).not.toHaveURL(new RegExp(eventId));
  await expect(page).toHaveURL(/#\/events\/[^/]+\/setup$/);
  const newId = /#\/events\/([^/]+)\/setup$/.exec(page.url())![1];
  const created = await (await page.request.get(`/api/events/${newId}`)).json();
  const copiedAt = created.config.event.copiedFrom.copiedAt as string;
  const dateText = await page.evaluate((iso) => new Date(iso).toLocaleDateString(), copiedAt);
  const checklist = page.getByRole('region', { name: 'Review this copy before publishing' });
  await expect(checklist).toContainText(`Copied from ${source.config.event.name} (its unpublished draft) on ${dateText}.`);
  await expect(checklist).toContainText('No riders, registrations, payments or signatures were copied.');
  const review = created.config.event.copiedFrom.review as string[];
  const items = checklist.getByRole('listitem');
  await expect(items).toHaveCount(review.length);
  for (const [i, line] of review.entries()) await expect(items.nth(i)).toHaveText(line);
  await expect(page.getByLabel('Event name')).toHaveValue('Draft edition 2027');
});

test('a copy of a published event uses that publication, not a later draft edit', async ({ page }) => {
  const { eventId } = await (await page.request.post('/api/demo')).json();
  const eventUrl = `/api/events/${eventId}`;
  expect((await publishReviewed(page.request, eventUrl, { acknowledgeWarnings: true })).status()).toBe(200);
  const { config } = await (await page.request.get(eventUrl)).json();

  await page.goto(`/#/events/${eventId}/setup`);
  const nextEdition = page.locator('section', { has: page.getByRole('heading', { name: 'Start the next edition', level: 3 }) });
  await expect(nextEdition).toContainText('It copies the published version, not unsaved changes.');
  await page.getByLabel('Event name').fill('Renamed draft only');
  // The venue survives copying, so it shows which version the copy came from.
  await page.getByLabel('Venue').fill('Draft-only venue');
  // The new name is on screen before the autosave finishes, so "All changes saved" is this edit, not the page that just loaded.
  await expect(page.locator('.topbar__event')).toHaveText('Renamed draft only');
  await expect(page.locator('.save')).toContainText('All changes saved', { timeout: 10_000 });
  await expect(page.locator('.topbar')).toContainText('Published v1 · draft has changes');

  await nextEdition.getByLabel('Name of the new event').fill('Season 2027');
  await nextEdition.getByRole('button', { name: 'Copy as next edition' }).click();
  await expect(page).not.toHaveURL(new RegExp(eventId));
  await expect(page).toHaveURL(/#\/events\/[^/]+\/setup$/);
  const checklist = page.getByRole('region', { name: 'Review this copy before publishing' });
  await expect(checklist).toContainText(`Copied from ${config.event.name} (published version 1)`);
  await expect(checklist).not.toContainText('Renamed draft only');
  await expect(page.getByLabel('Event name')).toHaveValue('Season 2027');
  await expect(page.getByLabel('Venue')).toHaveValue(config.event.venue);
  expect(config.event.venue).not.toBe('Draft-only venue');
});

test('a finished copy does not open when the setup address changed before its section left the screen', async ({ page }) => {
  const { eventId } = await (await page.request.post('/api/demo')).json();
  await page.goto(`/#/events/${eventId}/setup`);
  await page.getByLabel('Name of the new event').fill('Address changed 2027');
  const leftFor = `#/events/${eventId}/registrations`;
  // replaceState updates the address without telling the app, so this section is still on screen when the copy
  // answers. A real page change does that for a moment, before the screen catches up.
  await page.evaluate((nextHash) => {
    const original = window.fetch.bind(window);
    window.fetch = async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      const response = await original(input, init);
      if (url.endsWith('/copy')) history.replaceState(null, '', nextHash);
      return response;
    };
  }, leftFor);

  const done = page.waitForResponse((response) => response.url().endsWith('/copy') && response.request().method() === 'POST');
  await page.getByRole('button', { name: 'Copy as next edition' }).click();
  expect((await done).status()).toBe(201);
  // The handler runs after the response arrives. Give it time to open the copy if it ignores the address.
  await page.waitForTimeout(500);
  await expect(page).toHaveURL(new RegExp(`#/events/${eventId}/registrations$`));
  await expect(page.getByRole('heading', { name: 'Event setup', level: 2 })).toBeVisible();
  await expect(page.getByLabel('Name of the new event')).toHaveValue('Address changed 2027');
  await expect(page.getByRole('region', { name: 'Review this copy before publishing' })).toHaveCount(0);

  // The copy is kept either way, and shows up with the organization's other events.
  await page.getByRole('link', { name: 'CycleReg, back to organizations' }).click();
  const copyLink = page.getByRole('link', { name: /Address changed 2027/ });
  await expect(copyLink).toBeVisible();
  await expect(copyLink).toContainText('Draft');
});

test('first publication of a copy is refused until the checklist is confirmed for the saved draft', { tag: '@smoke' }, async ({ page }) => {
  const { eventId } = await (await page.request.post('/api/demo')).json();
  const eventUrl = `/api/events/${eventId}`;
  expect((await publishReviewed(page.request, eventUrl, { acknowledgeWarnings: true })).status()).toBe(200);
  const copied = await page.request.post(`${eventUrl}/copy`, { data: { name: 'Valley Weekend 2027' } });
  expect(copied.status()).toBe(201);
  const draft = await copied.json();
  const url = `/api/events/${draft.id}`;
  const copiedFrom = structuredClone(draft.config.event.copiedFrom);

  const refused = await publishReviewed(page.request, url, { acknowledgeWarnings: true });
  expect(refused.status()).toBe(422);
  expect((await refused.json()).error).toBe('Review the copied setup checklist and confirm it before publishing.');
  expect((await (await page.request.get(url)).json()).publishedVersion).toBeNull();

  // An ordinary save cannot drop the recorded source. The checklist still applies to the new revision.
  const config = structuredClone(draft.config);
  delete config.event.copiedFrom;
  const saved = await page.request.put(`${url}/config`, { data: { revision: draft.revision, config } });
  expect(saved.status()).toBe(200);
  expect((await saved.json()).config.event.copiedFrom).toEqual(copiedFrom);

  // The confirmation is for one saved revision. A stale review is refused before that confirmation is considered.
  const stale = await page.request.post(`${url}/publish`, {
    data: {
      acknowledgeWarnings: true,
      acknowledgeCopiedReview: true,
      reviewed: { revision: draft.revision, publishedVersion: null },
    },
  });
  expect(stale.status()).toBe(409);
  expect((await stale.json()).error).toContain('Reload and review again before publishing');
  expect((await (await page.request.get(url)).json()).publishedVersion).toBeNull();
  expect((await publishReviewed(page.request, url, { acknowledgeWarnings: true })).status()).toBe(422);

  const first = await publishReviewed(page.request, url, { acknowledgeWarnings: true, acknowledgeCopiedReview: true });
  expect(first.status()).toBe(200);
  expect((await first.json()).publishedVersion).toBe(1);
  // A later publication of the same event does not ask for the checklist again.
  const later = await publishReviewed(page.request, url, { acknowledgeWarnings: true });
  expect(later.status()).toBe(200);
  expect((await later.json()).publishedVersion).toBe(2);
});

test('a checklist confirmation does not publish a copied draft that was saved afterwards', async ({ page }) => {
  const { eventId } = await (await page.request.post('/api/demo')).json();
  const eventUrl = `/api/events/${eventId}`;
  expect((await publishReviewed(page.request, eventUrl, { acknowledgeWarnings: true })).status()).toBe(200);
  const copied = await page.request.post(`${eventUrl}/copy`, { data: { name: 'Saved afterwards 2027' } });
  expect(copied.status()).toBe(201);
  const draft = await copied.json();
  const url = `/api/events/${draft.id}`;

  await page.goto(`/#/events/${draft.id}/publish`);
  const publish = page.getByRole('button', { name: 'Publish version 1' });
  const reviewed = page.getByRole('checkbox', { name: 'I reviewed the copied setup checklist' });
  const warnings = page.getByRole('checkbox', { name: /I have reviewed the \d+ warnings?/ });
  await expect(reviewed).toBeEnabled();
  if (await warnings.isVisible()) await warnings.check();
  await reviewed.check();
  await expect(publish).toBeEnabled();

  const current = await (await page.request.get(url)).json();
  current.config.event.venue = 'Venue saved after the confirmation';
  expect((await page.request.put(`${url}/config`, { data: { revision: current.revision, config: current.config } })).status()).toBe(200);
  await publish.click();
  await expect(page.locator('.publish-box').getByRole('status')).toContainText('Reload and review again before publishing');
  await expect(publish).toBeDisabled();
  expect((await (await page.request.get(url)).json()).publishedVersion).toBeNull();

  await page.getByRole('button', { name: 'Reload event' }).click();
  await expect(page.getByRole('region', { name: 'Review this copy before publishing' })).toContainText('Copied from');
  await expect(reviewed).not.toBeChecked();
  await expect(publish).toBeDisabled();
  if (await warnings.isVisible()) await warnings.check();
  await reviewed.check();
  await publish.click();
  await expect(page.locator('.publish-box').getByRole('status')).toContainText('Published as version 1');
  await expect(reviewed).toHaveCount(0);
});
