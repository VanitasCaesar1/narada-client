// jsdom has no layout. These stubs give the virtual list a viewport and rows with heights, so the
// list's scrolling rules can be tested: the viewport is VIEWPORT px high, each row ROW px.

import { vi } from "vitest";

export const VIEWPORT = 400;
export const ROW = 60;

const isList = (el: Element): boolean => el.classList.contains("narada-list") || el.classList.contains("narada-inbox-scroll");

export interface Layout {
  /** Tells every observed element that its size may have changed, as a browser's ResizeObserver does. */
  resize(): void;
  /** Removes the stubs. */
  restore(): void;
}

/** Installs the stubs. `rowHeight` is read whenever a row is measured. */
export function stubLayout(rowHeight: () => number = () => ROW): Layout {
  const proto = HTMLElement.prototype;
  const originals = {
    offsetHeight: Object.getOwnPropertyDescriptor(proto, "offsetHeight"),
    offsetWidth: Object.getOwnPropertyDescriptor(proto, "offsetWidth"),
    clientHeight: Object.getOwnPropertyDescriptor(Element.prototype, "clientHeight"),
    scrollHeight: Object.getOwnPropertyDescriptor(Element.prototype, "scrollHeight"),
    rect: proto.getBoundingClientRect,
  };
  Object.defineProperty(proto, "offsetHeight", {
    configurable: true,
    get(this: HTMLElement) {
      return isList(this) ? VIEWPORT : this.classList.contains("narada-row") ? rowHeight() : 0;
    },
  });
  Object.defineProperty(proto, "offsetWidth", { configurable: true, get: () => 320 });
  Object.defineProperty(Element.prototype, "clientHeight", {
    configurable: true,
    get(this: Element) {
      return isList(this) ? VIEWPORT : 0;
    },
  });
  // The scrollable height is the height of the rows' box, which the list sets from its total size.
  Object.defineProperty(Element.prototype, "scrollHeight", {
    configurable: true,
    get(this: Element) {
      if (!isList(this)) return 0;
      const rows = this.querySelector<HTMLElement>(".narada-rows");
      return Math.max(rows === null ? 0 : Number.parseFloat(rows.style.height || "0"), VIEWPORT);
    },
  });
  proto.getBoundingClientRect = function (this: HTMLElement): DOMRect {
    const height = this.classList.contains("narada-row") ? rowHeight() : isList(this) ? VIEWPORT : 0;
    return { x: 0, y: 0, top: 0, left: 0, right: 320, bottom: height, width: 320, height, toJSON: () => ({}) };
  };

  // The virtual list takes the size of a row from a ResizeObserver entry, so jsdom needs one.
  const observers = new Set<StubObserver>();
  class StubObserver {
    readonly targets = new Set<Element>();
    readonly callback: (entries: unknown[]) => void;
    constructor(callback: (entries: unknown[]) => void) {
      this.callback = callback;
      observers.add(this);
    }
    entryFor = (target: Element): unknown => {
      const height = target.classList.contains("narada-row") ? rowHeight() : isList(target) ? VIEWPORT : 0;
      return { target, borderBoxSize: [{ blockSize: height, inlineSize: 320 }], contentRect: { width: 320, height } };
    };
    observe(target: Element): void {
      this.targets.add(target);
      this.callback([this.entryFor(target)]);
    }
    unobserve(target: Element): void {
      this.targets.delete(target);
    }
    disconnect(): void {
      this.targets.clear();
      observers.delete(this);
    }
  }
  const win = window as unknown as { ResizeObserver?: unknown };
  const previousObserver = win.ResizeObserver;
  win.ResizeObserver = StubObserver;
  const view = document.defaultView as unknown as { ResizeObserver?: unknown } | null;
  if (view !== null && view !== window) view.ResizeObserver = StubObserver;

  // A browser fires "scroll" when the position changes, however it changed, and the virtual list
  // learns its offset from that event. jsdom keeps scrollTop as a plain field and has no scrollTo.
  const scrollTopBefore = Object.getOwnPropertyDescriptor(Element.prototype, "scrollTop");
  const scrollToBefore = (Element.prototype as { scrollTo?: unknown }).scrollTo;
  const positions = new WeakMap<Element, number>();
  Object.defineProperty(Element.prototype, "scrollTop", {
    configurable: true,
    get(this: Element) {
      return positions.get(this) ?? 0;
    },
    set(this: Element, value: number) {
      if ((positions.get(this) ?? 0) === value) return;
      positions.set(this, value);
      this.dispatchEvent(new Event("scroll"));
    },
  });
  (Element.prototype as { scrollTo?: unknown }).scrollTo = function (this: Element, options?: ScrollToOptions): void {
    if (options?.top !== undefined) this.scrollTop = options.top;
  };

  const restore = (): void => {
    (Element.prototype as { scrollTo?: unknown }).scrollTo = scrollToBefore;
    if (scrollTopBefore !== undefined) Object.defineProperty(Element.prototype, "scrollTop", scrollTopBefore);
    win.ResizeObserver = previousObserver;
    if (view !== null && view !== window) view.ResizeObserver = previousObserver;
    for (const [name, descriptor] of [["offsetHeight", originals.offsetHeight], ["offsetWidth", originals.offsetWidth]] as const) {
      if (descriptor !== undefined) Object.defineProperty(proto, name, descriptor);
    }
    for (const [name, descriptor] of [["clientHeight", originals.clientHeight], ["scrollHeight", originals.scrollHeight]] as const) {
      if (descriptor !== undefined) Object.defineProperty(Element.prototype, name, descriptor);
    }
    proto.getBoundingClientRect = originals.rect;
    vi.restoreAllMocks();
  };
  const resize = (): void => {
    for (const observer of [...observers]) {
      if (observer.targets.size > 0) observer.callback([...observer.targets].map(observer.entryFor));
    }
  };
  return { resize, restore };
}
