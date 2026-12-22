import { strictEqual } from 'node:assert/strict';
import { test } from 'node:test';
import {
  chooseTheme,
  clampDockHeight,
  dockHeightForKey,
  dockLimits,
  toggleTheme,
  visiblePane,
} from '../src/client/workspace-layout.ts';

test('a saved theme wins over the system preference', () => {
  strictEqual(chooseTheme('light', false), 'light');
  strictEqual(chooseTheme('dark', true), 'dark');
});

test('without a valid saved theme the system preference decides, defaulting to dark', () => {
  strictEqual(chooseTheme(null, true), 'light');
  strictEqual(chooseTheme(undefined, false), 'dark');
  strictEqual(chooseTheme('sepia', false), 'dark');
  strictEqual(toggleTheme('dark'), 'light');
  strictEqual(toggleTheme('light'), 'dark');
});

test('dock height stays between the minimum and the room left for the map', () => {
  strictEqual(clampDockHeight(10, 800), dockLimits.min);
  strictEqual(clampDockHeight(5000, 800), 704);
  strictEqual(clampDockHeight(300, 800), 300);
  strictEqual(clampDockHeight(Number.NaN, 800), dockLimits.defaultHeight);
  strictEqual(clampDockHeight(500, 100), dockLimits.min);
});

test('dock handle keys grow, shrink and jump the height', () => {
  strictEqual(dockHeightForKey('ArrowUp', 300, 800), 300 + dockLimits.keyboardStep);
  strictEqual(dockHeightForKey('ArrowDown', 300, 800), 300 - dockLimits.keyboardStep);
  strictEqual(dockHeightForKey('Home', 300, 800), dockLimits.min);
  strictEqual(dockHeightForKey('End', 300, 800), 704);
  strictEqual(dockHeightForKey('a', 300, 800), undefined);
});

test('compact screens show one chosen pane and wide screens show all', () => {
  strictEqual(visiblePane('chat', 1440), 'all');
  strictEqual(visiblePane('chat', 1099), 'chat');
  strictEqual(visiblePane('nope', 390), 'map');
  strictEqual(visiblePane(undefined, 1024), 'map');
});
