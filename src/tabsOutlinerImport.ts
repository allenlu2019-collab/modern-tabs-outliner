import type { BaseNode } from "./types";
import { generateId } from "./utils";

type RecordData = Record<string, unknown>;

export interface TabsOutlinerImport {
  group: BaseNode;
  nodes: BaseNode[];
  counts: { windows: number; tabs: number; groups: number; notes: number; separators: number };
  unavailableLinks: number;
  unknownItems: number;
  sample: { id: string; title: string; depth: number }[];
}

function record(value: unknown): RecordData | undefined {
  return value && typeof value === "object" && !Array.isArray(value) ? value as RecordData : undefined;
}

function string(value: unknown): string | undefined {
  return typeof value === "string" ? value : undefined;
}

function canRestoreUrl(value: string): boolean {
  if (value === "about:blank" || /^chrome:\/\/newtab\/?$/.test(value)) return true;
  try {
    return ["https:", "http:", "file:"].includes(new URL(value).protocol);
  } catch {
    return false;
  }
}

export function parseTabsOutlinerExport(text: string): TabsOutlinerImport {
  const operations: unknown = JSON.parse(text);
  if (!Array.isArray(operations) || operations.length < 2) {
    throw new Error("Choose a .tree file created by Export Tree To File in Tabs Outliner.");
  }
  const root = record(operations[0]);
  if (root?.type !== 2000 || record(root.node)?.type !== "session" || record(operations.at(-1))?.type !== 11111) {
    throw new Error("This Tabs Outliner export is missing its session header or end marker.");
  }

  const now = Date.now();
  const makeNode = (type: BaseNode["type"], parentId: string, title: string, sortOrder: number): BaseNode => ({
    id: generateId(), type, parentId, title, childIds: [],
    createdAt: now, updatedAt: now, sortOrder,
  });
  const group = { ...makeNode("group", "root", "Imported from Tabs Outliner", 0), collapsed: false };
  const nodes: BaseNode[] = [group];
  const counts = { windows: 0, tabs: 0, groups: 0, notes: 0, separators: 0 };
  const byPath = new Map<string, BaseNode>([["", group]]);
  const sample: TabsOutlinerImport["sample"] = [];
  let unavailableLinks = 0;
  let unknownItems = 0;

  for (let index = 1; index < operations.length - 1; index++) {
    const operation = operations[index];
    const entry = record(operation);
    const [opcode, rawNode, path] = Array.isArray(operation)
      ? operation : [entry?.type, entry?.node, entry?.path];
    const source = record(rawNode);
    if (opcode !== 2001 || !source || !Array.isArray(path) || !path.length
        || path.some(part => !Number.isSafeInteger(part) || part < 0)) {
      throw new Error("Invalid Tabs Outliner tree entry at row " + (index + 1) + ".");
    }
    const parent = byPath.get(path.slice(0, -1).join("."));
    const key = path.join(".");
    const position = path[path.length - 1];
    if (!parent || position !== parent.childIds.length || byPath.has(key)) {
      throw new Error("Invalid Tabs Outliner tree path at row " + (index + 1) + ".");
    }

    const data = record(source.data);
    const marks = record(source.marks);
    const customTitle = string(marks?.customTitle) ?? string(marks?.W) ?? string(marks?.J);
    const title = customTitle || string(data?.title);
    let node: BaseNode;
    switch (source.type ?? "savedtab") {
      case "win":
      case "savedwin":
        node = { ...makeNode("window", parent.id, title || "Window", position), status: "saved", keepEmpty: true };
        counts.windows++;
        break;
      case "tab":
      case "savedtab": {
        const url = string(data?.url) || string(data?.pendingUrl) || "";
        if (canRestoreUrl(url)) {
          node = {
            ...makeNode("tab", parent.id, title || url, position),
            status: "saved", url, pinned: data?.pinned === true,
          };
          counts.tabs++;
        } else {
          node = makeNode("note", parent.id,
            [title || "Unavailable tab", url].filter(Boolean).join("\n"), position);
          unavailableLinks++;
        }
        break;
      }
      case "textnote":
        node = makeNode("note", parent.id, string(data?.note) ?? title ?? "", position);
        counts.notes++;
        break;
      case "separatorline":
        node = makeNode("separator", parent.id, title || "Separator", position);
        counts.separators++;
        break;
      case "group":
        node = makeNode("group", parent.id, title || "Group", position);
        counts.groups++;
        break;
      default:
        node = makeNode("group", parent.id, title || "Unsupported item", position);
        unknownItems++;
    }
    if (typeof source.colapsed === "boolean") node.collapsed = source.colapsed;
    if (customTitle) node.customTitle = true;
    parent.childIds.push(node.id);
    nodes.push(node);
    byPath.set(key, node);
    if (sample.length < 8) sample.push({ id: node.id, title: node.title || "Empty note", depth: path.length - 1 });
  }
  if (nodes.length === 1) throw new Error("This Tabs Outliner export contains no items.");
  return { group, nodes, counts, sample, unavailableLinks, unknownItems };
}
