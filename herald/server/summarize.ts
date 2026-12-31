/**
 * One summary is one short-lived Paseo agent: created as a delegated child of
 * the agent it describes, so it shows under that agent's subagent track rather
 * than as a tab of its own, and archived by the daemon the moment its single
 * turn ends (`autoArchive`).
 *
 * The SDK cannot mark an agent internal, so this helper is visible and fires
 * this plugin's own hooks. `HELPER_TITLE` is one of the two things
 * `server/hooks.ts` uses to recognise and ignore it; the id reported through
 * `onHelperCreated` is the other.
 *
 * Visible also means it stays in the user's history, which is why `retire`
 * deletes it outright when the config asks — see `server/cleanup.ts`.
 */
import type { PaseoApi } from "./host-types";
import {
  DEFAULT_SUMMARIZER_FALLBACKS,
  DEFAULT_SUMMARY_PROMPT,
  MAX_SUMMARIZER_FALLBACKS,
  normalizeProviderModel,
  type AttentionReason,
  type PromptPlaceholder,
} from "../shared/herald";
import { HELPER_LABELS, deleteAgent } from "./cleanup";
import {
  mergeCandidateChains,
  readPaseoFallbackProviders,
  type ProviderHealthSnapshot,
  type ProviderHealthTracker,
  type SummarizerFailureKind,
} from "./provider-health";
import { displayName, firstWords, plainText } from "./timeline";

export const HELPER_TITLE = "Herald summary";

/** Enough of a final message for a summary; the rest is never what the user needs to hear. */
const MAX_OUTPUT_CHARS = 6000;
const MAX_USER_CHARS = 600;

export interface SummaryRequest {
  agent: { id: string; workspaceId: string | null; workspaceTitle: string | null; cwd: string; title: string | null };
  reason: AttentionReason;
  headline: string;
  detail: string | null;
  /** What the agent said after the user's last message; empty for a pause. */
  output: string;
  lastUser: string | null;
}

export interface SummarizerDeps {
  paseo: PaseoApi;
  /** `provider/model`, as the SDK takes it. */
  provider: string;
  /** Tried in order after provider-level failures on `provider`. */
  fallbackProviders?: readonly string[];
  /** Shared health tracker for cooldowns and Paseo pre-flight checks. */
  health?: ProviderHealthTracker;
  /**
   * Append Paseo's `metadataGeneration.providers` entries after the explicit
   * fallbacks. Off unless `summarizer.inheritMetadataProviders` is on, so an
   * update never sends work to a provider the user did not choose.
   */
  inheritMetadataProviders?: boolean;
  /**
   * Aborted when the summary is no longer wanted: the agent was archived or
   * started a new turn, or the plugin unloaded. The chain stops, and the helper
   * being waited on is put away.
   */
  signal?: AbortSignal;
  /** Optional observer invoked whenever a candidate fails (for alerting/metrics). */
  onProviderFailure?: (info: { provider: string; kind: SummarizerFailureKind; detail: string }) => void;
  /** One deadline for the whole failover chain, not for each provider. */
  timeoutMs: number;
  /** The user's prompt template. Blank or absent means the default one. */
  prompt?: string;
  /** Called as soon as the helper exists, before its first turn can end. */
  onHelperCreated?: (helperId: string) => void;
  /** Delete the helper when it is done, rather than leaving an archived session behind. */
  deleteHelper?: boolean;
  /** How to delete it. The real one shells out to the `paseo` CLI; tests pass their own. */
  deleteAgent?: (agentId: string) => Promise<void>;
}

export interface Summary {
  text: string;
  model: string;
}

const SUMMARY_OUTPUT_SCHEMA = {
  type: "object",
  properties: {
    speech: {
      type: "string",
      description: "One or two spoken sentences, under 35 words, plain text.",
    },
  },
  required: ["speech"],
  additionalProperties: false,
} as const;

/** Everything the helper wrote in code fences, with the fences and language tags removed. */
function stripFences(text: string): string {
  return text.replace(/```[a-zA-Z0-9_-]*\s*([\s\S]*?)```/g, "$1").trim();
}

/**
 * The sentence inside the helper's JSON: the `speech` property the schema
 * asks for, or — because a model has been seen answering under `spoken` —
 * whatever the first non-empty string property is.
 */
function sentenceIn(json: unknown): string | null {
  if (typeof json !== "object" || json === null || Array.isArray(json)) return null;
  const record = json as Record<string, unknown>;
  const preferred = record.speech;
  if (typeof preferred === "string" && preferred.trim() !== "") return preferred;
  for (const value of Object.values(record)) {
    if (typeof value === "string" && value.trim() !== "") return value;
  }
  return null;
}

function describeReason(reason: AttentionReason): string {
  switch (reason) {
    case "question":
      return "The agent has paused to ask the user a question.";
    case "plan":
      return "The agent has written a plan and is waiting for the user to approve it.";
    case "permission":
      return "The agent has paused for permission to do something.";
    case "finished":
      return "The agent finished its turn and is waiting for the user.";
    case "error":
      return "The agent's turn failed with an error.";
    case "canceled":
      return "The agent's turn was interrupted.";
  }
}

function clip(text: string, max: number): string {
  return text.length <= max ? text : `${text.slice(0, max)}\n[…truncated]`;
}

function basename(path: string): string {
  const parts = path.split("/").filter((part) => part !== "");
  return parts[parts.length - 1] ?? path;
}

/** What each `{{placeholder}}` is worth for one event. Empty means "not there for this one". */
export function promptValues(request: SummaryRequest): Record<PromptPlaceholder, string> {
  const name = displayName({ workspaceTitle: request.agent.workspaceTitle, agentTitle: request.agent.title }) ?? "an agent";
  const folder = basename(request.agent.cwd);
  return {
    agent: name,
    workspace: request.agent.workspaceTitle?.trim() || folder,
    folder,
    event: describeReason(request.reason),
    headline: request.headline.trim(),
    detail: request.detail?.trim() ?? "",
    request: request.lastUser === null ? "" : clip(request.lastUser.trim(), MAX_USER_CHARS),
    output: request.output.trim() === "" ? "" : clip(request.output.trim(), MAX_OUTPUT_CHARS),
  };
}

/**
 * The user's template with this event's values in it.
 *
 * Two rules, both of them things the settings screen tells the user:
 *
 * - **A line whose placeholder is empty for this event is left out whole.**
 *   That is what keeps `Detail: {{detail}}` from reaching the model as a bare
 *   `Detail:` when the event carries none, without the template needing any
 *   notion of a conditional. Runs of blank lines left behind are collapsed.
 * - **A name we do not know is left exactly as typed**, so a prompt that talks
 *   about `{{ }}` for its own reasons is not quietly mangled.
 */
export function renderPrompt(template: string, values: Readonly<Record<string, string>>): string {
  const kept: string[] = [];
  for (const line of template.split("\n")) {
    let missing = false;
    const rendered = line.replace(/\{\{\s*([a-zA-Z][a-zA-Z0-9_]*)\s*\}\}/g, (whole, name: string) => {
      const value = values[name];
      if (value === undefined) return whole;
      if (value === "") missing = true;
      return value;
    });
    if (missing) continue;
    if (rendered.trim() === "" && kept[kept.length - 1]?.trim() === "") continue;
    kept.push(rendered);
  }
  return kept.join("\n").trim();
}

export function buildPrompt(request: SummaryRequest, template?: string): string {
  const chosen = template?.trim() === "" || template === undefined ? DEFAULT_SUMMARY_PROMPT : template;
  return renderPrompt(chosen, promptValues(request));
}

/**
 * `outputSchema` is a request, not a guarantee: against a live daemon Claude
 * has returned the object inside a ```json fence, and once under a key of its
 * own choosing. So: fences off, then the JSON object anywhere in the text,
 * then any string in it; and a model that wrote plain prose instead is still
 * worth hearing, so that is the last resort rather than a failure.
 */
export function parseSummaryText(lastMessage: string | null): string {
  const raw = lastMessage?.trim() ?? "";
  if (raw === "") throw new Error("The summary agent returned nothing.");
  const unfenced = stripFences(raw);
  const candidates = [unfenced];
  const braces = unfenced.match(/\{[\s\S]*\}/);
  if (braces !== null && braces[0] !== unfenced) candidates.push(braces[0]);
  for (const candidate of candidates) {
    try {
      const sentence = sentenceIn(JSON.parse(candidate));
      if (sentence !== null) return plainText(sentence);
    } catch {
      // Not JSON; try the next candidate.
    }
  }
  return firstWords(unfenced, 45);
}

/** Enough of a helper to put it away. Projected rather than imported: see `host-types`. */
interface RetirableHelper {
  id: string;
  archive: () => Promise<unknown>;
}

/**
 * The helper's last rites, fire-and-forget: nothing the caller wants is still
 * coming from it, and the summary should not wait on a child process.
 *
 * A delete covers an archive — the CLI interrupts the agent first — so it is
 * tried on its own, and the archive is what happens when it is switched off or
 * fails. `archive` is true only where the daemon has not already done it:
 * `autoArchive` fires on a finished turn and on nothing else.
 */
class TerminalSummarizerError extends Error {
  constructor(message: string, cause?: unknown) {
    super(message, cause === undefined ? undefined : { cause });
    this.name = "TerminalSummarizerError";
  }
}

/** Single-line, control-character-free diagnostic text bounded to `maxChars`. */
export function sanitizeDiagnostic(value: string, maxChars = 120): string {
  const collapsed = value
    .replace(/[\r\n\t\u2028\u2029]+/g, " ")
    .replace(/[\u0000-\u001f\u007f-\u009f]+/g, "")
    .replace(/ {2,}/g, " ")
    .trim();
  if (maxChars <= 0) return "";
  if (collapsed.length <= maxChars) return collapsed;
  return `${collapsed.slice(0, maxChars - 1)}…`;
}

/**
 * Validated, de-duplicated provider chain: primary first (strictly validated;
 * never silently dropped), then up to `MAX_SUMMARIZER_FALLBACKS` valid fallbacks.
 */
export function summarizerProviderChain(primary: string, fallbacks: readonly string[] = []): string[] {
  const normalizedPrimary = normalizeProviderModel(primary);
  if (normalizedPrimary === null) {
    throw new TerminalSummarizerError('Invalid primary summary model; expected "provider/model" format.');
  }
  const chain: string[] = [normalizedPrimary];
  const seen = new Set<string>([normalizedPrimary]);
  for (const candidate of fallbacks) {
    if (chain.length >= 1 + MAX_SUMMARIZER_FALLBACKS) break;
    const normalized = normalizeProviderModel(candidate);
    if (normalized === null || seen.has(normalized)) continue;
    seen.add(normalized);
    chain.push(normalized);
  }
  return chain;
}

const TERMINAL_ERROR_CODES = new Set([
  "authentication_error",
  "unauthorized",
  "unauthenticated",
  "invalid_api_key",
  "invalid_auth",
  "auth_error",
  "forbidden",
  "permission_denied",
  "access_denied",
  "insufficient_permissions",
  "insufficient_scope",
  "tool_permission_denied",
  "401",
  "403",
]);

const QUOTA_ERROR_CODES = new Set([
  "rate_limit_error",
  "rate_limit_exceeded",
  "rate_limited",
  "too_many_requests",
  "insufficient_quota",
  "quota_exceeded",
  "resource_exhausted",
  "billing_hard_limit_reached",
  "billing_not_active",
  "credit_balance_too_low",
  "payment_required",
  "spend_limit_reached",
  "usage_limit_exceeded",
  "over_quota",
  "429",
  "402",
]);

const TERMINAL_UNDERSCORE_CODES = [
  "authentication_error",
  "invalid_api_key",
  "invalid_auth",
  "auth_error",
  "permission_denied",
  "access_denied",
  "insufficient_permissions",
  "insufficient_scope",
  "tool_permission_denied",
].join("|");

const QUOTA_UNDERSCORE_CODES = [
  "rate_limit_error",
  "rate_limit_exceeded",
  "rate_limited",
  "too_many_requests",
  "insufficient_quota",
  "quota_exceeded",
  "resource_exhausted",
  "billing_hard_limit_reached",
  "billing_not_active",
  "credit_balance_too_low",
  "payment_required",
  "spend_limit_reached",
  "usage_limit_exceeded",
  "over_quota",
].join("|");

const MASKED_SPAN_SENTINEL = "\u001f";
const KEY_START = String.raw`(?:^|[\s{,(\[])`;
const VALUE_END = String.raw`(?=$|[\s,}\])!;:])`;
const TERMINAL_KEY_START = String.raw`(?:^|[\s{,(\[\u001f])`;
const TERMINAL_VALUE_END = String.raw`(?=$|[\s,}\])!;:\u001f])`;
const STATUS_KEYS = String.raw`http(?:\/\d(?:\.\d)?)?|status(?:[ _-]?code)?|http[ _-]?status|error(?:[ _-]?code)?|code`;
const CODE_KEYS = String.raw`code|error(?:[ _-]?code)?|type|reason|status`;

function quotedOrBare(inner: string): string {
  return String.raw`(?:"(?:${inner})"|'(?:${inner})'|(?:${inner}))`;
}

function keyValuePattern(
  keys: string,
  values: string,
  keyStart = KEY_START,
  valueEnd = VALUE_END,
): string {
  return String.raw`${keyStart}${quotedOrBare(keys)}[ \t]*[:=][ \t]*${quotedOrBare(values)}${valueEnd}`;
}

const AUTH_OR_PERMISSION_RE = new RegExp(
  [
    keyValuePattern(STATUS_KEYS, "401|403", TERMINAL_KEY_START, TERMINAL_VALUE_END),
    String.raw`${TERMINAL_KEY_START}(?:http(?:\/\d(?:\.\d)?)?|status(?:[ \t]+code)?|error(?:[ \t]+code)?)[ \t]+(?:401|403)${TERMINAL_VALUE_END}`,
    String.raw`\b(?:401\s+unauthorized|403\s+forbidden)\b`,
    keyValuePattern(
      CODE_KEYS,
      `${TERMINAL_UNDERSCORE_CODES}|unauthorized|unauthenticated|forbidden`,
      TERMINAL_KEY_START,
      TERMINAL_VALUE_END,
    ),
    String.raw`(?:^|[^a-z0-9_-])(?:${TERMINAL_UNDERSCORE_CODES})(?=$|[^a-z0-9_-])`,
    String.raw`\b(?:unauthorized|unauthenticated|forbidden)\b`,
    String.raw`\bpermission(?:s)?\s+denied\b|\baccess\s+denied\b`,
    String.raw`\binsufficient\s+(?:permissions?|privileges?|scopes?|roles?|access)\b`,
    String.raw`\b(?:invalid|missing|expired|revoked)\s+(?:api[\s-]+key|token|credentials?|auth(?:entication)?)\b`,
    String.raw`\bapi[\s-]+key\s+(?:is\s+)?(?:invalid|expired|revoked|missing)\b`,
    String.raw`\b(?:authentication|authorization)\s+(?:failed|error|required)\b`,
    String.raw`\bnot\s+(?:authorized|permitted)\b|\bfailed\s+to\s+authenticate\b`,
    String.raw`\btried\s+to\s+use\s+a\s+tool\b`,
  ].join("|"),
  "i",
);

const QUOTA_FAILURE_RE = new RegExp(
  [
    String.raw`\b429\s+too\s+many\s+requests\b|\btoo\s+many\s+requests\b`,
    keyValuePattern(STATUS_KEYS, "429|402"),
    String.raw`${KEY_START}(?:http(?:\/\d(?:\.\d)?)?|status(?:[ \t]+code)?|error(?:[ \t]+code)?)[ \t]+(?:429|402)${VALUE_END}`,
    keyValuePattern(CODE_KEYS, QUOTA_UNDERSCORE_CODES),
    String.raw`^\s*(?:(?:(?:api|http|rpc|grpc|provider)\s+)?error[ \t]*[:\-][ \t]*|(?:429|402)[ \t]+)?(?:${QUOTA_UNDERSCORE_CODES})(?:[ \t]*:|[ \t]+-[ \t]|[ \t]*$)`,
    String.raw`\bresource[\s-]+exhausted\b`,
    String.raw`\brate[\s-]+limited\b|\brate[\s-]+limit[\s-]+(?:exceeded|reached|hit|error)\b`,
    String.raw`\b(?:hit|reached|exceeded|over)\s+(?:(?:your|the)\s+)?rate[\s-]+limits?\b`,
    String.raw`\b(?:weekly|daily|monthly|hourly|usage|spend|spending|credit)\s+limit\s+(?:reached|exceeded|hit)\b`,
    String.raw`\b(?:hit|reached|exceeded|over)\s+(?:(?:your|the)\s+)?(?:weekly|daily|monthly|hourly|usage|spend|spending|credit)\s+limit\b`,
    String.raw`\bspend[\s-]+cap\s+(?:reached|exceeded|hit)\b|\b(?:hit|reached|exceeded|over)\s+(?:(?:your|the)\s+)?spend[\s-]+cap\b`,
    String.raw`\b(?:quota\s+(?:exceeded|exhausted|depleted|reached)|exceeded\s+(?:your\s+)?(?:current\s+)?quota|over[\s-]+quota|out\s+of\s+quota|insufficient[\s-]+quota)\b`,
    String.raw`\bout\s+of\s+(?:usage\s+)?credits?\b|\binsufficient\s+(?:credits?|funds?|balance)\b`,
    String.raw`\bcredit\s+balance\s+(?:is\s+)?(?:too\s+low|exhausted|empty|zero)\b|\bno\s+(?:remaining\s+)?(?:usage\s+)?credits?\b`,
    String.raw`\badd\s+a\s+payment\s+method\b|\bpayment\s+required\b`,
    String.raw`\bbilling\s+(?:hard\s+)?limit\s+(?:reached|exceeded|hit)\b|\bbilling\s+(?:not\s+active|inactive|disabled|suspended|past\s+due|required)\b`,
    String.raw`\baccount\s+(?:is\s+)?(?:out\s+of\s+credits?|over\s+budget|suspended\s+for\s+billing)\b`,
  ].join("|"),
  "i",
);

const MAX_ERROR_CAUSE_DEPTH = 4;
const MAX_CLASSIFY_MESSAGE_CHARS = 8192;
const MAX_JSON_SCAN_CHARS = MAX_CLASSIFY_MESSAGE_CHARS;
const MAX_EMBEDDED_JSON_OBJECTS = 4;
const MAX_TEXT_SCANS_PER_NODE = 8;

interface ErrorChainResult {
  nodes: unknown[];
  truncated: boolean;
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function collectErrorChain(error: unknown): ErrorChainResult {
  const nodes: unknown[] = [];
  const seen = new Set<unknown>();
  let current: unknown = error;
  while (current !== undefined && current !== null) {
    if (typeof current === "object") {
      if (seen.has(current)) return { nodes, truncated: false };
      seen.add(current);
    }
    if (nodes.length >= MAX_ERROR_CAUSE_DEPTH) {
      return { nodes, truncated: true };
    }
    nodes.push(current);
    current = asRecord(current)?.cause;
  }
  return { nodes, truncated: false };
}

interface EmbeddedJsonScan {
  objects: Record<string, unknown>[];
  remainingText: string;
  truncated: boolean;
}

const SIMPLE_PLACEHOLDER_RE = /^\{[A-Za-z0-9._-]+\}$/;

function extractEmbeddedJsonObjects(text: string, maxObjects = MAX_EMBEDDED_JSON_OBJECTS): EmbeddedJsonScan {
  if (maxObjects <= 0) {
    return text.includes("{")
      ? { objects: [], remainingText: "", truncated: true }
      : { objects: [], remainingText: text, truncated: false };
  }
  const objects: Record<string, unknown>[] = [];
  const replacedSpans: Array<[number, number]> = [];
  const limit = Math.min(text.length, MAX_JSON_SCAN_CHARS);
  let depth = 0;
  let start = -1;
  let inString = false;
  let escaped = false;
  for (let i = 0; i < limit; i++) {
    const ch = text[i];
    if (depth > 0) {
      if (inString) {
        if (escaped) escaped = false;
        else if (ch === "\\") escaped = true;
        else if (ch === '"') inString = false;
        continue;
      }
      if (ch === '"') {
        inString = true;
        continue;
      }
      if (ch === "{") {
        depth += 1;
        continue;
      }
      if (ch === "}") {
        depth -= 1;
        if (depth === 0 && start !== -1) {
          const span = text.slice(start, i + 1);
          try {
            const parsed = asRecord(JSON.parse(span));
            if (parsed === null) {
              return { objects, remainingText: "", truncated: true };
            }
            objects.push(parsed);
            replacedSpans.push([start, i + 1]);
            if (objects.length >= maxObjects) {
              if (text.indexOf("{", i + 1) !== -1) {
                return { objects, remainingText: "", truncated: true };
              }
              start = -1;
              break;
            }
          } catch {
            // Fail closed on ambiguous/malformed object-shaped spans so metadata
            // inside invalid JSON cannot leak into raw field regexes; allow only
            // benign single-token placeholders like `{user_id}` or `{model}`,
            // masked as opaque sentinels without consuming `maxObjects`.
            if (!SIMPLE_PLACEHOLDER_RE.test(span)) {
              return { objects, remainingText: "", truncated: true };
            }
            replacedSpans.push([start, i + 1]);
          }
          start = -1;
        }
      }
      continue;
    }
    if (ch === "{") {
      depth = 1;
      start = i;
      inString = false;
      escaped = false;
    }
  }
  if (depth > 0) {
    return { objects, remainingText: "", truncated: true };
  }
  if (replacedSpans.length === 0) {
    return { objects, remainingText: text, truncated: false };
  }
  const parts: string[] = [];
  let offset = 0;
  for (const [spanStart, spanEnd] of replacedSpans) {
    if (spanStart > offset) parts.push(text.slice(offset, spanStart));
    parts.push(MASKED_SPAN_SENTINEL);
    offset = spanEnd;
  }
  if (offset < text.length) parts.push(text.slice(offset));
  return { objects, remainingText: parts.join(""), truncated: false };
}

function parseHttpStatus(value: unknown): number | null {
  if (typeof value === "number" && Number.isInteger(value)) return value;
  if (typeof value === "string") {
    const trimmed = value.trim();
    if (/^\d{3}$/.test(trimmed)) return Number(trimmed);
  }
  return null;
}

function recognizedEnvelopes(node: unknown): Record<string, unknown>[] {
  const record = asRecord(node);
  if (record === null) return [];
  const envelopes: Record<string, unknown>[] = [record];
  const response = asRecord(record.response);
  if (response !== null) envelopes.push(response);
  const nestedError = asRecord(record.error);
  if (nestedError !== null) envelopes.push(nestedError);
  const responseError = asRecord(response?.error);
  if (responseError !== null) envelopes.push(responseError);
  return envelopes;
}

function extractStatuses(node: unknown): number[] {
  const statuses: number[] = [];
  for (const env of recognizedEnvelopes(node)) {
    const candidates = [
      env.status,
      env.statusCode,
      env.status_code,
      env["status-code"],
      env.httpStatus,
      env.http_status,
      env["http-status"],
      env.http,
      env.code,
      env.errorCode,
      env.error_code,
      env["error-code"],
      env.error,
    ];
    for (const candidate of candidates) {
      const parsed = parseHttpStatus(candidate);
      if (parsed !== null) statuses.push(parsed);
    }
  }
  return statuses;
}

function extractCodes(node: unknown): string[] {
  const codes: string[] = [];
  for (const env of recognizedEnvelopes(node)) {
    const candidates = [
      env.code,
      env.errorCode,
      env.error_code,
      env["error-code"],
      env.type,
      env.reason,
      env.status,
      env.error,
    ];
    for (const candidate of candidates) {
      if (typeof candidate === "string") {
        const normalized = candidate.trim().toLowerCase();
        if (normalized !== "") codes.push(normalized);
      }
    }
  }
  return codes;
}

function extractMessage(node: unknown): string {
  if (node instanceof Error) return node.message;
  if (typeof node === "string") return node;
  const record = asRecord(node);
  if (record !== null && typeof record.message === "string") return record.message;
  return String(node);
}

function extractNestedStructuredMessages(record: Record<string, unknown>): string[] {
  const messages: string[] = [];
  if (typeof record.error === "string") {
    messages.push(record.error);
  } else {
    const nestedError = asRecord(record.error);
    if (nestedError !== null && typeof nestedError.message === "string") messages.push(nestedError.message);
  }
  const response = asRecord(record.response);
  if (response !== null) {
    if (typeof response.message === "string") messages.push(response.message);
    if (typeof response.error === "string") {
      messages.push(response.error);
    } else {
      const responseError = asRecord(response.error);
      if (responseError !== null && typeof responseError.message === "string") messages.push(responseError.message);
    }
  }
  return messages;
}

function extractStructuredMessages(record: Record<string, unknown>): string[] {
  const messages: string[] = [];
  if (typeof record.message === "string") messages.push(record.message);
  messages.push(...extractNestedStructuredMessages(record));
  return messages;
}

const CALLER_NOT_FOUND_RE = /\bcaller\s+agent\b.*\bnot\s+found\b|\bunknown\s+agent\b/i;
/** Paseo's own errors about the workspace: no provider can place a helper there. */
const WORKSPACE_UNAVAILABLE_RE = /\bworkspace\b.*\b(?:has no available directory|is not active)\b/i;
const SESSION_LIMIT_RE = /\bsession\s+limit\b/i;
const OAUTH_EXPIRED_RE = /\boauth\b.*\bexpired\b|\bexpired\b.*\boauth\b/i;
const TIMEOUT_FAILURE_RE = /\btimed?\s*out\b|\bstatus timeout\b|\bdeadline exceeded\b/i;
const EMPTY_FAILURE_RE = /\breturned nothing\b/i;
const UNAVAILABLE_FAILURE_RE =
  /\bprovider\s+(?:is\s+)?unavailable\b|\bprovider\s+(?:"[^"]*"|'[^']*'|\S+)\s+is\s+disabled\b|\bnot available\b|\bnot enabled\b|\bspawn\b.*\bENOENT\b|\bECONNREFUSED\b/i;

/** Below this much remaining time, starting another helper is not worth it. */
const MIN_ATTEMPT_MS = 1;

/**
 * Rejects when `ms` passes, even if `waitForFinish` does not honour its own
 * timeout, so one attempt cannot run past the chain's deadline.
 */
function withAttemptTimeout<T>(promise: Promise<T>, ms: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => reject(new Error(`The summary agent timed out after ${Math.max(0, Math.round(ms))} ms.`)), Math.max(0, ms));
  });
  return Promise.race([promise, timeout]).finally(() => {
    if (timer !== undefined) clearTimeout(timer);
  });
}

class SummarizerCancelledError extends TerminalSummarizerError {
  constructor() {
    super("The summary was cancelled because it is no longer needed.");
    this.name = "SummarizerCancelledError";
  }
}

/** Resolves with `promise`, or rejects as soon as `signal` aborts. */
function untilAborted<T>(promise: Promise<T>, signal: AbortSignal | undefined): Promise<T> {
  if (signal === undefined) return promise;
  if (signal.aborted) return Promise.reject(new SummarizerCancelledError());
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(new SummarizerCancelledError());
    signal.addEventListener("abort", onAbort, { once: true });
    promise.then(resolve, reject).finally(() => signal.removeEventListener("abort", onAbort));
  });
}

/** Runs `work` but gives up with `fallback` after `ms`, or when `signal` aborts. */
async function withinDeadline<T>(work: Promise<T>, ms: number, fallback: T, signal?: AbortSignal): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<T>((resolve) => {
    timer = setTimeout(() => resolve(fallback), Math.max(0, ms));
  });
  try {
    return await Promise.race([untilAborted(work, signal).catch(() => fallback), timeout]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

function inspectErrorNodes(error: unknown): {
  nodes: unknown[];
  truncated: boolean;
  inspected: Array<{
    node: unknown;
    structured: unknown[];
    textsToMatch: string[];
  }>;
} | null {
  const { nodes, truncated } = collectErrorChain(error);
  if (truncated) return null;
  const inspected: Array<{
    node: unknown;
    structured: unknown[];
    textsToMatch: string[];
  }> = [];
  for (const node of nodes) {
    const nodeRecord = asRecord(node);
    const pendingTexts: string[] = [
      extractMessage(node),
      ...(nodeRecord === null ? [] : extractNestedStructuredMessages(nodeRecord)),
    ];
    const structured: unknown[] = [node];
    const textsToMatch: string[] = [];
    let parsedCount = 0;
    let scannedCount = 0;
    while (pendingTexts.length > 0) {
      if (scannedCount >= MAX_TEXT_SCANS_PER_NODE) return null;
      const text = pendingTexts.shift();
      if (text === undefined) break;
      scannedCount += 1;
      if (text.length > MAX_CLASSIFY_MESSAGE_CHARS) return null;
      const extracted = extractEmbeddedJsonObjects(text, MAX_EMBEDDED_JSON_OBJECTS - parsedCount);
      if (extracted.truncated) return null;
      parsedCount += extracted.objects.length;
      textsToMatch.push(extracted.remainingText);
      for (const obj of extracted.objects) {
        structured.push(obj);
        pendingTexts.push(...extractStructuredMessages(obj));
      }
    }
    inspected.push({ node, structured, textsToMatch });
  }
  return { nodes, truncated, inspected };
}

/**
 * Classifies a summarizer failure so Herald can fail over on every
 * provider-level error (OAuth/auth, quota/billing, timeout, empty reply,
 * unavailable provider, or runtime error) while keeping request-local errors
 * (`TerminalSummarizerError`) terminal.
 */
export function classifySummarizerFailure(error: unknown): SummarizerFailureKind {
  const { nodes } = collectErrorChain(error);
  if (nodes.some((node) => node instanceof TerminalSummarizerError)) return "terminal";
  const message = nodes.map(extractMessage).join(" ");
  if (CALLER_NOT_FOUND_RE.test(message)) return "terminal";
  if (WORKSPACE_UNAVAILABLE_RE.test(message)) return "terminal";

  const parsed = inspectErrorNodes(error);
  if (parsed !== null) {
    for (const entry of parsed.inspected) {
      for (const item of entry.structured) {
        if (extractStatuses(item).some((status) => status === 401 || status === 403)) return "auth";
        if (extractCodes(item).some((code) => TERMINAL_ERROR_CODES.has(code))) return "auth";
      }
      if (entry.textsToMatch.some((text) => AUTH_OR_PERMISSION_RE.test(text))) return "auth";
    }
    for (const entry of parsed.inspected) {
      for (const item of entry.structured) {
        if (extractStatuses(item).some((status) => status === 429 || status === 402)) return "quota";
        if (extractCodes(item).some((code) => QUOTA_ERROR_CODES.has(code))) return "quota";
      }
      if (entry.textsToMatch.some((text) => QUOTA_FAILURE_RE.test(text))) return "quota";
    }
  }

  if (AUTH_OR_PERMISSION_RE.test(message) || OAUTH_EXPIRED_RE.test(message)) return "auth";
  if (QUOTA_FAILURE_RE.test(message) || SESSION_LIMIT_RE.test(message)) return "quota";
  if (TIMEOUT_FAILURE_RE.test(message)) return "timeout";
  if (EMPTY_FAILURE_RE.test(message)) return "empty";
  if (UNAVAILABLE_FAILURE_RE.test(message)) return "unavailable";
  return "error";
}

export function isRetryableSummarizerFailure(error: unknown): boolean {
  return classifySummarizerFailure(error) !== "terminal";
}

/**
 * True only when the helper failed for explicit pool exhaustion, billing, or
 * rate limiting. Authentication, authorization, and tool-permission failures
 * return `false`. Fails closed when the cause chain, message length, embedded
 * JSON count, or per-node text scans exceed their bounds.
 */
export function isSummarizerQuotaFailure(error: unknown): boolean {
  const parsed = inspectErrorNodes(error);
  if (parsed === null) return false;
  // Pass 1: auth/permission/terminal errors anywhere in the cause chain or embedded JSON win.
  for (const entry of parsed.inspected) {
    if (entry.node instanceof TerminalSummarizerError) return false;
    for (const item of entry.structured) {
      if (extractStatuses(item).some((status) => status === 401 || status === 403)) return false;
      if (extractCodes(item).some((code) => TERMINAL_ERROR_CODES.has(code))) return false;
    }
    if (entry.textsToMatch.some((text) => AUTH_OR_PERMISSION_RE.test(text))) return false;
  }
  // Pass 2: explicit quota/billing/rate-limit status, code, or exhaustion phrase.
  for (const entry of parsed.inspected) {
    for (const item of entry.structured) {
      if (extractStatuses(item).some((status) => status === 429 || status === 402)) return true;
      if (extractCodes(item).some((code) => QUOTA_ERROR_CODES.has(code))) return true;
    }
    if (entry.textsToMatch.some((text) => QUOTA_FAILURE_RE.test(text))) return true;
  }
  return false;
}

async function retire(helper: RetirableHelper, deps: SummarizerDeps, archive: boolean): Promise<void> {
  if (deps.deleteHelper === true) {
    try {
      await (deps.deleteAgent ?? deleteAgent)(helper.id);
      return;
    } catch (error) {
      console.error(`[herald] could not delete summary helper ${helper.id}:`, error);
    }
  }
  if (archive) await helper.archive().catch(() => {});
}

async function summarizeWithProvider(
  request: SummaryRequest,
  deps: SummarizerDeps,
  provider: string,
  attemptTimeoutMs: number,
): Promise<Summary> {
  if (request.agent.workspaceId === null) {
    throw new TerminalSummarizerError("The agent has no workspace, so there is nowhere to place a summary helper.");
  }
  const workspace = deps.paseo.workspaces.ref(request.agent.workspaceId);
  const helper = await workspace.agents.create({
    config: { provider },
    parent: request.agent.id,
    title: HELPER_TITLE,
    autoArchive: true,
    outputSchema: SUMMARY_OUTPUT_SCHEMA as unknown as Record<string, unknown>,
    prompt: buildPrompt(request, deps.prompt),
    labels: HELPER_LABELS,
  });
  try {
    deps.onHelperCreated?.(helper.id);
    let result: Awaited<ReturnType<typeof helper.waitForFinish>>;
    try {
      result = await untilAborted(withAttemptTimeout(helper.waitForFinish(attemptTimeoutMs), attemptTimeoutMs), deps.signal);
    } catch (error) {
      if (error instanceof SummarizerCancelledError) void retire(helper, deps, true);
      throw error;
    }
    if (result.status === "permission") {
      // The prompt forbids tools; a helper that asks anyway is answered so it
      // does not sit in the subagent track waiting forever, then given up on.
      const pending = result.final?.pendingPermissions ?? [];
      try {
        await Promise.all(
          pending.map((request) =>
            helper.respondToPermission({
              requestId: request.id,
              response: { behavior: "deny", message: "Herald summaries must not use tools.", interrupt: true },
            }),
          ),
        );
      } catch (denyError) {
        throw new TerminalSummarizerError(
          denyError instanceof Error ? denyError.message : String(denyError),
          denyError,
        );
      }
      throw new TerminalSummarizerError("The summary agent tried to use a tool.");
    }
    if (result.status !== "idle") {
      throw new Error(result.error ?? `The summary agent ended with status ${result.status}.`);
    }
    const summary = { text: parseSummaryText(result.lastMessage), model: provider };
    // The turn finished, so autoArchive has it; only a delete is left to do.
    void retire(helper, deps, false);
    return summary;
  } catch (error) {
    // autoArchive only fires on a finished turn; a helper that timed out or
    // was denied is still there and has to be put away by hand.
    void retire(helper, deps, true);
    throw error;
  }
}

const EMPTY_SNAPSHOT: ProviderHealthSnapshot = { unavailable: new Map(), degraded: new Map() };

export async function summarize(request: SummaryRequest, deps: SummarizerDeps): Promise<Summary> {
  // One deadline for the whole chain: every attempt, and the checks before
  // them, share what is left of `timeoutMs`.
  const deadline = Date.now() + deps.timeoutMs;
  const remaining = () => deadline - Date.now();
  const signal = deps.signal;
  const cancelled = () => signal?.aborted === true;

  if (cancelled()) throw new SummarizerCancelledError();
  const baseChain = summarizerProviderChain(deps.provider, deps.fallbackProviders ?? DEFAULT_SUMMARIZER_FALLBACKS);
  const paseoTail =
    deps.inheritMetadataProviders === true
      ? await withinDeadline(readPaseoFallbackProviders(deps.paseo), remaining(), [] as string[], signal)
      : [];
  const fullChain = mergeCandidateChains(baseChain, paseoTail);

  const health = deps.health;
  let snapshot = EMPTY_SNAPSHOT;
  if (health !== undefined) {
    snapshot = await withinDeadline(health.inspectProviderHealth(deps.paseo), remaining(), EMPTY_SNAPSHOT, signal);
  }

  const tried = new Set<string>();
  let lastError: unknown;
  let attempts = 0;
  for (;;) {
    if (cancelled()) throw new SummarizerCancelledError();
    const untried = fullChain.filter((candidate) => !tried.has(candidate));
    if (untried.length === 0) break;

    // Checked again before every attempt, so a provider that failed earlier in
    // this chain (and its other models) is really skipped, not moved back.
    const usable: string[] = [];
    const unavailable: string[] = [];
    for (const candidate of untried) {
      const cooldown = health?.cooldownReason(candidate) ?? null;
      if (cooldown !== null) {
        if (health?.shouldLogPreflight(candidate, cooldown)) {
          console.warn(
            `[herald] skipping ${sanitizeDiagnostic(candidate, 80)} (${sanitizeDiagnostic(cooldown, 120)})`,
          );
        }
        continue;
      }
      const down = health?.unavailableReason(candidate, snapshot) ?? null;
      if (down !== null) {
        unavailable.push(candidate);
        if (health?.shouldLogPreflight(candidate, down)) {
          console.warn(`[herald] skipping ${sanitizeDiagnostic(candidate, 80)} (${sanitizeDiagnostic(down, 120)})`);
        }
        continue;
      }
      usable.push(candidate);
    }
    // Providers the daemon reports unavailable are a last resort, as before,
    // but only when nothing else is left to try.
    const pool = usable.length > 0 ? usable : unavailable;
    if (pool.length === 0) break;
    const provider = pool.find((candidate) => (health?.degradedReason(candidate, snapshot) ?? null) === null) ?? pool[0]!;

    const left = remaining();
    if (left < MIN_ATTEMPT_MS) {
      const detail = `The summary deadline of ${deps.timeoutMs} ms ran out before ${sanitizeDiagnostic(provider, 80)} could be tried.`;
      console.warn(`[herald] ${detail}`);
      if (lastError === undefined) lastError = new Error(detail);
      break;
    }

    tried.add(provider);
    attempts += 1;
    try {
      const summary = await summarizeWithProvider(request, deps, provider, left);
      deps.health?.recordSuccess(provider);
      return summary;
    } catch (error) {
      if (error instanceof SummarizerCancelledError || cancelled()) throw error;
      lastError = error;
      const kind = classifySummarizerFailure(error);
      const detail = sanitizeDiagnostic(error instanceof Error ? error.message : String(error), 120);
      if (kind === "terminal") {
        throw error;
      }
      deps.health?.recordFailure(provider, kind, detail);
      deps.onProviderFailure?.({ provider, kind, detail });
      const authTag = kind === "auth" ? "AUTH_FAILURE " : "";
      console.warn(
        `[herald] ${authTag}summary on ${sanitizeDiagnostic(provider, 80)} failed (${kind}: ${detail}); looking for another provider`,
      );
    }
  }

  if (lastError === undefined) {
    lastError = new Error(
      attempts === 0
        ? "Every summary provider is cooling down or unavailable, so none was tried."
        : "No summary provider was left to try.",
    );
  }
  throw lastError instanceof Error ? lastError : new Error(String(lastError));
}
