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

test("the shared masthead keeps one row at 56px desktop and 48px compact, with 44px touch controls", () => {
  const css = readFileSync(new URL("../src/client/product-header.css", import.meta.url), "utf8");
  const masthead = css.match(/\.product-header\s*\{([^}]+)\}/)?.[1] ?? "";
  assert.match(masthead, /\bdisplay:\s*grid;/);
  assert.match(masthead, /grid-template-columns:\s*minmax\(0,\s*1fr\)\s+auto\s+minmax\(0,\s*1fr\)/);
  assert.match(masthead, /(?:^|;)\s*height:\s*56px;/);
  assert.match(masthead, /min-height:\s*56px;/);
  for (const [slot, column] of [["entry-brand", 1], ["product-context", 2], ["product-actions", 3]]) {
    assert.match(css, new RegExp('\\.product-header \\.' + slot + '\\s*\\{[^}]*grid-column:\\s*' + column + ';'));
  }
  const compact = css.slice(css.indexOf("@media (max-width: 650px)")).match(/\.product-header\s*\{([^}]+)\}/)?.[1] ?? "";
  assert.match(compact, /grid-template-columns:\s*auto\s+minmax\(0,\s*1fr\)\s+auto/);
  assert.match(compact, /(?:^|;)\s*height:\s*48px;/);
  assert.match(compact, /min-height:\s*48px;/);
  assert.match(css, /\.product-header \.product-theme\s*\{[^}]*width:\s*44px;\s*height:\s*44px;/);
  assert.match(css, /@media \(pointer: coarse\)\s*\{\s*\.product-header :is\(\.entry-star, \.repository-picker select\)\s*\{\s*min-height:\s*44px;/);
});

test("the add-repository panel fits narrow screens", () => {
  const css = stylesheet();
  const narrow = css.slice(css.indexOf("@media (max-width: 1099px)"));
  const panel = narrow.match(/\.add-repository-panel\s*\{([^}]+)\}/)?.[1] ?? "";
  assert.match(panel, /left:\s*0\.5rem/);
  assert.match(panel, /right:\s*0\.5rem/);
  assert.match(panel, /width:\s*auto/);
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

test("light-theme code token colours reach 4.5:1 on the code block backgrounds", () => {
  const css = stylesheet();
  const luminance = (hex: string) => {
    const channels = [1, 3, 5].map((i) => {
      const c = parseInt(hex.slice(i, i + 2), 16) / 255;
      return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
    });
    return 0.2126 * channels[0] + 0.7152 * channels[1] + 0.0722 * channels[2];
  };
  const ratio = (a: string, b: string) => {
    const [hi, lo] = [luminance(a), luminance(b)].sort((x, y) => y - x);
    return (hi + 0.05) / (lo + 0.05);
  };
  const rules = [...css.matchAll(/\[data-theme='light'\]\s+\.tok-[^{]*\{([^}]*)\}/g)];
  assert.ok(rules.length >= 4, "light-theme token rules found");
  for (const rule of rules) {
    const colour = /color:\s*(#[0-9a-fA-F]{6})/.exec(rule[1])?.[1];
    assert.ok(colour, "token rule has a hex colour");
    for (const background of ["#f0f0f0", "#ffffff"]) {
      assert.ok(ratio(colour, background) >= 4.5, `${colour} on ${background}`);
    }
  }
});
