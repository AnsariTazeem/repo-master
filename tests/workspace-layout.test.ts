import { strictEqual } from 'node:assert/strict';
import { test } from 'node:test';
import {
  chooseTheme,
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

test('compact screens show one chosen pane and wide screens show all', () => {
  strictEqual(visiblePane('chat', 1440), 'all');
  strictEqual(visiblePane('chat', 1099), 'chat');
  strictEqual(visiblePane('nope', 390), 'map');
  strictEqual(visiblePane(undefined, 1024), 'map');
});
