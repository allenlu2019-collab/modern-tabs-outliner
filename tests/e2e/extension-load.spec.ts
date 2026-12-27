import { test, expect, chromium, type BrowserContext, type Page } from '@playwright/test';
import { mkdtemp, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import type { BaseNode } from '../../src/types';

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
    const commands = await worker.evaluate(() => chrome.commands.getAll());
    expect(commands).toContainEqual(expect.objectContaining({ name: 'open-outliner' }));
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

  let context: BrowserContext | undefined;
  try {
    context = await launch();
    let outliner = await openOutliner(context);
    const urls = [
      'data:text/html,' + encodeURIComponent('<title>Research source A</title>'),
      'data:text/html,' + encodeURIComponent('<title>Research source B</title>'),
    ];
    await outliner.evaluate(async urls => {
      const window = await chrome.windows.create({ url: urls[0] });
      await chrome.tabs.create({ windowId: window.id, url: urls[1] });
    }, urls);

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
    await outliner.getByText('Research collection').locator('..').getByRole('button', { name: 'Expand branch' }).click();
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

test('nests an opener child and moves a pinned last tab without closing it', async () => {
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
    const worker = context.serviceWorkers()[0] ?? await context.waitForEvent('serviceworker');
    const outliner = await context.newPage();
    await outliner.goto(worker.url().replace(/background\.js$/, 'index.html'));

    const fixture = await outliner.evaluate(async () => {
      const url = (title: string) => 'data:text/html,' + encodeURIComponent('<title>' + title + '</title>');
      const source = await chrome.windows.create({ url: url('Pinned source') });
      const target = await chrome.windows.create({ url: [url('Pinned target'), url('Opener')] });
      const sourceTab = source.tabs![0].id!;
      const targetPinned = target.tabs![0].id!;
      const opener = target.tabs![1].id!;
      await chrome.tabs.update(sourceTab, { pinned: true });
      await chrome.tabs.update(targetPinned, { pinned: true });
      const child = await chrome.tabs.create({
        url: url('Opened child'), windowId: target.id, openerTabId: opener, index: 2, active: false,
      });
      return { sourceTab, targetPinned, opener, child: child.id!, targetWindow: target.id! };
    });

    await expect(outliner.getByText('Pinned source', { exact: true })).toBeVisible();
    await expect(outliner.getByText('Opened child', { exact: true })).toBeVisible();
    const openerBranch = outliner.getByText('Opener', { exact: true })
      .locator('xpath=ancestor::div[contains(concat(" ",normalize-space(@class)," "), " tree-node ")][1]');
    await expect(openerBranch.getByText('Opened child', { exact: true })).toBeVisible();

    // Dispatch the same application message emitted by the drag handler, using stored IDs.
    const nodes = await readOutline(outliner);
    const source = nodes.find(node => node.browserTabId === fixture.sourceTab)!;
    const target = nodes.find(node => node.type === 'window' && node.browserWindowId === fixture.targetWindow)!;
    await outliner.evaluate(({ nodeId, targetId }) =>
      chrome.runtime.sendMessage({ type: 'MOVE_OUTLINE_NODE', nodeId, targetId }),
    { nodeId: source.id, targetId: target.id });

    await expect.poll(() => outliner.evaluate(async fixture => {
      const tabs = await chrome.tabs.query({ windowId: fixture.targetWindow });
      return tabs.map(tab => [tab.id, tab.pinned]);
    }, fixture)).toEqual([
      [fixture.sourceTab, true], [fixture.targetPinned, true], [fixture.opener, false], [fixture.child, false],
    ]);
    await expect(openerBranch.getByText('Opened child', { exact: true })).toBeVisible();
  } finally {
    await context.close();
  }
});

test('reconciling an outliner popup while it loads leaves no saved window behind', async () => {
  const extensionPath = resolve('dist');
  const context = await chromium.launchPersistentContext('', {
    channel: 'chromium',
    headless: true,
    args: [`--disable-extensions-except=${extensionPath}`, `--load-extension=${extensionPath}`],
  });

  try {
    const worker = context.serviceWorkers()[0] ?? await context.waitForEvent('serviceworker');
    const outliner = await context.newPage();
    await outliner.goto(worker.url().replace(/background\.js$/, 'index.html'));
    const popup = await outliner.evaluate(() => chrome.windows.create({ type: 'popup', url: 'about:blank' }));

    const reconcile = () => outliner.evaluate(() => new Promise<void>((resolve, reject) => {
      const listener = (message: { type: string }) => {
        if (message.type !== 'TREE_UPDATED') return;
        chrome.runtime.onMessage.removeListener(listener);
        resolve();
      };
      chrome.runtime.onMessage.addListener(listener);
      chrome.runtime.sendMessage({ type: 'FORCE_RECONCILE' }).catch(reject);
    }));

    await reconcile();
    expect((await readOutline(outliner)).some(node => node.browserWindowId === popup.id)).toBe(false);

    await outliner.evaluate(async tabId => {
      await chrome.tabs.update(tabId, { url: chrome.runtime.getURL('index.html') });
    }, popup.tabs![0].id!);
    await reconcile();
    expect(await readOutline(outliner)).toContainEqual(expect.objectContaining({
      type: 'window', status: 'open', browserWindowId: popup.id, transient: true,
    }));
    await outliner.evaluate(async windowId => { await chrome.windows.remove(windowId); }, popup.id!);
    await reconcile();

    expect((await readOutline(outliner)).filter(node => node.type === 'window' && node.status === 'saved')).toEqual([]);
  } finally {
    await context.close();
  }
});

test('repeated outliner popup replacements leave one live popup and no saved rows', async () => {
  const extensionPath = resolve('dist');
  const context = await chromium.launchPersistentContext('', {
    channel: 'chromium',
    headless: true,
    args: [`--disable-extensions-except=${extensionPath}`, `--load-extension=${extensionPath}`],
  });

  try {
    const worker = context.serviceWorkers()[0] ?? await context.waitForEvent('serviceworker');
    const controller = await context.newPage();
    await controller.goto(worker.url().replace(/background\.js$/, 'index.html'));
    const openPopup = () => controller.evaluate(async () => {
      await chrome.windows.create({ type: 'popup', url: chrome.runtime.getURL('index.html') });
    });
    const popupCount = () => controller.evaluate(async () => {
      const url = chrome.runtime.getURL('index.html');
      const windows = await chrome.windows.getAll({ populate: true });
      return windows.filter(window => window.type === 'popup' && window.tabs?.some(tab =>
        tab.url === url || tab.pendingUrl === url)).length;
    });

    await openPopup();
    for (let replacement = 0; replacement < 3; replacement++) {
      await openPopup();
      await expect.poll(popupCount).toBe(1);
      await expect.poll(async () => (await readOutline(controller)).filter(node =>
        node.type === 'window' && node.status === 'open' && node.transient).length).toBe(1);
    }
    expect((await readOutline(controller)).filter(node => node.type === 'window' && node.status === 'saved')).toEqual([]);
  } finally {
    await context.close();
  }
});
