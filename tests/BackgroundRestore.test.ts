import { describe, it, expect, vi, beforeEach } from 'vitest';
import { handleMessage } from '../src/background-logic';
import * as storage from '../src/storage';
import type { BaseNode } from '../src/types';

// Mock storage
vi.mock('../src/storage', () => ({
  getAllNodes: vi.fn(),
  putNode: vi.fn(),
  putNodes: vi.fn(),
  removeNode: vi.fn(),
  removeSubtree: vi.fn(),
  commitOutlineChanges: vi.fn().mockResolvedValue(true),
}));

describe('Background Restoration Logic', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(storage.commitOutlineChanges).mockResolvedValue(true);
  });

  it('restores all child tabs when a window restore message is received', async () => {
    const mockNodes = [
      { id: 'win-1', type: 'window', childIds: ['tab-1', 'tab-2'], status: 'saved' },
      { id: 'tab-1', type: 'tab', parentId: 'win-1', url: 'https://site1.com', status: 'saved' },
      { id: 'tab-2', type: 'tab', parentId: 'win-1', url: 'https://site2.com', status: 'saved' }
    ];

    (storage.getAllNodes as any).mockResolvedValue(mockNodes);

    // Mock chrome.windows.create to simulate batch creation
    const mockCreatedWin = {
      id: 123,
      tabs: [
        { id: 10, url: 'https://site1.com', active: true },
        { id: 11, url: 'https://site2.com', active: false }
      ]
    };
    (global.chrome.windows.create as any).mockResolvedValue(mockCreatedWin);

    await handleMessage({ type: 'RESTORE_NODE', nodeId: 'win-1' });

    // Verify chrome.windows.create was called with the array of URLs
    expect(chrome.windows.create).toHaveBeenCalledWith(expect.objectContaining({
      url: ['https://site1.com#outliner-paused', 'https://site2.com#outliner-paused'],
      focused: true
    }));

    // Verify storage updates
    expect(storage.putNodes).toHaveBeenCalledWith(expect.arrayContaining([
      expect.objectContaining({ id: 'win-1', status: 'open', browserWindowId: 123 }),
      expect.objectContaining({ id: 'tab-1', status: 'open', browserTabId: 10 }),
      expect.objectContaining({ id: 'tab-2', status: 'open', browserTabId: 11 })
    ]));
  });

  it('automatically adds #outliner-paused hash to all restored http/https URLs during window restoration', async () => {
    const mockNodes = [
      { id: 'win-1', type: 'window', childIds: ['tab-1', 'tab-2'], status: 'saved' },
      { id: 'tab-1', type: 'tab', parentId: 'win-1', url: 'https://www.youtube.com/watch?v=123', status: 'saved' },
      { id: 'tab-2', type: 'tab', parentId: 'win-1', url: 'https://normal-site.com', status: 'saved' }
    ];

    (storage.getAllNodes as any).mockResolvedValue(mockNodes);
    (global.chrome.tabs.update as any).mockClear();
    (global.chrome.windows.create as any).mockClear();

    const mockCreatedWin = {
      id: 123,
      tabs: [
        { id: 10, url: 'https://www.youtube.com/watch?v=123#outliner-paused', active: true },
        { id: 11, url: 'https://normal-site.com#outliner-paused', active: false }
      ]
    };
    (global.chrome.windows.create as any).mockResolvedValue(mockCreatedWin);

    await handleMessage({ type: 'RESTORE_NODE', nodeId: 'win-1' });

    // Verify chrome.windows.create was called with the #outliner-paused hash for all http/https tabs
    expect(chrome.windows.create).toHaveBeenCalledWith(expect.objectContaining({
      url: ['https://www.youtube.com/watch?v=123#outliner-paused', 'https://normal-site.com#outliner-paused'],
      focused: true
    }));

    // Verify chrome.tabs.update was NOT called to mute
    expect(chrome.tabs.update).not.toHaveBeenCalled();

    // Verify storage updates contains open status and links
    expect(storage.putNodes).toHaveBeenCalledWith(expect.arrayContaining([
      expect.objectContaining({ id: 'win-1', status: 'open', browserWindowId: 123 }),
      expect.objectContaining({ id: 'tab-1', status: 'open', browserTabId: 10 }),
      expect.objectContaining({ id: 'tab-2', status: 'open', browserTabId: 11 })
    ]));
  });

  it('restores a tab into a closed parent window without creating a default extra tab', async () => {
    const mockNodes = [
      { id: 'win-1', type: 'window', childIds: ['tab-1'], status: 'saved' },
      { id: 'tab-1', type: 'tab', parentId: 'win-1', childIds: [], url: 'https://site1.com', status: 'saved' }
    ];
    (storage.getAllNodes as any).mockResolvedValue(mockNodes);
    (global.chrome.windows.getAll as any).mockResolvedValue([]);
    (global.chrome.windows.create as any).mockResolvedValue({
      id: 500,
      tabs: [{ id: 50, windowId: 500, url: 'https://site1.com' }]
    });

    await handleMessage({ type: 'RESTORE_NODE', nodeId: 'tab-1', url: 'https://site1.com' });

    expect(chrome.windows.create).toHaveBeenCalledWith({
      focused: true,
      url: 'https://site1.com'
    });
    expect(chrome.tabs.create).not.toHaveBeenCalled();
    expect(storage.putNodes).toHaveBeenCalledWith(expect.arrayContaining([
      expect.objectContaining({ id: 'tab-1', browserTabId: 50, browserWindowId: 500 }),
      expect.objectContaining({ id: 'win-1', browserWindowId: 500 }),
    ]));
  });

  it('does not open a Chrome window when an empty saved window is restored', async () => {
    (storage.getAllNodes as any).mockResolvedValue([
      { id: 'win-empty', type: 'window', childIds: [], status: 'saved' }
    ]);

    await handleMessage({ type: 'RESTORE_NODE', nodeId: 'win-empty' });

    expect(chrome.windows.create).not.toHaveBeenCalled();
    expect(chrome.tabs.create).not.toHaveBeenCalled();
  });

  it('writes close-and-save intent before asking Chrome to close a branch', async () => {
    const nodes = [
      { id: 'window', type: 'window', childIds: ['open', 'saved'], status: 'open' },
      { id: 'open', type: 'tab', parentId: 'window', status: 'open', browserTabId: 10 },
      { id: 'saved', type: 'tab', parentId: 'window', status: 'saved' },
    ] as BaseNode[];
    vi.mocked(storage.getAllNodes).mockResolvedValue(nodes);

    await handleMessage({ type: 'CLOSE_AND_SAVE', nodeId: 'window' });

    expect(storage.commitOutlineChanges).toHaveBeenCalledWith(JSON.stringify(nodes), [
      expect.objectContaining({ id: 'open', saveOnClose: true }),
    ], new Set());
    expect(chrome.tabs.remove).toHaveBeenCalledExactlyOnceWith(10);
    expect(storage.commitOutlineChanges).toHaveBeenCalledBefore(vi.mocked(chrome.tabs.remove));
  });

  it('restores only missing tabs in a branch that already has a live window', async () => {
    vi.mocked(storage.getAllNodes).mockResolvedValue([
      { id: 'window', type: 'window', childIds: ['open', 'saved'], status: 'open', browserWindowId: 100 },
      { id: 'open', type: 'tab', parentId: 'window', status: 'open', browserTabId: 10, browserWindowId: 100 },
      { id: 'saved', type: 'tab', parentId: 'window', status: 'saved', url: 'https://saved.example' },
    ] as BaseNode[]);
    vi.mocked(chrome.windows.getAll).mockResolvedValue([{ id: 100 } as chrome.windows.Window]);
    vi.mocked(chrome.tabs.create).mockResolvedValue({ id: 11 } as chrome.tabs.Tab);

    await handleMessage({ type: 'RESTORE_NODE', nodeId: 'window' });

    expect(chrome.windows.create).not.toHaveBeenCalled();
    expect(chrome.tabs.create).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      windowId: 100, index: 1, url: 'https://saved.example#outliner-paused',
    }));
    expect(storage.putNode).toHaveBeenCalledWith(expect.objectContaining({
      id: 'saved', parentId: 'window', browserTabId: 11, status: 'open',
    }));
  });

  it('moves a nested branch into a saved window and records close intent for all live descendants', async () => {
    let nodes = [
      { id: 'source', type: 'window', childIds: ['parent'], status: 'open', browserWindowId: 100 },
      { id: 'parent', type: 'tab', parentId: 'source', childIds: ['child'], status: 'open', browserTabId: 10 },
      { id: 'child', type: 'tab', parentId: 'parent', childIds: [], status: 'open', browserTabId: 11 },
      { id: 'target', type: 'window', childIds: [], status: 'saved' },
    ] as BaseNode[];
    vi.mocked(storage.getAllNodes).mockImplementation(async () => structuredClone(nodes));
    vi.mocked(storage.commitOutlineChanges).mockImplementation(async (_, updates) => {
      nodes = nodes.map(node => updates.find(updated => updated.id === node.id) ?? node);
      return true;
    });

    await handleMessage({ type: 'MOVE_OUTLINE_NODE', nodeId: 'parent', targetId: 'target' });

    expect(nodes.find(node => node.id === 'target')?.childIds).toEqual(['parent']);
    expect(nodes.find(node => node.id === 'parent')).toMatchObject({
      parentId: 'target', childIds: ['child'], saveOnClose: true,
    });
    expect(nodes.find(node => node.id === 'child')).toMatchObject({ parentId: 'parent', saveOnClose: true });
    expect(chrome.tabs.remove).toHaveBeenCalledWith(10);
    expect(chrome.tabs.remove).toHaveBeenCalledWith(11);
    expect(chrome.windows.remove).not.toHaveBeenCalled();
  });

  it('keeps tabs under a nested saved window closed when restoring the outer window', async () => {
    vi.mocked(storage.getAllNodes).mockResolvedValue([
      { id: 'outer', type: 'window', childIds: ['outer-tab', 'note'], status: 'saved' },
      { id: 'outer-tab', type: 'tab', childIds: [], parentId: 'outer', url: 'https://outer.example', status: 'saved' },
      { id: 'note', type: 'note', childIds: ['inner'], parentId: 'outer' },
      { id: 'inner', type: 'window', childIds: ['inner-tab'], parentId: 'note', status: 'saved' },
      { id: 'inner-tab', type: 'tab', childIds: [], parentId: 'inner', url: 'https://inner.example', status: 'saved' },
    ] as BaseNode[]);
    vi.mocked(chrome.windows.create).mockResolvedValue({ id: 200, tabs: [{ id: 20 }] } as chrome.windows.Window);

    await handleMessage({ type: 'RESTORE_NODE', nodeId: 'outer' });

    expect(chrome.windows.create).toHaveBeenCalledExactlyOnceWith({
      focused: true, url: ['https://outer.example#outliner-paused'],
    });
    expect(vi.mocked(storage.putNodes).mock.calls[0][0].map(node => node.id)).toEqual(['outer-tab', 'outer']);
  });
});
