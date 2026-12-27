// spec: specs/modern-outliner-core-flows.md
// seed: seed.spec.ts

import { test, expect } from '@playwright/test';

test.describe('Fresh Session Shell', () => {
  test('Render Primary Controls', async ({ page }) => {
    // 1. Navigate to `/`.
    await page.goto('/');

    // 2. Locate the search input.
    await expect(page.getByPlaceholder('Search tabs, windows, groups... (Ctrl+F)')).toBeVisible();

    // 3. Locate the session root heading.
    await expect(page.getByText('Current Session')).toBeVisible();

    // 4. Locate the Backup & Restore button.
    await expect(page.getByRole('button', { name: 'Backup & Restore' })).toBeVisible();

    // 5. Locate the Add Group button.
    await expect(page.getByRole('button', { name: 'Add Group' })).toBeVisible();
  });
});

test.describe('Backup And Restore Modal', () => {
  test('Open And Close Backup Modal', async ({ page }) => {
    // 1. Navigate to `/`.
    await page.goto('/');

    // 2. Click Backup & Restore.
    await page.getByRole('button', { name: 'Backup & Restore' }).click();

    // 3. Verify the modal content.
    await expect(page.getByRole('heading', { name: /Backup & Restore/ })).toBeVisible();
    await expect(page.getByRole('button', { name: 'Save Current State' })).toBeVisible();
    await expect(page.getByRole('button', { name: /Export JSON/ })).toBeVisible();
    await expect(page.getByText(/Import JSON/)).toBeVisible();
    await expect(page.getByText('GitHub Cloud Sync')).toBeVisible();
    await expect(page.getByText('Local Snapshots')).toBeVisible();
    await expect(page.getByText('No backups found.')).toBeVisible();

    // 4. Click the close button.
    await page.getByRole('button', { name: '×' }).click();
    await expect(page.getByRole('heading', { name: /Backup & Restore/ })).toBeHidden();
  });

  test('Create Empty Snapshot', async ({ page }) => {
    // 1. Navigate to `/`.
    await page.goto('/');

    // 2. Open Backup & Restore.
    await page.getByRole('button', { name: 'Backup & Restore' }).click();

    // 3. Click `Save Current State`.
    await page.getByRole('button', { name: 'Save Current State' }).click();

    await expect(page.getByText('0 items')).toBeVisible();
    await expect(page.getByText('No backups found.')).toBeHidden();
  });

  test('Export Empty JSON Backup', async ({ page }) => {
    // 1. Navigate to `/`.
    await page.goto('/');

    // 2. Open Backup & Restore.
    await page.getByRole('button', { name: 'Backup & Restore' }).click();

    // 3. Click `Export JSON`.
    const downloadPromise = page.waitForEvent('download');
    await page.getByRole('button', { name: /Export JSON/ }).click();
    const download = await downloadPromise;

    expect(download.suggestedFilename()).toMatch(/^modern-outliner-backup-\d{4}-\d{2}-\d{2}\.json$/);
  });
});

test.describe('GitHub Sync Settings Validation', () => {
  test('Show GitHub Settings', async ({ page }) => {
    // 1. Navigate to `/`.
    await page.goto('/');

    // 2. Open Backup & Restore.
    await page.getByRole('button', { name: 'Backup & Restore' }).click();

    // 3. Click `GitHub Cloud Sync`.
    await page.getByText('GitHub Cloud Sync').click();

    await expect(page.getByText('Personal Access Token (PAT)')).toBeVisible();
    await expect(page.getByPlaceholder('ghp_...')).toBeVisible();
    await expect(page.getByText('GitHub Repository')).toBeVisible();
    await expect(page.getByPlaceholder('owner/repo')).toBeVisible();
    await expect(page.getByText('File Path in Repo')).toBeVisible();
    await expect(page.getByPlaceholder('tabs.json')).toHaveValue('tabs.json');
    await expect(page.getByRole('button', { name: /Push/ })).toBeVisible();
    await expect(page.getByRole('button', { name: /Pull/ })).toBeVisible();
  });

  test('Reject Push Without Required Settings', async ({ page }) => {
    // 1. Navigate to `/`.
    await page.goto('/');

    // 2. Open Backup & Restore.
    await page.getByRole('button', { name: 'Backup & Restore' }).click();

    // 3. Expand GitHub Cloud Sync.
    await page.getByText('GitHub Cloud Sync').click();

    // 4. Click Push without entering token, repo, or path.
    await page.getByRole('button', { name: /Push/ }).click();

    await expect(page.getByText('Please fill in all GitHub settings first.')).toBeVisible();
  });
});

test.describe('Group Creation And Search', () => {
  test('Add Group In Fresh Session', async ({ page }) => {
    // 1. Navigate to `/`.
    await page.goto('/');

    // 2. Click Add Group.
    await page.getByRole('button', { name: 'Add Group' }).click();

    await expect(page.getByText('NEW GROUP')).toBeVisible();
    await expect(page.getByText('(0)')).toBeVisible();
    await expect(page.getByRole('button', { name: 'Restore all in group' })).toBeVisible();
    await expect(page.getByRole('button', { name: 'Remove' })).toBeVisible();
  });

  test('Search Existing Group', async ({ page }) => {
    // 1. Navigate to `/`.
    await page.goto('/');

    // 2. Click Add Group.
    await page.getByRole('button', { name: 'Add Group' }).click();

    // 3. Type `new` into the search input.
    const search = page.getByPlaceholder('Search tabs, windows, groups... (Ctrl+F)');
    await search.fill('new');

    await expect(page.getByText(/Search Results/)).toBeVisible();
    await expect(page.getByText('NEW GROUP')).toBeVisible();

    await search.fill('');
    await expect(page.getByText('Current Session')).toBeVisible();
  });
});

test.describe('State Persistence', () => {
  test('Persist Added Group Across Reload', async ({ page }) => {
    // 1. Navigate to `/`.
    await page.goto('/');

    // 2. Click Add Group.
    await page.getByRole('button', { name: 'Add Group' }).click();

    // 3. Verify `NEW GROUP` appears.
    await expect(page.getByText('NEW GROUP')).toBeVisible();

    // 4. Reload the page.
    await page.reload();

    await expect(page.getByText('NEW GROUP')).toBeVisible();
    await expect(page.getByText('Current Session')).toBeVisible();
    await expect(page.getByPlaceholder('Search tabs, windows, groups... (Ctrl+F)')).toBeVisible();
    await expect(page.getByRole('button', { name: 'Backup & Restore' })).toBeVisible();
    await expect(page.getByRole('button', { name: 'Add Group' })).toBeVisible();
  });
});


test('a failed replacement rolls back both import and snapshot restore', async ({ page }) => {
  await page.goto('/');
  const result = await page.evaluate(async () => {
    const storagePath = '/src/storage.ts';
    const storage = await import(/* @vite-ignore */ storagePath);
    const root = { id: 'root', type: 'workspace', parentId: null, childIds: [], title: 'Keep me' };
    await storage.putNode(root);

    // Force a synchronous key error after the clear and the first replacement write.
    const malformed = [{ ...root, title: 'Replacement' }, { type: 'tab' }];
    const attempt = async (replace: () => Promise<void>) => {
      let rejected = false;
      try {
        await replace();
      } catch {
        rejected = true;
      }
      return { rejected, titles: (await storage.getAllNodes()).map((node: typeof root) => node.title) };
    };
    const imported = await attempt(() => storage.importNodes(malformed));
    await new Promise<void>((resolve, reject) => {
      const request = indexedDB.open('tab-session-manager', 2);
      request.onerror = () => reject(request.error);
      request.onsuccess = () => {
        const db = request.result;
        const tx = db.transaction('snapshots', 'readwrite');
        tx.objectStore('snapshots').put({ id: 1, nodes: malformed });
        tx.oncomplete = () => { db.close(); resolve(); };
        tx.onabort = () => { db.close(); reject(tx.error); };
      };
    });
    const restored = await attempt(() => storage.restoreSnapshot(1));
    return { imported, restored };
  });
  expect(result).toEqual({
    imported: { rejected: true, titles: ['Keep me'] },
    restored: { rejected: true, titles: ['Keep me'] },
  });
});

test('previews a real Tabs Outliner export and restores the pre-import snapshot', async ({ page }) => {
  await page.goto('/');
  await page.getByRole('button', { name: 'Add Group' }).click();
  await expect(page.getByText('NEW GROUP')).toBeVisible();
  await page.getByRole('button', { name: 'Backup & Restore' }).click();

  const input = page.getByLabel('Choose a Tabs Outliner .tree file');
  const fixture = 'tests/tabs-outliner-export.fixture.tree';
  const preview = page.getByRole('region', { name: 'Tabs Outliner import preview' });
  await input.setInputFiles(fixture);
  await expect(preview).toContainText('2 windows');
  await expect(preview).toContainText('3 tabs');
  await expect(preview).toContainText('Fixture note: keep this context.');
  await expect(preview).toContainText('1 unavailable link');

  await preview.getByRole('button', { name: 'Cancel' }).click();
  await expect(preview).toBeHidden();
  await expect(page.getByText('Imported from Tabs Outliner')).toHaveCount(0);
  await expect(page.getByText('No backups found.')).toBeVisible();

  await input.setInputFiles(fixture);
  await preview.getByRole('button', { name: 'Import tree' }).click();
  await expect(page.getByText('Imported from Tabs Outliner', { exact: true })).toBeVisible();
  await expect(page.getByText('Fixture note: keep this context.', { exact: true })).toBeVisible();
  await expect(page.getByText('NEW GROUP')).toBeVisible();

  const search = page.getByPlaceholder(/Search tabs/);
  await search.fill('https://migration-fixture.example/child');
  const sourceBranch = page.getByText('migration-fixture.example', { exact: true })
    .locator('xpath=ancestor::div[contains(concat(" ",normalize-space(@class)," "), " tree-node ")][1]');
  await expect(sourceBranch.getByText('Migration fixture child', { exact: true })).toBeVisible();
  await search.clear();

  await page.getByRole('button', { name: 'Backup & Restore' }).click();
  const recovery = page.locator('.snapshot-item').filter({ hasText: 'Before Tabs Outliner import' });
  await expect(recovery).toBeVisible();
  page.once('dialog', dialog => dialog.accept());
  await recovery.getByRole('button', { name: 'Restore', exact: true }).click();
  await expect(page.getByText('Imported from Tabs Outliner', { exact: true })).toHaveCount(0);
  await expect(page.getByText('NEW GROUP')).toBeVisible();
});

test('defaults to dark on a light system and remembers the appearance setting', async ({ page }) => {
  await page.emulateMedia({ colorScheme: 'light' });
  await page.goto('/');
  await expect(page.locator('body')).toHaveCSS('background-color', 'rgb(15, 23, 42)');
  await page.getByRole('button', { name: 'Backup & Restore' }).click();
  await page.getByLabel('Appearance').selectOption('system');
  await expect(page.locator('body')).toHaveCSS('background-color', 'rgb(248, 250, 252)');
  await page.reload();
  await expect(page.locator('body')).toHaveCSS('background-color', 'rgb(248, 250, 252)');
  await page.emulateMedia({ colorScheme: 'dark' });
  await expect(page.locator('body')).toHaveCSS('background-color', 'rgb(15, 23, 42)');
});
