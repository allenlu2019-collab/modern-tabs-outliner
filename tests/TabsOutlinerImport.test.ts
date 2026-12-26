import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { parseTabsOutlinerExport } from "../src/tabsOutlinerImport";

const fixture = readFileSync("tests/tabs-outliner-export.fixture.tree", "utf8");

describe("Tabs Outliner .tree migration", () => {
  it("reads a real export with a nested tab and a note", () => {
    const result = parseTabsOutlinerExport(fixture);
    const source = result.nodes.find(node => node.url === "https://migration-fixture.example/source");
    const child = result.nodes.find(node => node.url === "https://migration-fixture.example/child");
    expect(result.counts).toEqual({ windows: 2, tabs: 3, groups: 0, notes: 1, separators: 0 });
    expect(result.unavailableLinks).toBe(1);
    expect(child).toMatchObject({ parentId: source?.id, status: "saved", title: "Migration fixture child" });
    expect(source?.childIds).toEqual([child?.id]);
    expect(result.nodes).toContainEqual(expect.objectContaining({
      type: "note", title: "Fixture note: keep this context.",
    }));
    expect(result.nodes.some(node => node.browserTabId !== undefined || node.browserWindowId !== undefined)).toBe(false);
  });

  it("keeps unknown containers and blocks executable URLs from becoming restorable tabs", () => {
    const result = parseTabsOutlinerExport(JSON.stringify([
      { type: 2000, node: { type: "session" } },
      [2001, { type: "future-container", marks: { customTitle: "Research" } }, [0]],
      [2001, { data: { url: "javascript:alert(1)" } }, [0, 0]],
      { type: 2001, node: { data: { url: "https://example.com/#page", pinned: true }, marks: { customTitle: "Reference" } }, path: [0, 1] },
      { type: 11111 },
    ]));
    const [, container, note, tab] = result.nodes;
    expect(container).toMatchObject({ type: "group", title: "Research", childIds: [note.id, tab.id] });
    expect(note).toMatchObject({ type: "note", title: expect.stringContaining("javascript:alert(1)") });
    expect(note.url).toBeUndefined();
    expect(tab).toMatchObject({
      type: "tab", title: "Reference", pinned: true, url: "https://example.com/#page",
    });
  });

  it("rejects truncated exports and paths with missing parents", () => {
    const data = JSON.parse(fixture);
    expect(() => parseTabsOutlinerExport(JSON.stringify(data.slice(0, -1)))).toThrow(/end marker/);
    data[1][2] = [99, 0];
    expect(() => parseTabsOutlinerExport(JSON.stringify(data))).toThrow(/tree path/);
  });
});
