/**
 * Every browser global this plugin touches, in the one module the root
 * AGENTS.md allows them in. Each export declares the narrow shape of the
 * globals it uses, gates on `Platform.OS`, and gives native the alternative or
 * a no-op — so the rest of `client/` never reaches for `window` and typechecks
 * without the DOM library.
 *
 * Speech is the Web Speech API and nothing else: the host provides plugin code
 * no audio module, and React Native core has none. That is why a phone gets a
 * vibration at most, and why the two web cases differ — the Electron desktop
 * speaks unprompted, a browser tab only once the page has been tapped, because
 * Chromium and WebKit drop `speak()` without user activation and fire no event.
 */
import { Platform, Vibration } from "react-native";

import { classifyFindShortcut, type FindShortcutAction } from "./find";

interface WebVoice {
  readonly name: string;
  readonly lang: string;
  readonly default: boolean;
}

interface WebUtterance {
  text: string;
  rate: number;
  volume: number;
  voice: WebVoice | null;
  onend: (() => void) | null;
  onerror: ((event: { error?: string }) => void) | null;
}

interface WebSynth {
  speak(utterance: WebUtterance): void;
  cancel(): void;
  getVoices(): WebVoice[];
  readonly speaking: boolean;
  addEventListener?(type: "voiceschanged", listener: () => void): void;
  removeEventListener?(type: "voiceschanged", listener: () => void): void;
}

interface WebAudioElement {
  src: string;
  play(): Promise<void>;
  pause(): void;
  onended: (() => void) | null;
  onerror: ((event: unknown) => void) | null;
}

interface WebElement {
  readonly isConnected?: boolean;
  getClientRects?(): { readonly length: number };
  getBoundingClientRect?(): { readonly width?: number; readonly height?: number; readonly top?: number };
  closest?(selector: string): unknown;
  checkVisibility?(options?: { checkOpacity?: boolean; checkVisibilityCSS?: boolean }): boolean;
}

interface WebComputedStyle {
  readonly display?: string;
  readonly visibility?: string;
  readonly opacity?: string;
  readonly pointerEvents?: string;
}

interface WebKeyboardEvent {
  readonly key?: unknown;
  readonly metaKey?: unknown;
  readonly ctrlKey?: unknown;
  readonly shiftKey?: unknown;
  readonly altKey?: unknown;
  readonly defaultPrevented?: unknown;
  readonly isComposing?: unknown;
  readonly keyCode?: unknown;
  readonly target?: unknown;
  preventDefault?(): void;
  stopPropagation?(): void;
}

interface WebDocument {
  addEventListener?(
    type: "keydown",
    listener: (event: WebKeyboardEvent) => void,
    capture?: boolean,
  ): void;
  removeEventListener?(
    type: "keydown",
    listener: (event: WebKeyboardEvent) => void,
    capture?: boolean,
  ): void;
  querySelector?(selector: string): unknown;
}

interface WebNavigator {
  readonly platform?: string;
  readonly userAgent?: string;
  readonly userAgentData?: { readonly platform?: string };
}

interface WebGlobals {
  speechSynthesis?: WebSynth;
  SpeechSynthesisUtterance?: new (text: string) => WebUtterance;
  Audio?: new (src?: string) => WebAudioElement;
  document?: WebDocument;
  navigator?: WebNavigator;
  getComputedStyle?(element: WebElement): WebComputedStyle | null | undefined;
  /** The desktop preload's bridge; present in the Electron renderer and nowhere else. */
  paseoDesktop?: unknown;
}

function web(): WebGlobals | null {
  return Platform.OS === "web" ? (globalThis as WebGlobals) : null;
}

export type SpeechPlatform = "desktop" | "browser" | "mobile";

export function speechPlatform(): SpeechPlatform {
  const globals = web();
  if (globals === null) return "mobile";
  return globals.paseoDesktop === undefined ? "browser" : "desktop";
}

export function canSpeak(): boolean {
  const globals = web();
  return (
    globals !== null &&
    typeof globals.speechSynthesis?.speak === "function" &&
    typeof globals.SpeechSynthesisUtterance === "function"
  );
}

export interface Voice {
  name: string;
  lang: string;
}

/** Empty until the browser has loaded its voice list; see `onVoicesChanged`. */
export function listVoices(): Voice[] {
  const synth = web()?.speechSynthesis;
  if (synth === undefined) return [];
  return synth
    .getVoices()
    .map((voice) => ({ name: voice.name, lang: voice.lang }))
    .sort((a, b) => a.lang.localeCompare(b.lang) || a.name.localeCompare(b.name));
}

export function onVoicesChanged(listener: () => void): () => void {
  const synth = web()?.speechSynthesis;
  if (synth?.addEventListener === undefined) return () => {};
  synth.addEventListener("voiceschanged", listener);
  return () => synth.removeEventListener?.("voiceschanged", listener);
}

export interface SpeakOptions {
  /** A voice name from `listVoices`, or empty for the platform default. */
  voice: string;
  rate: number;
}

/**
 * Chromium collects an utterance that nothing references before it ends, and
 * then never fires `onend`; holding it here until it finishes is the known
 * workaround.
 */
const inFlight = new Set<WebUtterance>();

/**
 * Resolves when the utterance ends. It also resolves after a generous guard
 * time, because a browser that dropped the call for lack of user activation
 * fires nothing at all, and a queue waiting on that event would never move.
 * Rejects only when there is no speech synthesis here.
 */
export function speak(text: string, options: SpeakOptions): Promise<void> {
  const globals = web();
  const synth = globals?.speechSynthesis;
  const Utterance = globals?.SpeechSynthesisUtterance;
  if (synth === undefined || Utterance === undefined || !canSpeak()) {
    return Promise.reject(new Error("Speech synthesis is not available here."));
  }
  return new Promise<void>((resolve) => {
    const utterance = new Utterance(text);
    utterance.rate = options.rate;
    if (options.voice !== "") {
      const match = synth.getVoices().find((voice) => voice.name === options.voice);
      if (match !== undefined) utterance.voice = match;
    }
    let settled = false;
    const finish = () => {
      if (settled) return;
      settled = true;
      inFlight.delete(utterance);
      resolve();
    };
    utterance.onend = finish;
    utterance.onerror = finish;
    inFlight.add(utterance);
    setTimeout(finish, Math.max(8_000, text.length * 150));
    synth.speak(utterance);
  });
}

export function stopSpeaking(): void {
  web()?.speechSynthesis?.cancel();
}

export function canPlayAudio(): boolean {
  return typeof web()?.Audio === "function";
}

/**
 * One element for every playback, made on first use. WebKit unlocks the
 * *element* a gesture played, not the page, so reusing this one is what makes
 * `primeSpeech()` carry to the announcements that follow.
 */
let player: WebAudioElement | null = null;

/** Settles the playback in progress, so `stopAudio` need not strand its caller. */
let settlePlayer: (() => void) | null = null;

function audioPlayer(): WebAudioElement | null {
  const Audio = web()?.Audio;
  if (Audio === undefined) return null;
  if (player === null) player = new Audio();
  return player;
}

/** A 1 ms 8 kHz silence: enough to unlock playback, inaudible. */
const SILENT_WAV =
  "data:audio/wav;base64,UklGRiwAAABXQVZFZm10IBAAAAABAAEAQB8AAEAfAAABAAgAZGF0YQgAAACAgICAgICAgA==";

/**
 * Takes the user activation a browser grants for audio, in the caller's own
 * task.
 *
 * Chromium and WebKit allow audio only when a gesture asked for it, and the
 * permission belongs to the *task the gesture runs in* — which the real
 * delivery is never in, because it first awaits the settings and, on the `say`
 * engine, a render RPC. So every press handler calls this synchronously before
 * any await: it starts a silent clip on the element the announcer will reuse
 * and speaks an inaudible utterance, unlocking both engines. That is what
 * makes the documented "tap Test voice once" flow work.
 */
export function primeSpeech(): void {
  const globals = web();
  if (globals === null) return;
  const element = audioPlayer();
  if (element !== null && element.src === "") {
    element.src = SILENT_WAV;
    void element.play().catch(() => {});
  }
  const synth = globals.speechSynthesis;
  const Utterance = globals.SpeechSynthesisUtterance;
  if (synth !== undefined && Utterance !== undefined && !synth.speaking) {
    const silent = new Utterance(" ");
    silent.volume = 0;
    synth.speak(silent);
  }
}

/**
 * Plays audio the daemon rendered, handed over as a data URL. Resolves when it
 * ends; rejects when the browser refuses — a tab without user activation, a
 * format it cannot decode — so the caller can fall back to the browser voice.
 */
export function playAudio(dataUrl: string): Promise<void> {
  const element = audioPlayer();
  if (element === null) return Promise.reject(new Error("Audio playback is not available here."));
  return new Promise<void>((resolve, reject) => {
    let settled = false;
    const finish = (error: unknown) => {
      if (settled) return;
      settled = true;
      if (settlePlayer === settle) settlePlayer = null;
      element.onended = null;
      element.onerror = null;
      if (error === null) resolve();
      else reject(error instanceof Error ? error : new Error("The browser could not play the audio."));
    };
    const settle = () => finish(null);
    settlePlayer = settle;
    element.onended = settle;
    element.onerror = (event) => finish(event);
    element.src = dataUrl;
    element.play().catch((error: unknown) => finish(error));
  });
}

/** Ends the playback in progress, settling its caller rather than stranding it. */
export function stopAudio(): void {
  if (player === null) return;
  player.pause();
  const settle = settlePlayer;
  settlePlayer = null;
  settle?.();
}

/**
 * Whether anything here can make a sound from plugin code: either engine will
 * do. False on iOS and Android, where the host offers plugin code no audio
 * module at all — which is why every play control is *hidden* there rather
 * than left to fail when pressed.
 */
export function canPlaySpeech(): boolean {
  return canPlayAudio() || canSpeak();
}

/** The most a phone can do from plugin code. A no-op on web. */
export function vibrate(): void {
  if (Platform.OS !== "web") Vibration.vibrate();
}

export interface FindShortcutSubscription {
  isOpen(): boolean;
  /** Root element of the Herald screen; when hidden under another host or pushed screen, shortcuts pass through. */
  getRoot?: () => unknown;
  onAction(action: FindShortcutAction): void;
}

function isMacNavigator(nav: WebNavigator | undefined): boolean {
  const platform = nav?.userAgentData?.platform ?? nav?.platform ?? nav?.userAgent ?? "";
  return /mac/i.test(platform);
}

function isVisibleRoot(node: unknown, globals: WebGlobals): boolean {
  if (node === null || node === undefined || typeof node !== "object") return false;
  const element = node as WebElement;
  if (element.isConnected === false) return false;
  if (typeof element.getClientRects === "function" && element.getClientRects().length === 0) {
    return false;
  }
  if (typeof element.getBoundingClientRect === "function") {
    const rect = element.getBoundingClientRect();
    if (
      (typeof rect.width === "number" && rect.width <= 0) ||
      (typeof rect.height === "number" && rect.height <= 0)
    ) {
      return false;
    }
  }
  if (
    typeof element.closest === "function" &&
    element.closest('[aria-hidden="true"], [inert], [hidden]') !== null
  ) {
    return false;
  }
  if (
    typeof element.checkVisibility === "function" &&
    element.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true }) === false
  ) {
    return false;
  }
  if (typeof globals.getComputedStyle === "function") {
    const style = globals.getComputedStyle(element);
    if (
      style !== null &&
      style !== undefined &&
      (style.display === "none" ||
        style.visibility === "hidden" ||
        style.visibility === "collapse" ||
        style.opacity === "0" ||
        style.pointerEvents === "none")
    ) {
      return false;
    }
  }
  return true;
}

function hasBlockingOverlay(doc: WebDocument, target: unknown): boolean {
  if (target !== null && target !== undefined && typeof target === "object") {
    const el = target as WebElement;
    if (typeof el.closest === "function" && el.closest("#overlay-root") !== null) {
      return true;
    }
  }
  if (typeof doc.querySelector !== "function") return false;
  if (doc.querySelector('#overlay-root [aria-modal="true"], #overlay-root [role="dialog"]') !== null) {
    return true;
  }
  try {
    if (doc.querySelector(":popover-open") !== null) return true;
  } catch {
    // Older engines without `:popover-open` selector support.
  }
  return false;
}

/**
 * Listens for Cmd+F / Ctrl+F (and Escape / Cmd+G / F3 while find is open) at
 * the document capture phase on web and Electron. Capture phase matches
 * Paseo's own `ChatFind` so React Native Web inputs cannot swallow the shortcut.
 * Native gets a no-op.
 */
export function subscribeFindShortcuts(options: FindShortcutSubscription): () => void {
  const globals = web();
  const doc = globals?.document;
  if (
    globals === null ||
    doc === undefined ||
    typeof doc.addEventListener !== "function" ||
    typeof doc.removeEventListener !== "function"
  ) {
    return () => {};
  }

  const isMac = isMacNavigator(globals.navigator);
  const onKeyDown = (event: WebKeyboardEvent) => {
    if (typeof event.key !== "string") return;
    if (options.getRoot !== undefined && !isVisibleRoot(options.getRoot(), globals)) return;
    if (hasBlockingOverlay(doc, event.target)) return;

    const action = classifyFindShortcut(
      {
        key: event.key,
        metaKey: event.metaKey === true,
        ctrlKey: event.ctrlKey === true,
        shiftKey: event.shiftKey === true,
        altKey: event.altKey === true,
        defaultPrevented: event.defaultPrevented === true,
        isComposing: event.isComposing === true,
        ...(typeof event.keyCode === "number" ? { keyCode: event.keyCode } : {}),
      },
      isMac,
      options.isOpen(),
    );
    if (action === null) return;
    event.preventDefault?.();
    event.stopPropagation?.();
    options.onAction(action);
  };

  doc.addEventListener("keydown", onKeyDown, true);
  return () => doc.removeEventListener?.("keydown", onKeyDown, true);
}

interface WebScrollElement {
  addEventListener?(
    type: string,
    listener: (event: { readonly target?: unknown }) => void,
    options?: { passive?: boolean } | boolean,
  ): void;
  removeEventListener?(
    type: string,
    listener: (event: { readonly target?: unknown }) => void,
    options?: { passive?: boolean } | boolean,
  ): void;
}

/**
 * Listens for user-initiated scroll gestures on web (`wheel`, `touchmove`,
 * and scrollbar `pointerdown`) that React Native Web does not surface through
 * `ScrollView.onScrollBeginDrag`. Native gets a no-op.
 */
export function subscribeScrollUserIntent(
  scrollHandle: unknown,
  onUserScroll: () => void,
): () => void {
  if (Platform.OS !== "web") return () => {};
  if (scrollHandle === null || scrollHandle === undefined || typeof scrollHandle !== "object") {
    return () => {};
  }
  const scrollObj = scrollHandle as { getScrollableNode?: () => unknown };
  const rawNode =
    typeof scrollObj.getScrollableNode === "function" ? scrollObj.getScrollableNode() : scrollHandle;
  if (rawNode === null || rawNode === undefined || typeof rawNode !== "object") {
    return () => {};
  }
  const node = rawNode as WebScrollElement;
  if (typeof node.addEventListener !== "function" || typeof node.removeEventListener !== "function") {
    return () => {};
  }

  const onGesture = () => onUserScroll();
  const onPointerDown = (event: { readonly target?: unknown }) => {
    if (event.target === rawNode) onUserScroll();
  };

  const passive = { passive: true };
  node.addEventListener("wheel", onGesture, passive);
  node.addEventListener("touchmove", onGesture, passive);
  node.addEventListener("pointerdown", onPointerDown, passive);
  return () => {
    node.removeEventListener?.("wheel", onGesture, passive);
    node.removeEventListener?.("touchmove", onGesture, passive);
    node.removeEventListener?.("pointerdown", onPointerDown, passive);
  };
}

/** Focuses a TextInput handle, and selects its current text on web so typing replaces it. */
export function focusAndSelectInput(handle: unknown): void {
  if (handle === null || handle === undefined || typeof handle !== "object") return;
  const input = handle as { focus?: () => void; select?: () => void };
  input.focus?.();
  if (Platform.OS === "web") {
    input.select?.();
  }
}

export interface MeasuredRect {
  y: number;
  height: number;
}

interface WebMeasureElement {
  readonly isConnected?: boolean;
  readonly scrollTop?: unknown;
  getBoundingClientRect?(): { readonly top: number; readonly height: number };
}

/**
 * Measures the active highlighted match `<Text>` inside a `ScrollView` on the
 * web renderer, returning its top and height in the ScrollView's content
 * coordinates. Native gets `null` and uses `onLayout` / `onTextLayout` instead.
 */
export function measureMatchInScrollView(
  scrollHandle: unknown,
  matchHandle: unknown,
): MeasuredRect | null {
  if (Platform.OS !== "web") return null;
  if (
    scrollHandle === null ||
    scrollHandle === undefined ||
    typeof scrollHandle !== "object" ||
    matchHandle === null ||
    matchHandle === undefined ||
    typeof matchHandle !== "object"
  ) {
    return null;
  }
  const scrollObj = scrollHandle as { getScrollableNode?: () => unknown };
  const rawScrollNode =
    typeof scrollObj.getScrollableNode === "function" ? scrollObj.getScrollableNode() : scrollHandle;
  if (rawScrollNode === null || rawScrollNode === undefined || typeof rawScrollNode !== "object") {
    return null;
  }
  const scrollNode = rawScrollNode as WebMeasureElement;
  const matchNode = matchHandle as WebMeasureElement;
  if (scrollNode.isConnected === false || matchNode.isConnected === false) return null;
  if (
    typeof scrollNode.getBoundingClientRect !== "function" ||
    typeof matchNode.getBoundingClientRect !== "function"
  ) {
    return null;
  }
  const scrollTop = typeof scrollNode.scrollTop === "number" && Number.isFinite(scrollNode.scrollTop)
    ? scrollNode.scrollTop
    : 0;
  const scrollRect = scrollNode.getBoundingClientRect();
  const matchRect = matchNode.getBoundingClientRect();
  if (!Number.isFinite(scrollRect.top) || !Number.isFinite(matchRect.top)) return null;
  const y = scrollTop + (matchRect.top - scrollRect.top);
  const height = Number.isFinite(matchRect.height) && matchRect.height > 0 ? matchRect.height : 0;
  return { y: Math.max(0, y), height };
}
