// @covers src/web/Team.tsx
import { E2E_ORGANIZER, expect, test } from './fixtures';

/* An owner who removes the Owner role from themself cannot undo it, so removing an owner takes a second step. */

test('removing an owner asks first, and other roles do not', { tag: '@smoke' }, async ({ page }) => {
  const other = 'second.owner@example.test';
  const org = await (await page.request.post('/api/organizations', { data: { name: 'Owner removal cases' } })).json();
  const add = (role: string) => page.request.post(`/api/organizations/${org.id}/members`, { data: { email: other, role } });
  expect((await add('owner')).ok()).toBe(true);
  expect((await add('finance')).ok()).toBe(true);
  // Signing in turns the invitations into roles.
  await page.request.get('/api/me', { headers: { Authorization: `Bearer test:${other}` } });

  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto('/');
  await page.getByRole('article').filter({ hasText: 'Owner removal cases' }).getByRole('button', { name: 'Team and roles' }).click();
  const team = page.getByRole('region', { name: 'Team and roles for Owner removal cases' });
  await team.getByRole('button', { name: `Remove Finance role from ${other}` }).click();
  await expect(team.getByRole('button', { name: `Remove Finance role from ${other}` })).toHaveCount(0);

  const remove = team.getByRole('button', { name: `Remove Owner role from ${E2E_ORGANIZER}` });
  await remove.click();
  const confirm = team.getByRole('group', { name: `Confirm removing the Owner role from ${E2E_ORGANIZER}` });
  await expect(confirm).toContainText('Only another owner can give the role back.');
  await expect(confirm.getByRole('button', { name: 'Keep' })).toBeFocused();
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(390);
  const owners = async () => (await (await page.request.get(`/api/organizations/${org.id}/members`, { headers: { Authorization: `Bearer test:${other}` } })).json()).members.filter((m: { role: string }) => m.role === 'owner').map((m: { email: string }) => m.email).sort();
  expect(await owners()).toEqual([E2E_ORGANIZER, other].sort());

  await confirm.getByRole('button', { name: 'Keep' }).click();
  await expect(remove).toBeVisible();
  expect(await owners()).toEqual([E2E_ORGANIZER, other].sort());

  // A role taken away and given back while the question is open is a new grant, so the question closes.
  await remove.click();
  await expect(confirm).toBeVisible();

  // A refresh that adds someone else leaves this grant's question open.
  const volunteer = 'volunteer@example.test';
  expect((await page.request.post(`/api/organizations/${org.id}/members`, { data: { email: volunteer, role: 'check_in_volunteer' } })).ok()).toBe(true);
  const listed = page.waitForResponse((res) => res.url().endsWith(`/api/organizations/${org.id}/members`) && res.request().method() === 'GET' && res.ok());
  await page.evaluate(() => document.dispatchEvent(new Event('visibilitychange')));
  await listed;
  await expect(team.getByText(volunteer, { exact: true })).toBeVisible();
  await expect(confirm).toBeVisible();
  await expect(remove).toHaveCount(0);
  expect(await owners()).toEqual([E2E_ORGANIZER, other].sort());

  // The question follows one owner at a time and removes nobody until Remove Owner role.
  await team.getByRole('button', { name: `Remove Owner role from ${other}` }).click();
  await expect(confirm).toHaveCount(0);
  const confirmOther = team.getByRole('group', { name: `Confirm removing the Owner role from ${other}` });
  await expect(confirmOther).toBeVisible();
  await expect(confirmOther.getByRole('button', { name: 'Keep' })).toBeFocused();
  expect(await owners()).toEqual([E2E_ORGANIZER, other].sort());
  await confirmOther.getByRole('button', { name: 'Keep' }).click();
  await expect(team.getByRole('button', { name: `Remove Owner role from ${other}` })).toBeVisible();
  await remove.click();
  await expect(confirm).toBeVisible();

  const asOther = { Authorization: `Bearer test:${other}` };
  const members = `/api/organizations/${org.id}/members`;
  const mine = (await (await page.request.get(members, { headers: asOther })).json()).members.find((m: { email: string; role: string }) => m.email === E2E_ORGANIZER && m.role === 'owner');
  expect((await page.request.post(`${members}/revoke`, { headers: asOther, data: { email: E2E_ORGANIZER, role: 'owner', revision: mine.revision } })).ok()).toBe(true);
  expect((await page.request.post(members, { headers: asOther, data: { email: E2E_ORGANIZER, role: 'owner' } })).ok()).toBe(true);
  await page.request.get('/api/me');
  await page.evaluate(() => document.dispatchEvent(new Event('visibilitychange')));
  await expect(confirm).toHaveCount(0);
  expect(await owners()).toEqual([E2E_ORGANIZER, other].sort());

  await remove.click();
  await confirm.getByRole('button', { name: 'Remove Owner role' }).click();
  await expect.poll(owners).toEqual([other]);
});
