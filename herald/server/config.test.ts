import type {
  PluginHookAgent,
  PluginHookContext,
  PluginHookEvents,
  PluginLifecycleRegistration,
} from "@getpaseo/plugin/server";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  DEFAULT_CONFIG,
  MAX_SUMMARIZER_FALLBACKS,
  readConfig,
  writeConfig,
  type HeraldConfig,
} from "../shared/herald";
import { formatBoundedIssue, readHeraldConfig, writeHeraldConfig } from "./config";
import { pluginDir } from "./data-dir";
import { registerHooks } from "./hooks";
import type { AgentPermissionRequest, AgentTimelineItem, PaseoApi } from "./host-types";
import { AttentionStore } from "./store";
import { summarize as realSummarize } from "./summarize";

let paseoHome = "";
const previousHome = process.env.PASEO_HOME;

beforeEach(async () => {
  paseoHome = await mkdtemp(join(tmpdir(), "herald-config-"));
  process.env.PASEO_HOME = paseoHome;
});

afterEach(async () => {
  vi.restoreAllMocks();
  if (previousHome === undefined) delete process.env.PASEO_HOME;
  else process.env.PASEO_HOME = previousHome;
  await rm(paseoHome, { recursive: true, force: true });
});

async function saveRawConfig(content: unknown): Promise<void> {
  await mkdir(pluginDir(), { recursive: true });
  const text = typeof content === "string" ? content : JSON.stringify(content, null, 2);
  await writeFile(join(pluginDir(), "config.json"), text, "utf8");
}

describe("readHeraldConfig", () => {
  it("preserves custom primary and announcement settings when only fallbackProviders is malformed", async () => {
    const cases: Array<{ label: string; fallbackProviders: unknown }> = [
      { label: "non-array string", fallbackProviders: "antigravity/gemini-3-flash" },
      { label: "non-string items", fallbackProviders: [123, null] },
      { label: "bare model item", fallbackProviders: ["bare-model"] },
      {
        label: "exceeds MAX_SUMMARIZER_FALLBACKS",
        fallbackProviders: Array.from({ length: MAX_SUMMARIZER_FALLBACKS + 1 }, (_, i) => `codex/m-${i}`),
      },
    ];

    for (const testCase of cases) {
      const warned = vi.spyOn(console, "warn").mockImplementation(() => {});
      try {
        await saveRawConfig({
          summarizer: {
            provider: "codex/gpt-5.1-codex-mini",
            fallbackProviders: testCase.fallbackProviders,
          },
          announce: {
            question: true,
            plan: true,
            permission: false,
            finished: false,
            error: true,
          },
          cleanup: { deleteHelpers: false },
        });

        const loaded = await readHeraldConfig();
        expect(loaded.summarizer.provider, testCase.label).toBe("codex/gpt-5.1-codex-mini");
        expect(loaded.summarizer.fallbackProviders, testCase.label).toEqual([]);
        expect(loaded.announce.finished, testCase.label).toBe(false);
        expect(loaded.announce.permission, testCase.label).toBe(false);
        expect(loaded.cleanup.deleteHelpers, testCase.label).toBe(false);
        expect(warned, testCase.label).toHaveBeenCalledTimes(1);
        const line = String(warned.mock.calls[0]?.[0] ?? "");
        expect(line, testCase.label).not.toMatch(/[\r\n\u0000-\u001f\u007f]/);
        expect(line.length, testCase.label).toBeLessThan(350);
      } finally {
        warned.mockRestore();
      }
    }
  });

  it("preserves saved announcement policy and suppresses model dispatch when saved primary is invalid", async () => {
    const cases: Array<{ label: string; raw: string }> = [
      {
        label: "whitespace-only primary",
        raw: JSON.stringify({
          summarizer: { provider: "   ", fallbackProviders: ["codex/gpt-5.1-codex-mini"] },
          announce: { question: true, plan: true, permission: false, finished: false, error: true },
          cleanup: { deleteHelpers: false },
        }),
      },
      {
        label: "bare model primary",
        raw: JSON.stringify({
          summarizer: { provider: "claude-haiku", fallbackProviders: ["codex/gpt-5.1-codex-mini"] },
          announce: { question: true, plan: true, permission: false, finished: false, error: true },
          cleanup: { deleteHelpers: false },
        }),
      },
      {
        label: "invalid primary paired with malformed fallbacks and __proto__ key",
        raw: '{"__proto__":{"heraldPolluted":true},"summarizer":{"provider":"claude-haiku","fallbackProviders":"bad"},"announce":{"question":true,"plan":true,"permission":false,"finished":false,"error":true},"cleanup":{"deleteHelpers":false}}',
      },
      {
        label: "invalid primary paired with invalid timeoutMs",
        raw: JSON.stringify({
          summarizer: { provider: "claude-haiku", timeoutMs: 9999, fallbackProviders: ["codex/gpt-5.1-codex-mini"] },
          announce: { question: true, plan: true, permission: false, finished: false, error: true },
          cleanup: { deleteHelpers: false },
        }),
      },
      {
        label: "non-object summarizer",
        raw: JSON.stringify({
          summarizer: "bad",
          announce: { question: true, plan: true, permission: false, finished: false, error: true },
          cleanup: { deleteHelpers: false },
        }),
      },
    ];

    for (const testCase of cases) {
      const warned = vi.spyOn(console, "warn").mockImplementation(() => {});
      try {
        await saveRawConfig(testCase.raw);
        const loaded = await readHeraldConfig();
        expect(loaded.summarizer.provider, testCase.label).toBe("");
        // An invalid primary pauses summaries but keeps a valid saved fallback list.
        expect(loaded.summarizer.fallbackProviders, testCase.label).toEqual(
          testCase.label === "invalid primary paired with malformed fallbacks and __proto__ key" ||
            testCase.label === "non-object summarizer"
            ? []
            : ["codex/gpt-5.1-codex-mini"],
        );
        expect(loaded.summarizer.timeoutMs, testCase.label).toBe(DEFAULT_CONFIG.summarizer.timeoutMs);
        expect(loaded.announce.finished, testCase.label).toBe(false);
        expect(loaded.announce.permission, testCase.label).toBe(false);
        expect(loaded.cleanup.deleteHelpers, testCase.label).toBe(false);
        expect(readConfig.output.safeParse(loaded).success, testCase.label).toBe(true);
        expect(writeConfig.input.safeParse(loaded).success, testCase.label).toBe(false);
        expect(({} as Record<string, unknown>).heraldPolluted, testCase.label).toBeUndefined();
        expect(warned, testCase.label).toHaveBeenCalledTimes(1);
        const line = String(warned.mock.calls[0]?.[0] ?? "");
        expect(line, testCase.label).not.toMatch(/[\r\n\u0000-\u001f\u007f-\u009f\u2028\u2029]/);

        // End-to-end with real hooks and real summarizer: zero SDK helpers created.
        const create = vi.fn(async (_options: { config: { provider: string } }) => {
          throw new Error("should never spawn a helper");
        });
        const paseo = { workspaces: { ref: () => ({ agents: { create } }) } } as unknown as PaseoApi;
        const handlers: Record<string, (event: unknown, context: PluginHookContext) => Promise<void>> = {};
        const server = {
          addHook(name: keyof PluginHookEvents, handler: (event: unknown, context: PluginHookContext) => Promise<void>) {
            handlers[name] = handler;
            return () => {
              delete handlers[name];
            };
          },
        } as unknown as PluginLifecycleRegistration;
        const store = new AttentionStore(null);
        const publish = vi.fn(async () => {});
        const agent: PluginHookAgent = {
          id: "a1",
          workspaceId: "w1",
          parentAgentId: null,
          provider: "claude",
          cwd: "/repo",
          title: "Login fix",
          background: false,
          metadata: {},
        };
        const timeline: AgentTimelineItem[] = [
          { type: "user_message", text: "Fix bug" },
          { type: "assistant_message", text: "Done." },
        ];
        const question: AgentPermissionRequest = {
          id: "p1",
          provider: "claude",
          name: "AskUserQuestion",
          kind: "question",
          title: "Which DB?",
          input: { questions: [{ question: "Which DB?", options: [{ label: "Postgres" }] }] },
        };
        registerHooks(server, {
          store,
          readConfig: readHeraldConfig,
          summarize: realSummarize,
          readTurn: async () => timeline,
          workspaceTitle: async () => "Shop",
          isRunning: async () => false,
          publish,
        });
        const ctx = { paseo, signal: new AbortController().signal };

        // Disabled announcement remains off with zero publish and zero helper creates.
        await handlers["agent.turn.after"]?.({ agent, turnId: "t1", outcome: { kind: "completed" } }, ctx);
        expect(store.get("a1")?.summary.status, testCase.label).toBe("off");
        expect(publish, testCase.label).not.toHaveBeenCalled();
        expect(create, testCase.label).not.toHaveBeenCalled();

        // Enabled question fails locally with fallback speech and zero helper creates.
        await handlers["agent.permission.before"]?.({ agent, request: question }, ctx);
        expect(store.get("a1")?.summary.status, testCase.label).toBe("failed");
        expect(publish, testCase.label).toHaveBeenCalledTimes(1);
        expect(create, testCase.label).not.toHaveBeenCalled();
      } finally {
        warned.mockRestore();
      }
    }
  });

  it("strips Unicode line separators and C1 controls from logged config issues", async () => {
    const warned = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      await saveRawConfig(
        JSON.stringify({
          summarizer: {
            provider: "claude/haiku\u2028bad\u0085end",
            fallbackProviders: [],
          },
          announce: { question: true, plan: true, permission: true, finished: false, error: true },
        }),
      );
      const loaded = await readHeraldConfig();
      expect(loaded.summarizer.provider).toBe("");
      expect(loaded.announce.finished).toBe(false);
      expect(warned).toHaveBeenCalledTimes(1);
      const line = String(warned.mock.calls[0]?.[0] ?? "");
      expect(line).not.toMatch(/[\r\n\u0000-\u001f\u007f-\u009f\u2028\u2029]/);
    } finally {
      warned.mockRestore();
    }
  });

  it("scrubs Unicode line separators and C1 controls directly in formatBoundedIssue", () => {
    const formatted = formatBoundedIssue({
      issues: [
        {
          path: ["summarizer", "provider"],
          message: `bad\r\nline\u2028sep\u2029next\u0085c1\u009b\u0007 ${"x".repeat(220)}`,
        },
      ],
    });
    expect(formatted).not.toMatch(/[\r\n\u0000-\u001f\u007f-\u009f\u2028\u2029]/);
    expect(formatted.length).toBeLessThanOrEqual(160);
    expect(formatted.endsWith("…")).toBe(true);
  });

  it("loads valid fallbackProviders including model ids containing slashes", async () => {
    await saveRawConfig({
      summarizer: {
        provider: "claude/claude-haiku-4-5",
        fallbackProviders: ["openrouter/openai/gpt-4o-mini", "codex/gpt-5.1-codex-mini"],
      },
    });
    const loaded = await readHeraldConfig();
    expect(loaded.summarizer.fallbackProviders).toEqual([
      "openrouter/openai/gpt-4o-mini",
      "codex/gpt-5.1-codex-mini",
    ]);
  });

  it("returns fresh defaults on missing file and invalid JSON without mutating DEFAULT_CONFIG", async () => {
    const missing = await readHeraldConfig();
    expect(missing).toEqual(DEFAULT_CONFIG);
    missing.summarizer.fallbackProviders.push("codex/gpt-5.1-codex-mini");
    expect(DEFAULT_CONFIG.summarizer.fallbackProviders).toEqual([]);

    const errored = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      await saveRawConfig("{not json");
      const broken = await readHeraldConfig();
      expect(broken).toEqual(DEFAULT_CONFIG);
      broken.summarizer.fallbackProviders.push("antigravity/gemini-3-flash");
      expect(DEFAULT_CONFIG.summarizer.fallbackProviders).toEqual([]);
      expect(errored).toHaveBeenCalledTimes(1);
    } finally {
      errored.mockRestore();
    }
  });
});

describe("writeHeraldConfig and writeConfig RPC", () => {
  it("strictly rejects malformed primaries, malformed fallbacks, and over-cap lists without writing", async () => {
    const invalidConfigs: unknown[] = [
      { ...DEFAULT_CONFIG, summarizer: { ...DEFAULT_CONFIG.summarizer, fallbackProviders: "codex/m" } },
      { ...DEFAULT_CONFIG, summarizer: { ...DEFAULT_CONFIG.summarizer, fallbackProviders: [42] } },
      { ...DEFAULT_CONFIG, summarizer: { ...DEFAULT_CONFIG.summarizer, fallbackProviders: ["bare-model"] } },
      {
        ...DEFAULT_CONFIG,
        summarizer: {
          ...DEFAULT_CONFIG.summarizer,
          fallbackProviders: Array.from({ length: MAX_SUMMARIZER_FALLBACKS + 1 }, (_, i) => `codex/m-${i}`),
        },
      },
      { ...DEFAULT_CONFIG, summarizer: { ...DEFAULT_CONFIG.summarizer, provider: "   " } },
      { ...DEFAULT_CONFIG, summarizer: { ...DEFAULT_CONFIG.summarizer, provider: "claude-haiku-4-5" } },
    ];

    for (const bad of invalidConfigs) {
      expect(writeConfig.input.safeParse(bad).success).toBe(false);
      await expect(writeHeraldConfig(bad as HeraldConfig)).rejects.toThrow();
    }
    expect(existsSync(join(pluginDir(), "config.json"))).toBe(false);
  });
});

describe("saving only the changed fields (#145 review)", () => {
  it("keeps fields a client on 0.10.0 does not know about", async () => {
    await writeHeraldConfig({
      summarizer: { fallbackProviders: ["codex/gpt-6-luna"], inheritMetadataProviders: true },
    });
    // A 0.10.0 client sends every field it knows, and none of the newer ones.
    const saved = await writeHeraldConfig({
      summarizer: { provider: "codex/gpt-6-luna", timeoutMs: 60_000, prompt: "Say hi." },
      announce: { question: true, plan: true, permission: true, finished: false, error: true },
      subagents: { announce: false },
      cleanup: { deleteHelpers: true },
    } as never);
    expect(saved.summarizer.fallbackProviders).toEqual(["codex/gpt-6-luna"]);
    expect(saved.summarizer.inheritMetadataProviders).toBe(true);
    expect(saved.summarizer.timeoutMs).toBe(60_000);
    expect(saved.announce.finished).toBe(false);
    expect((await readHeraldConfig()).summarizer.fallbackProviders).toEqual(["codex/gpt-6-luna"]);
  });

  it("keeps both of two quick edits made from the same screen", async () => {
    await writeHeraldConfig(DEFAULT_CONFIG);
    await writeHeraldConfig({ summarizer: { fallbackProviders: ["codex/gpt-6-luna"] } });
    await writeHeraldConfig({ announce: { finished: false } });
    const saved = await readHeraldConfig();
    expect(saved.summarizer.fallbackProviders).toEqual(["codex/gpt-6-luna"]);
    expect(saved.announce.finished).toBe(false);
  });

  it("still rejects a malformed field in a patch", async () => {
    expect(writeConfig.input.safeParse({ summarizer: { fallbackProviders: ["bare"] } }).success).toBe(false);
    expect(writeConfig.input.safeParse({ summarizer: { provider: "claude-haiku" } }).success).toBe(false);
    expect(writeConfig.input.safeParse({}).success).toBe(true);
    await expect(writeHeraldConfig({ summarizer: { timeoutMs: 5 } } as never)).rejects.toThrow();
  });

  it("defaults inheritMetadataProviders to off, including for configs saved before it existed", async () => {
    expect(DEFAULT_CONFIG.summarizer.inheritMetadataProviders).toBe(false);
    await saveRawConfig({ summarizer: { provider: "codex/gpt-6-luna", fallbackProviders: [] } });
    expect((await readHeraldConfig()).summarizer.inheritMetadataProviders).toBe(false);
  });
});
