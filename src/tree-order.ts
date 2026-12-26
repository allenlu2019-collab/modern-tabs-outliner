import type { BaseNode } from "./types";
import { positionalWeave } from "./utils";

export function branchTabs(root: BaseNode, nodes: Map<string, BaseNode>, stopAtWindows = false): BaseNode[] {
  const tabs: BaseNode[] = [];
  const pending = [root.id];
  const visited = new Set<string>();
  while (pending.length) {
    const id = pending.pop()!;
    const node = nodes.get(id);
    if (!node || visited.has(id) || (stopAtWindows && node.type === "window" && id !== root.id)) continue;
    visited.add(id);
    if (node.type === "tab") tabs.push(node);
    pending.push(...(node.childIds ?? []).slice().reverse());
  }
  return tabs;
}

export function containingWindow(node: BaseNode, nodes: Map<string, BaseNode>) {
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

export function orderWindowTree(
  window: BaseNode,
  browserTabs: chrome.tabs.Tab[],
  nodes: Map<string, BaseNode>,
  liveByBrowserId: Map<number | undefined, BaseNode>,
  newTabIds: Set<string>,
): BaseNode[] {
  const ranks = new Map<string, number>();
  for (const tab of browserTabs) {
    const node = liveByBrowserId.get(tab.id);
    if (node) ranks.set(node.id, tab.index);
  }

  const changed = new Set<BaseNode>();
  const visited = new Set<string>();
  // Keep saved child slots and manual parents. Order live sibling branches by their
  // leftmost Chrome tab, even when Chrome interleaves tabs from different branches.
  const orderChildren = (node: BaseNode): number => {
    if (visited.has(node.id)) return Infinity;
    visited.add(node.id);
    const liveChildren: { id: string; rank: number }[] = [];
    let first = ranks.get(node.id) ?? Infinity;
    for (const id of node.childIds) {
      const child = nodes.get(id);
      if (!child) continue;
      const rank = orderChildren(child);
      if (Number.isFinite(rank)) liveChildren.push({ id, rank });
      first = Math.min(first, rank);
    }
    const ordered = liveChildren.sort((a, b) => a.rank - b.rank).map(child => child.id);
    const next = positionalWeave(node.childIds, ordered, new Set());
    if (next.some((id, index) => id !== node.childIds[index])) {
      node.childIds = next;
      changed.add(node);
    }
    return first;
  };
  const visible = branchTabs(window, nodes);
  for (const node of visible) {
    if (!node.openerTabNodeId || node.openerTabNodeId !== node.parentId) continue;
    const opener = nodes.get(node.openerTabNodeId);
    const container = opener?.parentId ? nodes.get(opener.parentId) : undefined;
    const rank = ranks.get(node.id);
    const openerRank = opener && ranks.get(opener.id);
    if (!opener || !container || rank === undefined || openerRank === undefined) continue;

    // If a Chrome reorder crosses out of an automatic branch, lift the tab
    // beside its opener while keeping any manual group around both tabs.
    const branch = new Set(branchTabs(opener, nodes).map(tab => tab.id));
    const crossesBranch = visible.some(tab => {
      const other = ranks.get(tab.id);
      return other !== undefined && openerRank < other && other < rank
        && !branch.has(tab.id) && !newTabIds.has(tab.id);
    });
    if (rank > openerRank && !crossesBranch && Boolean(node.pinned) === Boolean(opener.pinned)) continue;
    opener.childIds = opener.childIds.filter(id => id !== node.id);
    container.childIds.push(node.id);
    node.parentId = container.id;
    delete node.openerTabNodeId;
    changed.add(opener);
    changed.add(container);
    changed.add(node);
  }
  orderChildren(window);

  const candidates = [...browserTabs].sort((a, b) => a.index - b.index).flatMap(tab => {
    const url = tab.pendingUrl || tab.url;
    if (tab.openerTabId === undefined || !url || url === "about:blank" || url.startsWith("chrome://newtab")) return [];
    const node = liveByBrowserId.get(tab.id);
    const opener = liveByBrowserId.get(tab.openerTabId);
    if (!node || !opener || !newTabIds.has(node.id) || node.parentId !== window.id
        || (ranks.get(opener.id) ?? Infinity) >= tab.index
        || Boolean(opener.pinned) !== Boolean(tab.pinned)
        || containingWindow(opener, nodes)?.id !== window.id) return [];
    return [{ tab, node, opener }];
  });
  const pendingIds = new Set(candidates.map(({ node }) => node.id));
  const originalChildren = window.childIds;
  window.childIds = originalChildren.filter(id => !pendingIds.has(id));

  for (const { tab, node, opener } of candidates) {
    const siblings = opener.childIds;
    const next = siblings.findIndex(id => {
      const child = nodes.get(id);
      return child && branchTabs(child, nodes).some(descendant => (ranks.get(descendant.id) ?? -1) > tab.index);
    });

    opener.childIds = [...siblings];
    opener.childIds.splice(next === -1 ? siblings.length : next, 0, node.id);

    const projection = branchTabs(window, nodes).flatMap(child => {
      const rank = ranks.get(child.id);
      return rank === undefined ? [] : [rank];
    });
    if (projection.some((rank, index) => index > 0 && rank < projection[index - 1])) {
      opener.childIds = siblings;
      window.childIds.push(node.id);
      visited.clear();
      orderChildren(window);
      continue;
    }

    node.parentId = opener.id;
    node.openerTabNodeId = opener.id;
    changed.add(window);
    changed.add(opener);
    changed.add(node);
  }
  if (window.childIds.some((id, index) => id !== originalChildren[index])
      || window.childIds.length !== originalChildren.length) changed.add(window);
  return [...changed];
}
