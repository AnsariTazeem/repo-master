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

test("header wraps and the add-repository panel fits narrow screens", () => {
  const css = stylesheet();
  assert.match(css, /header\s*\{[^}]*flex-wrap:\s*wrap/);
  const narrow = css.slice(css.indexOf("@media (max-width: 899px)"));
  assert.match(narrow, /\.add-repository-panel\s*\{[^}]*width:\s*auto/);
});

test("every button, select, field, summary and link shows a focus ring and buttons reach 24 px", () => {
  const css = stylesheet();
  for (const selector of ["button", "select", "textarea", "summary", "a"]) {
    assert.ok(css.includes(`${selector}:focus-visible`), `${selector} has no focus-visible rule`);
  }
  assert.match(css, /\bbutton\s*\{[^}]*min-height:\s*1\.5rem/);
});

test("overview group toggles use the dock text scale and a subtle border", () => {
  const css = stylesheet();
  assert.match(css, /\.overview-toggle\s*\{[^}]*font-size:\s*0\.9375rem/);
  assert.doesNotMatch(css, /#3a3a44/);
});
