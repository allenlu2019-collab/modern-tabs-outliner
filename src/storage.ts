import type { BaseNode, Snapshot } from "./types";

const DB_NAME = "tab-session-manager";
const DB_VERSION = 2;
const STORE_NAME = "nodes";
const SNAPSHOT_STORE = "snapshots";

// Cache the connection promise so we don't open a new IDB handle per call.
let dbPromise: Promise<IDBDatabase> | null = null;

function getDB(): Promise<IDBDatabase> {
  if (!dbPromise) {
    dbPromise = new Promise((resolve, reject) => {
      const request = indexedDB.open(DB_NAME, DB_VERSION);
      request.onerror = () => { dbPromise = null; reject(request.error); };
      request.onsuccess = () => resolve(request.result);
      request.onupgradeneeded = () => {
        const db = request.result;
        if (!db.objectStoreNames.contains(STORE_NAME)) {
          const store = db.createObjectStore(STORE_NAME, { keyPath: "id" });
          store.createIndex("parentId", "parentId", { unique: false });
          store.createIndex("type", "type", { unique: false });
          store.createIndex("status", "status", { unique: false });
        }
        if (!db.objectStoreNames.contains(SNAPSHOT_STORE)) {
          db.createObjectStore(SNAPSHOT_STORE, { keyPath: "id" });
        }
      };
    });
  }
  return dbPromise;
}

export async function putNode(node: BaseNode): Promise<void> {
  const db = await getDB();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(STORE_NAME, "readwrite");
    tx.objectStore(STORE_NAME).put(node);
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
  });
}

export async function renameNode(id: string, title: string): Promise<void> {
  const db = await getDB();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(STORE_NAME, "readwrite");
    const store = tx.objectStore(STORE_NAME);
    const request = store.get(id);
    request.onsuccess = () => {
      if (request.result) {
        store.put({ ...request.result, title, customTitle: true, updatedAt: Date.now() });
      }
    };
    tx.oncomplete = () => resolve();
    tx.onabort = () => reject(tx.error);
  });
}

export async function putNodes(nodes: BaseNode[]): Promise<void> {
  if (nodes.length === 0) return;
  const db = await getDB();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(STORE_NAME, "readwrite");
    const store = tx.objectStore(STORE_NAME);
    nodes.forEach(node => store.put(node));
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
  });
}

export async function getAllNodes(): Promise<BaseNode[]> {
  const db = await getDB();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(STORE_NAME, "readonly");
    const request = tx.objectStore(STORE_NAME).getAll();
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
}

export async function removeNode(id: string): Promise<void> {
  const db = await getDB();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(STORE_NAME, "readwrite");
    tx.objectStore(STORE_NAME).delete(id);
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
  });
}

/**
 * Recursively removes a node and all of its descendants from storage.
 * Use this instead of removeNode whenever deleting containers (windows, groups).
 */
export async function removeSubtree(rootId: string): Promise<void> {
  const allNodes = await getAllNodes();
  const nodeMap = new Map(allNodes.map(n => [n.id, n]));

  const idsToDelete: string[] = [];
  const collect = (id: string) => {
    const node = nodeMap.get(id);
    if (!node) return;
    idsToDelete.push(id);
    for (const childId of node.childIds || []) {
      collect(childId);
    }
  };
  collect(rootId);

  const db = await getDB();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(STORE_NAME, "readwrite");
    const store = tx.objectStore(STORE_NAME);
    idsToDelete.forEach(id => store.delete(id));
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
  });
}

export async function clearAllNodes(): Promise<void> {
  const db = await getDB();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(STORE_NAME, "readwrite");
    tx.objectStore(STORE_NAME).clear();
    tx.oncomplete = () => { dbPromise = null; resolve(); };
    tx.onerror = () => reject(tx.error);
  });
}

async function writeOutline(
  write: (store: IDBObjectStore) => void,
  expected?: string,
): Promise<boolean> {
  const db = await getDB();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(STORE_NAME, "readwrite");
    const store = tx.objectStore(STORE_NAME);
    let applied = false;
    tx.oncomplete = () => resolve(applied);
    tx.onabort = () => reject(tx.error ?? new Error("Outline update aborted"));

    const apply = () => {
      try {
        write(store);
        applied = true;
      } catch (error) {
        tx.abort();
        reject(error);
      }
    };

    if (expected === undefined) {
      apply();
    } else {
      const current = store.getAll();
      current.onsuccess = () => {
        if (JSON.stringify(current.result) === expected) apply();
      };
    }
  });
}

export function commitOutlineChanges(expected: string, nodes: BaseNode[], removed: Set<string>) {
  return writeOutline(store => {
    for (const node of nodes) store.put(node);
    for (const id of removed) store.delete(id);
  }, expected);
}

async function replaceOutline(nodes: BaseNode[]): Promise<void> {
  await writeOutline(store => {
    store.clear();
    for (const node of nodes) store.put(node);
  });
}

export async function appendTabsOutlinerImport(group: BaseNode, nodes: BaseNode[]): Promise<void> {
  const db = await getDB();
  return new Promise((resolve, reject) => {
    const tx = db.transaction([STORE_NAME, SNAPSHOT_STORE], "readwrite");
    const outline = tx.objectStore(STORE_NAME);
    const snapshots = tx.objectStore(SNAPSHOT_STORE);
    const current = outline.getAll();
    tx.oncomplete = () => resolve();
    tx.onabort = () => reject(tx.error ?? new Error("Tabs Outliner import aborted"));

    current.onsuccess = () => {
      const latest = snapshots.openKeyCursor(null, "prev");
      latest.onsuccess = () => {
        try {
          const existing: BaseNode[] = current.result;
          const now = Date.now();
          const id = Math.max(now, Number(latest.result?.key ?? 0) + 1);
          const root = existing.find(node => node.id === "root") ?? {
            id: "root", type: "workspace", parentId: null,
            childIds: existing.filter(node => node.parentId === "root").map(node => node.id),
            createdAt: now, updatedAt: now, sortOrder: 0,
          };
          snapshots.add({
            id, createdAt: now, label: "Before Tabs Outliner import", nodeCount: existing.length, nodes: existing,
          } satisfies Snapshot);
          for (const node of nodes) outline.add(node);
          outline.put({ ...root, childIds: [...root.childIds, group.id], updatedAt: now });
        } catch (error) {
          tx.abort();
          reject(error);
        }
      };
    };
  });
}

// --- Snapshot Features ---

export async function createSnapshot(): Promise<Snapshot> {
  const nodes = await getAllNodes();
  const db = await getDB();
  const now = Date.now();
  const snapshot: Snapshot = {
    id: now,
    createdAt: now,
    nodeCount: nodes.length,
    nodes
  };
  return new Promise((resolve, reject) => {
    const tx = db.transaction(SNAPSHOT_STORE, "readwrite");
    tx.objectStore(SNAPSHOT_STORE).put(snapshot);
    tx.oncomplete = () => resolve(snapshot);
    tx.onerror = () => reject(tx.error);
  });
}

export async function getSnapshots(): Promise<Omit<Snapshot, 'nodes'>[]> {
  const db = await getDB();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(SNAPSHOT_STORE, "readonly");
    const request = tx.objectStore(SNAPSHOT_STORE).getAll();
    request.onsuccess = () => {
      // Map out the massive nodes array to keep UI memory footprint low
      const metadata = request.result.map(snap => ({
        id: snap.id,
        createdAt: snap.createdAt,
        label: snap.label,
        nodeCount: snap.nodeCount
      }));
      resolve(metadata.sort((a, b) => b.createdAt - a.createdAt));
    };
    request.onerror = () => reject(request.error);
  });
}

export async function restoreSnapshot(id: number): Promise<void> {
  const db = await getDB();
  const snapshot: Snapshot = await new Promise((resolve, reject) => {
    const tx = db.transaction(SNAPSHOT_STORE, "readonly");
    const request = tx.objectStore(SNAPSHOT_STORE).get(id);
    request.onsuccess = () => {
      if (request.result) resolve(request.result);
      else reject(new Error("Snapshot not found"));
    };
    request.onerror = () => reject(tx.error);
  });

  await replaceOutline(snapshot.nodes);
}

export async function deleteSnapshot(id: number): Promise<void> {
  const db = await getDB();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(SNAPSHOT_STORE, "readwrite");
    tx.objectStore(SNAPSHOT_STORE).delete(id);
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
  });
}

export async function importNodes(nodes: BaseNode[]): Promise<void> {
  // 1. Create a safety backup snapshot of the current state before overwriting
  try {
    await createSnapshot();
  } catch (err) {
    console.warn("Failed to create pre-import backup snapshot:", err);
  }

  // 2. Sanitize nodes for cross-session/cross-browser portability
  const sanitizedNodes = nodes.map(node => {
    const sanitized = { ...node };
    if (sanitized.status === "open") {
      sanitized.status = "saved";
    }
    delete sanitized.saveOnClose;
    delete sanitized.browserTabId;
    delete sanitized.browserWindowId;
    if (sanitized.active) {
      sanitized.active = false;
    }
    return sanitized;
  });

  await replaceOutline(sanitizedNodes);
}
