import { beforeEach, describe, expect, it, vi } from 'vitest';
import { reconcileTabs } from '../src/background-logic';
import type { BaseNode } from '../src/types';
import * as storage from '../src/storage';

vi.mock('../src/storage', () => ({
  getAllNodes: vi.fn(),
  commitOutlineChanges: vi.fn(),
}));

const root = (childIds: string[]): BaseNode => ({
  id: 'root',
  type: 'workspace',
  parentId: null,
  childIds,
  createdAt: 0,
  updatedAt: 0,
  sortOrder: 0,
});

const windowNode = (id: string, browserWindowId: number, childIds: string[]): BaseNode => ({
  ...root(childIds), id, parentId: 'root', type: 'window', status: 'open', browserWindowId,
});

const openTab = (id: string, browserTabId: number, parentId: string, childIds: string[] = []): BaseNode => ({
  ...root(childIds), id, parentId, type: 'tab', status: 'open', browserTabId, browserWindowId: 100,
});

const browserTab = (id: number, index: number, extra: Partial<chrome.tabs.Tab> = {}) =>
  ({ id, index, url: 'https://example.com/' + id, ...extra }) as chrome.tabs.Tab;

const removedIds = () => vi.mocked(storage.commitOutlineChanges).mock.calls.flatMap(([, , ids]) => [...ids]);

describe('Browser state reconciliation', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(storage.commitOutlineChanges).mockResolvedValue(true);
    vi.mocked(storage.getAllNodes).mockResolvedValue([root([])]);
  });

  it('lists the outliner popup as transient after a service worker restart', async () => {
    vi.mocked(chrome.windows.getAll).mockResolvedValue([
      {
        id: 42,
        type: 'popup',
        tabs: [{ id: 7, url: 'chrome-extension://modern-outliner/index.html', index: 0 }],
      },
      {
        id: 100,
        type: 'normal',
        tabs: [{ id: 10, url: 'https://example.com', title: 'Example', index: 0 }],
      },
    ] as chrome.windows.Window[]);

    await reconcileTabs();

    const savedNodes = vi.mocked(storage.commitOutlineChanges).mock.calls.flatMap(([, nodes]) => nodes);
    expect(savedNodes).toContainEqual(expect.objectContaining({ type: 'window', browserWindowId: 100 }));
    expect(savedNodes).toContainEqual(expect.objectContaining({ type: 'tab', browserTabId: 10 }));
    expect(savedNodes).toContainEqual(expect.objectContaining({ type: 'window', browserWindowId: 42, transient: true }));
    expect(savedNodes).toContainEqual(expect.objectContaining({ type: 'tab', browserTabId: 7, transient: true }));
  });

  it('removes a normally closed last tab and its empty window in the same pass', async () => {
    vi.mocked(chrome.windows.getAll).mockResolvedValue([]);
    vi.mocked(storage.getAllNodes).mockResolvedValue([
      root(['win-100']),
      {
        id: 'win-100',
        type: 'window',
        parentId: 'root',
        childIds: ['tab-10'],
        browserWindowId: 100,
        status: 'open',
        createdAt: 0,
        updatedAt: 0,
        sortOrder: 0,
      },
      {
        id: 'tab-10',
        type: 'tab',
        parentId: 'win-100',
        childIds: [],
        browserTabId: 10,
        browserWindowId: 100,
        status: 'open',
        createdAt: 0,
        updatedAt: 0,
        sortOrder: 0,
      },
    ]);

    await reconcileTabs({ confirmedClosedTabs: new Map([[10, { windowId: 100, isWindowClosing: false }]]) });

    expect(removedIds()).toContain('tab-10');
    expect(removedIds()).toContain('win-100');
    expect(storage.commitOutlineChanges).toHaveBeenCalledWith(
      expect.any(String), expect.arrayContaining([expect.objectContaining({ id: 'root', childIds: [] })]), expect.any(Set),
    );
  });

  it('removes an empty saved window restored from a snapshot', async () => {
    vi.mocked(chrome.windows.getAll).mockResolvedValue([]);
    vi.mocked(storage.getAllNodes).mockResolvedValue([
      root(['win-empty']),
      {
        id: 'win-empty',
        type: 'window',
        parentId: 'root',
        childIds: [],
        status: 'saved',
        createdAt: 0,
        updatedAt: 0,
        sortOrder: 0,
      },
    ]);

    await reconcileTabs();

    expect(removedIds()).toContain('win-empty');
    expect(storage.commitOutlineChanges).toHaveBeenCalledWith(
      expect.any(String), expect.arrayContaining([expect.objectContaining({ id: 'root', childIds: [] })]), expect.any(Set),
    );
  });

  it('does not create a Window Node for a transient zero-tab Browser Window', async () => {
    vi.mocked(chrome.windows.getAll).mockResolvedValue([
      { id: 100, type: 'normal', tabs: [] },
    ] as chrome.windows.Window[]);
    vi.mocked(storage.getAllNodes).mockResolvedValue([root([])]);

    await reconcileTabs();

    const savedNodes = vi.mocked(storage.commitOutlineChanges).mock.calls.flatMap(([, nodes]) => nodes);
    expect(savedNodes).not.toContainEqual(expect.objectContaining({ type: 'window' }));
    expect(savedNodes).not.toContainEqual(
      expect.objectContaining({ id: 'root', childIds: expect.arrayContaining(['win-100']) }),
    );
  });

  it('preserves unmatched open tabs as saved during snapshot restoration', async () => {
    vi.mocked(chrome.windows.getAll).mockResolvedValue([
      {
        id: 100,
        type: 'normal',
        tabs: [{ id: 10, windowId: 100, url: 'https://active.example', title: 'Active', index: 0 }],
      },
    ] as chrome.windows.Window[]);
    vi.mocked(storage.getAllNodes).mockResolvedValue([
      root(['win-old']),
      {
        id: 'win-old',
        type: 'window',
        parentId: 'root',
        childIds: ['tab-active', 'tab-saved-after-restore'],
        browserWindowId: 900,
        status: 'open',
        createdAt: 0,
        updatedAt: 0,
        sortOrder: 0,
      },
      {
        id: 'tab-active',
        type: 'tab',
        parentId: 'win-old',
        childIds: [],
        url: 'https://active.example',
        browserTabId: 90,
        browserWindowId: 900,
        status: 'open',
        createdAt: 0,
        updatedAt: 0,
        sortOrder: 0,
      },
      {
        id: 'tab-saved-after-restore',
        type: 'tab',
        parentId: 'win-old',
        childIds: [],
        url: 'https://saved.example',
        browserTabId: 91,
        browserWindowId: 900,
        status: 'open',
        active: true,
        createdAt: 0,
        updatedAt: 0,
        sortOrder: 1,
      },
    ]);

    await reconcileTabs({ preserveMissingOpenNodes: true });

    expect(removedIds()).toEqual([]);
    const savedNodes = vi.mocked(storage.commitOutlineChanges).mock.calls.flatMap(([, nodes]) => nodes);
    const preservedTab = savedNodes.find((node) => node.id === 'tab-saved-after-restore');
    expect(preservedTab).toMatchObject({ status: 'saved', active: false });
    expect(preservedTab).not.toHaveProperty('browserTabId');
    expect(preservedTab).not.toHaveProperty('browserWindowId');
  });

  it.each([undefined, []])('leaves live links intact for incomplete tab lists (%j)', async tabs => {
    vi.mocked(chrome.windows.getAll).mockResolvedValue([{ id: 100, tabs }] as chrome.windows.Window[]);
    const windowNode = { ...root(['tab']), id: 'win-100', type: 'window', parentId: 'root', status: 'open', browserWindowId: 100 } as BaseNode;
    const tab = { ...root([]), id: 'tab', type: 'tab', parentId: windowNode.id, status: 'open', browserTabId: 10, browserWindowId: 100 } as BaseNode;
    vi.mocked(storage.getAllNodes).mockResolvedValue([root([windowNode.id]), windowNode, tab]);

    await reconcileTabs();
    expect(storage.commitOutlineChanges).not.toHaveBeenCalled();
  });

  it('creates a distinct live window even when its browser ID matches a legacy saved node', async () => {
    const savedWindow = { ...root(['saved-tab']), id: 'win-100', type: 'window', parentId: 'root', status: 'saved', title: 'Research' } as BaseNode;
    const savedTab = { ...root([]), id: 'saved-tab', type: 'tab', parentId: savedWindow.id, status: 'saved' } as BaseNode;
    vi.mocked(storage.getAllNodes).mockResolvedValue([root([savedWindow.id]), savedWindow, savedTab]);
    vi.mocked(chrome.windows.getAll).mockResolvedValue([
      { id: 100, tabs: [{ id: 10, index: 0, url: 'https://example.com' }] },
    ] as chrome.windows.Window[]);

    await reconcileTabs();
    const changes = vi.mocked(storage.commitOutlineChanges).mock.calls[0][1];
    const liveWindow = changes.find(node => node.browserWindowId === 100 && node.type === 'window')!;
    expect(liveWindow.id).not.toBe(savedWindow.id);
    expect(changes).toContainEqual(expect.objectContaining({ id: 'root', childIds: [savedWindow.id, liveWindow.id] }));
    expect(changes).not.toContainEqual(expect.objectContaining({ id: savedWindow.id }));
  });

  it('preserves a close-and-save tab and removes a normally closed unannotated sibling', async () => {
    const windowNode = { ...root(['kept', 'discarded']), id: 'win', type: 'window', parentId: 'root', status: 'open', browserWindowId: 100 } as BaseNode;
    const tab = { ...root([]), id: 'kept', type: 'tab', parentId: windowNode.id, status: 'open', browserTabId: 10, browserWindowId: 100, saveOnClose: true, title: 'Research', customTitle: true } as BaseNode;
    const discarded = { ...tab, id: 'discarded', browserTabId: 11, saveOnClose: undefined, customTitle: undefined };
    vi.mocked(storage.getAllNodes).mockResolvedValue([root([windowNode.id]), windowNode, tab, discarded]);
    vi.mocked(chrome.windows.getAll).mockResolvedValue([]);

    await reconcileTabs({ confirmedClosedTabs: new Map([[10, { windowId: 100, isWindowClosing: false }], [11, { windowId: 100, isWindowClosing: false }]]) });

    const changes = vi.mocked(storage.commitOutlineChanges).mock.calls[0][1];
    const kept = changes.find(node => node.id === 'kept');
    expect(kept).toMatchObject({ status: 'saved', title: 'Research', parentId: 'win' });
    expect(kept).not.toHaveProperty('browserTabId');
    expect(kept).not.toHaveProperty('saveOnClose');
    expect(changes).toContainEqual(expect.objectContaining({ id: 'win', status: 'saved', childIds: ['kept'] }));
    expect(removedIds()).toEqual(['discarded']);
  });

  it('preserves the branch when Chrome reports a whole-window close', async () => {
    const windowNode = { ...root(['tab']), id: 'win', type: 'window', parentId: 'root',
      status: 'open', browserWindowId: 100 } as BaseNode;
    const tab = { ...root([]), id: 'tab', type: 'tab', parentId: windowNode.id,
      status: 'open', browserTabId: 10, browserWindowId: 100 } as BaseNode;
    vi.mocked(storage.getAllNodes).mockResolvedValue([root([windowNode.id]), windowNode, tab]);
    vi.mocked(chrome.windows.getAll).mockResolvedValue([]);

    await reconcileTabs({ confirmedClosedTabs: new Map([[10, { windowId: 100, isWindowClosing: true }]]) });

    const changes = vi.mocked(storage.commitOutlineChanges).mock.calls[0][1];
    expect(changes).toContainEqual(expect.objectContaining({ id: 'win', status: 'saved', childIds: ['tab'] }));
    expect(changes).toContainEqual(expect.objectContaining({ id: 'tab', status: 'saved', parentId: 'win' }));
    expect(removedIds()).toEqual([]);
  });

  it('keeps the old branch when Chrome reuses both window and tab IDs after startup', async () => {
    const windowNode = { ...root(['old-tab']), id: 'old-window', type: 'window', parentId: 'root',
      status: 'open', browserWindowId: 100, title: 'Old research' } as BaseNode;
    const tab = { ...root([]), id: 'old-tab', type: 'tab', parentId: windowNode.id, status: 'open',
      browserTabId: 10, browserWindowId: 100, url: 'https://old.example' } as BaseNode;
    vi.mocked(storage.getAllNodes).mockResolvedValue([root([windowNode.id]), windowNode, tab]);
    vi.mocked(chrome.windows.getAll).mockResolvedValue([
      { id: 100, tabs: [{ id: 10, index: 0, url: 'https://unrelated.example' }] },
    ] as chrome.windows.Window[]);

    await reconcileTabs({ preserveMissingOpenNodes: true });

    const changes = vi.mocked(storage.commitOutlineChanges).mock.calls[0][1];
    expect(changes).toContainEqual(expect.objectContaining({ id: 'old-window', status: 'saved', title: 'Old research' }));
    expect(changes).toContainEqual(expect.objectContaining({ id: 'old-tab', status: 'saved', url: 'https://old.example' }));
    expect(changes).toContainEqual(expect.objectContaining({ status: 'open', browserTabId: 10, url: 'https://unrelated.example' }));
    expect(removedIds()).toEqual([]);
  });

  it('removes duplicate nodes linked to the same browser window and tab', async () => {
    vi.mocked(chrome.windows.getAll).mockResolvedValue([
      {
        id: 100,
        type: 'normal',
        tabs: [{ id: 10, windowId: 100, url: 'https://example.com', title: 'Example', index: 0 }],
      },
    ] as chrome.windows.Window[]);
    vi.mocked(storage.getAllNodes).mockResolvedValue([
      root(['win-a', 'win-b']),
      {
        id: 'win-a',
        type: 'window',
        parentId: 'root',
        childIds: ['tab-a'],
        browserWindowId: 100,
        status: 'open',
        createdAt: 0,
        updatedAt: 0,
        sortOrder: 0,
      },
      {
        id: 'win-b',
        type: 'window',
        parentId: 'root',
        childIds: ['tab-b'],
        browserWindowId: 100,
        status: 'open',
        createdAt: 0,
        updatedAt: 0,
        sortOrder: 0,
      },
      {
        id: 'tab-a',
        type: 'tab',
        parentId: 'win-a',
        childIds: [],
        browserTabId: 10,
        browserWindowId: 100,
        status: 'open',
        createdAt: 0,
        updatedAt: 0,
        sortOrder: 0,
      },
      {
        id: 'tab-b',
        type: 'tab',
        parentId: 'win-b',
        childIds: [],
        browserTabId: 10,
        browserWindowId: 100,
        status: 'open',
        createdAt: 0,
        updatedAt: 0,
        sortOrder: 0,
      },
    ]);

    await reconcileTabs();

    expect(removedIds()).toContain('win-b');
    expect(removedIds()).toContain('tab-b');
    expect(storage.commitOutlineChanges).toHaveBeenCalledWith(
      expect.any(String), expect.arrayContaining([expect.objectContaining({ id: 'root', childIds: ['win-a'] })]), expect.any(Set),
    );
  });

  it('nests new tabs at the matching Chrome position under their opener', async () => {
    vi.mocked(storage.getAllNodes).mockResolvedValue([
      root(['window']),
      windowNode('window', 100, ['opener', 'tail']),
      openTab('opener', 10, 'window', ['existing-child']),
      openTab('existing-child', 20, 'opener'),
      openTab('tail', 30, 'window'),
    ]);
    vi.mocked(chrome.windows.getAll).mockResolvedValue([{
      id: 100,
      tabs: [
        browserTab(10, 0), browserTab(11, 1, { openerTabId: 10 }),
        browserTab(21, 2, { openerTabId: 10 }), browserTab(20, 3), browserTab(30, 4),
      ],
    } as chrome.windows.Window]);

    await reconcileTabs();

    const updates = vi.mocked(storage.commitOutlineChanges).mock.calls[0][1];
    const first = updates.find(node => node.browserTabId === 11)!;
    const later = updates.find(node => node.browserTabId === 21)!;
    expect(first).toMatchObject({ parentId: 'opener', openerTabNodeId: 'opener' });
    expect(later).toMatchObject({ parentId: 'opener' });
    expect(updates.find(node => node.id === 'opener')?.childIds).toEqual([first.id, later.id, 'existing-child']);
    expect(updates.find(node => node.id === 'window')?.childIds).toEqual(['opener', 'tail']);
  });

  it('skips opener nesting when another branch or the pinned boundary would be crossed', async () => {
    vi.mocked(storage.getAllNodes).mockResolvedValue([
      root(['window']),
      windowNode('window', 100, ['pinned', 'opener', 'other']),
      { ...openTab('pinned', 10, 'window'), pinned: true },
      openTab('opener', 20, 'window'),
      openTab('other', 30, 'window'),
    ]);
    vi.mocked(chrome.windows.getAll).mockResolvedValue([{
      id: 100,
      tabs: [
        browserTab(10, 0, { pinned: true }), browserTab(11, 1, { openerTabId: 10, pinned: false }),
        browserTab(20, 2), browserTab(30, 3), browserTab(31, 4, { openerTabId: 20 }),
      ],
    } as chrome.windows.Window]);

    await reconcileTabs();

    const updates = vi.mocked(storage.commitOutlineChanges).mock.calls[0][1];
    expect(updates.find(node => node.browserTabId === 11)?.parentId).toBe('window');
    expect(updates.find(node => node.browserTabId === 31)?.parentId).toBe('window');
  });

  it('reorders live tabs inside their manual group while keeping its saved slots', async () => {
    vi.mocked(storage.getAllNodes).mockResolvedValue([
      root(['window']),
      windowNode('window', 100, ['group', 'ungrouped']),
      { ...root(['a', 'saved', 'b']), id: 'group', type: 'group', parentId: 'window' },
      openTab('a', 10, 'group'),
      { ...openTab('saved', 99, 'group'), status: 'saved' },
      openTab('b', 20, 'group'),
      openTab('ungrouped', 30, 'window'),
    ]);
    vi.mocked(chrome.windows.getAll).mockResolvedValue([{
      id: 100, tabs: [browserTab(20, 0), browserTab(30, 1), browserTab(10, 2)],
    } as chrome.windows.Window]);

    await reconcileTabs();

    const updates = vi.mocked(storage.commitOutlineChanges).mock.calls[0][1];
    expect(updates.find(node => node.id === 'group')?.childIds).toEqual(['b', 'saved', 'a']);
    expect(updates.find(node => node.id === 'a')?.parentId).toBe('group');
    expect(updates.find(node => node.id === 'b')?.parentId).toBe('group');
    expect(updates.find(node => node.id === 'window')?.childIds).toEqual(['group', 'ungrouped']);
  });

  it('moves a tab to its new Chrome window without pulling its still-live children across', async () => {
    vi.mocked(storage.getAllNodes).mockResolvedValue([
      root(['source', 'target']),
      windowNode('source', 100, ['group']),
      windowNode('target', 200, ['target-tab']),
      { ...root(['opener']), id: 'group', type: 'group', parentId: 'source' },
      openTab('opener', 10, 'group', ['child']),
      openTab('child', 20, 'opener'),
      { ...openTab('target-tab', 30, 'target'), browserWindowId: 200 },
    ]);
    vi.mocked(chrome.windows.getAll).mockResolvedValue([
      { id: 100, tabs: [browserTab(20, 0)] },
      { id: 200, tabs: [browserTab(10, 0, { pinned: true }), browserTab(30, 1)] },
    ] as chrome.windows.Window[]);

    await reconcileTabs();

    const updates = vi.mocked(storage.commitOutlineChanges).mock.calls[0][1];
    expect(updates.find(node => node.id === 'opener')).toMatchObject({
      parentId: 'target', browserWindowId: 200, pinned: true, childIds: [],
    });
    expect(updates.find(node => node.id === 'child')).toMatchObject({ parentId: 'source', browserWindowId: 100 });
    expect(updates.find(node => node.id === 'group')?.childIds).toEqual([]);
  });

  it('releases an automatic opener link when a Chrome reorder crosses another branch', async () => {
    vi.mocked(storage.getAllNodes).mockResolvedValue([
      root(['window']),
      windowNode('window', 100, ['group']),
      { ...root(['opener', 'other']), id: 'group', type: 'group', parentId: 'window' },
      openTab('opener', 10, 'group', ['child']),
      { ...openTab('child', 20, 'opener'), openerTabNodeId: 'opener' },
      openTab('other', 30, 'group'),
    ]);
    vi.mocked(chrome.windows.getAll).mockResolvedValue([{
      id: 100, tabs: [browserTab(10, 0), browserTab(30, 1), browserTab(20, 2)],
    } as chrome.windows.Window]);

    await reconcileTabs();

    const updates = vi.mocked(storage.commitOutlineChanges).mock.calls[0][1];
    expect(updates.find(node => node.id === 'group')?.childIds).toEqual(['opener', 'other', 'child']);
    const child = updates.find(node => node.id === 'child');
    expect(child?.parentId).toBe('group');
    expect(child).not.toHaveProperty('openerTabNodeId');
  });

  it('keeps a detached tab linked until Chrome attaches it to a window', async () => {
    const window = windowNode('window', 100, ['detached', 'remaining']);
    const detached = openTab('detached', 10, 'window');
    vi.mocked(storage.getAllNodes).mockResolvedValue([
      root(['window']), window, detached, openTab('remaining', 20, 'window'),
    ]);
    vi.mocked(chrome.windows.getAll).mockResolvedValue([{
      id: 100, tabs: [browserTab(20, 0)],
    } as chrome.windows.Window]);

    await reconcileTabs({ detachedTabIds: new Set([10]) });

    const updates = vi.mocked(storage.commitOutlineChanges).mock.calls[0][1];
    expect(updates.find(node => node.id === 'window')?.childIds).toContain('detached');
    expect(updates.find(node => node.id === 'detached')).toBeUndefined();
    expect(removedIds()).toEqual([]);
  });

  it('keeps a restored tab under an imported note outside any saved window', async () => {
    const window = windowNode('window', 100, []);
    const note = { ...root(['tab']), id: 'note', type: 'note', parentId: 'root' } as BaseNode;
    const tab = openTab('tab', 10, note.id);
    vi.mocked(storage.getAllNodes).mockResolvedValue([root([window.id, note.id]), window, note, tab]);
    vi.mocked(chrome.windows.getAll).mockResolvedValue([{
      id: 100, tabs: [browserTab(10, 0)],
    } as chrome.windows.Window]);

    await reconcileTabs();

    const updates = vi.mocked(storage.commitOutlineChanges).mock.calls[0][1];
    expect(updates.find(node => node.id === tab.id)?.parentId).toBe(note.id);
    expect(updates.find(node => node.id === window.id)?.childIds).toEqual([]);
  });

  it.each(['about:blank', 'chrome-error://chromewebdata/'])(
    'does not create an outline window for a popup waiting on its destination (%s)', async url => {
      vi.mocked(chrome.windows.getAll).mockResolvedValue([
        { id: 42, type: 'popup', tabs: [browserTab(7, 0, { url })] },
        { id: 100, type: 'normal', tabs: [browserTab(10, 0, { url: 'about:blank' })] },
      ] as chrome.windows.Window[]);

      await reconcileTabs();

      const nodes = vi.mocked(storage.commitOutlineChanges).mock.calls[0][1];
      expect(nodes.some(node => node.browserWindowId === 42)).toBe(false);
      expect(nodes).toContainEqual(expect.objectContaining({ browserTabId: 10, url: 'about:blank' }));
    },
  );

  it('marks a tracked placeholder transient when Chrome reports the pending outliner URL', async () => {
    const known = windowNode('popup', 42, ['placeholder']);
    const placeholder = { ...openTab('placeholder', 7, 'popup'), browserWindowId: 42, url: 'about:blank' };
    vi.mocked(storage.getAllNodes).mockResolvedValue([root([known.id]), known, placeholder]);
    vi.mocked(chrome.windows.getAll).mockResolvedValue([{
      id: 42, type: 'popup', tabs: [browserTab(7, 0, {
        url: 'about:blank', pendingUrl: 'chrome-extension://modern-outliner/index.html',
      })],
    } as chrome.windows.Window]);

    await reconcileTabs();

    const updates = vi.mocked(storage.commitOutlineChanges).mock.calls[0][1];
    expect(updates).toContainEqual(expect.objectContaining({ id: 'placeholder', transient: true }));
    expect(updates).toContainEqual(expect.objectContaining({ id: 'popup', transient: true }));
  });

  it('cleans up a saved outliner-only window without removing a legitimate saved blank tab', async () => {
    const ghost = { ...windowNode('ghost', 42, ['outliner']), status: 'saved', browserWindowId: undefined } as BaseNode;
    const real = { ...windowNode('real', 100, ['blank']), status: 'saved', browserWindowId: undefined } as BaseNode;
    const helper = { ...openTab('outliner', 7, 'ghost'), status: 'saved', url: 'chrome-extension://modern-outliner/index.html' } as BaseNode;
    const blank = { ...openTab('blank', 8, 'real'), status: 'saved', url: 'about:blank' } as BaseNode;
    vi.mocked(storage.getAllNodes).mockResolvedValue([root([ghost.id, real.id]), ghost, real, helper, blank]);
    vi.mocked(chrome.windows.getAll).mockResolvedValue([]);

    await reconcileTabs();

    expect(removedIds()).toEqual(['outliner', 'ghost']);
    expect(storage.commitOutlineChanges).toHaveBeenCalledWith(expect.any(String),
      expect.arrayContaining([expect.objectContaining({ id: 'root', childIds: ['real'] })]), expect.any(Set));
  });

  it('cleans legacy utility and default New Tab windows while retaining saved browsing content', async () => {
    const archives = [
      ['utility', 'chrome-extension://eggkanocgddhmamlbiijnphhppkpkmkl/options.html', false],
      ['empty', 'chrome://newtab/', false],
      ['intentional', 'chrome://newtab/', true],
      ['website', 'https://example.com/', false],
    ] as const;
    vi.mocked(storage.getAllNodes).mockResolvedValue([
      root(archives.map(([id]) => id)),
      ...archives.flatMap(([id, url, userSaved], index): BaseNode[] => [
        { ...windowNode(id, 100, [id + '-tab']), title: 'Window', status: 'saved', browserWindowId: undefined },
        { ...openTab(id + '-tab', index, id), url, status: 'saved', userSaved },
      ]),
    ]);
    vi.mocked(chrome.windows.getAll).mockResolvedValue([]);

    await reconcileTabs();

    expect(removedIds()).toEqual(['utility-tab', 'empty-tab', 'utility', 'empty']);
    expect(storage.commitOutlineChanges).toHaveBeenCalledWith(expect.any(String),
      expect.arrayContaining([expect.objectContaining({ id: 'root', childIds: ['intentional', 'website'] })]), expect.any(Set));
  });

  it('shows the original outliner utility popup only while it is live', async () => {
    vi.mocked(chrome.windows.getAll).mockResolvedValue([{
      id: 42, type: 'popup', tabs: [browserTab(10, 0, {
        url: 'chrome-extension://eggkanocgddhmamlbiijnphhppkpkmkl/activesessionview.html',
      })],
    } as chrome.windows.Window]);

    await reconcileTabs();

    const updates = vi.mocked(storage.commitOutlineChanges).mock.calls[0][1];
    expect(updates).toContainEqual(expect.objectContaining({ browserWindowId: 42, transient: true, status: 'open' }));
  });

  it('removes unmarked saved copies beside live tabs while protecting explicit saves and other URLs', async () => {
    const main = windowNode('main', 100, ['live', 'duplicate', 'kept', 'different']);
    const live = { ...openTab('live', 10, main.id), url: 'https://example.com/' } as BaseNode;
    const duplicate = { ...live, id: 'duplicate', status: 'saved', browserTabId: undefined } as BaseNode;
    vi.mocked(storage.getAllNodes).mockResolvedValue([
      root([main.id]), main, live, duplicate, { ...duplicate, id: 'kept', userSaved: true },
      { ...duplicate, id: 'different', url: 'https://example.com/other' },
    ]);
    vi.mocked(chrome.windows.getAll).mockResolvedValue([{
      id: 100, tabs: [browserTab(10, 0, { url: live.url })],
    } as chrome.windows.Window]);

    await reconcileTabs();

    expect(removedIds()).toEqual(['duplicate']);
    const updates = vi.mocked(storage.commitOutlineChanges).mock.calls[0][1];
    expect(updates).toContainEqual(expect.objectContaining({ id: 'main', childIds: ['live', 'kept', 'different'] }));
  });

  it('shows thirteen browsing tabs and both outliner popups from the reported session shape', async () => {
    const urls = Array.from({ length: 13 }, (_, index) => 'https://example.com/tab/' + index);
    const live = urls.map((url, i) => ({ ...openTab('live-' + i, i + 10, 'main'), url }));
    const copies = live.slice(0, 4).map((node, i): BaseNode => ({
      ...node, id: 'legacy-' + i, status: 'saved', browserTabId: undefined, browserWindowId: undefined,
    }));
    vi.mocked(storage.getAllNodes).mockResolvedValue([
      root(['main']), windowNode('main', 100, [...live, ...copies].map(node => node.id)), ...live, ...copies,
    ]);
    vi.mocked(chrome.windows.getAll).mockResolvedValue([
      { id: 100, type: 'normal', tabs: urls.map((url, index) => browserTab(index + 10, index, { url })) },
      { id: 200, type: 'popup', tabs: [browserTab(30, 0, { url: 'chrome-extension://modern-outliner/index.html' })] },
      { id: 300, type: 'popup', tabs: [browserTab(31, 0, {
        url: 'chrome-extension://eggkanocgddhmamlbiijnphhppkpkmkl/activesessionview.html',
      })] },
    ] as chrome.windows.Window[]);

    await reconcileTabs();

    const updates = vi.mocked(storage.commitOutlineChanges).mock.calls[0][1];
    expect(updates.find(node => node.id === 'root')?.childIds).toHaveLength(3);
    expect(updates.find(node => node.id === 'main')?.childIds).toEqual(live.map(node => node.id));
    expect(updates.filter(node => node.type === 'window' && node.transient)).toHaveLength(2);
    expect(removedIds()).toEqual(copies.map(node => node.id));
  });

  it('keeps one Modern Outliner popup during reload and drops stale blank popup rows', async () => {
    const stale = { ...windowNode('stale', 400, []), transient: true };
    const url = 'chrome-extension://modern-outliner/index.html';
    vi.mocked(storage.getAllNodes).mockResolvedValue([root([stale.id]), stale]);
    vi.mocked(chrome.windows.getAll).mockResolvedValue([
      { id: 100, type: 'popup', focused: false, tabs: [browserTab(10, 0, { url })] },
      { id: 200, type: 'popup', focused: true, tabs: [browserTab(11, 0, { url })] },
      { id: 300, type: 'popup', tabs: [browserTab(12, 0, { url }), browserTab(13, 1)] },
      { id: 400, type: 'popup', tabs: [] },
      { id: 500, type: 'popup', tabs: [browserTab(14, 0, {
        url: 'chrome-extension://eggkanocgddhmamlbiijnphhppkpkmkl/activesessionview.html',
      })] },
    ] as chrome.windows.Window[]);

    await reconcileTabs();

    expect(chrome.windows.remove).toHaveBeenCalledExactlyOnceWith(100);
    expect(removedIds()).toContain(stale.id);
    const updates = vi.mocked(storage.commitOutlineChanges).mock.calls[0][1];
    expect(updates.filter(node => node.type === 'window').map(node => node.browserWindowId)).toEqual([200, 300, 500]);
  });
});
