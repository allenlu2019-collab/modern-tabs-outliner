import type { BaseNode } from "./types";
import { putNodes, getAllNodes, putNode, commitOutlineChanges } from "./storage";
import { positionalWeave, generateId } from "./utils";

let outlinerWindowId: number | null = null;
let backgroundWork: Promise<unknown> = Promise.resolve();
const removedTabs = new Map<number, ClosedTab>();

function enqueueBackground(work: () => Promise<void>) {
  backgroundWork = backgroundWork.then(work).catch(error => console.error("[Outliner]", error));
}

type ClosedTab = { windowId: number; isWindowClosing: boolean };

type ReconcileOptions = {
  preserveMissingOpenNodes?: boolean;
  confirmedClosedTabs?: ReadonlyMap<number, ClosedTab>;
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

async function findOutlinerWindows(outlinerUrl: string): Promise<OutlinerWindowMatch[]> {
  const windows = await chrome.windows.getAll({ populate: true });
  return windows
    .map((window) => {
      const tabs = window.tabs || [];
      const outlinerTabs = tabs.filter((tab) => isOutlinerUrl(tab.url, outlinerUrl));
      return {
        window,
        outlinerTabs,
        hasOtherTabs: tabs.some((tab) => !isOutlinerUrl(tab.url, outlinerUrl)),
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

function branchTabs(root: BaseNode, nodes: Map<string, BaseNode>): BaseNode[] {
  const tabs: BaseNode[] = [];
  const pending = [root.id];
  const visited = new Set<string>();
  while (pending.length) {
    const id = pending.pop()!;
    const node = nodes.get(id);
    if (!node || visited.has(id)) continue;
    visited.add(id);
    if (node.type === "tab") tabs.push(node);
    pending.push(...(node.childIds ?? []).slice().reverse());
  }
  return tabs;
}

async function closeAndSave(nodeId: string) {
  const outline = await getAllNodes();
  const nodes = new Map(outline.map(node => [node.id, node]));
  const root = nodes.get(nodeId);
  if (!root) return;

  const tabs = (root.type === "tab" ? [root] : branchTabs(root, nodes))
    .filter(node => node.status === "open" && node.browserTabId !== undefined);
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

function containingWindow(node: BaseNode, nodes: Map<string, BaseNode>) {
  let parent = node;
  const visited = new Set<string>();
  while (parent.type !== "window") {
    if (visited.has(parent.id)) return undefined;
    visited.add(parent.id);
    const next = parent.parentId ? nodes.get(parent.parentId) : undefined;
    if (!next) return undefined;
    parent = next;
  }
  return parent;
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

  const tabs = node.type === "tab" ? [node] : branchTabs(node, nodes);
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
    const ordered = windowNode ? branchTabs(windowNode, nodes) : tabs;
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

  if (msg.type === "TAB_MOVED_UI") {
    try {
      await chrome.tabs.move(msg.tabId, { windowId: msg.windowId, index: msg.index });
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

  chrome.action.onClicked.addListener(openOutlinerWindow);

  chrome.windows.onRemoved.addListener(async (windowId) => {
    if (windowId === outlinerWindowId) {
      outlinerWindowId = null;
    }
  });

  chrome.runtime.onInstalled.addListener(() => requestReconcile());
  chrome.runtime.onStartup.addListener(() => requestReconcile({ preserveMissingOpenNodes: true }));

  chrome.tabs.onCreated.addListener(() => requestReconcile());
  chrome.tabs.onRemoved.addListener((tabId, info) => {
    removedTabs.set(tabId, info);
    requestReconcile();
  });
  chrome.tabs.onUpdated.addListener(() => requestReconcile());
  chrome.tabs.onActivated.addListener(() => requestReconcile());
  chrome.tabs.onMoved.addListener(() => requestReconcile());
  chrome.tabs.onAttached.addListener(() => requestReconcile());
  chrome.tabs.onDetached.addListener(() => requestReconcile());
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
  const windows = browserWindows.flatMap((window) => {
    const browserTabs = window.tabs || [];
    const tabs = browserTabs.filter((tab) => !isOutlinerUrl(tab.url, outlinerUrl));

    if (tabs.length === 0) {
      if (window.type === 'popup' && browserTabs.length > 0) {
        outlinerWindowId = window.id ?? null;
      }
      return [];
    }

    if (tabs.length === browserTabs.length) return [window];

    return [{ ...window, tabs }];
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

  const winByBrowserId = new Map<number | undefined, BaseNode>();
  const tabByBrowserId = new Map<number | undefined, BaseNode>();

  for (const node of existingNodes) {
    if (node.status !== 'open') continue;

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
        || linkedTabs.has(node.id) || incompleteWindowIds.has(node.browserWindowId)) {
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
      delete node.saveOnClose;
      nodesToSave.push(node);
    } else {
      nodesToRemove.add(node.id);
    }
  }

  for (const node of existingNodes) {
    if (node.status !== "open" || node.type !== "window" || linkedWindows.has(node.id) || incompleteWindowIds.has(node.browserWindowId)) {
      continue;
    }
    node.status = "saved";
    delete node.browserWindowId;
    nodesToSave.push(node);
  }

  // Track which window IDs the reconciler knows about, to update root.childIds.
  const reconciledWindowIds: string[] = [];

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
    reconciledWindowIds.push(winNode.id);
    
    const tabsInThisWindow: string[] = [];
    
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
        tabNode.browserWindowId = w.id;

        // VIRTUAL PARENTING: Preserve a group parent if the tab was placed in one.
        const parentNode = nodeMap.get(tabNode.parentId ?? '');
        if (parentNode?.type !== 'group' && containingWindow(tabNode, nodeMap)?.id !== winNode.id) {
          tabNode.parentId = winNode.id;
        }
      }
      
      // Only direct window children participate in the window's childIds order.
      if (tabNode.parentId === winNode.id) {
        tabsInThisWindow.push(tabNode.id);
      }
      nodesToSave.push(tabNode);
    }
    
    // Positional Weave: merge live tab order into the saved outliner order.
    // Groups inside the window are preserved because they are not in tabsInThisWindow,
    // so positionalWeave treats them as "saved" IDs and keeps them in place.
    winNode.childIds = positionalWeave(winNode.childIds || [], tabsInThisWindow, nodesToRemove);
    nodesToSave.push(winNode);

  }

  const reconciledWindowIdSet = new Set(reconciledWindowIds);
  for (const node of existingNodes) {
    if (node.type !== 'window' || reconciledWindowIdSet.has(node.id)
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
      const applied = await reconcileTabs({ ...nextOptions, confirmedClosedTabs });
      if (applied) {
        for (const [tabId, windowId] of confirmedClosedTabs) {
          if (removedTabs.get(tabId) === windowId) removedTabs.delete(tabId);
        }
      }
    });
  }, 250);
}
