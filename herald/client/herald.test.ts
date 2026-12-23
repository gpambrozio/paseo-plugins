import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { PluginScreenProps } from "@getpaseo/plugin/client";

import type { AttentionEntry } from "../shared/herald";
import { joinRows, workspaceKey, type FlaggedAgent, type Row, type RowHost } from "./rows";

// ---------------------------------------------------------------------------
// Minimal zero-dependency React hook & tree harness for screen-level tests.

interface HookSlot {
  value: unknown;
  deps?: readonly unknown[] | undefined;
  cleanup?: (() => void) | undefined;
}

interface ComponentInstance {
  hooks: HookSlot[];
  pendingEffects: Array<{ slotIndex: number; fn: () => void | (() => void); deps: readonly unknown[] | undefined }>;
}

interface RenderedNode {
  type: string;
  key: string | null;
  props: Record<string, unknown>;
  children: Array<RenderedNode | string | number>;
}

const runtime = vi.hoisted(() => {
  const instances = new Map<string, ComponentInstance>();
  let currentInstance: ComponentInstance | null = null;
  let hookCursor = 0;
  let dirty = false;
  const activePaths = new Set<string>();

  function depsChanged(prev: readonly unknown[] | undefined, next: readonly unknown[] | undefined): boolean {
    if (prev === undefined || next === undefined) return true;
    if (prev.length !== next.length) return true;
    for (let i = 0; i < prev.length; i += 1) {
      if (!Object.is(prev[i], next[i])) return true;
    }
    return false;
  }

  function nextSlot(): { instance: ComponentInstance; index: number } {
    if (currentInstance === null) throw new Error("Hook called outside render");
    const index = hookCursor;
    hookCursor += 1;
    return { instance: currentInstance, index };
  }

  return {
    instances,
    activePaths,
    isDirty: () => dirty,
    clearDirty: () => {
      dirty = false;
    },
    reset() {
      instances.forEach((inst) => {
        inst.hooks.forEach((slot) => slot.cleanup?.());
      });
      instances.clear();
      activePaths.clear();
      currentInstance = null;
      hookCursor = 0;
      dirty = false;
    },
    beginComponent(path: string): ComponentInstance {
      activePaths.add(path);
      let inst = instances.get(path);
      if (inst === undefined) {
        inst = { hooks: [], pendingEffects: [] };
        instances.set(path, inst);
      }
      inst.pendingEffects = [];
      currentInstance = inst;
      hookCursor = 0;
      return inst;
    },
    endComponent() {
      currentInstance = null;
      hookCursor = 0;
    },
    pruneUnused() {
      instances.forEach((inst, path) => {
        if (!activePaths.has(path)) {
          inst.hooks.forEach((slot) => slot.cleanup?.());
          instances.delete(path);
        }
      });
    },
    flushEffects() {
      const queued: Array<{ inst: ComponentInstance; slotIndex: number; fn: () => void | (() => void); deps: readonly unknown[] | undefined }> = [];
      instances.forEach((inst) => {
        inst.pendingEffects.forEach((effect) => {
          queued.push({ inst, ...effect });
        });
        inst.pendingEffects = [];
      });
      queued.forEach(({ inst, slotIndex, fn, deps }) => {
        const slot = inst.hooks[slotIndex];
        if (slot === undefined) return;
        slot.cleanup?.();
        const cleanup = fn();
        slot.deps = deps;
        slot.cleanup = typeof cleanup === "function" ? cleanup : undefined;
      });
    },
    useState<T>(initial: T | (() => T)): [T, (next: T | ((prev: T) => T)) => void] {
      const { instance, index } = nextSlot();
      if (index >= instance.hooks.length) {
        const value = typeof initial === "function" ? (initial as () => T)() : initial;
        instance.hooks[index] = { value };
      }
      const slot = instance.hooks[index]!;
      const setState = (next: T | ((prev: T) => T)) => {
        const computed = typeof next === "function" ? (next as (prev: T) => T)(slot.value as T) : next;
        if (!Object.is(slot.value, computed)) {
          slot.value = computed;
          dirty = true;
        }
      };
      return [slot.value as T, setState];
    },
    useRef<T>(initial: T): { current: T } {
      const { instance, index } = nextSlot();
      if (index >= instance.hooks.length) {
        instance.hooks[index] = { value: { current: initial } };
      }
      return instance.hooks[index]!.value as { current: T };
    },
    useMemo<T>(factory: () => T, deps: readonly unknown[]): T {
      const { instance, index } = nextSlot();
      const existing = instance.hooks[index];
      if (existing === undefined || depsChanged(existing.deps, deps)) {
        const value = factory();
        instance.hooks[index] = { value, deps };
        return value;
      }
      return existing.value as T;
    },
    useCallback<T extends (...args: never[]) => unknown>(fn: T, deps: readonly unknown[]): T {
      const { instance, index } = nextSlot();
      const existing = instance.hooks[index];
      if (existing === undefined || depsChanged(existing.deps, deps)) {
        instance.hooks[index] = { value: fn, deps };
        return fn;
      }
      return existing.value as T;
    },
    useSyncExternalStore<T>(_subscribe: (onStoreChange: () => void) => () => void, getSnapshot: () => T): T {
      nextSlot();
      return getSnapshot();
    },
    useEffect(fn: () => void | (() => void), deps?: readonly unknown[]): void {
      const { instance, index } = nextSlot();
      const existing = instance.hooks[index];
      if (existing === undefined) {
        instance.hooks[index] = { value: undefined, deps: undefined, cleanup: undefined };
        instance.pendingEffects.push({ slotIndex: index, fn, deps });
      } else if (depsChanged(existing.deps, deps)) {
        instance.pendingEffects.push({ slotIndex: index, fn, deps });
      }
    },
  };
});

const platformState = vi.hoisted(() => ({ OS: "android" as string }));
const LOCAL_HOST: RowHost = { serverId: "srv-local", label: "MacBook Pro" };
const REMOTE_HOST: RowHost = { serverId: "srv-remote", label: "Linux Box" };

const waitingState = vi.hoisted(() => ({
  rows: [] as Row[] | null,
  workspaceNames: {} as Record<string, string>,
  error: null as Error | null,
  hostCount: 1,
  completeHosts: ["srv-local"] as string[],
  definitive: true,
  loading: false,
  failures: [] as Array<{ serverId: string; label: string; kind: string; message: string }>,
  refetch: vi.fn(async () => undefined),
}));

const hostReplays = vi.hoisted(() => new Map<string, { speakEntry: ReturnType<typeof vi.fn>; speakText: ReturnType<typeof vi.fn> }>());

const hostNames = vi.hoisted(() => ({
  ActivityIndicator: "ActivityIndicator",
  Pressable: "Pressable",
  ScrollView: "ScrollView",
  Text: "Text",
  View: "View",
  Icon: "Icon",
  TextInput: "TextInput",
}));

vi.mock("react", async (importOriginal) => {
  const actual = await importOriginal<typeof import("react")>();
  return {
    ...actual,
    useState: runtime.useState,
    useRef: runtime.useRef,
    useMemo: runtime.useMemo,
    useCallback: runtime.useCallback,
    useEffect: runtime.useEffect,
    useSyncExternalStore: runtime.useSyncExternalStore,
  };
});

vi.mock("react-native", () => ({
  ActivityIndicator: hostNames.ActivityIndicator,
  Platform: platformState,
  Pressable: hostNames.Pressable,
  ScrollView: hostNames.ScrollView,
  Text: hostNames.Text,
  Vibration: { vibrate: vi.fn() },
  View: hostNames.View,
}));

vi.mock("@getpaseo/plugin/client/react-native", () => ({
  Icon: hostNames.Icon,
  TextInput: hostNames.TextInput,
  useToast: () => ({ show: vi.fn(), error: vi.fn() }),
}));

vi.mock("./waiting", () => ({
  useWaiting: () => ({
    data:
      waitingState.rows === null
        ? undefined
        : {
            rows: waitingState.rows,
            workspaceNames: waitingState.workspaceNames,
            hostCount: waitingState.hostCount,
            completeHosts: waitingState.completeHosts,
            definitive: waitingState.definitive,
            loading: waitingState.loading,
            failures: waitingState.failures,
          },
    error: waitingState.error,
    refetch: waitingState.refetch,
  }),
  useWaitingNudges: () => undefined,
}));

vi.mock("./hosts", () => ({
  heraldHosts: {
    subscribeMute: () => () => {},
    find: (serverId: string) => {
      const replay = hostReplays.get(serverId);
      return replay === undefined ? undefined : { replay };
    },
  },
}));

vi.mock("./announcer", () => ({
  getAnnouncer: () => null,
  isMutedHere: () => false,
  setMutedHere: () => undefined,
  speechText: (entry: AttentionEntry) => (entry.summary.status === "ready" ? entry.summary.text : null),
}));

import { HeraldScreen } from "./herald";

// ---------------------------------------------------------------------------
// Test helpers

function makeEntry(overrides: Partial<AttentionEntry> = {}): AttentionEntry {
  return {
    agentId: "a1",
    workspaceId: "w1",
    workspaceTitle: "Workspace One",
    agentTitle: "Agent One",
    lastRequest: "Original user request",
    cwd: "/Users/me/src/paseo",
    reason: "question",
    eventId: "e1",
    requestId: null,
    createdAt: "2026-12-08T10:00:00.000Z",
    headline: "Headline one",
    detail: "Detail one",
    summary: { status: "ready", text: "Summary one.", model: "haiku" },
    ...overrides,
  };
}

function makeProps(overrides: Partial<PluginScreenProps> = {}): PluginScreenProps {
  return {
    host: { id: LOCAL_HOST.serverId, label: LOCAL_HOST.label },
    params: {},
    layout: { compact: false },
    theme: {
      colors: {
        surface0: "#000000",
        surface1: "#111111",
        surface2: "#222222",
        foreground: "#ffffff",
        foregroundMuted: "#888888",
        border: "#333333",
        accent: "#3b82f6",
        accentForeground: "#ffffff",
        statusSuccess: "#22c55e",
        statusWarning: "#f59e0b",
        statusDanger: "#ef4444",
      },
    },
    ...overrides,
  } as unknown as PluginScreenProps;
}

function flattenText(node: RenderedNode | string | number): string {
  if (typeof node === "string" || typeof node === "number") return String(node);
  return node.children.map((child) => flattenText(child)).join("");
}

function findNodes(root: RenderedNode, predicate: (node: RenderedNode) => boolean): RenderedNode[] {
  const out: RenderedNode[] = [];
  function walk(node: RenderedNode | string | number) {
    if (typeof node !== "object") return;
    if (predicate(node)) out.push(node);
    node.children.forEach(walk);
  }
  walk(root);
  return out;
}

interface MountedScreen {
  readonly tree: RenderedNode;
  readonly scrollCalls: Array<{ y: number; animated?: boolean }>;
  rerender(nextProps?: PluginScreenProps): void;
  act(fn: () => void): void;
  setWebDomPositions(positions: { scrollTop: number; scrollViewportTop: number; matchTopByText: Record<string, number> } | null): void;
  emitWheel(): void;
  setRootVisible(visible: boolean): void;
  unmount(): void;
}

function mountScreen(initialProps = makeProps(), options: { mountPrefix?: string; rootVisible?: boolean } = {}): MountedScreen {
  let props = initialProps;
  const mountPrefix = options.mountPrefix ?? "root";
  let rootVisible = options.rootVisible ?? true;
  const scrollCalls: Array<{ y: number; animated?: boolean }> = [];
  let webDomPositions: { scrollTop: number; scrollViewportTop: number; matchTopByText: Record<string, number> } | null =
    null;
  const scrollEventListeners = new Map<string, Array<(event: { target?: unknown }) => void>>();

  const scrollNode = {
    isConnected: true,
    get scrollTop() {
      return webDomPositions?.scrollTop ?? 0;
    },
    getBoundingClientRect: () =>
      webDomPositions === null
        ? { top: Number.NaN, height: 400 }
        : { top: webDomPositions.scrollViewportTop, height: 400 },
    addEventListener(type: string, fn: (event: { target?: unknown }) => void) {
      const list = scrollEventListeners.get(type) ?? [];
      list.push(fn);
      scrollEventListeners.set(type, list);
    },
    removeEventListener(type: string, fn: (event: { target?: unknown }) => void) {
      const list = scrollEventListeners.get(type);
      if (list === undefined) return;
      const idx = list.indexOf(fn);
      if (idx !== -1) list.splice(idx, 1);
    },
  };

  const scrollHandle = {
    scrollTo: vi.fn((arg: { y: number; animated?: boolean }) => {
      scrollCalls.push(arg);
    }),
    getScrollableNode: () => scrollNode,
  };

  const screenRootHandle = {
    isConnected: true,
    getClientRects: () => ({ length: rootVisible ? 1 : 0 }),
    getBoundingClientRect: () => ({ width: rootVisible ? 400 : 0, height: rootVisible ? 600 : 0 }),
    closest: () => null,
    checkVisibility: () => rootVisible,
  };

  const activeRefCleanups = new Map<string, () => void>();
  let latestTree: RenderedNode = { type: "Root", key: null, props: {}, children: [] };

  function renderElement(
    element: unknown,
    path: string,
    seenRefs: Set<string>,
  ): Array<RenderedNode | string | number> {
    if (element === null || element === undefined || typeof element === "boolean") return [];
    if (typeof element === "string" || typeof element === "number") return [element];
    if (Array.isArray(element)) {
      const out: Array<RenderedNode | string | number> = [];
      element.forEach((item, index) => {
        renderElement(item, `${path}[${index}]`, seenRefs).forEach((child) => out.push(child));
      });
      return out;
    }
    if (typeof element !== "object") return [];

    const el = element as {
      type: unknown;
      key?: string | number | null;
      props?: Record<string, unknown>;
    };
    const keyPart = el.key !== null && el.key !== undefined ? `#${String(el.key)}` : "";
    const nodePath = `${path}/${typeof el.type === "function" ? el.type.name || "Fn" : String(el.type)}${keyPart}`;
    const elProps = el.props ?? {};

    // React.Fragment
    if (typeof el.type === "symbol") {
      return renderElement(elProps.children, nodePath, seenRefs);
    }

    if (typeof el.type === "function") {
      runtime.beginComponent(nodePath);
      const rendered = (el.type as (p: Record<string, unknown>) => unknown)(elProps);
      runtime.endComponent();
      return renderElement(rendered, nodePath, seenRefs);
    }

    const typeName = String(el.type);
    const children = renderElement(elProps.children, nodePath, seenRefs);
    const renderedNode: RenderedNode = {
      type: typeName,
      key: el.key !== null && el.key !== undefined ? String(el.key) : null,
      props: elProps,
      children,
    };

    const refProp = elProps.ref;
    if (refProp !== undefined && refProp !== null) {
      seenRefs.add(nodePath);
      let handle: unknown = {};
      if (typeName === "View" && nodePath === `${mountPrefix}/HeraldScreen/View`) {
        handle = screenRootHandle;
      } else if (typeName === "ScrollView") {
        handle = scrollHandle;
      } else if (typeName === "TextInput") {
        handle = { focus: vi.fn(), select: vi.fn() };
      } else if (typeName === "Text") {
        const textContent = flattenText(renderedNode);
        handle = {
          isConnected: true,
          getBoundingClientRect: () => {
            const top = webDomPositions?.matchTopByText[textContent];
            return { top: top ?? Number.NaN, height: 18 };
          },
        };
      }
      if (typeof refProp === "function") {
        (refProp as (value: unknown) => void)(handle);
        activeRefCleanups.set(nodePath, () => (refProp as (value: unknown) => void)(null));
      } else if (typeof refProp === "object" && "current" in refProp) {
        (refProp as { current: unknown }).current = handle;
      }
    }

    return [renderedNode];
  }

  function renderCycle() {
    for (let pass = 0; pass < 10; pass += 1) {
      runtime.clearDirty();
      runtime.activePaths.clear();
      const seenRefs = new Set<string>();
      const out = renderElement({ type: HeraldScreen, key: null, props }, mountPrefix, seenRefs);
      latestTree = (out[0] as RenderedNode) ?? { type: "Empty", key: null, props: {}, children: [] };
      activeRefCleanups.forEach((cleanup, refPath) => {
        if (!seenRefs.has(refPath)) {
          cleanup();
          activeRefCleanups.delete(refPath);
        }
      });
      if (mountPrefix === "root") runtime.pruneUnused();
      runtime.flushEffects();
      if (!runtime.isDirty()) break;
    }
  }

  renderCycle();

  return {
    get tree() {
      return latestTree;
    },
    scrollCalls,
    rerender(nextProps?: PluginScreenProps) {
      if (nextProps !== undefined) props = nextProps;
      renderCycle();
    },
    act(fn: () => void) {
      fn();
      renderCycle();
    },
    setWebDomPositions(positions) {
      webDomPositions = positions;
    },
    emitWheel() {
      (scrollEventListeners.get("wheel") ?? []).forEach((fn) => fn({ target: scrollNode }));
    },
    setRootVisible(visible: boolean) {
      rootVisible = visible;
    },
    unmount() {
      activeRefCleanups.forEach((cleanup) => cleanup());
      activeRefCleanups.clear();
      if (mountPrefix === "root") runtime.reset();
    },
  };
}

function getFindButton(screen: MountedScreen): RenderedNode {
  const [btn] = findNodes(screen.tree, (n) => n.type === "Pressable" && n.props.accessibilityLabel === "Find in Herald");
  if (btn === undefined) throw new Error("Find button not found");
  return btn;
}

function getFindInput(screen: MountedScreen): RenderedNode {
  const [input] = findNodes(screen.tree, (n) => n.type === "TextInput" && n.props.accessibilityLabel === "Find in Herald");
  if (input === undefined) throw new Error("Find TextInput not found");
  return input;
}

function getScrollView(screen: MountedScreen): RenderedNode {
  const [sv] = findNodes(screen.tree, (n) => n.type === "ScrollView");
  if (sv === undefined) throw new Error("ScrollView not found");
  return sv;
}

function getCard(screen: MountedScreen, title: string): RenderedNode {
  const [card] = findNodes(screen.tree, (n) => n.type === "Pressable" && n.props.accessibilityLabel === `Open ${title}`);
  if (card === undefined) throw new Error(`Card "Open ${title}" not found`);
  return card;
}

function getButton(screen: MountedScreen, label: string): RenderedNode {
  const [btn] = findNodes(screen.tree, (n) => n.type === "Pressable" && n.props.accessibilityLabel === label);
  if (btn === undefined) throw new Error(`Button "${label}" not found`);
  return btn;
}

function getFindStatusText(screen: MountedScreen): string {
  const [status] = findNodes(screen.tree, (n) => n.type === "Text" && n.props.accessibilityLiveRegion === "polite");
  return status === undefined ? "" : flattenText(status);
}

function emitLayout(node: RenderedNode, layout: { x?: number; y: number; width?: number; height: number }): void {
  const handler = node.props.onLayout as ((event: { nativeEvent: { layout: { x: number; y: number; width: number; height: number } } }) => void) | undefined;
  if (handler === undefined) throw new Error(`Node ${node.type} has no onLayout handler`);
  handler({
    nativeEvent: {
      layout: {
        x: layout.x ?? 0,
        y: layout.y,
        width: layout.width ?? 360,
        height: layout.height,
      },
    },
  });
}

function emitTextLayout(node: RenderedNode, lines: Array<{ text: string; y: number; height: number }>): void {
  const handler = node.props.onTextLayout as ((event: { nativeEvent: { lines: Array<{ text: string; y: number; height: number }> } }) => void) | undefined;
  if (handler === undefined) throw new Error(`Node ${node.type} has no onTextLayout handler`);
  handler({ nativeEvent: { lines } });
}

/** Finds direct structural children inside a rendered RowCard Pressable. */
function cardParts(card: RenderedNode) {
  const topView = card.children.find((c): c is RenderedNode => typeof c === "object" && c.type === "View");
  if (topView === undefined) throw new Error("cardTop View not found");
  const titleText = topView.children.find(
    (c): c is RenderedNode => typeof c === "object" && c.type === "Text" && typeof c.props.onTextLayout === "function",
  );
  if (titleText === undefined) throw new Error("cardTitle Text not found");

  // Direct Text children of card: optional subtitle first, optional ready/off summary last.
  const directViews = card.children.filter((c): c is RenderedNode => typeof c === "object" && c.type === "View");
  const bodyView = directViews[1];
  if (bodyView === undefined) throw new Error("body View not found");
  const bodyIndex = card.children.indexOf(bodyView);

  const subtitleText =
    card.children
      .slice(0, bodyIndex)
      .find((c): c is RenderedNode => typeof c === "object" && c.type === "Text") ?? null;

  const bodyTexts = bodyView.children.filter((c): c is RenderedNode => typeof c === "object" && c.type === "Text");
  const headlineText = bodyTexts[0]!;
  const detailText = bodyTexts[1] ?? null;

  const afterBody = card.children.slice(bodyIndex + 1);
  const summaryNode = afterBody.find((c): c is RenderedNode => typeof c === "object") ?? null;

  return { topView, titleText, subtitleText, bodyView, headlineText, detailText, summaryNode };
}

beforeEach(() => {
  vi.useFakeTimers();
  runtime.reset();
  platformState.OS = "android";
  waitingState.rows = [];
  waitingState.workspaceNames = {};
  waitingState.error = null;
  waitingState.hostCount = 1;
  waitingState.completeHosts = [LOCAL_HOST.serverId];
  waitingState.definitive = true;
  waitingState.loading = false;
  waitingState.failures = [];
  waitingState.refetch.mockClear();
  hostReplays.clear();
});

afterEach(() => {
  runtime.reset();
  vi.useRealTimers();
});

// ---------------------------------------------------------------------------
// Review point 1: scroll to active field / occurrence (multiple matches in one
// tall card, and summary below a viewport-tall detail)

describe("HeraldScreen find scrolling (review point 1)", () => {
  it("scrolls to each occurrence inside a single tall card instead of repeating card top", () => {
    const longDetail = [
      "Line 1 with needle near top",
      ...Array.from({ length: 24 }, (_, i) => `Filler line ${i + 2}`),
      "Line 26 with needle in middle",
      ...Array.from({ length: 24 }, (_, i) => `Filler line ${i + 27}`),
      "Line 51 with needle near bottom",
    ].join("\n");
    const lines = longDetail.split("\n").map((text, index) => ({
      text,
      y: index * 18,
      height: 18,
    }));

    waitingState.rows = joinRows([
        makeEntry({
          agentId: "a1",
          workspaceTitle: "Tall Card",
          headline: "Long output",
          detail: longDetail,
          summary: { status: "ready", text: "Final summary mentions needle too.", model: "haiku" },
        }),
      ], [], LOCAL_HOST);

    const screen = mountScreen();

    // Establish viewport (400px tall) and open Find.
    screen.act(() => {
      emitLayout(getScrollView(screen), { y: 0, width: 380, height: 400 });
      (getFindButton(screen).props.onPress as () => void)();
    });
    screen.act(() => {
      (getFindInput(screen).props.onChangeText as (text: string) => void)("needle");
    });

    expect(getFindStatusText(screen)).toBe("1 of 4");

    // Layout the expanded tall card (detail is 918px tall — over 2x the 400px viewport!).
    const card = getCard(screen, "Tall Card");
    const parts = cardParts(card);
    expect(parts.detailText?.props.numberOfLines).toBeUndefined();

    screen.act(() => {
      emitLayout(card, { y: 16, height: 1080 });
      emitLayout(parts.bodyView, { y: 60, height: 950 });
      emitLayout(parts.headlineText, { y: 0, height: 20 });
      emitLayout(parts.detailText!, { y: 22, height: 918 });
      emitTextLayout(parts.detailText!, lines);
      emitLayout(parts.summaryNode!, { y: 1020, height: 20 });
      (getScrollView(screen).props.onContentSizeChange as (w: number, h: number) => void)(380, 1120);
    });

    // Match 1 (line 0 of detail): y = 16 + 60 + 22 + 0 = 98 -> scrollY = 98 - 72 = 26
    expect(screen.scrollCalls.at(-1)?.y).toBe(26);

    // Step to Match 2 (line 25 of detail): y = 98 + 25*18 = 548 -> scrollY = 548 - 72 = 476
    screen.act(() => {
      (getButton(screen, "Next match").props.onPress as () => void)();
    });
    expect(getFindStatusText(screen)).toBe("2 of 4");
    const secondY = screen.scrollCalls.at(-1)!.y;
    expect(secondY).toBe(476);

    // Step to Match 3 (line 50 of detail): y = 98 + 50*18 = 998 -> clamped to maxScroll (1120-400=720)
    screen.act(() => {
      (getButton(screen, "Next match").props.onPress as () => void)();
    });
    expect(getFindStatusText(screen)).toBe("3 of 4");
    const thirdY = screen.scrollCalls.at(-1)!.y;
    expect(thirdY).toBeGreaterThan(secondY);
    expect(thirdY).toBeLessThanOrEqual(720);
    // Match 3 [998, 1016] sits squarely inside [thirdY, thirdY + 400].
    expect(998).toBeGreaterThanOrEqual(thirdY);
    expect(1016).toBeLessThanOrEqual(thirdY + 400);

    // Step to Match 4 (summary below the viewport-tall detail at y = 16 + 1020 = 1036):
    // Scroll brings summary into the 400px viewport instead of scrolling back to card top (16).
    screen.act(() => {
      (getButton(screen, "Next match").props.onPress as () => void)();
    });
    expect(getFindStatusText(screen)).toBe("4 of 4");
    const summaryScrollY = screen.scrollCalls.at(-1)!.y;
    expect(summaryScrollY).toBe(720);
    expect(1036).toBeGreaterThanOrEqual(summaryScrollY);
    expect(1056).toBeLessThanOrEqual(summaryScrollY + 400);

    screen.unmount();
  });

  it("scrolls to a summary below a viewport-tall detail even when the summary is the only match below", () => {
    const tallDetail = Array.from({ length: 45 }, (_, i) => `Detail line ${i + 1} with shared`).join("\n");
    waitingState.rows = joinRows([
        makeEntry({
          agentId: "a1",
          workspaceTitle: "Big Detail Card",
          headline: "Question",
          detail: tallDetail,
          summary: { status: "ready", text: "Summary line with shared token.", model: "haiku" },
        }),
      ], [], LOCAL_HOST);

    const screen = mountScreen();
    screen.act(() => {
      emitLayout(getScrollView(screen), { y: 0, width: 380, height: 350 });
      (getFindButton(screen).props.onPress as () => void)();
    });
    screen.act(() => {
      (getFindInput(screen).props.onChangeText as (text: string) => void)("shared");
    });

    const card = getCard(screen, "Big Detail Card");
    const parts = cardParts(card);
    screen.act(() => {
      emitLayout(card, { y: 16, height: 950 });
      emitLayout(parts.bodyView, { y: 50, height: 830 });
      emitLayout(parts.detailText!, { y: 20, height: 810 });
      emitLayout(parts.summaryNode!, { y: 900, height: 20 });
      (getScrollView(screen).props.onContentSizeChange as (w: number, h: number) => void)(380, 1400);
    });

    // Previous from match 0 wraps directly to the last match (summary at y = 16 + 900 = 916).
    screen.act(() => {
      (getButton(screen, "Previous match").props.onPress as () => void)();
    });
    expect(getFindStatusText(screen)).toBe("46 of 46");
    const scrollY = screen.scrollCalls.at(-1)!.y;
    // Summary top is 916, headroom for 350px viewport is 72 -> scrolls to 844 (not card top 4!).
    expect(scrollY).toBe(844);
    expect(916).toBeGreaterThanOrEqual(scrollY);
    expect(936).toBeLessThanOrEqual(scrollY + 350);

    screen.unmount();
  });
});

// ---------------------------------------------------------------------------
// Review point 2: re-resolve after layout, expansion, list change, and resize

describe("HeraldScreen stale layout handling (review point 2)", () => {
  it("keeps scroll pending when a detail above expands instead of scrolling to stale cached Y", () => {
    waitingState.rows = joinRows([
        makeEntry({
          agentId: "a1",
          workspaceTitle: "Card One",
          createdAt: "2026-12-08T10:00:00.000Z",
          headline: "Alpha only",
          detail: "Long detail containing beta",
          summary: { status: "ready", text: "No match here.", model: "haiku" },
        }),
        makeEntry({
          agentId: "a2",
          workspaceTitle: "Card Two",
          createdAt: "2026-12-08T09:00:00.000Z",
          headline: "Target beta headline",
          detail: null,
          summary: { status: "ready", text: "Done.", model: "haiku" },
        }),
      ], [], LOCAL_HOST);

    const screen = mountScreen();
    screen.act(() => {
      emitLayout(getScrollView(screen), { y: 0, width: 380, height: 400 });
      // Initial clamped layout before find opens: Card One is 120px tall, Card Two sits at y=146.
      const card1 = getCard(screen, "Card One");
      const parts1 = cardParts(card1);
      emitLayout(card1, { y: 16, height: 120 });
      emitLayout(parts1.bodyView, { y: 40, height: 60 });
      emitLayout(parts1.detailText!, { y: 20, height: 40 });

      const card2 = getCard(screen, "Card Two");
      const parts2 = cardParts(card2);
      emitLayout(card2, { y: 146, height: 100 });
      emitLayout(parts2.bodyView, { y: 40, height: 24 });
      emitLayout(parts2.headlineText, { y: 0, height: 20 });
    });

    // Open find and type "beta" -> Card One's detail expands (match 0), Card Two has match 1.
    screen.act(() => {
      (getFindButton(screen).props.onPress as () => void)();
    });
    screen.act(() => {
      (getFindInput(screen).props.onChangeText as (text: string) => void)("beta");
    });

    // Immediately step to match 2 (in Card Two) BEFORE Card One's expanded layout settles.
    screen.scrollCalls.length = 0;
    screen.act(() => {
      (getButton(screen, "Next match").props.onPress as () => void)();
    });
    expect(getFindStatusText(screen)).toBe("2 of 2");

    // Must NOT have scrolled to stale y=146+40!
    expect(screen.scrollCalls).toEqual([]);

    // Now native layout delivers Card One expanded to 820px and Card Two shifted to y=846.
    screen.act(() => {
      emitLayout(getCard(screen, "Card One"), { y: 16, height: 820 });
      emitLayout(getCard(screen, "Card Two"), { y: 846, height: 100 });
      (getScrollView(screen).props.onContentSizeChange as (w: number, h: number) => void)(380, 1300);
    });

    // Scrolled directly to Card Two's fresh headline Y (846 + 40 - 72 = 814)!
    expect(screen.scrollCalls.at(-1)?.y).toBe(814);

    screen.unmount();
  });

  it("re-scrolls when cards are added or removed above the active card and when the viewport resizes", () => {
    const cardA = makeEntry({
      agentId: "a1",
      workspaceTitle: "Top Card",
      createdAt: "2026-12-08T10:00:00.000Z",
      headline: "No hits",
      detail: null,
      summary: { status: "ready", text: "Nothing.", model: "haiku" },
    });
    const cardB = makeEntry({
      agentId: "a2",
      workspaceTitle: "Active Card",
      createdAt: "2026-12-08T09:00:00.000Z",
      headline: "Find target here",
      detail: null,
      summary: { status: "ready", text: "Summary.", model: "haiku" },
    });
    waitingState.rows = joinRows([cardA, cardB], [], LOCAL_HOST);

    const screen = mountScreen();
    screen.act(() => {
      emitLayout(getScrollView(screen), { y: 0, width: 380, height: 400 });
      emitLayout(getCard(screen, "Top Card"), { y: 16, height: 120 });
      const activeCard = getCard(screen, "Active Card");
      const parts = cardParts(activeCard);
      emitLayout(activeCard, { y: 146, height: 120 });
      emitLayout(parts.bodyView, { y: 40, height: 24 });
      emitLayout(parts.headlineText, { y: 0, height: 20 });
    });

    screen.act(() => {
      (getFindButton(screen).props.onPress as () => void)();
    });
    screen.act(() => {
      (getFindInput(screen).props.onChangeText as (text: string) => void)("target");
    });
    expect(screen.scrollCalls.at(-1)?.y).toBe(114);

    // 1. Insert a new card above Active Card; active agentId ("a2") is unchanged.
    const cardNew = makeEntry({
      agentId: "a0",
      workspaceTitle: "Inserted Card",
      createdAt: "2026-12-08T11:00:00.000Z",
      headline: "Fresh arrival",
      detail: null,
      summary: { status: "ready", text: "Arrived.", model: "haiku" },
    });
    waitingState.rows = joinRows([cardNew, cardA, cardB], [], LOCAL_HOST);
    screen.scrollCalls.length = 0;
    screen.rerender();
    expect(screen.scrollCalls).toEqual([]);

    screen.act(() => {
      emitLayout(getCard(screen, "Active Card"), { y: 446, height: 120 });
    });
    // Re-scrolled to shifted Y: 446 + 40 - 72 = 414.
    expect(screen.scrollCalls.at(-1)?.y).toBe(414);

    // 2. Remove both cards above Active Card -> Active Card moves up to y=16.
    waitingState.rows = joinRows([cardB], [], LOCAL_HOST);
    screen.scrollCalls.length = 0;
    screen.rerender();
    expect(screen.scrollCalls).toEqual([]);

    screen.act(() => {
      emitLayout(getCard(screen, "Active Card"), { y: 16, height: 120 });
    });
    expect(screen.scrollCalls.at(-1)?.y).toBe(0);

    // 3. Resize viewport narrower -> re-resolves when card & field re-layout.
    screen.scrollCalls.length = 0;
    screen.act(() => {
      emitLayout(getScrollView(screen), { y: 0, width: 260, height: 280 });
    });
    expect(screen.scrollCalls).toEqual([]);
    screen.act(() => {
      const activeCard = getCard(screen, "Active Card");
      const parts = cardParts(activeCard);
      emitLayout(activeCard, { y: 16, height: 240 });
      emitLayout(parts.bodyView, { y: 140, height: 40 });
      emitLayout(parts.headlineText, { y: 0, height: 40 });
    });
    // Headline wrapped to 40px (2 lines) at y=156; "target" starts at 5/16 (~6px into field -> y=162, h=20).
    // Headroom for 280px viewport, 20px target = min(72, floor((280-20)*0.25)) = 65 -> 162 - 65 = 97.
    expect(screen.scrollCalls.at(-1)?.y).toBe(97);

    screen.unmount();
  });
});

// ---------------------------------------------------------------------------
// Review point 3: reveal active match in title, subtitle, and lastRequest

describe("HeraldScreen title and subtitle ellipsis expansion (review point 3)", () => {
  it("removes numberOfLines={1} on title, agent subtitle, and untitled lastRequest only while that field holds the active match", () => {
    waitingState.rows = joinRows(
      [
        makeEntry({
          agentId: "a1",
          workspaceTitle: "Very long workspace name ending with token",
          agentTitle: "Very long agent subtitle ending with token",
          lastRequest: null,
          createdAt: "2026-12-08T10:00:00.000Z",
          headline: "Short headline",
          detail: null,
          summary: { status: "ready", text: "Done.", model: "haiku" },
        }),
        makeEntry({
          agentId: "a2",
          workspaceTitle: "Second Workspace",
          agentTitle: null,
          lastRequest: "Very long last request past the ellipsis with token",
          createdAt: "2026-12-08T09:00:00.000Z",
          headline: "Short headline",
          detail: null,
          summary: { status: "ready", text: "Done.", model: "haiku" },
        }),
      ], [], LOCAL_HOST);

    const screen = mountScreen();

    // Before find is open: all titles and subtitles are clamped to 1 line.
    let parts1 = cardParts(getCard(screen, "Very long workspace name ending with token"));
    let parts2 = cardParts(getCard(screen, "Second Workspace"));
    expect(parts1.titleText.props.numberOfLines).toBe(1);
    expect(parts1.subtitleText?.props.numberOfLines).toBe(1);
    expect(parts2.titleText.props.numberOfLines).toBe(1);
    expect(parts2.subtitleText?.props.numberOfLines).toBe(1);

    // Open find and search "token" -> 3 matches: a1:title, a1:subtitle (agentTitle), a2:subtitle (lastRequest).
    screen.act(() => {
      (getFindButton(screen).props.onPress as () => void)();
    });
    screen.act(() => {
      (getFindInput(screen).props.onChangeText as (text: string) => void)("token");
    });
    expect(getFindStatusText(screen)).toBe("1 of 3");

    // Match 1: a1 title expands, subtitles stay clamped.
    parts1 = cardParts(getCard(screen, "Very long workspace name ending with token"));
    parts2 = cardParts(getCard(screen, "Second Workspace"));
    expect(parts1.titleText.props.numberOfLines).toBeUndefined();
    expect(parts1.subtitleText?.props.numberOfLines).toBe(1);
    expect(parts2.subtitleText?.props.numberOfLines).toBe(1);

    // Match 2: a1 subtitle (agent title) expands, a1 title re-clamps.
    screen.act(() => {
      (getButton(screen, "Next match").props.onPress as () => void)();
    });
    expect(getFindStatusText(screen)).toBe("2 of 3");
    parts1 = cardParts(getCard(screen, "Very long workspace name ending with token"));
    parts2 = cardParts(getCard(screen, "Second Workspace"));
    expect(parts1.titleText.props.numberOfLines).toBe(1);
    expect(parts1.subtitleText?.props.numberOfLines).toBeUndefined();
    expect(parts2.subtitleText?.props.numberOfLines).toBe(1);

    // Match 3: a2 subtitle (lastRequest for untitled agent) expands, a1 subtitle re-clamps.
    screen.act(() => {
      (getButton(screen, "Next match").props.onPress as () => void)();
    });
    expect(getFindStatusText(screen)).toBe("3 of 3");
    parts1 = cardParts(getCard(screen, "Very long workspace name ending with token"));
    parts2 = cardParts(getCard(screen, "Second Workspace"));
    expect(parts1.titleText.props.numberOfLines).toBe(1);
    expect(parts1.subtitleText?.props.numberOfLines).toBe(1);
    expect(parts2.titleText.props.numberOfLines).toBe(1);
    expect(parts2.subtitleText?.props.numberOfLines).toBeUndefined();

    screen.unmount();
  });
});

// ---------------------------------------------------------------------------
// Review point 4: Android Return advances once; web and native separated

describe("HeraldScreen Return key handling on native vs web (review point 4)", () => {
  function setupThreeMatches(os: "android" | "web"): MountedScreen {
    platformState.OS = os;
    waitingState.rows = joinRows([
        makeEntry({
          agentId: "a1",
          headline: "match one, match two, match three",
          detail: null,
          summary: { status: "ready", text: "Done.", model: "haiku" },
        }),
      ], [], LOCAL_HOST);
    const screen = mountScreen();
    screen.act(() => {
      (getFindButton(screen).props.onPress as () => void)();
    });
    screen.act(() => {
      (getFindInput(screen).props.onChangeText as (text: string) => void)("match");
    });
    expect(getFindStatusText(screen)).toBe("1 of 3");
    return screen;
  }

  it("advances exactly once on Android Return even if a keyboard fires both key press and submit", () => {
    const screen = setupThreeMatches("android");
    const input = getFindInput(screen);

    // Native separates Return handling: onSubmitEditing is wired with submitBehavior="submit" and onKeyPress is omitted.
    expect(typeof input.props.onSubmitEditing).toBe("function");
    expect(input.props.submitBehavior).toBe("submit");
    expect(input.props.onKeyPress).toBeUndefined();

    // Simulate an Android IME (e.g. SwiftKey) firing both an Enter key event and submitEditing.
    screen.act(() => {
      const keyHandler = getFindInput(screen).props.onKeyPress as ((event: unknown) => void) | undefined;
      keyHandler?.({
        nativeEvent: { key: "Enter" },
        preventDefault: vi.fn(),
        stopPropagation: vi.fn(),
      });
      (getFindInput(screen).props.onSubmitEditing as () => void)();
    });
    expect(getFindStatusText(screen)).toBe("2 of 3");

    // Second Return moves 2 -> 3 (proving 3+ matches advance one step per press).
    screen.act(() => {
      (getFindInput(screen).props.onSubmitEditing as () => void)();
    });
    expect(getFindStatusText(screen)).toBe("3 of 3");

    screen.unmount();
  });

  it("handles Enter, Shift+Enter, IME composing, and Escape via onKeyPress on web without onSubmitEditing", () => {
    const screen = setupThreeMatches("web");
    const input = getFindInput(screen);

    expect(typeof input.props.onKeyPress).toBe("function");
    expect(input.props.onSubmitEditing).toBeUndefined();
    expect(input.props.submitBehavior).toBeUndefined();

    // IME composition Enter is ignored.
    screen.act(() => {
      (getFindInput(screen).props.onKeyPress as (event: unknown) => void)({
        nativeEvent: { key: "Enter", isComposing: true },
        preventDefault: vi.fn(),
        stopPropagation: vi.fn(),
      });
    });
    expect(getFindStatusText(screen)).toBe("1 of 3");

    // Plain Enter steps forward once and stops propagation.
    const enterEvent = {
      nativeEvent: { key: "Enter", shiftKey: false },
      preventDefault: vi.fn(),
      stopPropagation: vi.fn(),
    };
    screen.act(() => {
      (getFindInput(screen).props.onKeyPress as (event: unknown) => void)(enterEvent);
    });
    expect(enterEvent.preventDefault).toHaveBeenCalledTimes(1);
    expect(enterEvent.stopPropagation).toHaveBeenCalledTimes(1);
    expect(getFindStatusText(screen)).toBe("2 of 3");

    // Shift+Enter steps backward once.
    screen.act(() => {
      (getFindInput(screen).props.onKeyPress as (event: unknown) => void)({
        nativeEvent: { key: "Enter", shiftKey: true },
        preventDefault: vi.fn(),
        stopPropagation: vi.fn(),
      });
    });
    expect(getFindStatusText(screen)).toBe("1 of 3");

    // Escape closes the find bar.
    screen.act(() => {
      (getFindInput(screen).props.onKeyPress as (event: unknown) => void)({
        nativeEvent: { key: "Escape" },
        preventDefault: vi.fn(),
        stopPropagation: vi.fn(),
      });
    });
    expect(
      findNodes(screen.tree, (n) => n.type === "TextInput" && n.props.accessibilityLabel === "Find in Herald"),
    ).toHaveLength(0);

    screen.unmount();
  });

  it("uses live DOM occurrence measurement on web to scroll directly to the active match span", () => {
    platformState.OS = "web";
    waitingState.rows = joinRows([
        makeEntry({
          agentId: "a1",
          workspaceTitle: "Web Card",
          headline: "First alpha",
          detail: "Long detail with beta at the bottom",
          summary: { status: "ready", text: "Done.", model: "haiku" },
        }),
      ], [], LOCAL_HOST);

    const screen = mountScreen();
    screen.setWebDomPositions({
      scrollTop: 100,
      scrollViewportTop: 50,
      matchTopByText: { beta: 950 },
    });
    screen.act(() => {
      emitLayout(getScrollView(screen), { y: 0, width: 600, height: 400 });
      (getFindButton(screen).props.onPress as () => void)();
    });
    screen.act(() => {
      (getFindInput(screen).props.onChangeText as (text: string) => void)("beta");
    });

    // DOM match Y = scrollTop (100) + (950 - 50) = 1000; headroom = 72 -> scrollY = 928.
    expect(screen.scrollCalls.at(-1)?.y).toBe(928);

    screen.unmount();
  });
});

// ---------------------------------------------------------------------------
// Review round 2: unchanged-field line retention, refresh selection & user scroll,
// multi-host identity/search/actions, and visible-only shortcut routing.

describe("HeraldScreen review round 2 fixes", () => {
  it("keeps detail line measurements when the summary arrives without refiring detail onTextLayout", () => {
    const longDetail = [
      "cmd",
      ...Array.from({ length: 18 }, (_, i) => `--flag-${i}`),
      "needle_here " + "z".repeat(400),
    ].join("\n");
    const detailLines = longDetail.split("\n").map((text, index) => ({
      text,
      y: index * 18,
      height: 18,
    }));

    waitingState.rows = joinRows(
      [
        makeEntry({
          agentId: "a1",
          workspaceTitle: "Long Command",
          headline: "Waiting to run command",
          detail: longDetail,
          summary: { status: "pending" },
        }),
      ],
      [],
      LOCAL_HOST,
    );

    const screen = mountScreen();
    screen.act(() => {
      emitLayout(getScrollView(screen), { y: 0, width: 380, height: 300 });
      (getScrollView(screen).props.onContentSizeChange as (w: number, h: number) => void)(380, 1200);
      (getFindButton(screen).props.onPress as () => void)();
    });
    screen.act(() => {
      (getFindInput(screen).props.onChangeText as (text: string) => void)("needle_here");
    });

    const card = getCard(screen, "Long Command");
    const parts = cardParts(card);
    screen.act(() => {
      emitLayout(card, { y: 16, height: 500 });
      emitLayout(parts.bodyView, { y: 40, height: 380 });
      emitLayout(parts.detailText!, { y: 20, height: 360 });
      emitTextLayout(parts.detailText!, detailLines);
    });
    // Exact Y of needle_here = 16 + 40 + 20 + 19*18 = 418; headroom = floor((300-18)*0.25) = 70 -> 348.
    expect(screen.scrollCalls.at(-1)?.y).toBe(348);

    // Summary arrives! React Native skips onTextLayout for the unchanged detail field.
    waitingState.rows = joinRows(
      [
        makeEntry({
          agentId: "a1",
          workspaceTitle: "Long Command",
          headline: "Waiting to run command",
          detail: longDetail,
          summary: { status: "ready", text: "Asks to run the long command.", model: "haiku" },
        }),
      ],
      [],
      LOCAL_HOST,
    );
    screen.rerender();

    // Pressing Next re-scrolls using the preserved line boxes (348), not the off-by-70+ estimate.
    const countBeforeNext = screen.scrollCalls.length;
    screen.act(() => {
      (getButton(screen, "Next match").props.onPress as () => void)();
    });
    expect(screen.scrollCalls.length).toBeGreaterThan(countBeforeNext);
    expect(screen.scrollCalls.at(-1)?.y).toBe(348);

    screen.unmount();
  });

  it("keeps selection through refreshes and respects drag and mouse wheel until stepping again", () => {
    platformState.OS = "web";
    const rowOld = makeEntry({
      agentId: "a-old",
      createdAt: "2026-12-08T09:00:00.000Z",
      workspaceTitle: "Old Card",
      headline: "Older needle here",
      detail: null,
      summary: { status: "ready", text: "Done.", model: "haiku" },
    });
    const rowNew = makeEntry({
      agentId: "a-new",
      createdAt: "2026-12-08T10:00:00.000Z",
      workspaceTitle: "New Card",
      headline: "Newer needle here",
      detail: null,
      summary: { status: "ready", text: "Done.", model: "haiku" },
    });

    waitingState.rows = joinRows([rowOld], [], LOCAL_HOST);
    const screen = mountScreen();
    screen.act(() => {
      emitLayout(getScrollView(screen), { y: 0, width: 500, height: 400 });
      (getScrollView(screen).props.onContentSizeChange as (w: number, h: number) => void)(500, 1200);
      (getFindButton(screen).props.onPress as () => void)();
    });
    screen.act(() => {
      (getFindInput(screen).props.onChangeText as (text: string) => void)("needle");
    });

    const oldCard = getCard(screen, "Old Card");
    const oldParts = cardParts(oldCard);
    screen.act(() => {
      emitLayout(oldCard, { y: 16, height: 120 });
      emitLayout(oldParts.bodyView, { y: 40, height: 40 });
      emitLayout(oldParts.headlineText, { y: 0, height: 20 });
    });
    expect(getFindStatusText(screen)).toBe("1 of 1");

    // User scrolls away with mouse wheel on web.
    screen.emitWheel();
    const scrollCountBeforeRefresh = screen.scrollCalls.length;

    // Refresh prepends a new matching card above Old Card.
    waitingState.rows = joinRows([rowNew, rowOld], [], LOCAL_HOST);
    screen.rerender();

    // Selection stays on Old Card (now 2 of 2) and the refresh does NOT pull scroll back.
    expect(getFindStatusText(screen)).toBe("2 of 2");
    const oldCardAfter = getCard(screen, "Old Card");
    screen.act(() => {
      emitLayout(getCard(screen, "New Card"), { y: 16, height: 120 });
      emitLayout(oldCardAfter, { y: 340, height: 120 });
      vi.advanceTimersByTime(100);
    });
    expect(screen.scrollCalls.length).toBe(scrollCountBeforeRefresh);

    // Stepping Next wraps from 2 -> 1 (New Card) and resumes scrolling.
    screen.act(() => {
      const newCard = getCard(screen, "New Card");
      const newParts = cardParts(newCard);
      emitLayout(newParts.bodyView, { y: 40, height: 40 });
      emitLayout(newParts.headlineText, { y: 0, height: 20 });
      (getButton(screen, "Next match").props.onPress as () => void)();
    });
    expect(getFindStatusText(screen)).toBe("1 of 2");
    expect(screen.scrollCalls.length).toBeGreaterThan(scrollCountBeforeRefresh);

    screen.unmount();
  });

  it("does not pull a user who scrolled away back when the only match goes and another arrives", () => {
    platformState.OS = "web";
    const card = (agentId: string, workspaceTitle: string, headline: string) =>
      makeEntry({ agentId, workspaceTitle, headline, detail: null });
    const place = (title: string, y: number) => {
      const parts = cardParts(getCard(screen, title));
      emitLayout(getCard(screen, title), { y, height: 120 });
      emitLayout(parts.bodyView, { y: 40, height: 40 });
      emitLayout(parts.headlineText, { y: 0, height: 20 });
    };

    waitingState.rows = joinRows([card("a1", "First", "needle one")], [], LOCAL_HOST);
    const screen = mountScreen();
    screen.act(() => {
      emitLayout(getScrollView(screen), { y: 0, width: 500, height: 400 });
      (getScrollView(screen).props.onContentSizeChange as (w: number, h: number) => void)(500, 1200);
      (getFindButton(screen).props.onPress as () => void)();
    });
    screen.act(() => {
      (getFindInput(screen).props.onChangeText as (text: string) => void)("needle");
    });
    screen.act(() => place("First", 340));
    expect(screen.scrollCalls.length).toBeGreaterThan(0);

    screen.emitWheel();
    const scrollCount = screen.scrollCalls.length;

    waitingState.rows = joinRows([card("a2", "Second", "nothing")], [], LOCAL_HOST);
    screen.rerender();
    expect(getFindStatusText(screen)).toBe("No matches");

    waitingState.rows = joinRows([card("a3", "Third", "needle two")], [], LOCAL_HOST);
    screen.rerender();
    expect(getFindStatusText(screen)).toBe("1 of 1");
    screen.act(() => {
      place("Third", 340);
      vi.advanceTimersByTime(100);
    });
    expect(screen.scrollCalls.length).toBe(scrollCount);

    screen.act(() => {
      (getButton(screen, "Next match").props.onPress as () => void)();
    });
    expect(screen.scrollCalls.length).toBeGreaterThan(scrollCount);

    screen.unmount();
  });

  it("handles two hosts with the same agentId for titles, popover jump, open, replay, host search, and summary messages", async () => {
    platformState.OS = "web";
    const openAgent = vi.fn();
    const localReplay = { speakEntry: vi.fn(async () => null), speakText: vi.fn(async () => null) };
    const remoteReplay = { speakEntry: vi.fn(async () => null), speakText: vi.fn(async () => null) };
    hostReplays.set(LOCAL_HOST.serverId, localReplay);
    hostReplays.set(REMOTE_HOST.serverId, remoteReplay);

    const [localRow] = joinRows(
      [
        makeEntry({
          agentId: "same-id",
          workspaceId: "ws-shared",
          createdAt: "2026-12-08T10:00:00.000Z",
          headline: "Local question",
          detail: null,
        }),
      ],
      [],
      LOCAL_HOST,
    );
    const remoteFlag: FlaggedAgent = {
      id: "same-id",
      title: null,
      workspaceId: "ws-shared",
      cwd: "/srv/app",
      status: "running",
      attentionReason: "error",
      at: "2026-12-08T09:00:00.000Z",
    };
    const [remoteRow] = joinRows([], [remoteFlag], { ...REMOTE_HOST, herald: "unavailable" });
    if (localRow === undefined || remoteRow === undefined) throw new Error("missing rows");

    waitingState.rows = [localRow, remoteRow];
    waitingState.hostCount = 2;
    waitingState.completeHosts = [LOCAL_HOST.serverId, REMOTE_HOST.serverId];
    waitingState.workspaceNames = {
      [workspaceKey(LOCAL_HOST.serverId, "ws-shared")]: "Repo Local",
      [workspaceKey(REMOTE_HOST.serverId, "ws-shared")]: "Repo Remote",
    };

    const originalAudio = Reflect.get(globalThis, "Audio");
    Object.defineProperty(globalThis, "Audio", { value: class {}, configurable: true, writable: true });
    try {
    const props = makeProps({
      params: { agent: "same-id", host: REMOTE_HOST.serverId },
      navigation: { openAgent } as unknown as NonNullable<PluginScreenProps["navigation"]>,
    });
    const screen = mountScreen(props);

    const localCard = getCard(screen, "Repo Local on MacBook Pro");
    const remoteCard = getCard(screen, "Repo Remote on Linux Box");

    // Layout both cards: popover jump should scroll to the REMOTE host's card (y=320), not local (y=16).
    screen.act(() => {
      emitLayout(localCard, { y: 16, height: 120 });
      emitLayout(remoteCard, { y: 320, height: 120 });
    });
    expect(screen.scrollCalls.at(-1)?.y).toBe(312);

    // Clicking each card opens the agent on its own host.
    (localCard.props.onPress as () => void)();
    (remoteCard.props.onPress as () => void)();
    expect(openAgent).toHaveBeenNthCalledWith(1, { agentId: "same-id", serverId: LOCAL_HOST.serverId });
    expect(openAgent).toHaveBeenNthCalledWith(2, { agentId: "same-id", serverId: REMOTE_HOST.serverId });

    // Clicking the speaker on each card replays on that card's own host announcer (and uses workspaceKey for fallback).
    await (getButton(screen, "Speak the summary for Repo Local").props.onPress as () => Promise<void>)();
    await (getButton(screen, "Speak the summary for Repo Remote").props.onPress as () => Promise<void>)();
    expect(localReplay.speakEntry).toHaveBeenCalledTimes(1);
    expect(remoteReplay.speakText).toHaveBeenCalledWith("Repo Remote is waiting for you.");

    // Search host labels and flag-only summary messages as shown.
    screen.act(() => {
      (getFindButton(screen).props.onPress as () => void)();
    });
    screen.act(() => {
      (getFindInput(screen).props.onChangeText as (text: string) => void)("Linux Box");
    });
    // Matches both the host pill ("Linux Box") and the unavailable summary message ("Herald on Linux Box did not answer.").
    expect(getFindStatusText(screen)).toBe("1 of 2");

    // Searching "did not answer" matches the unavailable summary message on remoteRow.
    screen.act(() => {
      (getFindInput(screen).props.onChangeText as (text: string) => void)("did not answer");
    });
    expect(getFindStatusText(screen)).toBe("1 of 1");

    screen.unmount();
    } finally {
      if (originalAudio === undefined) Reflect.deleteProperty(globalThis, "Audio");
      else Object.defineProperty(globalThis, "Audio", { value: originalAudio, configurable: true, writable: true });
    }
  });

  it("routes document shortcuts only to the visible Herald screen after a host switch", () => {
    platformState.OS = "web";
    const keyListeners: Array<(event: Record<string, unknown>) => void> = [];
    const originalDoc = Reflect.get(globalThis, "document");
    const originalNav = Reflect.get(globalThis, "navigator");
    Object.defineProperty(globalThis, "document", {
      value: {
        addEventListener: (_type: string, fn: (event: Record<string, unknown>) => void) => {
          keyListeners.push(fn);
        },
        removeEventListener: (_type: string, fn: (event: Record<string, unknown>) => void) => {
          const idx = keyListeners.indexOf(fn);
          if (idx !== -1) keyListeners.splice(idx, 1);
        },
        querySelector: () => null,
      },
      configurable: true,
      writable: true,
    });
    Object.defineProperty(globalThis, "navigator", {
      value: { platform: "MacIntel" },
      configurable: true,
      writable: true,
    });

    try {
      waitingState.rows = joinRows([makeEntry({ agentId: "a1" })], [], LOCAL_HOST);
      const screenA = mountScreen(makeProps({ host: { id: LOCAL_HOST.serverId, label: LOCAL_HOST.label } } as Partial<PluginScreenProps>), {
        mountPrefix: "hostA",
        rootVisible: true,
      });
      const screenB = mountScreen(makeProps({ host: { id: REMOTE_HOST.serverId, label: REMOTE_HOST.label } } as Partial<PluginScreenProps>), {
        mountPrefix: "hostB",
        rootVisible: false,
      });

      const dispatchCmdF = () => {
        let stopped = false;
        const event = {
          key: "f",
          metaKey: true,
          ctrlKey: false,
          shiftKey: false,
          altKey: false,
          defaultPrevented: false,
          preventDefault() {
            this.defaultPrevented = true;
          },
          stopPropagation() {
            stopped = true;
          },
        };
        for (const fn of [...keyListeners]) {
          fn(event);
          if (stopped) break;
        }
      };

      // Switch to Host B (Host A hidden, Host B visible).
      screenA.setRootVisible(false);
      screenB.setRootVisible(true);

      dispatchCmdF();
      screenA.rerender();
      screenB.rerender();

      // Only Host B (the visible Herald) opened its find bar.
      expect(
        findNodes(screenA.tree, (n) => n.type === "TextInput" && n.props.accessibilityLabel === "Find in Herald"),
      ).toHaveLength(0);
      expect(
        findNodes(screenB.tree, (n) => n.type === "TextInput" && n.props.accessibilityLabel === "Find in Herald"),
      ).toHaveLength(1);

      screenA.unmount();
      screenB.unmount();
      runtime.reset();
    } finally {
      if (originalDoc === undefined) Reflect.deleteProperty(globalThis, "document");
      else Object.defineProperty(globalThis, "document", { value: originalDoc, configurable: true, writable: true });
      if (originalNav === undefined) Reflect.deleteProperty(globalThis, "navigator");
      else Object.defineProperty(globalThis, "navigator", { value: originalNav, configurable: true, writable: true });
    }
  });
});
