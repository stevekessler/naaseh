import { expect, test } from '@playwright/test';
import { expandTaskDetails, signIn } from './enhanced-helpers.js';

test('creates tasks and list items from links and saves a fallback when metadata is unavailable', async ({
  page,
}) => {
  const guide = 'https://example.com/guide#install';
  const reference = 'https://example.com/reference#contact';
  await page.route('**/api/v1/link-titles', (route) => {
    const { url } = route.request().postDataJSON() as { url: string };
    if (url === guide)
      return route.fulfill({ json: { pageTitle: 'Setup guide', anchorTitle: 'Install the app' } });
    if (url === reference)
      return route.fulfill({ json: { pageTitle: 'Reference', anchorTitle: 'Contact us' } });
    return route.fulfill({ status: 503 });
  });
  await signIn(page);
  const taskForm = page.locator('.task-form').first();
  await expect(taskForm.getByLabel('Task label')).toHaveValue('');
  await expandTaskDetails(taskForm);
  await taskForm.getByLabel('Link', { exact: true }).fill(guide);
  await taskForm.getByRole('button', { name: 'Add task' }).click();
  const tasks = page.getByRole('table', { name: 'Tasks' });
  await expect(tasks.getByText('Setup guide — Install the app', { exact: true })).toBeVisible();
  await expect(tasks.getByRole('link', { name: /example.com/ })).toHaveAttribute('href', guide);

  await tasks.getByRole('button', { name: 'Setup guide — Install the app', exact: true }).click();
  const dialog = page.getByRole('dialog', { name: 'Edit task' });
  await dialog.getByLabel('Task label').clear();
  await dialog.getByLabel('Link', { exact: true }).fill(reference);
  await dialog.getByRole('button', { name: 'Save changes' }).click();
  await expect(tasks.getByText('Reference — Contact us', { exact: true })).toBeVisible();

  await page.getByRole('button', { name: 'Lists', exact: true }).click();
  await page.getByLabel('List name').fill('Reading');
  await page.getByRole('button', { name: 'Create list' }).click();
  await page.getByText('Optional details', { exact: true }).click();
  const itemLink = page.getByLabel('Link (optional)');
  await itemLink.fill(guide);
  await page.getByRole('button', { name: 'Add item' }).click();
  const items = page.getByRole('table', { name: 'List items' });
  await expect(
    items.getByRole('button', { name: 'Setup guide — Install the app', exact: true }),
  ).toBeVisible();

  const fallbackLink = 'https://example.com/reading-list#Chapter%20Two';
  await itemLink.fill(fallbackLink);
  await page.getByRole('button', { name: 'Add item' }).click();
  await expect(
    items.getByRole('button', { name: 'reading list — Chapter Two', exact: true }),
  ).toBeVisible();

  await items.getByRole('button', { name: 'reading list — Chapter Two', exact: true }).click();
  await items.getByLabel('Item name').clear();
  await items.getByRole('textbox', { name: 'Link', exact: true }).fill(reference);
  await items.getByRole('button', { name: 'Save item' }).click();
  await expect(
    items.getByRole('button', { name: 'Reference — Contact us', exact: true }),
  ).toBeVisible();
});
