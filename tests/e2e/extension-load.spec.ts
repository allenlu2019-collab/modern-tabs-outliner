import { test, expect, chromium, type BrowserContext, type Page } from '@playwright/test';
import { mkdtemp, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import type { BaseNode } from '../../src/types';

test('compiled extension registers its service worker', async () => {
  const extensionPath = resolve('dist');
  const context = await chromium.launchPersistentContext('', {
    channel: 'chromium',
    headless: true,
    args: [
      `--disable-extensions-except=${extensionPath}`,
      `--load-extension=${extensionPath}`,
    ],
  });

  try {
    let [worker] = context.serviceWorkers();
    worker ||= await context.waitForEvent('serviceworker');
    expect(worker.url()).toContain('/background.js');
  } finally {
    await context.close();
  }
});

test('keeps a named branch across restart and selectively restores one tab', async () => {
  const profile = await mkdtemp(join(tmpdir(), 'modern-outliner-'));
  const extensionPath = resolve('dist');
  const launch = () => chromium.launchPersistentContext(profile, {
    channel: 'chromium',
    headless: true,
    args: [
      `--disable-extensions-except=${extensionPath}`,
      `--load-extension=${extensionPath}`,
    ],
  });

  const openOutliner = async (context: BrowserContext) => {
    const worker = context.serviceWorkers()[0] ?? await context.waitForEvent('serviceworker');
    const page = await context.newPage();
    await page.goto(worker.url().replace(/background\.js$/, 'index.html'));
    return page;
  };

  const readOutline = (page: Page) => page.evaluate(async () => {
    return new Promise<BaseNode[]>((resolve, reject) => {
      const database = indexedDB.open('tab-session-manager', 2);
      database.onerror = () => reject(database.error);
      database.onsuccess = () => {
        const db = database.result;
        const transaction = db.transaction('nodes', 'readonly');
        const nodes = transaction.objectStore('nodes').getAll();
        nodes.onerror = () => reject(nodes.error);
        nodes.onsuccess = () => resolve(nodes.result);
        transaction.oncomplete = () => db.close();
      };
    });
  });

  let context: BrowserContext | undefined;
  try {
    context = await launch();
    let outliner = await openOutliner(context);
    const urls = [
      'data:text/html,' + encodeURIComponent('<title>Research source A</title>'),
      'data:text/html,' + encodeURIComponent('<title>Research source B</title>'),
    ];
    await outliner.evaluate(async urls => { await chrome.windows.create({ url: urls }); }, urls);

    const originalTabs = () => readOutline(outliner).then(nodes =>
      urls.map(url => nodes.find(node => node.type === 'tab' && node.url === url)));
    await expect.poll(async () => (await originalTabs()).map(tab => tab?.status)).toEqual(['open', 'open']);
    const [first, second] = await originalTabs();
    const branchId = first!.parentId!;
    const tabIds = [first!.id, second!.id];

    const researchWindow = outliner.getByText('Research source A', { exact: true })
      .locator('xpath=ancestor::div[contains(concat(" ",normalize-space(@class)," "), " tree-node ")][2]');
    await researchWindow.locator(':scope > .group-header').getByTitle('Click to rename').click();
    const editor = outliner.locator('form.inline-edit input');
    await editor.fill('Research collection');
    await editor.press('Enter');
    await expect(outliner.getByText('Research collection', { exact: true })).toBeVisible();

    await researchWindow.locator(':scope > .group-header').getByRole('button', { name: 'Close all in window' }).click();
    await expect.poll(async () => (await originalTabs()).map(tab => tab?.status)).toEqual(['saved', 'saved']);
    await context.close();

    context = await launch();
    outliner = await openOutliner(context);
    await expect.poll(async () => (await originalTabs()).map(tab => tab?.status)).toEqual(['saved', 'saved']);
    await outliner.getByText('Research collection').locator('..').locator('.collapser').click();
    await outliner.getByText('Research source A', { exact: true }).click();
    await expect.poll(async () => (await originalTabs()).map(tab => tab?.status)).toEqual(['open', 'saved']);

    const nodes = await readOutline(outliner);
    expect(nodes.find(node => node.id === branchId)).toMatchObject({ title: 'Research collection', childIds: tabIds });
    expect(nodes.find(node => node.id === tabIds[0])).toMatchObject({
      parentId: branchId, status: 'open',
    });
    expect(nodes.find(node => node.id === tabIds[1])).toMatchObject({ parentId: branchId, status: 'saved' });
  } finally {
    await context?.close();
    const resolved = await realpath(profile);
    if (dirname(resolved) !== await realpath(tmpdir())) throw new Error('Test profile escaped the temp directory');
    await rm(resolved, { recursive: true, force: true });
  }
});
