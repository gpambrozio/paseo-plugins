import { afterEach, describe, expect, it, vi } from "vitest";

const platformState = vi.hoisted(() => ({ OS: "web" as string }));

vi.mock("react-native", () => ({
  Platform: platformState,
  Vibration: { vibrate: vi.fn() },
}));

import { focusAndSelectInput, measureMatchInScrollView, subscribeFindShortcuts } from "./web";

interface FakeListener {
  (event: Record<string, unknown>): void;
}

function installFakeBrowser(options: { platform?: string; overlay?: boolean } = {}) {
  let listener: FakeListener | null = null;
  let capturedFlag: boolean | undefined;
  let removed = false;

  const doc = {
    addEventListener: vi.fn((type: string, fn: FakeListener, capture?: boolean) => {
      if (type === "keydown") {
        listener = fn;
        capturedFlag = capture;
      }
    }),
    removeEventListener: vi.fn((type: string, fn: FakeListener, capture?: boolean) => {
      if (type === "keydown" && fn === listener && capture === capturedFlag) {
        listener = null;
        removed = true;
      }
    }),
    querySelector: vi.fn((selector: string) => {
      if (options.overlay && selector.includes("overlay-root")) return {};
      return null;
    }),
  };

  const originalDoc = Reflect.get(globalThis, "document");
  const originalNav = Reflect.get(globalThis, "navigator");
  Object.defineProperty(globalThis, "document", { value: doc, configurable: true, writable: true });
  Object.defineProperty(globalThis, "navigator", {
    value: { platform: options.platform ?? "MacIntel" },
    configurable: true,
    writable: true,
  });

  return {
    doc,
    dispatch(event: Record<string, unknown>) {
      listener?.(event);
    },
    isCapture: () => capturedFlag === true,
    isRemoved: () => removed,
    restore() {
      if (originalDoc === undefined) Reflect.deleteProperty(globalThis, "document");
      else Object.defineProperty(globalThis, "document", { value: originalDoc, configurable: true, writable: true });
      if (originalNav === undefined) Reflect.deleteProperty(globalThis, "navigator");
      else Object.defineProperty(globalThis, "navigator", { value: originalNav, configurable: true, writable: true });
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
    expect(browser.isRemoved()).toBe(true);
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
