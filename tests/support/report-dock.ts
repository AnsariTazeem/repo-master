import type { Page } from 'playwright-core';

/** ResizeObserver publishes the measured height after layout, not during the key event. */
export async function waitForReportHeight(page: Page, pixels: number) {
  await page.waitForFunction(expected => {
    const dock = document.querySelector<HTMLElement>('[aria-label="Report dock"]');
    const separator = dock?.querySelector('[role="separator"][aria-label="Resize report"]');
    return dock?.offsetHeight === expected && separator?.getAttribute('aria-valuenow') === String(expected);
  }, pixels);
}
