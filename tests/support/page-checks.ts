/** Checks run in the browser page against what is on screen. Each returns a list of problems; empty means clean. */

export interface PageLike {
  evaluate<T>(fn: () => T): Promise<T>;
}

/** Content wider than the window forces a horizontal scroll bar. */
export const horizontalScroll = (page: PageLike) =>
  page.evaluate(() => {
    const width = document.documentElement.clientWidth;
    return document.documentElement.scrollWidth > width + 1 ? [`page is ${document.documentElement.scrollWidth}px wide in a ${width}px window`] : [];
  });

/** Two visible controls that cover each other. Controls nested in one another are not counted. */
export const overlappingControls = (page: PageLike) =>
  page.evaluate(() => {
    const selector = 'button, a[href], input, select, textarea, summary, [role="tab"], [role="separator"]';
    const name = (element: Element) => (element.getAttribute('aria-label') || (element as HTMLElement).innerText || element.getAttribute('placeholder') || element.tagName).trim().slice(0, 40);
    const boxes = [...document.querySelectorAll(selector)]
      .filter((element) => {
        const style = getComputedStyle(element);
        const box = element.getBoundingClientRect();
        return box.width > 0 && box.height > 0 && style.visibility !== 'hidden' && style.display !== 'none' && style.opacity !== '0' && !element.closest('svg, .sr-only, [hidden], [inert]') && (element.tagName === 'SUMMARY' || !element.closest('details:not([open])'));
      })
      .map((element) => {
        // Only the part inside every scrolling ancestor is on screen.
        let left = element.getBoundingClientRect().left;
        let right = element.getBoundingClientRect().right;
        let top = element.getBoundingClientRect().top;
        let bottom = element.getBoundingClientRect().bottom;
        for (let parent = element.parentElement; parent && parent !== document.body; parent = parent.parentElement) {
          const overflow = getComputedStyle(parent);
          if (!/(auto|scroll|hidden|clip)/.test(overflow.overflowX + overflow.overflowY)) continue;
          const clip = parent.getBoundingClientRect();
          left = Math.max(left, clip.left);
          right = Math.min(right, clip.right);
          top = Math.max(top, clip.top);
          bottom = Math.min(bottom, clip.bottom);
        }
        const box = { left, right, top, bottom, width: right - left, height: bottom - top } as DOMRect;
        return { element, box };
      })
      .filter(({ box }) => box.width > 0 && box.height > 0)
      // A control that is scrolled out of its container or hidden behind another layer is not on screen.
      .filter(({ element, box }) => {
        const x = Math.min(Math.max(box.left + box.width / 2, 0), window.innerWidth - 1);
        const y = Math.min(Math.max(box.top + box.height / 2, 0), window.innerHeight - 1);
        const top = document.elementFromPoint(x, y);
        return !!top && (element.contains(top) || top.contains(element));
      });
    const problems: string[] = [];
    for (let first = 0; first < boxes.length; first++) {
      for (let second = first + 1; second < boxes.length; second++) {
        const a = boxes[first];
        const b = boxes[second];
        if (a.element.contains(b.element) || b.element.contains(a.element)) continue;
        const width = Math.min(a.box.right, b.box.right) - Math.max(a.box.left, b.box.left);
        const height = Math.min(a.box.bottom, b.box.bottom) - Math.max(a.box.top, b.box.top);
        if (width > 2 && height > 2) problems.push(`"${name(a.element)}" overlaps "${name(b.element)}"`);
      }
    }
    return problems.slice(0, 5);
  });

/** Visible text whose colour against its background is below 4.5:1 (3:1 for large text). */
export const lowContrastText = (page: PageLike) =>
  page.evaluate(() => {
    const parse = (value: string) => {
      const match = /rgba?\(([^)]+)\)/.exec(value);
      if (!match) return undefined;
      const [r, g, b, a = 1] = match[1].split(/[ ,/]+/).filter(Boolean).map(Number);
      return { r, g, b, a };
    };
    const luminance = ({ r, g, b }: { r: number; g: number; b: number }) => {
      const channel = (value: number) => {
        const unit = value / 255;
        return unit <= 0.03928 ? unit / 12.92 : ((unit + 0.055) / 1.055) ** 2.4;
      };
      return 0.2126 * channel(r) + 0.7152 * channel(g) + 0.0722 * channel(b);
    };
    const background = (element: Element) => {
      let color = { r: 255, g: 255, b: 255 };
      const layers: { r: number; g: number; b: number; a: number }[] = [];
      for (let node: Element | null = element; node; node = node.parentElement) {
        const parsed = parse(getComputedStyle(node).backgroundColor);
        if (parsed && parsed.a > 0) layers.push(parsed);
        if (parsed && parsed.a === 1) break;
      }
      for (const layer of layers.reverse()) {
        color = { r: layer.r * layer.a + color.r * (1 - layer.a), g: layer.g * layer.a + color.g * (1 - layer.a), b: layer.b * layer.a + color.b * (1 - layer.a) };
      }
      return color;
    };
    const problems = new Set<string>();
    const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
    for (let node = walker.nextNode(); node; node = walker.nextNode()) {
      const element = node.parentElement;
      if (!element || !node.textContent?.trim() || element.closest('svg, .sr-only, script, style, [hidden], details:not([open]) > :not(summary)')) continue;
      const style = getComputedStyle(element);
      const box = element.getBoundingClientRect();
      if (box.width === 0 || box.height === 0 || style.visibility === 'hidden' || Number(style.opacity) === 0) continue;
      if ((element as HTMLButtonElement).disabled) continue;
      const foreground = parse(style.color);
      if (!foreground) continue;
      const back = background(element);
      const blended = {
        r: foreground.r * foreground.a + back.r * (1 - foreground.a),
        g: foreground.g * foreground.a + back.g * (1 - foreground.a),
        b: foreground.b * foreground.a + back.b * (1 - foreground.a),
      };
      const [light, dark] = [luminance(blended), luminance(back)].sort((x, y) => y - x);
      const ratio = (light + 0.05) / (dark + 0.05);
      const size = parseFloat(style.fontSize);
      const large = size >= 24 || (size >= 18.66 && Number(style.fontWeight) >= 700);
      if (ratio < (large ? 3 : 4.5)) problems.add(`"${node.textContent.trim().slice(0, 30)}" has contrast ${ratio.toFixed(2)}:1`);
    }
    return [...problems].slice(0, 5);
  });
