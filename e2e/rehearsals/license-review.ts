import type { Locator, Page } from '@playwright/test';
import { expect } from '../fixtures';

export async function reviewFictionalLicenses(page: Page, order: Locator) {
  const reviews = order.getByRole('button', { name: 'Review license' });
  await expect(reviews.first()).toBeVisible();
  const count = await reviews.count();
  expect(count).toBeGreaterThan(0);
  for (let i = 0; i < count; i += 1) {
    await reviews.first().click();
    const confirmation = order.getByRole('group', { name: /^Review the license for/ });
    await expect(confirmation).toBeVisible();
    await expect(confirmation.getByRole('textbox')).toHaveCount(0);
    const saved = page.waitForResponse((response) =>
      response.request().method() === 'POST' && response.url().endsWith('/license-review'));
    await confirmation.getByRole('button', { name: 'Mark reviewed' }).click();
    expect((await saved).ok()).toBe(true);
    await expect(confirmation).toHaveCount(0);
  }
}
