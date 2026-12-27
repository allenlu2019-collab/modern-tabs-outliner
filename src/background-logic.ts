import type { BaseNode } from "./types";
import { putNodes, getAllNodes, putNode, commitOutlineChanges } from "./storage";
import { generateId } from "./utils";
import { branchTabs, containingWindow, orderWindowTree } from "./tree-order";

let outlinerWindowId: number | null = null;
let backgroundWork: Promise<unknown> = Promise.resolve();
const removedTabs = new Map<number, ClosedTab>();
const detachedTabs = new Set<number>();

function enqueueBackground(work: () => Promise<void>) {
  backgroundWork = backgroundWork.then(work).catch(error => console.error("[Outliner]", error));
}

type ClosedTab = { windowId: number; isWindowClosing: boolean };

type ReconcileOptions = {
  preserveMissingOpenNodes?: boolean;
  confirmedClosedTabs?: ReadonlyMap<number, ClosedTab>;
  detachedTabIds?: ReadonlySet<number>;
};

type OutlinerWindowMatch = {
  window: chrome.windows.Window;
  outlinerTabs: chrome.tabs.Tab[];
  hasOtherTabs: boolean;
};

function addPausedFlag(url?: string): string {
  const originalUrl = url || "about:blank";
  if (/(?:#|-)outliner-paused$/.test(originalUrl)) return originalUrl;
  if (!originalUrl.startsWith('http')) return originalUrl;
  if (originalUrl.includes('#')) {
    return `${originalUrl}-outliner-paused`;
  }
  return `${originalUrl}#outliner-paused`;
}

function sameTabUrl(left?: string, right?: string) {
  return left?.replace(/(?:#|-)outliner-paused$/, "") === right?.replace(/(?:#|-)outliner-paused$/, "");
}

function isRecoverableUrl(url?: string): url is string {
  return !!url && url !== "about:blank" && !url.startsWith("chrome://newtab");
}

function isOutlinerUrl(url: string | undefined, outlinerUrl: string): boolean {
  return url === outlinerUrl || url === `${outlinerUrl}/` || !!url?.startsWith(`${outlinerUrl}#`) || !!url?.startsWith(`${outlinerUrl}?`);
}

function isOutlinerTab(tab: chrome.tabs.Tab, outlinerUrl: string): boolean {
  return isOutlinerUrl(tab.url, outlinerUrl) || isOutlinerUrl(tab.pendingUrl, outlinerUrl);
}

function isOriginalOutlinerPage(url?: string): boolean {
  return /^chrome-extension:\/\/eggkanocgddhmamlbiijnphhppkpkmkl\/(?:activesessionview|options)\.html(?:[?#]|$)/.test(url ?? "");
}

function isPopupPlaceholder(url?: string): boolean {
  return !url || url === "about:blank" || url.startsWith("chrome://newtab")
    || url.startsWith("chrome-error://chromewebdata");
}

async function findOutlinerWindows(outlinerUrl: string): Promise<OutlinerWindowMatch[]> {
  const windows = await chrome.windows.getAll({ populate: true });
  return windows
    .map((window) => {
      const tabs = window.tabs || [];
      const outlinerTabs = tabs.filter((tab) => isOutlinerTab(tab, outlinerUrl));
      return {
        window,
        outlinerTabs,
        hasOtherTabs: tabs.some((tab) => !isOutlinerTab(tab, outlinerUrl)),
      };
    })
    .filter((match) => match.outlinerTabs.length > 0);
}

export async function openOutlinerWindow() {
  const outlinerUrl = chrome.runtime.getURL('index.html');
  const matches = await findOutlinerWindows(outlinerUrl);
  const primary = matches.find((match) => match.window.id === outlinerWindowId) || matches[0];

  if (primary?.window.id) {
    outlinerWindowId = primary.window.id;
    await chrome.windows.update(primary.window.id, { focused: true });

    const primaryTabId = primary.outlinerTabs[0]?.id;
    if (primaryTabId) {
      await chrome.tabs.update(primaryTabId, { active: true });
    }

    for (const duplicate of matches) {
      const duplicateWindowId = duplicate.window.id;
      if (
        duplicateWindowId &&
        duplicateWindowId !== primary.window.id &&
        duplicate.window.type === 'popup' &&
        !duplicate.hasOtherTabs
      ) {
        await chrome.windows.remove(duplicateWindowId);
      }
    }
    return;
  }

  outlinerWindowId = null;
  const win = await chrome.windows.create({
    url: outlinerUrl,
    type: 'popup',
    width: 420,
    height: 800,
    top: 50,
    left: 50,
    focused: true
  });

  if (win.id) {
    outlinerWindowId = win.id;
  }
}

async function closeAndSave(nodeId: string, includeDescendants = false, stopAtWindows = false) {
  const outline = await getAllNodes();
  const nodes = new Map(outline.map(node => [node.id, node]));
  const root = nodes.get(nodeId);
  if (!root) return;

  const tabs = (root.type === "tab" && !includeDescendants ? [root] : branchTabs(root, nodes, stopAtWindows))
    .filter(node => node.status === "open" && !node.transient && node.browserTabId !== undefined);
  if (!tabs.length) return;

  // Record intent before calling Chrome so it survives a worker restart.
  const marked = tabs.map(node => ({ ...node, saveOnClose: true }));
  if (!await commitOutlineChanges(JSON.stringify(outline), marked, new Set())) {
    throw new Error("The outline changed before the tabs could be saved. Try closing them again.");
  }
  const results = await Promise.allSettled(tabs.map(node => chrome.tabs.remove(node.browserTabId!)));
  const failed = tabs.filter((_, index) => results[index].status === "rejected");
  if (failed.length) {
    await putNodes(failed);
    console.warn("[Outliner] Some tabs could not be closed.");
  }
}

function attachRestoredTab(node: BaseNode, tab: chrome.tabs.Tab, windowId: number) {
  if (tab.id === undefined) throw new Error("Chrome did not return a restored tab ID");
  node.browserTabId = tab.id;
  node.browserWindowId = windowId;
  node.status = "open";
  node.active = tab.active;
  node.updatedAt = Date.now();
  delete node.saveOnClose;
}

async function restoreNode(nodeId: string) {
  const nodes = new Map((await getAllNodes()).map(node => [node.id, node]));
  const node = nodes.get(nodeId);
  if (!node || !["tab", "window", "group"].includes(node.type)) return;

  await restoreNodeTabs(node, nodes);
  if (node.type !== "group") return;

  const pending = [...node.childIds].reverse();
  const visited = new Set([node.id]);
  while (pending.length) {
    const id = pending.pop()!;
    const descendant = nodes.get(id);
    if (!descendant || visited.has(id)) continue;
    visited.add(id);
    if (descendant.type === "window") await restoreNodeTabs(descendant, nodes);
    pending.push(...descendant.childIds.slice().reverse());
  }
}

async function restoreNodeTabs(node: BaseNode, nodes: Map<string, BaseNode>) {
  const tabs = node.type === "tab" ? [node] : branchTabs(node, nodes, true);
  const toRestore = tabs.filter(tab => tab.status !== "open");
  if (!toRestore.length) return;

  const openWindows = await chrome.windows.getAll();
  const windowNode = containingWindow(node, nodes);
  const linkedWindowId = windowNode?.status === "open" ? windowNode.browserWindowId : undefined;
  const liveTabWindowId = tabs.find(tab => tab.status === "open")?.browserWindowId;
  const target = openWindows.find(window => window.id === (linkedWindowId ?? liveTabWindowId));
  const fallback = !windowNode && node.type === "tab"
    ? openWindows.find(window => window.type === "normal") : undefined;
  const windowId = (target ?? fallback)?.id;

  if (windowId !== undefined) {
    const ordered = windowNode ? branchTabs(windowNode, nodes, true) : tabs;
    for (const tab of toRestore) {
      const position = ordered.indexOf(tab);
      const index = windowNode && position >= 0
        ? ordered.slice(0, position).filter(other => other.status === "open"
          && other.browserWindowId === windowId).length
        : undefined;
      const restored = await chrome.tabs.create({
        url: node.type === "tab" ? tab.url : addPausedFlag(tab.url),
        windowId,
        index,
        active: node.type === "tab",
        pinned: tab.pinned,
      });
      attachRestoredTab(tab, restored, windowId);
      await putNode(tab);
    }
    return;
  }

  const urls = toRestore.map(tab => node.type === "tab" ? tab.url || "about:blank" : addPausedFlag(tab.url));
  const created = await chrome.windows.create({
    focused: true,
    url: node.type === "tab" ? urls[0] : urls,
  });
  if (created.id === undefined) throw new Error("Chrome did not return a restored window ID");

  const restoredTabs = created.tabs?.length ? created.tabs
    : await chrome.tabs.query({ windowId: created.id });
  const linked: BaseNode[] = [];
  for (const [index, tab] of toRestore.entries()) {
    const restored = restoredTabs[index];
    if (restored?.id === undefined) continue;
    attachRestoredTab(tab, restored, created.id);
    linked.push(tab);
  }
  if (!linked.length) throw new Error("Chrome did not return the restored tabs");

  if (windowNode) {
    windowNode.browserWindowId = created.id;
    windowNode.status = "open";
    windowNode.updatedAt = Date.now();
    linked.push(windowNode);
  }
  await putNodes(linked);

  // Link every tab before pinning, since pinning can change Chrome's tab order.
  for (const tab of toRestore) {
    if (tab.pinned && tab.status === "open") {
      await chrome.tabs.update(tab.browserTabId!, { pinned: true });
    }
  }
}

async function moveOutlineNode(nodeId: string, targetId: string, draggingDown: boolean) {
  if (nodeId === targetId) return;
  const outline = await getAllNodes();
  const expected = JSON.stringify(outline);
  const nodes = new Map(outline.map(node => [node.id, node]));
  const node = nodes.get(nodeId);
  const target = nodes.get(targetId);
  if (!node || !target || node.transient || target.transient || node.type === "workspace") return;

  const into = target.type === "group" || (target.type === "window" && node.type !== "window");
  const parent = nodes.get((into ? target.id : target.parentId) ?? "root");
  if (!parent || (node.type === "window" && parent.id !== "root")
      || (node.type === "group" && parent.type === "tab")
      || (node.type === "tab" && parent.type === "workspace")) return;

  const visited = new Set<string>();
  for (let ancestor: BaseNode | undefined = parent; ancestor; ancestor = nodes.get(ancestor.parentId ?? "")) {
    if (ancestor.id === node.id || visited.has(ancestor.id)) return;
    visited.add(ancestor.id);
  }

  const oldParent = nodes.get(node.parentId ?? "");
  if (oldParent) oldParent.childIds = oldParent.childIds.filter(id => id !== node.id);
  const targetIndex = parent.childIds.indexOf(target.id);
  const index = into ? 0 : targetIndex < 0 ? parent.childIds.length
    : targetIndex + Number(oldParent === parent && draggingDown);
  parent.childIds.splice(index, 0, node.id);
  node.parentId = parent.id;
  delete node.openerTabNodeId;
  const updates = oldParent && oldParent !== parent ? [node, parent, oldParent] : [node, parent];
  if (!await commitOutlineChanges(expected, updates, new Set())) {
    throw new Error("The outline changed during the move. Try dragging the item again.");
  }
  broadcastUpdate();

  if (node.type === "window") return;
  const window = containingWindow(node, nodes);
  if (window?.status !== "open" || window.browserWindowId === undefined) {
    await closeAndSave(node.id, true, true);
    return;
  }
  await moveBrowserBranch(node, window, nodes, window.browserWindowId);
}

async function moveBrowserBranch(
  node: BaseNode,
  window: BaseNode,
  nodes: Map<string, BaseNode>,
  windowId: number,
) {
  const moving = branchTabs(node, nodes, true).filter(tab => tab.status === "open" && tab.browserTabId !== undefined);
  if (!moving.length) return;

  const movingIds = new Set(moving.map(tab => tab.browserTabId));
  const initial = await chrome.tabs.query({ windowId });
  const present = new Set(initial.map(tab => tab.id));

  // Moving the last tab lets Chrome close its source window after the transfer.
  for (const tab of moving) {
    if (present.has(tab.browserTabId)) continue;
    const id = tab.browserTabId!;
    const { pinned } = await chrome.tabs.get(id);
    const transferred = await chrome.tabs.move(id, { windowId, index: -1 });
    if (transferred.pinned !== pinned) {
      await chrome.tabs.update(id, { pinned });
    }
  }

  const physical = (await chrome.tabs.query({ windowId })).sort((a, b) => a.index - b.index);
  const byId = new Map(physical.map(tab => [tab.id, tab]));
  const desired = branchTabs(window, nodes, true).flatMap(tab => {
    const live = byId.get(tab.browserTabId);
    return tab.status === "open" && live ? [live] : [];
  });

  for (const pinned of [true, false]) {
    const partition = desired.filter(tab => tab.pinned === pinned);
    const branch = partition.filter(tab => movingIds.has(tab.id));
    if (!branch.length) continue;
    let anchor = partition[partition.indexOf(branch[branch.length - 1]) + 1];
    // Work backward so each moved tab can be placed immediately before its successor.
    for (const tab of branch.reverse()) {
      const from = physical.indexOf(tab);
      physical.splice(from, 1);
      const index = anchor ? physical.indexOf(anchor)
        : pinned ? physical.filter(other => other.pinned).length : physical.length;
      if (from !== index) {
        const moved = await chrome.tabs.move(tab.id!, { windowId, index });
        physical.splice(moved.index, 0, tab);
      } else {
        physical.splice(index, 0, tab);
      }
      anchor = tab;
    }
  }
}

export async function handleMessage(msg: any) {
  if (msg.type === "CLOSE_AND_SAVE") {
    try {
      await closeAndSave(msg.nodeId);
    } finally {
      requestReconcile();
    }
    return;
  }
  if (msg.type === "RESTORE_NODE") {
    try {
      await restoreNode(msg.nodeId);
    } finally {
      requestReconcile();
    }
    return;
  }

  if (msg.type === "MOVE_OUTLINE_NODE") {
    try {
      await moveOutlineNode(msg.nodeId, msg.targetId, msg.draggingDown === true);
    } finally {
      requestReconcile();
    }
    return;
  }

  if (msg.type === "FORCE_RECONCILE") {
    requestReconcile({ preserveMissingOpenNodes: msg.preserveMissingOpenNodes === true });
    return;
  }
}

export function initializeBackground() {
  chrome.runtime.onMessage.addListener((msg) => {
    enqueueBackground(() => handleMessage(msg));
  });

  chrome.action.onClicked.addListener(() => enqueueBackground(openOutlinerWindow));
  chrome.commands?.onCommand.addListener(command => {
    if (command === "open-outliner") enqueueBackground(openOutlinerWindow);
  });

  chrome.windows.onRemoved.addListener(async (windowId) => {
    if (windowId === outlinerWindowId) {
      outlinerWindowId = null;
    }
  });

  chrome.runtime.onInstalled.addListener(() => requestReconcile());
  chrome.runtime.onStartup.addListener(() => requestReconcile({ preserveMissingOpenNodes: true }));

  chrome.tabs.onCreated.addListener(() => requestReconcile());
  chrome.tabs.onRemoved.addListener((tabId, info) => {
    detachedTabs.delete(tabId);
    removedTabs.set(tabId, info);
    requestReconcile();
  });
  chrome.tabs.onUpdated.addListener(() => requestReconcile());
  chrome.tabs.onActivated.addListener(() => requestReconcile());
  chrome.tabs.onMoved.addListener(() => requestReconcile());
  chrome.tabs.onAttached.addListener((tabId) => {
    detachedTabs.delete(tabId);
    requestReconcile();
  });
  chrome.tabs.onDetached.addListener((tabId) => {
    detachedTabs.add(tabId);
    requestReconcile();
  });
  chrome.tabs.onReplaced.addListener(() => requestReconcile());
  chrome.windows.onCreated.addListener(() => requestReconcile());
  chrome.windows.onRemoved.addListener(() => requestReconcile());
  chrome.windows.onFocusChanged.addListener(() => requestReconcile());

  requestReconcile();
}

function broadcastUpdate() {
  chrome.runtime.sendMessage({ type: "TREE_UPDATED" }).catch(() => {});
}

export async function reconcileTabs(options: ReconcileOptions = {}) {
  const browserWindows = await chrome.windows.getAll({ populate: true });
  const incompleteWindowIds = new Set(
    browserWindows.filter(window => !window.tabs?.length).map(window => window.id),
  );

  const outlinerUrl = chrome.runtime.getURL('index.html');
  // Chrome may momentarily keep an old outliner popup beside its replacement
  // during an extension reload. Match only dedicated Modern Outliner windows.
  const ownedPopups = browserWindows.filter(window => window.id !== undefined && window.type === "popup"
    && window.tabs?.length && window.tabs.every(tab => isOutlinerTab(tab, outlinerUrl)));
  const primaryPopup = ownedPopups.find(window => window.focused)
    ?? ownedPopups.find(window => window.id === outlinerWindowId)
    ?? ownedPopups[0];
  if (primaryPopup) outlinerWindowId = primaryPopup.id ?? null;
  const duplicatePopupIds = new Set(ownedPopups.filter(window => window !== primaryPopup).map(window => window.id));
  await Promise.allSettled(Array.from(duplicatePopupIds, id => chrome.windows.remove(id!)));

  const utilityTabs = new Map<number, { windowId: number | undefined; url: string }>();
  const utilityWindows = new Set<number | undefined>();
  const windows = browserWindows.flatMap(window => {
    if (duplicatePopupIds.has(window.id)) return [];
    const browserTabs = window.tabs ?? [];
    const regularTabs = browserTabs.filter(tab => {
      const url = [tab.pendingUrl, tab.url].find(url => isOutlinerUrl(url, outlinerUrl) || isOriginalOutlinerPage(url));
      if (!url) return true;
      if (tab.id !== undefined) utilityTabs.set(tab.id, { windowId: window.id, url });
      return false;
    });
    const popup = window.type === 'popup';
    const unresolved = regularTabs.every(tab => isPopupPlaceholder(tab.url) && isPopupPlaceholder(tab.pendingUrl));
    if (popup && unresolved && regularTabs.length < browserTabs.length) {
      utilityWindows.add(window.id);
      return [{ ...window, tabs: browserTabs.filter(tab => tab.id !== undefined && utilityTabs.has(tab.id)) }];
    }
    if (popup && unresolved && regularTabs.length) {
      incompleteWindowIds.add(window.id);
      return [];
    }
    return regularTabs.length ? [{ ...window, tabs: regularTabs }] : [];
  });

  const nodesToSave: BaseNode[] = [];
  const nodesToRemove = new Set<string>();
  const now = Date.now();

  const activeWindowIds = new Set([...incompleteWindowIds, ...windows.map(w => w.id)]);
  const liveTabs = new Map(windows.flatMap(window =>
    (window.tabs ?? []).map(tab => [tab.id, { tab, windowId: window.id }] as const),
  ));

  const existingNodes = await getAllNodes();
  const expectedOutline = JSON.stringify(existingNodes);
  const nodeMap = new Map(existingNodes.map(n => [n.id, n]));

  const listedWindowIds = new Set(windows.map(window => window.id));
  for (const node of existingNodes) {
    if (node.type === "window" && node.transient && !listedWindowIds.has(node.browserWindowId)) {
      nodesToRemove.add(node.id);
      continue;
    }
    if (node.type !== "tab" || node.customTitle || node.color || node.tags?.length || node.childIds?.length) continue;
    const isTrackedOutlinerTab = node.status === "open" && node.browserTabId !== undefined
      && utilityTabs.has(node.browserTabId) && utilityTabs.get(node.browserTabId)?.windowId === node.browserWindowId;
    if (isTrackedOutlinerTab && utilityWindows.has(node.browserWindowId)) continue;
    const parent = nodeMap.get(node.parentId ?? "");
    const isEmptySavedWindow = node.status === "saved" && !node.userSaved && !node.pinned
      && /^chrome:\/\/newtab\/?$/.test(node.url ?? "")
      && parent?.type === "window" && parent.status === "saved" && parent.title === "Window"
      && !parent.customTitle && !parent.color && !parent.tags?.length && !parent.keepEmpty
      && parent.childIds.length === 1 && parent.childIds[0] === node.id;
    if (node.transient || isOutlinerUrl(node.url, outlinerUrl) || isOriginalOutlinerPage(node.url)
        || (isTrackedOutlinerTab && isPopupPlaceholder(node.url)) || isEmptySavedWindow) {
      nodesToRemove.add(node.id);
    }
  }

  const winByBrowserId = new Map<number | undefined, BaseNode>();
  const tabByBrowserId = new Map<number | undefined, BaseNode>();

  for (const node of existingNodes) {
    if (node.status !== 'open' || nodesToRemove.has(node.id)) continue;

    const browserId = node.type === 'window' ? node.browserWindowId : node.type === 'tab' ? node.browserTabId : undefined;
    if (browserId === undefined) continue;

    if (options.preserveMissingOpenNodes && node.type === "tab") {
      const live = liveTabs.get(browserId);
      if (live && (live.windowId !== node.browserWindowId || !sameTabUrl(live.tab.url, node.url))) continue;
    }
    const browserMap = node.type === 'window' ? winByBrowserId : tabByBrowserId;
    const existing = browserMap.get(browserId);
    if (existing) {
      nodesToRemove.add(node.id);
    } else {
      browserMap.set(browserId, node);
    }
  }

  const recoveryNodes = options.preserveMissingOpenNodes ? existingNodes : [];
  const recoveryTabs = recoveryNodes.filter(node => node.type === "tab" && node.status === "open"
    && !nodesToRemove.has(node.id) && !node.saveOnClose && !incompleteWindowIds.has(node.browserWindowId));

  if (options.preserveMissingOpenNodes) {
    // Browser IDs can be reused across sessions. Keep a window binding only if a tab confirms it.
    for (const window of windows) {
      const linked = winByBrowserId.get(window.id);
      if (linked && !window.tabs?.some(tab => {
        const node = tabByBrowserId.get(tab.id);
        return node && containingWindow(node, nodeMap)?.id === linked.id;
      })) winByBrowserId.delete(window.id);
    }
  }

  const linkedWindows = new Set(Array.from(winByBrowserId.entries())
    .filter(([id]) => activeWindowIds.has(id)).map(([, node]) => node.id));
  const linkedTabs = new Set(Array.from(tabByBrowserId.entries())
    .filter(([id]) => liveTabs.has(id)).map(([, node]) => node.id));

  for (const window of windows) {
    let windowNode = winByBrowserId.get(window.id);
    if (!windowNode || !linkedWindows.has(windowNode.id)) {
      const urls = (window.tabs ?? []).map(tab => tab.url).filter(isRecoverableUrl);
      const candidates = recoveryNodes.filter(node => node.type === "window" && node.status === "open"
        && !nodesToRemove.has(node.id) && !linkedWindows.has(node.id)
        && !incompleteWindowIds.has(node.browserWindowId)
        && urls.length > 0 && urls.every(url => recoveryTabs.some(tab =>
          !linkedTabs.has(tab.id) && containingWindow(tab, nodeMap)?.id === node.id
          && sameTabUrl(tab.url, url))));
      if (candidates.length === 1) {
        windowNode = candidates[0];
        winByBrowserId.set(window.id, windowNode);
        windowNode.browserWindowId = window.id;
        linkedWindows.add(windowNode.id);
      }
    }

    if (!windowNode) continue;
    for (const tab of window.tabs ?? []) {
      if (linkedTabs.has(tabByBrowserId.get(tab.id)?.id ?? "") || !isRecoverableUrl(tab.url)) continue;
      const candidates = recoveryTabs.filter(node => !linkedTabs.has(node.id)
        && containingWindow(node, nodeMap)?.id === windowNode.id && sameTabUrl(node.url, tab.url));
      if (candidates.length === 1) {
        const node = candidates[0];
        node.browserTabId = tab.id;
        tabByBrowserId.set(tab.id, node);
        linkedTabs.add(node.id);
      }
    }
  }

  // Absence alone does not mean the user closed a tab.
  for (const node of existingNodes) {
    if (node.status !== "open" || node.type !== "tab" || nodesToRemove.has(node.id)
        || linkedTabs.has(node.id) || incompleteWindowIds.has(node.browserWindowId)
        || (node.browserTabId !== undefined && options.detachedTabIds?.has(node.browserTabId))) {
      continue;
    }

    const closure = node.browserTabId === undefined
      ? undefined : options.confirmedClosedTabs?.get(node.browserTabId);
    const confirmedClosed = closure && closure.windowId === node.browserWindowId;
    // Chrome also reports tab removals during a window close, including shutdown.
    const keep = !confirmedClosed || closure.isWindowClosing || options.preserveMissingOpenNodes || node.saveOnClose
      || node.customTitle || node.color || node.tags?.length || node.childIds?.length;
    if (keep) {
      node.status = "saved";
      node.active = false;
      delete node.browserTabId;
      delete node.browserWindowId;
      if (node.saveOnClose) node.userSaved = true;
      delete node.saveOnClose;
      nodesToSave.push(node);
    } else {
      nodesToRemove.add(node.id);
    }
  }

  for (const node of existingNodes) {
    if (node.status !== "open" || node.type !== "window" || nodesToRemove.has(node.id)
        || linkedWindows.has(node.id) || incompleteWindowIds.has(node.browserWindowId)) {
      continue;
    }
    if (node.transient) {
      nodesToRemove.add(node.id);
      continue;
    }
    node.status = "saved";
    delete node.browserWindowId;
    nodesToSave.push(node);
  }

  // Track which window IDs the reconciler knows about, to update root.childIds.
  const reconciledWindowIds: string[] = [];
  const newTabIds = new Set<string>();

  for (const w of windows) {
    let winNode = winByBrowserId.get(w.id);
    if (!winNode) {
      winNode = {
        id: `win-${generateId()}`,
        type: "window",
        parentId: "root",
        childIds: [],
        createdAt: now,
        updatedAt: now,
        sortOrder: 0,
        status: "open",
        browserWindowId: w.id,
        title: "Window"
      };
    } else {
      winNode.status = "open";
      winNode.updatedAt = now;
      if (!winNode.childIds) winNode.childIds = [];
    }
    winNode.transient = utilityWindows.has(w.id) || undefined;
    if (winNode.transient && !winNode.customTitle) winNode.title = "Window (popup)";
    reconciledWindowIds.push(winNode.id);
    winByBrowserId.set(w.id, winNode);
    nodeMap.set(winNode.id, winNode);
    
    for (const t of (w.tabs || [])) {
      let tabNode = tabByBrowserId.get(t.id);
      
      if (!tabNode) {
        tabNode = {
          id: `tab-${t.id}-${generateId()}`,
          type: "tab",
          parentId: winNode.id,
          childIds: [],
          title: t.title || "New Tab",
          url: t.url,
          favIconUrl: t.favIconUrl,
          createdAt: now,
          updatedAt: now,
          sortOrder: t.index,
          status: "open",
          browserTabId: t.id,
          browserWindowId: w.id,
          active: t.active,
          pinned: t.pinned
        };
        newTabIds.add(tabNode.id);
        tabByBrowserId.set(t.id, tabNode);
      } else {
        tabNode.status = "open";
        
        const isLoadingPlaceholder = t.status === 'loading' && (!t.title || t.title === 'New Tab' || t.title === t.url);
        if (!isLoadingPlaceholder) {
            if (!tabNode.customTitle) tabNode.title = t.title || tabNode.title;
            tabNode.favIconUrl = t.favIconUrl || tabNode.favIconUrl;
        }
        const isValidUrl = t.url && t.url !== 'about:blank' && !t.url.startsWith('chrome://newtab');
        if (isValidUrl) {
          tabNode.url = t.url;
        }
        tabNode.updatedAt = now;
        tabNode.active = t.active;
        tabNode.pinned = t.pinned ?? tabNode.pinned;
        tabNode.browserWindowId = w.id;

      }
      const utility = t.id === undefined ? undefined : utilityTabs.get(t.id);
      tabNode.transient = utility ? true : undefined;
      if (utility) tabNode.url = utility.url;
      nodesToSave.push(tabNode);
    }

    nodesToSave.push(winNode);

  }

  // Resolve physical moves after all live tabs have their current window IDs.
  for (const { tab, windowId } of liveTabs.values()) {
    const node = tabByBrowserId.get(tab.id);
    const window = winByBrowserId.get(windowId);
    if (!node || !window || newTabIds.has(node.id)) continue;
    const parent = nodeMap.get(node.parentId ?? "");
    const parentWindow = parent && containingWindow(parent, nodeMap);
    const keepParent = parent?.type === "tab" && parent.status === "open"
      ? parent.browserWindowId === windowId
      : parentWindow?.id === window.id || (parent !== undefined && parent.type !== "workspace" && !parentWindow);
    if (!keepParent) {
      node.parentId = window.id;
      delete node.openerTabNodeId;
    }
  }

  const reconciledWindowIdSet = new Set(reconciledWindowIds);
  for (const node of existingNodes) {
    if (node.type !== 'window' || node.keepEmpty || reconciledWindowIdSet.has(node.id)
        || (node.status === 'open' && incompleteWindowIds.has(node.browserWindowId))) continue;

    const hasValidChildren = (node.childIds || []).some((childId) => {
      const child = nodeMap.get(childId);
      return child?.parentId === node.id && !nodesToRemove.has(childId);
    });
    if (!hasValidChildren) {
      nodesToRemove.add(node.id);
    }
  }

  const rootNode = nodeMap.get("root");
  if (rootNode) {
    const newChildIds = rootNode.childIds.filter(id => !nodesToRemove.has(id));
    for (const wid of reconciledWindowIds) {
      if (!newChildIds.includes(wid)) newChildIds.push(wid);
    }
    if (newChildIds.join(',') !== rootNode.childIds.join(',')) {
      rootNode.childIds = newChildIds;
      nodesToSave.push(rootNode);
    }
  } else {
    nodesToSave.push({
      id: "root",
      type: "workspace",
      parentId: null,
      childIds: reconciledWindowIds,
      createdAt: now,
      updatedAt: now,
      sortOrder: 0
    });
  }

  const uniqueNodesToSave = new Map(nodesToSave.map(n => [n.id, n]));

  // --- DATABASE INTEGRITY CLEANUP ---
  const finalNodeIds = new Set<string>();
  nodeMap.forEach((_node, id) => {
    if (!nodesToRemove.has(id)) finalNodeIds.add(id);
  });
  uniqueNodesToSave.forEach((node) => {
    if (!nodesToRemove.has(node.id)) finalNodeIds.add(node.id);
  });

  const allWorkingNodes = new Map<string, BaseNode>();
  nodeMap.forEach((node, id) => {
    if (!nodesToRemove.has(id)) allWorkingNodes.set(id, { ...node });
  });
  uniqueNodesToSave.forEach((node) => {
    if (!nodesToRemove.has(node.id)) allWorkingNodes.set(node.id, node);
  });

  // Ensure root exists in working nodes
  if (!allWorkingNodes.has("root")) {
    allWorkingNodes.set("root", {
      id: "root",
      type: "workspace",
      parentId: null,
      childIds: [],
      createdAt: now,
      updatedAt: now,
      sortOrder: 0
    });
    finalNodeIds.add("root");
    uniqueNodesToSave.set("root", allWorkingNodes.get("root")!);
  }

  // Pass 1: Child-to-Parent Alignment (Validate parentId and ensure parent lists the child)
  allWorkingNodes.forEach((node) => {
    if (node.id === "root") return;

    // Check if parent exists
    const hasParent = node.parentId && finalNodeIds.has(node.parentId);
    if (!hasParent) {
      node.parentId = "root";
      node.updatedAt = now;
      uniqueNodesToSave.set(node.id, node);
    }

    // Ensure parent's childIds contains this node
    const parentNode = allWorkingNodes.get(node.parentId!);
    if (parentNode) {
      if (!parentNode.childIds.includes(node.id)) {
        parentNode.childIds.push(node.id);
        parentNode.updatedAt = now;
        uniqueNodesToSave.set(parentNode.id, parentNode);
      }
    }
  });

  // Pass 2: Parent-to-Child Clean up (Filter child lists based on existence and correct parentId)
  allWorkingNodes.forEach((node) => {
    if (node.childIds && node.childIds.length > 0) {
      const originalCount = node.childIds.length;
      
      const cleanChildIds = node.childIds.filter((cid) => {
        const child = allWorkingNodes.get(cid);
        // Only keep if the child exists and points back to this parent node
        return child && child.parentId === node.id;
      });

      if (cleanChildIds.length !== originalCount) {
        node.childIds = cleanChildIds;
        node.updatedAt = now;
        uniqueNodesToSave.set(node.id, node);
      }
    }
  });

  for (const window of windows) {
    const linked = winByBrowserId.get(window.id);
    const node = linked && allWorkingNodes.get(linked.id);
    if (!node) continue;
    for (const changed of orderWindowTree(node, window.tabs ?? [], allWorkingNodes, tabByBrowserId, newTabIds)) {
      uniqueNodesToSave.set(changed.id, changed);
    }
  }

  // Older reconciliations could leave an unmarked saved copy beside the
  // reattached live tab. Exact URL, title, and sibling matches protect separate branches.
  for (const windowId of reconciledWindowIds) {
    const window = allWorkingNodes.get(windowId);
    if (!window || window.keepEmpty || window.transient) continue;
    const liveTabsByUrlAndTitle = new Set(window.childIds.map(id => allWorkingNodes.get(id))
      .filter(node => node?.type === 'tab' && node.status === 'open')
      .map(node => JSON.stringify([node?.url, node?.title])));
    const duplicates = window.childIds.filter(id => {
      const tab = allWorkingNodes.get(id);
      return tab?.type === 'tab' && tab.status === 'saved' && !!tab.url
        && liveTabsByUrlAndTitle.has(JSON.stringify([tab.url, tab.title]))
        && !tab.userSaved && !tab.customTitle && !tab.tags?.length && !tab.color && !tab.pinned
        && !tab.childIds.length;
    });
    if (!duplicates.length) continue;
    for (const id of duplicates) nodesToRemove.add(id);
    window.childIds = window.childIds.filter(id => !nodesToRemove.has(id));
    uniqueNodesToSave.set(window.id, window);
  }

  const changed = Array.from(uniqueNodesToSave.values()).filter(node => !nodesToRemove.has(node.id));
  if (changed.length || nodesToRemove.size) {
    const applied = await commitOutlineChanges(expectedOutline, changed, nodesToRemove);
    if (!applied) {
      requestReconcile(options);
      return false;
    }
  }

  broadcastUpdate();
  return true;
}

let reconcileTimer: ReturnType<typeof setTimeout> | null = null;
let scheduledReconcileOptions: ReconcileOptions = {};
function requestReconcile(options: ReconcileOptions = {}) {
  scheduledReconcileOptions.preserveMissingOpenNodes ||= options.preserveMissingOpenNodes;
  if (reconcileTimer) clearTimeout(reconcileTimer);
  reconcileTimer = setTimeout(() => {
    const nextOptions = scheduledReconcileOptions;
    scheduledReconcileOptions = {};
    enqueueBackground(async () => {
      const confirmedClosedTabs = new Map(removedTabs);
      const applied = await reconcileTabs({ ...nextOptions, confirmedClosedTabs, detachedTabIds: new Set(detachedTabs) });
      if (applied) {
        for (const [tabId, windowId] of confirmedClosedTabs) {
          if (removedTabs.get(tabId) === windowId) removedTabs.delete(tabId);
        }
      }
    });
  }, 250);
}
