// @covers src/shared/checkout.ts
// @covers src/web/Register.tsx
import { expect, test, type Page } from './fixtures';
import { seedRegistrationCase } from './support/registration-case';

/* Ten digits with enough spaces and dashes to pass 24 characters. */
const LONG_PHONE = '(555)  -  555  -  0123  -  -';

async function openDetails(page: Page, rider: string, category: RegExp) {
  const eventId = await seedRegistrationCase(page.request, 'criterium');
  await page.goto(`/#/register/${eventId}`);
  await expect(page.getByRole('heading', { name: 'About you' })).toBeVisible();
  await page.getByLabel('Use a demo rider (fake data)').selectOption(rider);
  await page.getByRole('checkbox', { name: category }).click();
  await page.getByRole('button', { name: 'Continue to racer details' }).click();
  await expect(page.getByRole('heading', { name: 'Racer details' })).toBeVisible();
}

/** The length message sits beside the field, and the summary link moves focus there. */
async function expectLengthBeside(page: Page, label: string, message: string, restore: string) {
  const field = page.getByLabel(label, { exact: true });
  await field.fill(LONG_PHONE);
  await page.getByRole('button', { name: 'Continue to the waiver' }).click();
  await expect(field).toHaveAttribute('aria-invalid', 'true');
  await expect(field).toHaveAccessibleDescription(message);
  const summary = page.locator('.error-summary');
  await expect(summary).toContainText(message);
  await expect(summary).not.toContainText('Enter a phone number with 10 digits.');
  await summary.getByRole('link', { name: message }).click();
  await expect(field).toBeFocused();
  await field.fill(restore);
}

test('a phone number that is too long explains its length beside the field', { tag: '@smoke' }, async ({ page }) => {
  await openDetails(page, 'rider-alex', /DVC-M45/);
  await expectLengthBeside(page, 'Phone (optional)', 'Phone: use 24 characters or fewer.', '555-555-0101');
  await expectLengthBeside(page, 'Contact phone', 'Emergency contact phone: use 24 characters or fewer.', '555-555-0111');
  await page.getByRole('button', { name: 'Continue to the waiver' }).click();
  await expect(page.getByRole('heading', { name: 'Waiver', exact: true })).toBeVisible();
});

test('a guardian name and an unusable guardian email are explained beside those fields', { tag: '@smoke' }, async ({ page }) => {
  await openDetails(page, 'rider-casey', /DVC-J1014/);
  const name = page.getByLabel('Guardian name', { exact: true });
  const nameMessage = "Enter the parent or guardian's name.";
  await name.fill('');
  await page.getByRole('button', { name: 'Continue to the waiver' }).click();
  await expect(name).toHaveAttribute('aria-invalid', 'true');
  await expect(name).toHaveAccessibleDescription(nameMessage);
  await page.locator('.error-summary').getByRole('link', { name: nameMessage }).click();
  await expect(name).toBeFocused();
  await name.fill('Jordan Demo');

  const email = page.getByLabel('Guardian email', { exact: true });
  const format = 'This email address is missing an @ or a domain. Check it and try again.';
  await page.getByLabel('Rider email (optional for a minor)', { exact: true }).fill('casey.fictional@example.test');
  await email.fill('not an email');
  await page.getByRole('button', { name: 'Continue to the waiver' }).click();
  await expect(page.getByRole('heading', { name: 'Racer details' })).toBeVisible();
  await expect(email).toHaveAttribute('aria-invalid', 'true');
  await expect(email).toHaveAccessibleDescription(format);
  await expect(page.getByLabel('Rider email (optional for a minor)', { exact: true })).not.toHaveAttribute('aria-invalid', 'true');
  await page.locator('.error-summary').getByRole('link', { name: format }).click();
  await expect(email).toBeFocused();
  await email.fill('');
  await page.getByRole('button', { name: 'Continue to the waiver' }).click();
  await expect(page.getByRole('heading', { name: 'Waiver', exact: true })).toBeVisible();
});

test('a junior guardian field that is too long is explained beside that field', async ({ page }) => {
  await openDetails(page, 'rider-casey', /DVC-J1014/);
  const relationship = page.getByLabel('Relationship (optional)', { exact: true });
  await relationship.fill('P'.repeat(41));
  await expectLengthBeside(page, 'Guardian phone (optional)', 'Guardian phone: use 24 characters or fewer.', '555-555-0103');
  await expect(relationship).toHaveAttribute('aria-invalid', 'true');
  await expect(relationship).toHaveAccessibleDescription('Relationship: use 40 characters or fewer.');
  await page.locator('.error-summary').getByRole('link', { name: 'Relationship: use 40 characters or fewer.' }).click();
  await expect(relationship).toBeFocused();
  await relationship.fill('Parent');
  await page.getByRole('button', { name: 'Continue to the waiver' }).click();
  await expect(page.getByRole('heading', { name: 'Waiver', exact: true })).toBeVisible();
});
