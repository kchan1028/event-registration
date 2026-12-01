// @covers src/web/Home.tsx
// @covers src/shared/factory.ts
// @covers src/shared/schema.ts
import { expect, test, type Page } from './fixtures';
import { publishReviewed } from './support/publish';

const saved = (page: Page) => expect(page.locator('.save')).toContainText('All changes saved', { timeout: 10_000 });

test('organizer builds, saves, reloads, and previews a category', async ({ page }) => {
  await page.goto('/');
  await page.getByLabel('Club or organization name').fill('Test Velo Club');
  await page.getByRole('button', { name: 'Create organization' }).click();
  await expect(page.getByRole('heading', { name: 'Test Velo Club' })).toBeVisible();

  await page.getByRole('article').filter({ hasText: 'Test Velo Club' }).getByRole('button', { name: 'New draft event' }).click();
  await page.getByLabel('Event name').fill('Test Velo Weekend');
  await page.getByLabel('First race day').fill('2027-06-12');
  await page.getByRole('button', { name: 'Create draft' }).click();

  await expect(page.getByRole('heading', { name: 'Saturday road race', level: 2 })).toBeVisible();

  // Start group first, so the category can be clipped into it.
  await page.getByRole('button', { name: 'Add start group' }).click();
  await page.getByRole('textbox', { name: 'Start time' }).fill('09:00');
  await page.getByRole('textbox', { name: 'Field limit' }).fill('50');
  await page.getByRole('button', { name: 'Done' }).click();

  await page.getByRole('button', { name: 'Add category' }).click();
  const editor = page.locator('.editor');
  await editor.getByLabel('Category name').fill('Masters 40+ Cat 3/4');
  await editor.getByLabel('Timing code').fill('M40');
  await editor.getByText('Cat 3', { exact: true }).click();
  await editor.getByText('Cat 4', { exact: true }).click();
  await editor.getByLabel('Min racing age').fill('40');
  await editor.getByLabel('Start group', { exact: true }).selectOption({ label: '9:00 AM · Start group 1' });
  await editor.getByRole('radio', { name: 'Distance' }).check();
  await editor.getByRole('button', { name: 'Use timing code and name' }).click();
  await editor.getByLabel('Entry price').fill('45');
  await editor.getByLabel('Category cap').fill('40');
  await saved(page);

  const row = page.locator('.cat-row', { hasText: 'Masters 40+ Cat 3/4' });
  await expect(row).toContainText('Cat 3/4 · age 40+');
  await expect(row).toContainText('9:00 AM');
  await expect(row).toContainText('$45');

  // Duplicate is flagged for review.
  await editor.getByRole('button', { name: 'Duplicate' }).click();
  await expect(page.locator('.cat-row', { hasText: 'Masters 40+ Cat 3/4 (copy)' })).toContainText('Review copy');
  await saved(page);

  // Persistent storage: reload and find both categories.
  await page.reload();
  await expect(page.locator('.cat-row', { hasText: 'Masters 40+ Cat 3/4 (copy)' })).toBeVisible();
  await expect(page.locator('.cat-row', { hasText: /^.*Masters 40\+ Cat 3\/4M40/ })).toBeVisible();

  // Rider preview with a profile check.
  await page.getByRole('link', { name: 'Rider preview' }).click();
  await expect(page.locator('.preview')).toBeVisible();
  await page.getByLabel('Racing age', { exact: true }).fill('45');
  await page.getByLabel('License category').selectOption('3');
  const pv = page.locator('.pv-row', { hasText: 'Masters 40+ Cat 3/4' }).first();
  await expect(pv).toContainText('You qualify');
  await page.getByLabel('Racing age', { exact: true }).fill('35');
  await expect(pv).toContainText('Not eligible');
});

test('demonstration weekend enforces a shared cap and publishes a version', async ({ page }) => {
  await page.goto('/');
  await page.getByRole('button', { name: 'fictional example weekend' }).click();
  await expect(page.getByRole('heading', { name: 'Saturday road race', level: 2 })).toBeVisible();
  await expect(page.locator('.demo-banner')).toContainText('not an approved race schedule');

  // 35 entries in Masters 50+ leave 25 places for Masters 60+ under the combined 60.
  await page.locator('.cat-row', { hasText: 'Masters 60+' }).click();
  const editor = page.locator('.editor');
  await expect(editor.locator('.limits li.is-binding')).toContainText('25 left');
  await editor.getByLabel('Number of test entries').fill('30');
  await editor.getByRole('button', { name: 'Add test entries' }).click();
  await expect(editor.locator('.note')).toContainText('Added 25 of 30');
  await expect(editor.locator('.note')).toContainText('Masters 50+ and 60+ combined is full');

  // Publish with warnings acknowledged.
  await page.getByRole('link', { name: /Review and publish/ }).first().click();
  await expect(page.getByRole('heading', { name: 'Review and publish' })).toBeVisible();
  const ack = page.getByLabel(/I have reviewed the/);
  if (await ack.count()) await ack.check();
  await page.getByRole('button', { name: /Publish version 1/ }).click();
  await expect(page.locator('.publish-box .note')).toContainText('Published as version 1');
  await expect(page.getByRole('button', { name: 'Version 1 is current' })).toBeDisabled();
});

test('category editor keeps helper text from shifting the control beside it', async ({ page }) => {
  await page.goto('/');
  await page.getByRole('button', { name: 'Load Berkeley Omnium' }).click();
  await expect(page.getByRole('heading', { name: 'Berkeley Hills Road Race', level: 2 })).toBeVisible();
  await page.getByRole('link', { name: /Berkeley Streets Criterium/ }).click();
  await expect(page.getByRole('heading', { name: 'Berkeley Streets Criterium', level: 2 })).toBeVisible();
  await page.locator('.cat-row', { hasText: 'Masters 50+ 3/4' }).click();
  const editor = page.locator('.editor');
  await expect(editor.getByText('Short code on start lists')).toBeVisible();

  const bounds = (locator: ReturnType<Page['locator']>) =>
    locator.evaluate((el) => {
      const { top, left, bottom, right } = el.getBoundingClientRect();
      return { top, left, bottom, right };
    });
  const labelTop = (control: ReturnType<Page['locator']>) =>
    control.evaluate((el) => {
      const label = (el as HTMLInputElement).labels?.[0];
      if (!label) throw new Error('missing label');
      return label.getBoundingClientRect().top;
    });
  const pair = async (leftLabel: string, rightLabel: string) => {
    const left = editor.getByLabel(leftLabel, { exact: true });
    const right = editor.getByLabel(rightLabel, { exact: true });
    const leftBox = await bounds(left);
    const rightBox = await bounds(right);
    expect(Math.abs(leftBox.top - rightBox.top)).toBeLessThan(1);
    expect(Math.abs((await labelTop(left)) - (await labelTop(right)))).toBeLessThan(1);
    expect(rightBox.left).toBeGreaterThan(leftBox.right - 1);
    return { left, leftBox };
  };

  const timing = await pair('Timing code', 'Status');
  const hint = await bounds(editor.getByText('Short code on start lists'));
  expect(hint.top).toBeGreaterThanOrEqual(timing.leftBox.bottom - 1);
  await expect(timing.left).toHaveAttribute('aria-describedby', /.+/);

  await pair('Entry price', 'Day-of surcharge');
  await pair('Bib range: first', 'Bib range: last');
  await pair('Minutes', 'Plus laps');

  const opens = await bounds(editor.getByLabel('Registration opens', { exact: true }));
  const closes = await bounds(editor.getByLabel('Registration closes', { exact: true }));
  expect(Math.abs(opens.top - closes.top)).toBeLessThan(1);

  await editor.getByRole('button', { name: 'Add price change' }).click();
  const priceFrom = await bounds(editor.getByLabel('From', { exact: true }));
  const remove = await bounds(editor.getByRole('button', { name: 'Remove price change' }));
  expect(Math.abs(remove.bottom - priceFrom.bottom)).toBeLessThan(4);

  await page.setViewportSize({ width: 390, height: 844 });
  await expect(editor.getByText('Short code on start lists')).toBeVisible();
  const narrowTiming = await bounds(editor.getByLabel('Timing code', { exact: true }));
  const narrowStatus = await bounds(editor.getByLabel('Status', { exact: true }));
  const narrowHint = await bounds(editor.getByText('Short code on start lists'));
  expect(Math.abs(narrowTiming.left - narrowStatus.left)).toBeLessThan(1);
  expect(narrowStatus.top).toBeGreaterThan(narrowHint.bottom - 1);
  expect(narrowHint.right).toBeLessThanOrEqual(390);
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(390);

  // The narrow drawer takes focus when the width change arrives, which can be after the resize returns.
  await expect(editor.getByRole('button', { name: 'Close category editor' })).toBeFocused();
  await editor.getByLabel('Timing code', { exact: true }).focus();
  await expect(editor.getByLabel('Timing code', { exact: true })).toBeFocused();
  await page.keyboard.press('Tab');
  await expect(editor.getByLabel('Status', { exact: true })).toBeFocused();
  await page.keyboard.press('Shift+Tab');
  await expect(editor.getByLabel('Timing code', { exact: true })).toBeFocused();
});

test('on a phone, the category editor opens as a drawer that takes and returns focus', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto('/');
  await page.getByRole('button', { name: 'fictional example weekend' }).click();
  const name = page.locator('.cat-row__name', { hasText: 'Masters 60+' });
  await name.click();
  await expect(page.locator('.inspector.is-open')).toBeVisible();
  const close = page.getByRole('button', { name: 'Close category editor' });
  await expect(close).toBeFocused();
  await close.click();
  await expect(page.locator('.inspector.is-open')).toHaveCount(0);
  await expect(name).toBeFocused();

  // At 390px the drawer fills the viewport. At 600px its 460px width leaves a backdrop.
  await page.setViewportSize({ width: 600, height: 844 });
  await name.click();
  await expect(close).toBeFocused();
  await page.locator('.scrim').click({ position: { x: 70, y: 400 } });
  await expect(page.locator('.inspector.is-open')).toHaveCount(0);
  await expect(name).toBeFocused();
});

test('changed waiver text needs a new waiver version before it publishes', async ({ page }) => {
  const { eventId } = await (await page.request.post('/api/demo')).json();
  expect((await publishReviewed(page.request, `/api/events/${eventId}`, { acknowledgeWarnings: true })).ok()).toBe(true);
  await page.goto(`/#/events/${eventId}/setup`);
  await page.getByLabel('Waiver text', { exact: true }).fill('Changed fictional waiver.');
  await saved(page);
  const publish = async () => {
    await page.getByRole('link', { name: /Review and publish/ }).first().click();
    const ack = page.getByLabel(/I have reviewed the/);
    if (await ack.count()) await ack.first().check();
    const button = page.getByRole('button', { name: 'Publish version 2' });
    const reason = page.getByLabel('Reason for the waiver change', { exact: true });
    await expect(reason).toBeVisible();
    await reason.fill('no');
    await expect(button).toBeDisabled();
    await reason.fill('Club counsel reworded it');
    await button.click();
  };
  await publish();
  await expect(page.locator('.publish-box').getByRole('status')).toContainText('already published with different text. In Event setup, enter a new waiver version');

  await page.getByRole('link', { name: 'Event setup', exact: true }).click();
  await page.getByLabel('Waiver version', { exact: true }).fill('sample-changed');
  await saved(page);
  await publish();
  await expect(page.locator('.publish-box').getByRole('status')).toContainText('Published as version 2');
  await expect(page.getByLabel('Reason for the waiver change', { exact: true })).toHaveCount(0);
  const row = page.getByRole('region', { name: 'Published versions' }).getByRole('row').nth(1);
  await expect(row).toContainText('Club counsel reworded it');
  await expect(row).toContainText('@');
});

test('a waiver change fits a phone and a change elsewhere asks for no reason', async ({ page }) => {
  const { eventId } = await (await page.request.post('/api/demo')).json();
  expect((await publishReviewed(page.request, `/api/events/${eventId}`, { acknowledgeWarnings: true })).ok()).toBe(true);
  const edit = async (change: (config: { event: { name: string }; registration: { waiverVersion: string } }) => void) => {
    const { config, revision } = await (await page.request.get(`/api/events/${eventId}`)).json();
    change(config);
    expect((await page.request.put(`/api/events/${eventId}/config`, { data: { revision, config } })).ok()).toBe(true);
  };
  await page.setViewportSize({ width: 390, height: 844 });
  await edit((config) => void (config.event.name = 'Renamed fictional weekend'));
  const impact = page.waitForResponse((r) => r.url().endsWith(`/api/events/${eventId}/impact`));
  await page.goto(`/#/events/${eventId}/publish`);
  await impact;
  await expect(page.getByText('No change touches a category that has entries.')).toBeVisible();
  const reason = page.getByLabel('Reason for the waiver change', { exact: true });
  await expect(reason).toHaveCount(0);

  await edit((config) => void (config.registration.waiverVersion = 'sample-relabeled'));
  await page.reload();
  await expect(reason).toBeVisible();
  await expect(reason).toHaveAccessibleDescription(/Leave out rider details/);
  expect(await reason.evaluate((el) => parseFloat(getComputedStyle(el).fontSize))).toBeGreaterThanOrEqual(16);
  expect((await reason.boundingBox())!.height).toBeGreaterThanOrEqual(44);
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
});

test('republishing waits for the comparison, and a reason never moves to another draft', async ({ page }) => {
  const { eventId } = await (await page.request.post('/api/demo')).json();
  const url = `/api/events/${eventId}`;
  expect((await publishReviewed(page.request, url, { acknowledgeWarnings: true })).ok()).toBe(true);
  const changeWaiver = async (waiverVersion: string) => {
    const { config, revision } = await (await page.request.get(url)).json();
    config.registration.waiverVersion = waiverVersion;
    expect((await page.request.put(`${url}/config`, { data: { revision, config } })).ok()).toBe(true);
  };
  await changeWaiver('sample-a');
  await page.setViewportSize({ width: 390, height: 844 });

  let release!: () => void;
  const held = new Promise<void>((resolve) => (release = resolve));
  await page.route(`**${url}/impact`, async (route) => {
    await held;
    await route.fulfill({ status: 503, json: { error: 'The comparison is unavailable.' } });
  });
  await page.goto(`/#/events/${eventId}/publish`);
  const button = page.getByRole('button', { name: 'Publish version 2' });
  await expect(page.getByText('Checking what changed since the published version')).toBeVisible();
  await expect(button).toBeDisabled();
  release();
  await expect(page.getByRole('alert').filter({ hasText: 'The comparison is unavailable.' })).toBeVisible();
  await expect(button).toBeDisabled();
  await page.unroute(`**${url}/impact`);
  const retry = page.getByRole('button', { name: 'Try again' });
  expect((await retry.boundingBox())!.height).toBeGreaterThanOrEqual(44);
  await retry.click();
  await expect(page.locator('.publish-box')).toBeFocused();

  const reason = page.getByLabel('Reason for the waiver change', { exact: true });
  await reason.fill('🚲🚲');
  await expect(button).toBeDisabled();
  await reason.fill('🚲'.repeat(300));
  await expect(button).toBeEnabled();
  await reason.fill('🚲'.repeat(301));
  await expect(reason).toHaveAccessibleDescription(/Shorten the reason/);
  await expect(button).toBeDisabled();

  await reason.fill('Reason written for draft A');
  await changeWaiver('sample-b');
  await button.click();
  await expect(page.locator('.publish-box').getByRole('status')).toContainText('review again before publishing');
  await expect(button).toBeDisabled();
  await page.getByRole('button', { name: 'Reload event' }).click();
  await expect(reason).toHaveValue('');
  await expect(button).toBeDisabled();
  await reason.fill('Reason written for draft B');
  await button.click();
  await expect(page.locator('.publish-box').getByRole('status')).toContainText('Published as version 2');
  await expect(page.getByRole('region', { name: 'Published versions' })).toContainText('Reason written for draft B');
});

test('a comparison of another draft never asks this screen for a reason', async ({ page }) => {
  const { eventId } = await (await page.request.post('/api/demo')).json();
  const url = `/api/events/${eventId}`;
  expect((await publishReviewed(page.request, url, { acknowledgeWarnings: true })).ok()).toBe(true);
  const edit = async (change: (config: { event: { name: string }; registration: { waiverVersion: string } }) => void) => {
    const { config, revision } = await (await page.request.get(url)).json();
    change(config);
    expect((await page.request.put(`${url}/config`, { data: { revision, config } })).ok()).toBe(true);
  };
  await edit((config) => void (config.event.name = 'Renamed on this screen'));
  let release!: () => void;
  const held = new Promise<void>((resolve) => (release = resolve));
  await page.route(`**${url}/impact`, async (route) => {
    await held;
    await route.continue();
  });
  await page.goto(`/#/events/${eventId}/publish`);
  await expect(page.getByText('Checking what changed since the published version')).toBeVisible();
  await edit((config) => void (config.registration.waiverVersion = 'saved-elsewhere'));
  release();
  const reload = page.getByRole('button', { name: 'Reload event' });
  await expect(reload).toBeVisible();
  const reason = page.getByLabel('Reason for the waiver change', { exact: true });
  await expect(reason).toHaveCount(0);
  await expect(page.getByRole('button', { name: 'Publish version 2' })).toBeDisabled();
  await reload.click();
  await expect(reason).toBeVisible();
});

for (const published of [false, true]) {
  test(`a ${published ? 'later' : 'first'} publish never carries a review to a draft saved afterwards`, async ({ page }) => {
    const { eventId } = await (await page.request.post('/api/demo')).json();
    const url = `/api/events/${eventId}`;
    const edit = async (change: (config: { event: { name: string }; ruleSet: { source: string } }) => void) => {
      const { config, revision } = await (await page.request.get(url)).json();
      change(config);
      expect((await page.request.put(`${url}/config`, { data: { revision, config } })).ok()).toBe(true);
    };
    if (published) expect((await publishReviewed(page.request, url, { acknowledgeWarnings: true })).ok()).toBe(true);
    // A missing rules source is a warning, so the acknowledgement is always there to check.
    await edit((config) => Object.assign(config, { event: { ...config.event, name: 'Reviewed draft A' }, ruleSet: { ...config.ruleSet, source: '' } }));
    await page.setViewportSize({ width: 390, height: 844 });
    await page.goto(`/#/events/${eventId}/publish`);
    const button = page.getByRole('button', { name: `Publish version ${published ? 2 : 1}` });
    const ack = page.getByLabel(/I have reviewed the 1 warning/);
    await ack.check();
    await expect(button).toBeEnabled();

    await edit((config) => void (config.event.name = 'Unseen draft B'));
    await button.click();
    await expect(page.locator('.publish-box').getByRole('status')).toContainText('review again before publishing');
    await expect(button).toBeDisabled();
    expect((await (await page.request.get(url)).json()).publishedVersion).toBe(published ? 1 : null);

    await page.getByRole('button', { name: 'Reload event' }).click();
    await expect(page.locator('.publish-box')).toBeFocused();
    await expect(page.locator('.topbar').getByText('Unseen draft B')).toBeVisible();
    await expect(ack).not.toBeChecked();
    await ack.check();
    await button.click();
    await expect(page.locator('.publish-box').getByRole('status')).toContainText(`Published as version ${published ? 2 : 1}`);
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
  });
}

for (const ownEdit of [true, false]) {
test(`a reply showing another client's draft never becomes the draft this screen publishes${ownEdit ? '' : ', even when this screen matches the live version'}`, async ({ page }) => {
  const { eventId } = await (await page.request.post('/api/demo')).json();
  const url = `/api/events/${eventId}`;
  expect((await publishReviewed(page.request, url, { acknowledgeWarnings: true })).ok()).toBe(true);
  await page.goto(`/#/events/${eventId}/setup`);
  if (ownEdit) {
    await page.getByLabel('Event name', { exact: true }).fill('Draft A on this screen');
    await saved(page);
  }
  const clear = page.getByRole('button', { name: 'Remove test entries only' });
  await expect(clear).toBeEnabled();
  const { config, revision } = await (await page.request.get(url)).json();
  config.categories[0].pricing.baseCents += 1000;
  expect((await page.request.put(`${url}/config`, { data: { revision, config } })).ok()).toBe(true);
  // Its reply carries the other client's newer revision; the working copy on screen is still the older draft.
  await clear.click();
  await expect(page.getByText(/^Removed \d+ test entr/)).toBeVisible();
  await page.getByRole('link', { name: /Review and publish/ }).first().click();
  await expect(page.getByRole('button', { name: 'Reload event' })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Publish version 2' })).toBeDisabled();
  expect((await (await page.request.get(url)).json()).publishedVersion).toBe(1);
});
}

test('an edit put back before autosave, or a failed save, never strands publishing', async ({ page }) => {
  const { eventId } = await (await page.request.post('/api/demo')).json();
  const url = `/api/events/${eventId}`;
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto(`/#/events/${eventId}/setup`);
  const name = page.getByLabel('Event name', { exact: true });
  const original = await name.inputValue();
  await name.fill(original + ' x');
  await name.fill(original);
  await page.getByRole('link', { name: /Review and publish/ }).first().click();
  const button = page.getByRole('button', { name: 'Publish version 1' });
  await expect(button).toBeEnabled();

  let failed = false;
  await page.route(`**${url}/config`, async (route) => {
    if (route.request().method() === 'PUT' && !failed) {
      failed = true;
      return route.fulfill({ status: 503, json: { error: 'The server is busy.' } });
    }
    return route.continue();
  });
  await page.getByRole('link', { name: 'Event setup', exact: true }).click();
  await name.fill('Saved after a retry');
  await page.getByRole('link', { name: /Review and publish/ }).first().click();
  await expect(page.locator('.publish-box')).toContainText('The draft was not saved: The server is busy.');
  await expect(button).toBeDisabled();
  const again = page.getByRole('button', { name: 'Save again' });
  expect((await again.boundingBox())!.height).toBeGreaterThanOrEqual(44);
  await again.click();
  await expect(page.locator('.publish-box')).toBeFocused();
  await expect(button).toBeEnabled();
  await button.click();
  await expect(page.locator('.publish-box').getByRole('status')).toContainText('Published as version 1');
  expect((await (await page.request.get(url)).json()).config.event.name).toBe('Saved after a retry');
});

test('the refund warning opens refund rules and clears once notes are saved', async ({ page }) => {
  await page.goto('/');
  await page.getByLabel('Club or organization name').fill('Refund Warning Club');
  await page.getByRole('button', { name: 'Create organization' }).click();
  await expect(page.getByRole('heading', { name: 'Refund Warning Club' })).toBeVisible();
  await page.getByRole('article').filter({ hasText: 'Refund Warning Club' }).getByRole('button', { name: 'New draft event' }).click();
  await page.getByLabel('Event name').fill('Refund Warning Weekend');
  await page.getByLabel('First race day').fill('2027-06-12');
  await page.getByRole('button', { name: 'Create draft' }).click();
  await expect(page.getByRole('heading', { name: 'Saturday road race', level: 2 })).toBeVisible();

  // A wide race schedule shows start groups. Event setup shows the checks panel, which lists this draft's few warnings.
  await page.getByRole('link', { name: 'Event setup', exact: true }).click();
  await expect(page.getByRole('heading', { name: 'Event setup', level: 2 })).toBeVisible();
  const refund = page.locator('aside').getByRole('button', { name: 'Set up refund policy' });
  await expect(refund).toContainText('Event setup > Bundles, discounts, and rider policies > Refund and credit rules');
  await expect(refund).toContainText('No refund policy is set. Riders should see it before they pay.');
  const waiver = page.locator('aside').getByRole('button', { name: /No waiver text is set/ });
  await expect(waiver).not.toContainText('Set up refund policy');

  await refund.focus();
  await page.keyboard.press('Enter');
  const rules = page.locator('#refund-and-credit-rules');
  await expect(rules).toBeFocused();
  await expect(rules).toBeInViewport();

  await page.getByRole('link', { name: /Saturday road race/ }).click();
  await expect(page.getByRole('heading', { name: 'Saturday road race', level: 2 })).toBeVisible();
  await expect(page.locator('.topbar')).toContainText('Draft, not published');

  await page.getByRole('link', { name: 'Review and publish', exact: true }).click();
  await expect(page.getByRole('heading', { name: 'Review and publish', level: 2 })).toBeVisible();
  await page.locator('main').getByRole('button', { name: /No waiver text is set/ }).click();
  await expect(page.getByRole('heading', { name: 'Event setup', level: 2 })).toBeVisible();
  await expect(rules).not.toBeFocused();

  await page.getByRole('link', { name: 'Review and publish', exact: true }).click();
  await page.locator('main').getByRole('button', { name: 'Set up refund policy' }).click();
  await expect(rules).toBeFocused();
  await page.getByLabel('Other refund notes shown before payment (optional)').fill('Fictional note: riders may request a refund up to 7 days before the first race day.');
  await saved(page);
  await page.getByRole('link', { name: 'Review and publish', exact: true }).click();
  await expect(page.locator('main').getByRole('button', { name: 'Set up refund policy' })).toHaveCount(0);
  await expect(page.locator('main').getByRole('button', { name: /No waiver text is set/ })).toBeVisible();
  await expect(page.locator('.topbar')).toContainText('Draft, not published');
  await expect(page.getByRole('heading', { name: 'Refund Warning Weekend', level: 1 })).toBeVisible();
});

test('an organizer starts a three-stage draft from the event format picker', { tag: '@smoke' }, async ({ page }) => {
  const organization = await page.request.post('/api/organizations', { data: { name: 'Fictional Stage Club' } });
  expect(organization.status()).toBe(201);
  await page.goto('/');
  await page.getByRole('article').filter({ hasText: 'Fictional Stage Club' }).getByRole('button', { name: 'New draft event' }).click();
  await expect(page.getByText('Individual time trial, road race and criterium')).toBeVisible();
  await page.getByRole('radio', { name: /^Road race/ }).check();
  await expect(page.getByRole('textbox', { name: 'Race day', exact: true })).toBeVisible();
  await page.getByRole('radio', { name: /Three-day stage race/ }).check();
  await expect(page.getByRole('textbox', { name: 'Race day', exact: true })).toHaveCount(0);
  await page.getByLabel('Event name').fill('Fictional Three-Day Stage Race');
  await page.getByRole('textbox', { name: 'First race day', exact: true }).fill('2027-04-30');
  await page.getByRole('button', { name: 'Create draft' }).click();
  await expect(page.getByRole('heading', { name: 'Individual time trial', level: 2 })).toBeVisible();
  await expect(page.locator('.race-head__course')).toContainText('Time trial · Friday, April 30, 2027');
  await expect(page.locator('.race-head__stats')).toContainText('0 categories · 0 start groups · 0 places taken');
  await expect(page.getByRole('button', { name: 'Add category' })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Add start group' })).toBeVisible();
  const rail = page.getByRole('navigation', { name: 'Event sections' });
  await expect(rail).toContainText('Stage 1');
  await expect(rail).toContainText('Apr 30');
  await expect(rail).toContainText('Stage 2');
  await expect(rail).toContainText('May 1');
  await expect(rail).toContainText('Stage 3');
  await expect(rail).toContainText('May 2');
  await rail.getByRole('link', { name: /Road race/ }).click();
  await expect(page.getByRole('heading', { name: 'Road race', level: 2 })).toBeVisible();
  await expect(page.locator('.race-head__course')).toContainText('Road race · Saturday, May 1, 2027');
  await expect(page.locator('.race-head__stats')).toContainText('0 categories · 0 start groups · 0 places taken');
  await rail.getByRole('link', { name: /Criterium/ }).click();
  await expect(page.getByRole('heading', { name: 'Criterium', level: 2 })).toBeVisible();
  await expect(page.locator('.race-head__course')).toContainText('Criterium · Sunday, May 2, 2027');
  await page.getByRole('link', { name: 'Event setup', exact: true }).click();
  await expect(page.getByRole('button', { name: 'Remove bundle' })).toHaveCount(0);
  await expect(page.getByRole('button', { name: 'Add bundle' })).toBeVisible();
  const eventId = /#\/events\/([^/]+)/.exec(page.url())![1];
  const response = await page.request.get(`/api/events/${eventId}`);
  expect(response.ok()).toBe(true);
  expect(await response.json()).toMatchObject({
    publishedVersion: null,
    config: {
      days: [
        { date: '2027-04-30', label: 'Stage 1' },
        { date: '2027-05-01', label: 'Stage 2' },
        { date: '2027-05-02', label: 'Stage 3' },
      ],
      races: [
        { name: 'Individual time trial', discipline: 'time_trial' },
        { name: 'Road race', discipline: 'road_race' },
        { name: 'Criterium', discipline: 'criterium' },
      ],
      categories: [],
      startGroups: [],
      registration: { bundles: [] },
    },
  });
});
