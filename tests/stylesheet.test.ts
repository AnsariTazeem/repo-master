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
