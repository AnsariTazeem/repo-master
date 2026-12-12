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

test("the merged PR list shows no revision range", () => {
  const list = read("panels/merged-prs.tsx");
  assert.doesNotMatch(list, /shortRevision/);
  assert.doesNotMatch(list, /merge\.(before|landed)/);
});

test("the report dock shows short revisions only", () => {
  const dock = read("panels/report-dock.tsx");
  assert.match(dock, /shortHead\(merge\.before\)/);
  assert.match(dock, /shortHead\(merge\.landed\)/);
  assert.doesNotMatch(dock, /\{merge\.(before|landed)\}/);
  assert.doesNotMatch(read("panels/diff.tsx"), /\{merge\.(before|landed)\}/);
});

test("the 3D scene adds a bloom pass and stays dark in both themes", () => {
  const canvas = read("panels/map-3d-canvas.tsx");
  assert.match(canvas, /UnrealBloomPass/);
  assert.match(canvas, /EffectComposer/);
  assert.match(canvas, /attach="background"/);
  assert.match(read("style.css"), /\[data-theme='light'\] \.map3d \{[^}]*--background: oklch\(0\.145 0 0\)/);
});

test("unfinished easing snaps to its targets after a deadline so the frame loop can go idle", () => {
  const canvas = read("panels/map-3d-canvas.tsx");
  assert.match(canvas, /deadline/);
  assert.match(canvas, /now > state\.deadline/);
});
