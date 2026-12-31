/**
 * The contracts both halves agree on: what one "needs you" entry looks like,
 * the RPC that lists them, and the daemon-side configuration document.
 *
 * Which side owns a value follows the rule in the root AGENTS.md — the side that
 * has to *read* it. Everything in `HeraldConfigSchema` is read by the daemon's
 * hooks (which events to summarise, which model writes the summary), so it
 * lives in the daemon's own file behind two RPCs. How the summary is *spoken*
 * is read only by the app and lives in `shared/settings.ts`.
 */
import { defineRpc } from "@getpaseo/plugin";
import { z } from "zod";

/**
 * Why an agent is waiting. The first three come from permission requests —
 * Paseo maps Claude's AskUserQuestion to `question` and ExitPlanMode to
 * `plan`, and everything else that pauses for approval is `permission`. The
 * last three come from how a turn ended.
 */
export const ATTENTION_REASONS = [
  "question",
  "plan",
  "permission",
  "finished",
  "error",
  "canceled",
] as const;
export type AttentionReason = (typeof ATTENTION_REASONS)[number];
export const AttentionReasonSchema = z.enum(ATTENTION_REASONS);

/**
 * The summary's lifecycle. `pending` while the helper agent is writing;
 * `ready` with its sentence; `failed` with the reason and a deterministic
 * fallback built from the raw event; `off` when no summary was written at all
 * — the event kind is switched off in the daemon config, or the user moved on
 * before the queued summary reached the front — recorded so the panel and the
 * transcript card can still say something, but never spoken by the announcer.
 */
export const SummaryStateSchema = z.discriminatedUnion("status", [
  z.object({ status: z.literal("pending") }),
  z.object({ status: z.literal("ready"), text: z.string(), model: z.string() }),
  z.object({ status: z.literal("failed"), error: z.string(), fallback: z.string() }),
  z.object({ status: z.literal("off"), fallback: z.string() }),
]);
export type SummaryState = z.infer<typeof SummaryStateSchema>;

export const AttentionEntrySchema = z.object({
  agentId: z.string(),
  workspaceId: z.string().nullable(),
  /**
   * The name the user knows the work by. Agents are usually untitled, so the
   * workspace's title (or name) is the headline and the agent's own title,
   * when it has one, is the second line. Defaulted so entries written before
   * the field existed still load.
   */
  workspaceTitle: z.string().nullable().default(null),
  agentTitle: z.string().nullable(),
  /**
   * The start of what the user last asked this agent, for telling two
   * untitled agents in one workspace apart. Null for a pause, which carries
   * no timeline.
   */
  lastRequest: z.string().nullable().default(null),
  cwd: z.string(),
  reason: AttentionReasonSchema,
  /** Unique per event, so a client can remember what it has already spoken. */
  eventId: z.string(),
  /** The permission request this entry answers to, when it is one. */
  requestId: z.string().nullable(),
  createdAt: z.string(),
  /** One line built without a model: the question, the command, "Finished". */
  headline: z.string(),
  /** The choices, the command, or the start of the final message. */
  detail: z.string().nullable(),
  summary: SummaryStateSchema,
});
export type AttentionEntry = z.infer<typeof AttentionEntrySchema>;

export const listAttention = defineRpc({
  name: "herald.list",
  input: z.object({}),
  output: z.object({ entries: z.array(AttentionEntrySchema) }),
});

// ---------------------------------------------------------------------------
// Speech rendered on the daemon

export const DAEMON_SPEECH_ENGINES = ["say", "kokoro"] as const;
export type DaemonSpeechEngine = (typeof DAEMON_SPEECH_ENGINES)[number];

export const SpeechVoiceSchema = z.object({ name: z.string(), lang: z.string() });
export type SpeechVoice = z.infer<typeof SpeechVoiceSchema>;

/**
 * The daemon's speech voices (`say` on macOS, or local `kokoro` neural TTS),
 * and whether that engine is available. The app cannot run a command, but the
 * daemon can; so the daemon renders the sentence to audio and the app plays
 * the bytes.
 */
export const listSpeechVoices = defineRpc({
  name: "herald.speech.voices",
  input: z.object({
    engine: z.enum(DAEMON_SPEECH_ENGINES).default("say"),
    /**
     * False checks only whether the engine executable exists (`voices: []`)
     * without running it, so visiting Settings on another engine never triggers
     * `kokoro` model downloads or engine initialization.
     */
    includeVoices: z.boolean().default(true),
  }),
  output: z.object({
    available: z.boolean(),
    voices: z.array(SpeechVoiceSchema),
    /** Present when the executable exists (`available: true`) but listing voices failed. */
    error: z.string().optional(),
  }),
});
export type SpeechVoicesResult = z.infer<typeof listSpeechVoices.output>;

export const MAX_SPEECH_CHARS = 2000;

export const renderSpeech = defineRpc({
  name: "herald.speech.render",
  input: z.object({
    engine: z.enum(DAEMON_SPEECH_ENGINES).default("say"),
    text: z.string().min(1).max(MAX_SPEECH_CHARS),
    /** A voice name for the chosen engine, or empty for its default. */
    voice: z.string().default(""),
    /** A multiplier on the voice's natural pace. */
    rate: z.number().min(0.5).max(2).default(1),
  }),
  output: z.object({ mimeType: z.string(), base64: z.string() }),
});

// ---------------------------------------------------------------------------
// Daemon-side configuration

/** The event kinds a user can switch off. A canceled turn follows `error`. */
export const ANNOUNCE_KEYS = ["question", "plan", "permission", "finished", "error"] as const;
export type AnnounceKey = (typeof ANNOUNCE_KEYS)[number];

export function announceKeyFor(reason: AttentionReason): AnnounceKey {
  return reason === "canceled" ? "error" : reason;
}

/**
 * What a prompt template may put in `{{ }}`, and what the daemon fills each
 * one with. The descriptions are what the settings screen lists, so they are
 * written for the person editing the prompt.
 *
 * Two rules the editor states and `renderPrompt` keeps: a **line** whose
 * placeholder has nothing to fill it for this event is left out whole — that
 * is how "Detail: {{detail}}" disappears for an event with no detail — and a
 * name that is not on this list is left in the prompt exactly as typed.
 */
export const PROMPT_PLACEHOLDERS = [
  { name: "agent", description: "What the work is called: the agent's title, or its workspace's." },
  { name: "workspace", description: "The workspace's title, or the folder name when it has none." },
  { name: "folder", description: "The last part of the agent's working directory." },
  { name: "event", description: "A sentence saying why the agent is waiting — a question, a plan, a finished turn." },
  { name: "headline", description: "The one line Herald builds without a model: the question, the command, \"Finished\"." },
  { name: "detail", description: "The choices, the command, or the start of the final message. Often empty." },
  { name: "request", description: "What the user last asked this agent for. Empty when the agent paused without one." },
  { name: "output", description: "What the agent said since that last message. Empty for a pause." },
] as const;
export type PromptPlaceholder = (typeof PROMPT_PLACEHOLDERS)[number]["name"];

/**
 * The prompt every summary starts from, and what *Restore the default* puts
 * back. The closing line is what makes the helper answer with
 * `{"speech": "..."}`; a template without it still works — the parser falls
 * back to reading the reply as prose — but the sentence is less predictable.
 */
export const DEFAULT_SUMMARY_PROMPT = [
  // One line per paragraph: the editor wraps them, and a break typed here is a
  // break the reader has to tidy up before editing the sentence it lands in.
  "You are Herald. You tell a developer, out loud, what one of their coding agents needs. Answer with the JSON object only. Do not run tools, read files, or ask anything back.",
  "",
  'Agent: "{{agent}}", working in the workspace "{{workspace}}" (folder {{folder}}).',
  "Event: {{event}}",
  "Headline: {{headline}}",
  "Detail: {{detail}}",
  "",
  "What the user last asked for: {{request}}",
  "",
  "What the agent said: {{output}}",
  "",
  "Write what should be spoken: one or two sentences, under 35 words, plain text with no markdown, no code, and no file paths unless nothing else identifies the work. Write for a speech synthesizer: turn camelCase, snake_case, and kebab-case names into plain words, space out initialisms (like P R, A P I, C I, U R L), and spell tricky technical terms or version numbers as they sound. Start with the agent's name as given above, so the listener knows which piece of work this is about. For a question, say what is being asked and the choices. For finished work, say what was done and whether anything is left for the user. For a permission, say what the agent wants to do.",
  "",
  'Reply with exactly one JSON object shaped like {"speech": "..."} — the key must be "speech", no code fences, nothing before or after it.',
].join("\n");

/** Maximum number of configured fallback pools to bound retry latency and queue-slot hold time. */
export const MAX_SUMMARIZER_FALLBACKS = 8;

const CONTROL_CHAR_RE = /[\r\n\u0000-\u001f\u007f-\u009f\u2028\u2029]/;

/**
 * Normalizes and validates a `provider/model` selection using the Paseo SDK's
 * first-slash split so model IDs containing `/` (e.g. `openrouter/openai/gpt-4o-mini`)
 * stay valid while blank, whitespace-only, bare-model, control-char, or half-empty entries fail.
 */
export function normalizeProviderModel(selection: string): string | null {
  if (CONTROL_CHAR_RE.test(selection)) return null;
  const trimmed = selection.trim();
  const separator = trimmed.indexOf("/");
  if (separator <= 0 || separator === trimmed.length - 1) return null;
  const provider = trimmed.slice(0, separator);
  const model = trimmed.slice(separator + 1);
  if (provider.trim() === "" || model.trim() === "") return null;
  if (provider !== provider.trim() || model !== model.trim()) return null;
  if (/\s/.test(provider)) return null;
  return trimmed;
}

export const ProviderModelSchema = z
  .string()
  .refine((value) => !CONTROL_CHAR_RE.test(value), {
    message: 'Expected "provider/model" format',
  })
  .trim()
  .refine((value) => normalizeProviderModel(value) !== null, {
    message: 'Expected "provider/model" format',
  });

/**
 * Ordered alternate `provider/model` pools tried when the primary hits quota or billing.
 * Empty by default so operators opt in to pools configured on their daemon.
 */
export const DEFAULT_SUMMARIZER_FALLBACKS: readonly string[] = [];

export const DEFAULT_SUMMARIZER = {
  /** `provider/model`, the format the Paseo SDK takes. */
  provider: "claude/claude-haiku-4-5",
  /** Ordered alternate `provider/model` values after provider-level failures on the primary. */
  fallbackProviders: [...DEFAULT_SUMMARIZER_FALLBACKS],
  /** Also try the providers Paseo lists under `metadataGeneration.providers`. Off unless turned on. */
  inheritMetadataProviders: false,
  /** How long one summary may take before it is given up on and the fallback is used. */
  timeoutMs: 90_000,
  /** The template the helper's prompt is rendered from. */
  prompt: DEFAULT_SUMMARY_PROMPT,
};

/**
 * Every summary is written by a helper agent, and an agent is a session in the
 * user's history whether it is archived or not. Deleting it once the sentence
 * is written is the default; keeping it is for reading what the helper was
 * actually asked when a summary comes out wrong.
 */
export const DEFAULT_CLEANUP = {
  deleteHelpers: true,
};

/**
 * Whether an agent another agent started is announced. Paseo records the one
 * that started it as its parent (`paseo.parent-agent-id`) and tells the parent
 * when it finishes, fails or asks for a permission, so the parent's own
 * announcement already covers it — a FirstMate worker's news reaches the user
 * in the first mate's words. Off by default; on announces both.
 *
 * Off also mutes what the parent is never told: the child's later turns once its
 * first one has finished or failed, and a child started without a finish
 * notification. Those are listed in the panel and spoken by nobody.
 */
export const DEFAULT_SUBAGENTS = {
  announce: false,
};

export const DEFAULT_ANNOUNCE: Record<AnnounceKey, boolean> = {
  question: true,
  plan: true,
  permission: true,
  finished: true,
  error: true,
};

/**
 * Spelled with full defaults at every level so that parsing `{}` — a daemon
 * that has never saved — yields a complete document. Zod 4 returns a
 * `.default()` value as-is without parsing it, which is why the defaults are
 * complete objects rather than `{}`.
 */
export const FallbackProvidersSchema = z
  .array(ProviderModelSchema)
  .max(MAX_SUMMARIZER_FALLBACKS);

export const SummarizerTimeoutSchema = z.number().int().min(10_000).max(600_000);

const summarizerCommonShape = {
  fallbackProviders: FallbackProvidersSchema.default(() => [...DEFAULT_SUMMARIZER_FALLBACKS]),
  inheritMetadataProviders: z.boolean().default(false),
  timeoutMs: SummarizerTimeoutSchema.default(DEFAULT_SUMMARIZER.timeoutMs),
  /** Blank is not an error: `buildPrompt` reads it as "use the default". */
  prompt: z.string().default(DEFAULT_SUMMARY_PROMPT),
};

const sharedConfigShape = {
  announce: z
    .object({
      question: z.boolean().default(true),
      plan: z.boolean().default(true),
      permission: z.boolean().default(true),
      finished: z.boolean().default(true),
      error: z.boolean().default(true),
    })
    .default(() => ({ ...DEFAULT_ANNOUNCE })),
  subagents: z
    .object({
      announce: z.boolean().default(DEFAULT_SUBAGENTS.announce),
    })
    .default(() => ({ ...DEFAULT_SUBAGENTS })),
  cleanup: z
    .object({
      deleteHelpers: z.boolean().default(DEFAULT_CLEANUP.deleteHelpers),
    })
    .default(() => ({ ...DEFAULT_CLEANUP })),
};

export const HeraldConfigSchema = z.object({
  summarizer: z
    .object({
      provider: ProviderModelSchema.default(DEFAULT_SUMMARIZER.provider),
      ...summarizerCommonShape,
    })
    .default(() => ({ ...DEFAULT_SUMMARIZER, fallbackProviders: [...DEFAULT_SUMMARIZER_FALLBACKS] })),
  ...sharedConfigShape,
});
export type HeraldConfig = z.infer<typeof HeraldConfigSchema>;

/**
 * Read-side schema permits `summarizer.provider: ""` so an invalid primary
 * saved on disk suppresses helper dispatch without resetting saved announcement
 * preferences or weakening `writeConfig`.
 */
export const ReadHeraldConfigSchema = z.object({
  summarizer: z
    .object({
      provider: z.union([ProviderModelSchema, z.literal("")]).default(DEFAULT_SUMMARIZER.provider),
      ...summarizerCommonShape,
    })
    .default(() => ({ ...DEFAULT_SUMMARIZER, fallbackProviders: [...DEFAULT_SUMMARIZER_FALLBACKS] })),
  ...sharedConfigShape,
});

export const DEFAULT_CONFIG: HeraldConfig = {
  summarizer: { ...DEFAULT_SUMMARIZER, fallbackProviders: [...DEFAULT_SUMMARIZER.fallbackProviders] },
  announce: { ...DEFAULT_ANNOUNCE },
  subagents: { ...DEFAULT_SUBAGENTS },
  cleanup: { ...DEFAULT_CLEANUP },
};

export const readConfig = defineRpc({
  name: "herald.config.read",
  input: z.object({}),
  output: ReadHeraldConfigSchema,
});

/**
 * What a settings client sends to save: only the fields it changed. The daemon
 * merges them into the saved config, so a client on an older version (which
 * sends every field it knows, but not fields added since) leaves the newer
 * fields alone, and two quick edits made from the same screen do not undo
 * each other. A full config is a valid patch.
 */
export const HeraldConfigPatchSchema = z.object({
  summarizer: z
    .object({
      provider: ProviderModelSchema.optional(),
      fallbackProviders: FallbackProvidersSchema.optional(),
      inheritMetadataProviders: z.boolean().optional(),
      timeoutMs: SummarizerTimeoutSchema.optional(),
      prompt: z.string().optional(),
    })
    .optional(),
  announce: z
    .object({
      question: z.boolean().optional(),
      plan: z.boolean().optional(),
      permission: z.boolean().optional(),
      finished: z.boolean().optional(),
      error: z.boolean().optional(),
    })
    .optional(),
  subagents: z.object({ announce: z.boolean().optional() }).optional(),
  cleanup: z.object({ deleteHelpers: z.boolean().optional() }).optional(),
});
export type HeraldConfigPatch = z.infer<typeof HeraldConfigPatchSchema>;

export const writeConfig = defineRpc({
  name: "herald.config.write",
  input: HeraldConfigPatchSchema,
  output: ReadHeraldConfigSchema,
});
