import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import test from "node:test";

const clientDir = new URL("../src/client/", import.meta.url);
const read = (path: string) => readFileSync(new URL(path, clientDir), "utf8");

test("client entry only composes the workspace panels", () => {
  const entry = read("main.tsx");
  assert.ok(entry.split("\n").length < 300, "main.tsx should stay a small workspace shell");
  for (const panel of ["diff", "impact", "overview", "chat", "repository"]) {
    assert.match(entry, new RegExp(`./panels/${panel}\\.tsx`));
  }
});

test("panel modules do not import the client entry", () => {
  const panels = readdirSync(new URL("panels/", clientDir)).filter((name) => name.endsWith(".tsx"));
  assert.ok(panels.length >= 5);
  for (const name of panels) {
    assert.doesNotMatch(read(`panels/${name}`), /from '\.\.\/main\.tsx'/, name);
  }
});

test("the map canvas offers the toolbar, popovers and status controls", () => {
  const canvas = read("panels/map-canvas.tsx");
  for (const text of ["Graph filters", "Graph legend", "Close legend", "Fit graph", "Merges for", "Return to", ">\n            2D\n", ">\n            3D\n"]) {
    assert.ok(canvas.includes(text), text);
  }
  assert.match(canvas, /role="dialog"/);
  assert.match(canvas, /Escape/);
});

test("the report dock keeps its header, resize handle and collapse control", () => {
  const dock = read("panels/report-dock.tsx");
  assert.match(dock, /DockResizer/);
  assert.match(dock, /DockToggle/);
  assert.match(dock, /Tabs/);
});
