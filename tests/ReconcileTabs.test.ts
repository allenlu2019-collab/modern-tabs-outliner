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

const removedIds = () => vi.mocked(storage.commitOutlineChanges).mock.calls.flatMap(([, , ids]) => [...ids]);

describe('Browser state reconciliation', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(storage.commitOutlineChanges).mockResolvedValue(true);
    vi.mocked(storage.getAllNodes).mockResolvedValue([root([])]);
  });

  it('excludes the outliner popup after a service worker restart', async () => {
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
    expect(savedNodes).not.toContainEqual(expect.objectContaining({ browserWindowId: 42 }));
    expect(savedNodes).not.toContainEqual(expect.objectContaining({ browserTabId: 7 }));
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
});
