import { afterEach, describe, expect, it, vi } from "vitest";

const platformState = vi.hoisted(() => ({ OS: "web" as string }));

vi.mock("react-native", () => ({
  Platform: platformState,
  Vibration: { vibrate: vi.fn() },
}));

import {
  focusAndSelectInput,
  measureMatchInScrollView,
  subscribeFindShortcuts,
  subscribeScrollUserIntent,
} from "./web";

interface FakeListener {
  (event: Record<string, unknown>): void;
}

function installFakeBrowser(options: {
  platform?: string;
  overlay?: boolean;
  getComputedStyle?: (el: unknown) => Record<string, string>;
} = {}) {
  const listeners: Array<{ fn: FakeListener; capture: boolean | undefined }> = [];

  const doc = {
    addEventListener: vi.fn((type: string, fn: FakeListener, capture?: boolean) => {
      if (type === "keydown") {
        listeners.push({ fn, capture });
      }
    }),
    removeEventListener: vi.fn((type: string, fn: FakeListener, capture?: boolean) => {
      if (type === "keydown") {
        const idx = listeners.findIndex((item) => item.fn === fn && item.capture === capture);
        if (idx !== -1) listeners.splice(idx, 1);
      }
    }),
    querySelector: vi.fn((selector: string) => {
      if (options.overlay && selector.includes("overlay-root")) return {};
      return null;
    }),
  };

  const originalDoc = Reflect.get(globalThis, "document");
  const originalNav = Reflect.get(globalThis, "navigator");
  const originalGetComputedStyle = Reflect.get(globalThis, "getComputedStyle");
  Object.defineProperty(globalThis, "document", { value: doc, configurable: true, writable: true });
  Object.defineProperty(globalThis, "navigator", {
    value: { platform: options.platform ?? "MacIntel" },
    configurable: true,
    writable: true,
  });
  if (options.getComputedStyle !== undefined) {
    Object.defineProperty(globalThis, "getComputedStyle", {
      value: options.getComputedStyle,
      configurable: true,
      writable: true,
    });
  }

  return {
    doc,
    dispatch(event: Record<string, unknown>) {
      let stopped = false;
      const wrapped = {
        ...event,
        defaultPrevented: event.defaultPrevented === true,
        preventDefault: vi.fn(() => {
          wrapped.defaultPrevented = true;
          (event.preventDefault as (() => void) | undefined)?.();
        }),
        stopPropagation: vi.fn(() => {
          stopped = true;
          (event.stopPropagation as (() => void) | undefined)?.();
        }),
      };
      for (const item of [...listeners]) {
        item.fn(wrapped);
        if (stopped) break;
      }
      return wrapped;
    },
    listenerCount: () => listeners.length,
    isCapture: () => listeners.length > 0 && listeners.every((l) => l.capture === true),
    restore() {
      if (originalDoc === undefined) Reflect.deleteProperty(globalThis, "document");
      else Object.defineProperty(globalThis, "document", { value: originalDoc, configurable: true, writable: true });
      if (originalNav === undefined) Reflect.deleteProperty(globalThis, "navigator");
      else Object.defineProperty(globalThis, "navigator", { value: originalNav, configurable: true, writable: true });
      if (originalGetComputedStyle === undefined) Reflect.deleteProperty(globalThis, "getComputedStyle");
      else {
        Object.defineProperty(globalThis, "getComputedStyle", {
          value: originalGetComputedStyle,
          configurable: true,
          writable: true,
        });
      }
    },
  };
}

let cleanupBrowser: (() => void) | null = null;

afterEach(() => {
  cleanupBrowser?.();
  cleanupBrowser = null;
  platformState.OS = "web";
});

describe("subscribeFindShortcuts", () => {
  it("listens in capture phase and handles Cmd+F / Cmd+G / Escape on macOS", () => {
    const browser = installFakeBrowser({ platform: "MacIntel" });
    cleanupBrowser = browser.restore;

    let open = false;
    const actions: string[] = [];
    const unsubscribe = subscribeFindShortcuts({
      isOpen: () => open,
      onAction: (action) => {
        actions.push(action);
        if (action === "open") open = true;
        if (action === "close") open = false;
      },
    });

    expect(browser.isCapture()).toBe(true);

    const openEvent = {
      key: "f",
      metaKey: true,
      ctrlKey: false,
      shiftKey: false,
      altKey: false,
      preventDefault: vi.fn(),
      stopPropagation: vi.fn(),
    };
    browser.dispatch(openEvent);
    expect(actions).toEqual(["open"]);
    expect(openEvent.preventDefault).toHaveBeenCalledTimes(1);
    expect(openEvent.stopPropagation).toHaveBeenCalledTimes(1);

    browser.dispatch({
      key: "g",
      metaKey: true,
      ctrlKey: false,
      shiftKey: false,
      altKey: false,
      preventDefault: vi.fn(),
      stopPropagation: vi.fn(),
    });
    browser.dispatch({
      key: "g",
      metaKey: true,
      ctrlKey: false,
      shiftKey: true,
      altKey: false,
      preventDefault: vi.fn(),
      stopPropagation: vi.fn(),
    });
    browser.dispatch({
      key: "Escape",
      metaKey: false,
      ctrlKey: false,
      shiftKey: false,
      altKey: false,
      preventDefault: vi.fn(),
      stopPropagation: vi.fn(),
    });
    expect(actions).toEqual(["open", "next", "previous", "close"]);

    unsubscribe();
    expect(browser.listenerCount()).toBe(0);
  });

  it("ignores shortcuts when the screen root is hidden or an overlay modal is open", () => {
    const browser = installFakeBrowser({ platform: "Linux x86_64", overlay: false });
    cleanupBrowser = browser.restore;

    const actions: string[] = [];
    let visible = false;
    const unsubscribe = subscribeFindShortcuts({
      isOpen: () => true,
      getRoot: () => ({
        isConnected: true,
        getClientRects: () => ({ length: visible ? 1 : 0 }),
        closest: () => null,
      }),
      onAction: (action) => actions.push(action),
    });

    const hiddenEvent = {
      key: "f",
      metaKey: false,
      ctrlKey: true,
      shiftKey: false,
      altKey: false,
      preventDefault: vi.fn(),
      stopPropagation: vi.fn(),
    };
    browser.dispatch(hiddenEvent);
    expect(actions).toEqual([]);
    expect(hiddenEvent.preventDefault).not.toHaveBeenCalled();

    visible = true;
    const overlayTargetEvent = {
      key: "f",
      metaKey: false,
      ctrlKey: true,
      shiftKey: false,
      altKey: false,
      target: { closest: (sel: string) => (sel === "#overlay-root" ? {} : null) },
      preventDefault: vi.fn(),
      stopPropagation: vi.fn(),
    };
    browser.dispatch(overlayTargetEvent);
    expect(actions).toEqual([]);
    expect(overlayTargetEvent.preventDefault).not.toHaveBeenCalled();

    const okEvent = {
      key: "f",
      metaKey: false,
      ctrlKey: true,
      shiftKey: false,
      altKey: false,
      preventDefault: vi.fn(),
      stopPropagation: vi.fn(),
    };
    browser.dispatch(okEvent);
    expect(actions).toEqual(["open"]);
    expect(okEvent.preventDefault).toHaveBeenCalledTimes(1);

    unsubscribe();
  });

  it("routes shortcuts only to the visible Herald after a host switch", () => {
    let activeHost: "a" | "b" = "a";
    const rootA = {
      id: "host-a",
      isConnected: true,
      getClientRects: () => ({ length: 1 }),
      getBoundingClientRect: () => ({ width: 400, height: 600 }),
      closest: (sel: string) => (activeHost !== "a" && sel.includes("inert") ? {} : null),
      checkVisibility: () => activeHost === "a",
    };
    const rootB = {
      id: "host-b",
      isConnected: true,
      getClientRects: () => ({ length: 1 }),
      getBoundingClientRect: () => ({ width: 400, height: 600 }),
      closest: () => null,
      checkVisibility: () => activeHost === "b",
    };

    const browser = installFakeBrowser({
      platform: "MacIntel",
      getComputedStyle: (el) => ({
        display: "flex",
        visibility: (el === rootA && activeHost === "a") || (el === rootB && activeHost === "b") ? "visible" : "hidden",
        opacity: "1",
        pointerEvents: "auto",
      }),
    });
    cleanupBrowser = browser.restore;

    const actionsA: string[] = [];
    const actionsB: string[] = [];
    const unsubA = subscribeFindShortcuts({
      isOpen: () => true,
      getRoot: () => rootA,
      onAction: (action) => actionsA.push(action),
    });
    const unsubB = subscribeFindShortcuts({
      isOpen: () => true,
      getRoot: () => rootB,
      onAction: (action) => actionsB.push(action),
    });

    // Host A is visible first.
    browser.dispatch({ key: "f", metaKey: true, ctrlKey: false, shiftKey: false, altKey: false });
    expect(actionsA).toEqual(["open"]);
    expect(actionsB).toEqual([]);

    // Switch to Host B while Host A stays mounted but hidden.
    activeHost = "b";
    browser.dispatch({ key: "f", metaKey: true, ctrlKey: false, shiftKey: false, altKey: false });
    browser.dispatch({ key: "g", metaKey: true, ctrlKey: false, shiftKey: false, altKey: false });
    expect(actionsA).toEqual(["open"]);
    expect(actionsB).toEqual(["open", "next"]);

    unsubA();
    unsubB();
  });

  it("ignores shortcuts when getRoot returns null or CSS hides the root", () => {
    const hiddenByStyle = { isConnected: true, getClientRects: () => ({ length: 1 }), closest: () => null };
    const browser = installFakeBrowser({
      platform: "MacIntel",
      getComputedStyle: () => ({ display: "flex", visibility: "hidden", opacity: "1", pointerEvents: "auto" }),
    });
    cleanupBrowser = browser.restore;

    const actions: string[] = [];
    let root: unknown = null;
    const unsub = subscribeFindShortcuts({
      isOpen: () => false,
      getRoot: () => root,
      onAction: (action) => actions.push(action),
    });

    browser.dispatch({ key: "f", metaKey: true, ctrlKey: false, shiftKey: false, altKey: false });
    expect(actions).toEqual([]);

    root = hiddenByStyle;
    browser.dispatch({ key: "f", metaKey: true, ctrlKey: false, shiftKey: false, altKey: false });
    expect(actions).toEqual([]);

    unsub();
  });

  it("ignores shortcuts when a modal dialog is open in #overlay-root", () => {
    const browser = installFakeBrowser({ platform: "MacIntel", overlay: true });
    cleanupBrowser = browser.restore;

    const actions: string[] = [];
    const unsubscribe = subscribeFindShortcuts({
      isOpen: () => false,
      onAction: (action) => actions.push(action),
    });

    const event = {
      key: "f",
      metaKey: true,
      ctrlKey: false,
      shiftKey: false,
      altKey: false,
      preventDefault: vi.fn(),
      stopPropagation: vi.fn(),
    };
    browser.dispatch(event);
    expect(actions).toEqual([]);
    expect(event.preventDefault).not.toHaveBeenCalled();

    unsubscribe();
  });
});

describe("subscribeScrollUserIntent", () => {
  it("notifies on wheel, touchmove, and scrollbar pointerdown on web and cleans up", () => {
    const handlers = new Map<string, (event: { target?: unknown }) => void>();
    const scrollNode = {
      addEventListener: vi.fn((type: string, fn: (event: { target?: unknown }) => void) => {
        handlers.set(type, fn);
      }),
      removeEventListener: vi.fn((type: string) => {
        handlers.delete(type);
      }),
    };
    const onUserScroll = vi.fn();
    const unsub = subscribeScrollUserIntent({ getScrollableNode: () => scrollNode }, onUserScroll);

    handlers.get("wheel")?.({});
    handlers.get("touchmove")?.({});
    // Pointerdown on a child card does not count as scrolling; on the scroll container itself (scrollbar) does.
    handlers.get("pointerdown")?.({ target: { child: true } });
    handlers.get("pointerdown")?.({ target: scrollNode });

    expect(onUserScroll).toHaveBeenCalledTimes(3);
    unsub();
    expect(handlers.size).toBe(0);
  });

  it("is a no-op on native platforms", () => {
    platformState.OS = "ios";
    const addEventListener = vi.fn();
    const unsub = subscribeScrollUserIntent({ addEventListener, removeEventListener: vi.fn() }, vi.fn());
    expect(addEventListener).not.toHaveBeenCalled();
    unsub();
  });
});

describe("focusAndSelectInput", () => {
  it("focuses and selects a web TextInput handle", () => {
    const focus = vi.fn();
    const select = vi.fn();
    focusAndSelectInput({ focus, select });
    expect(focus).toHaveBeenCalledTimes(1);
    expect(select).toHaveBeenCalledTimes(1);
  });
});

describe("measureMatchInScrollView", () => {
  it("computes the active match position relative to scroll content on web", () => {
    const scrollNode = {
      isConnected: true,
      scrollTop: 320,
      getBoundingClientRect: () => ({ top: 100, height: 400 }),
    };
    const scrollHandle = { getScrollableNode: () => scrollNode };
    const matchNode = {
      isConnected: true,
      getBoundingClientRect: () => ({ top: 560, height: 18 }),
    };

    expect(measureMatchInScrollView(scrollHandle, matchNode)).toEqual({
      y: 780,
      height: 18,
    });
  });

  it("returns null on native platforms or for disconnected elements", () => {
    const scrollHandle = {
      scrollTop: 0,
      isConnected: true,
      getBoundingClientRect: () => ({ top: 0, height: 400 }),
    };
    const matchNode = {
      isConnected: false,
      getBoundingClientRect: () => ({ top: 200, height: 18 }),
    };
    expect(measureMatchInScrollView(scrollHandle, matchNode)).toBeNull();

    platformState.OS = "android";
    expect(
      measureMatchInScrollView(scrollHandle, {
        isConnected: true,
        getBoundingClientRect: () => ({ top: 200, height: 18 }),
      }),
    ).toBeNull();
  });
});
