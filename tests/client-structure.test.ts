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

test("the merged PR list shows no revision range", () => {
  const list = read("panels/merged-prs.tsx");
  assert.doesNotMatch(list, /shortRevision/);
  assert.doesNotMatch(list, /merge\.(before|landed)/);
});

test("the Diff comparison shows short revisions only", () => {
  const diff = read("panels/diff.tsx");
  const comparison = read("panels/revision-comparison.tsx");
  const useComparison = /<RevisionComparison before=\{merge\.before\} after=\{merge\.landed\} basis=\{merge\.basis\} \/>/;
  assert.match(diff, useComparison, "Diff passes its pinned range to the shared comparison");
  assert.doesNotMatch(diff.replace(useComparison, ""), /\{merge\.(before|landed)\}/);
  for (const prop of ["before", "after"]) {
    assert.match(comparison, new RegExp('<code>\\{shortHead\\(' + prop + '\\)\\}</code>'));
    assert.doesNotMatch(comparison, new RegExp('\\{' + prop + '\\}'), "never render the raw revision");
  }
});

test("both workspace projections use the themed, unbloomed surface and matching legend", () => {
  const canvas = read("panels/map-3d-canvas.tsx"), panel = read("panels/map-3d.tsx");
  assert.match(canvas, /args=\{\[spatialInk\[props.theme \?\? 'light'\]\.background\]\}/);
  assert.match(canvas, /<CountDrawnFrames \/>/);
  assert.doesNotMatch(canvas, /EffectComposer|UnrealBloomPass/);
  assert.match(panel, /spatialInk\[theme\]\[status\]/);
});

test("unfinished easing snaps to its targets after a deadline so the frame loop can go idle", () => {
  const canvas = read("panels/map-3d-canvas.tsx");
  assert.match(canvas, /deadline/);
  assert.match(canvas, /now > state\.deadline/);
});
