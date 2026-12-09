import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

test("client stylesheet has balanced braces", () => {
  const css = readFileSync(new URL("../src/client/style.css", import.meta.url), "utf8").replace(/\/\*[\s\S]*?\*\//g, "");
  let depth = 0;
  for (const ch of css) {
    if (ch === "{") depth += 1;
    if (ch === "}") depth -= 1;
    assert.ok(depth >= 0, "closing brace without opening brace");
  }
  assert.equal(depth, 0, "unclosed rule in stylesheet");
});

const stylesheet = () =>
  readFileSync(new URL("../src/client/style.css", import.meta.url), "utf8").replace(/\/\*[\s\S]*?\*\//g, "");

test("the header is a fixed 44px bar and the add-repository panel fits narrow screens", () => {
  const css = stylesheet();
  assert.match(css, /--header-height:\s*44px/);
  assert.match(css, /header\s*\{[^}]*height:\s*var\(--header-height\)/);
  const narrow = css.slice(css.indexOf("@media (max-width: 1099px)"));
  assert.match(narrow, /\.add-repository-panel\s*\{[^}]*width:\s*auto/);
});

test("every button, select, field, summary and link shows a focus ring and buttons reach 24 px", () => {
  const css = stylesheet();
  for (const selector of ["button", "select", "textarea", "summary", "a"]) {
    assert.ok(css.includes(`${selector}:focus-visible`), `${selector} has no focus-visible rule`);
  }
  assert.match(css, /\bbutton\s*\{[^}]*min-height:\s*1\.5rem/);
});

test("design tokens define the dark and light themes and the status colours", () => {
  const css = stylesheet();
  const root = css.slice(css.indexOf(":root"), css.indexOf("[data-theme='light']"));
  const light = css.slice(css.indexOf("[data-theme='light']"));
  for (const name of ["--background", "--card", "--muted", "--border", "--foreground", "--muted-foreground", "--primary", "--ring", "--radius"]) {
    assert.ok(root.includes(`${name}:`), `${name} is not defined for the dark theme`);
  }
  assert.match(root, /--background:\s*oklch\(0\.145 0 0\)/);
  assert.match(light, /--background:/);
  for (const colour of ["#ef4444", "#22c55e", "#f59e0b", "#6b7280"]) assert.ok(root.includes(colour), `${colour} is missing`);
});

test("the stylesheet has thin scrollbars, a glass surface and no motion under reduced motion", () => {
  const css = stylesheet();
  assert.match(css, /::-webkit-scrollbar\s*\{[^}]*width:\s*4px/);
  assert.match(css, /\.glass\s*\{[^}]*backdrop-filter:\s*blur\(12px\)/);
  const reduced = css.slice(css.indexOf("prefers-reduced-motion"));
  assert.match(reduced, /animation:\s*none/);
  for (const name of ["fade-in", "slide-in", "blur-in"]) assert.ok(css.includes(`@keyframes ${name}`), `${name} keyframes missing`);
});

test("the visual system uses one sans stack, one mono stack, the type scale and three radii", () => {
  const css = stylesheet();
  assert.match(css, /--font-sans:\s*ui-sans-serif, system-ui, 'Segoe UI', Roboto, 'Helvetica Neue', Arial, sans-serif;/);
  assert.match(css, /--font-mono:\s*ui-monospace, 'SF Mono', 'Cascadia Code', Menlo, Consolas, monospace;/);
  for (const size of css.matchAll(/font-size:\s*([0-9.]+)px/g)) assert.ok([12, 13, 14, 16, 20, 24].includes(Number(size[1])), `font size ${size[1]}px is off the scale`);
  for (const weight of css.matchAll(/font-weight:\s*(\d+)/g)) assert.ok(["400", "500", "600"].includes(weight[1]), `font weight ${weight[1]} is not allowed`);
  assert.match(css, /--radius-control:\s*6px/);
  assert.match(css, /--radius-card:\s*10px/);
  assert.match(css, /--radius-dialog:\s*14px/);
  for (const radius of css.matchAll(/border-radius:\s*([^;]+);/g)) {
    assert.match(radius[1], /^(var\(--radius-(control|card|dialog)\)|50%|2px|var\(--radius-card\) var\(--radius-card\) var\(--radius-control\) var\(--radius-card\))$/, `unexpected radius ${radius[1]}`);
  }
});

test("the history graph draws its main line, branches and nodes in the stylesheet", () => {
  const css = stylesheet();
  for (const selector of [".merge-graph-main", ".merge-graph-branch", ".merge-graph-node", ".merge-graph-column.is-selected"]) {
    assert.ok(css.includes(selector), `${selector} is not styled`);
  }
  assert.match(css, /\.merge-list button:hover:not\(:disabled\)\s*\{[^}]*translateY\(-2px\)/);
});
