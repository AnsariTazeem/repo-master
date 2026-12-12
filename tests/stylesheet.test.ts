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

test("the stylesheet has thin scrollbars, flat surfaces and no motion under reduced motion", () => {
  const css = stylesheet();
  assert.match(css, /::-webkit-scrollbar\s*\{[^}]*width:\s*4px/);
  assert.ok(!/backdrop-filter/.test(css), "surfaces are solid, without blur");
  assert.match(css, /\.map3d-card\s*\{[^}]*background:\s*var\(--card\)|\.map3d-card,[^{]*\{[^}]*background:\s*var\(--card\)/);
  const reduced = css.slice(css.indexOf("prefers-reduced-motion"));
  assert.match(reduced, /animation:\s*none/);
  for (const name of ["fade-in", "slide-in", "blur-in"]) assert.ok(css.includes(`@keyframes ${name}`), `${name} keyframes missing`);
});

test("repository rows set their own background and text colour so dark theme stays readable", () => {
  const css = stylesheet();
  const rule = css.match(/\.repository-card\s*\{[^}]*\}/)?.[0] ?? "";
  assert.match(rule, /background:\s*transparent/);
  assert.match(rule, /color:\s*var\(--foreground\)/);
});

test("the start page shows while the repository list is loading and nothing is selected", () => {
  const main = readFileSync(new URL("../src/client/main.tsx", import.meta.url), "utf8");
  assert.match(main, /!selection\.repository \|\|/);
});

test("the report dock has a solid surface so the 2D map does not show through", () => {
  const css = readFileSync(new URL("../src/client/style.css", import.meta.url), "utf8");
  const rule = css.match(/\.dock\s*\{[^}]*\}/)?.[0] ?? "";
  assert.match(rule, /background:\s*var\(--card\)/);
});
