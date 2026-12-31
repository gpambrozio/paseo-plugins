import { describe, expect, it, vi } from "vitest";
import type { PaseoAgentHandle } from "@getpaseo/client";
import type { PaseoApi } from "./host-types";

import {
  DEFAULT_CONFIG,
  DEFAULT_SUMMARIZER,
  DEFAULT_SUMMARIZER_FALLBACKS,
  DEFAULT_SUMMARY_PROMPT,
  HeraldConfigSchema,
  MAX_SUMMARIZER_FALLBACKS,
  normalizeProviderModel,
} from "../shared/herald";
import {
  HELPER_TITLE,
  buildPrompt,
  classifySummarizerFailure,
  isRetryableSummarizerFailure,
  isSummarizerQuotaFailure,
  parseSummaryText,
  renderPrompt,
  sanitizeDiagnostic,
  summarizerProviderChain,
  summarize,
  type SummaryRequest,
} from "./summarize";
import { ProviderHealthTracker } from "./provider-health";

const request: SummaryRequest = {
  agent: { id: "a1", workspaceId: "w1", workspaceTitle: "Shop", cwd: "/Users/me/repo", title: "Login fix" },
  reason: "finished",
  headline: "Finished",
  detail: "I fixed it.",
  output: "I fixed **auth.ts**. ".repeat(3),
  lastUser: "Fix the login bug",
};

describe("buildPrompt", () => {
  it("names the agent, the event, and what was said", () => {
    const prompt = buildPrompt(request);
    expect(prompt).toContain('Agent: "Login fix", working in the workspace "Shop" (folder repo).');
    expect(prompt).toContain("Event: The agent finished its turn");
    expect(prompt).toContain("Detail: I fixed it.");
    expect(prompt).toContain("What the user last asked for: Fix the login bug");
    expect(prompt).toContain("What the agent said: I fixed **auth.ts**.");
    expect(prompt).toContain("Start with the agent's name");
  });

  it("clips a long final message and skips empty sections", () => {
    const prompt = buildPrompt({
      ...request,
      output: "x".repeat(7000),
      lastUser: null,
      detail: null,
      agent: { ...request.agent, title: null, workspaceTitle: null },
    });
    expect(prompt).toContain("[…truncated]");
    expect(prompt).not.toContain("What the user last asked for");
    expect(prompt).not.toContain("Detail:");
    expect(prompt).toContain('Agent: "an agent", working in the workspace "repo"');
    // An untitled agent takes the workspace's title as its name.
    expect(buildPrompt({ ...request, agent: { ...request.agent, title: null } })).toContain('Agent: "Shop"');
  });

  it("renders the user's template, and reads a blank one as the default", () => {
    const prompt = buildPrompt(request, "Tell me about {{agent}} in German.\nEvent: {{event}}");
    expect(prompt).toBe(
      "Tell me about Login fix in German.\nEvent: The agent finished its turn and is waiting for the user.",
    );
    expect(buildPrompt(request, "   ")).toBe(buildPrompt(request));
    expect(buildPrompt(request, DEFAULT_SUMMARY_PROMPT)).toBe(buildPrompt(request));
  });
});

describe("renderPrompt", () => {
  const values = { agent: "Login fix", detail: "", output: "It is done." };

  it("drops a whole line whose placeholder is empty for this event", () => {
    expect(renderPrompt("Agent: {{agent}}\nDetail: {{detail}}\nSaid: {{output}}", values)).toBe(
      "Agent: Login fix\nSaid: It is done.",
    );
  });

  it("collapses the blank lines a dropped line leaves behind", () => {
    expect(renderPrompt("A\n\n{{detail}}\n\nB", values)).toBe("A\n\nB");
  });

  it("leaves a name it does not know exactly as typed", () => {
    expect(renderPrompt("Say {{agent}} and {{nonsense}}.", values)).toBe("Say Login fix and {{nonsense}}.");
  });

  it("accepts spaces inside the braces", () => {
    expect(renderPrompt("{{ agent }}", values)).toBe("Login fix");
  });
});

describe("parseSummaryText", () => {
  it("reads the structured output and strips markdown", () => {
    expect(parseSummaryText('{"speech":"Login fix is **done**."}')).toBe("Login fix is done.");
  });

  it("finds JSON inside prose or fences, and falls back to the prose itself", () => {
    expect(parseSummaryText('```json\n{"speech": "Hello there."}\n```')).toBe("Hello there.");
    // Seen from a live helper: the object fenced and under a key of the model's own choosing.
    expect(parseSummaryText('```json\n{\n  "spoken": "Herald test finished. No changes needed."\n}\n```')).toBe(
      "Herald test finished. No changes needed.",
    );
    expect(parseSummaryText('Here you go:\n{"speech": "Done.", "note": "x"}')).toBe("Done.");
    expect(parseSummaryText("```\nJust prose in a fence.\n```")).toBe("Just prose in a fence.");
    expect(parseSummaryText("Login fix finished the work. Nothing is left.")).toBe(
      "Login fix finished the work.",
    );
    expect(() => parseSummaryText("   ")).toThrow("returned nothing");
    expect(() => parseSummaryText(null)).toThrow("returned nothing");
  });
});

interface FakeHelper {
  handle: PaseoAgentHandle;
  archive: ReturnType<typeof vi.fn>;
  respondToPermission: ReturnType<typeof vi.fn>;
}

function fakePaseo(finish: unknown): { paseo: PaseoApi; create: ReturnType<typeof vi.fn>; helper: FakeHelper } {
  const archive = vi.fn(async () => ({ archivedAt: "now" }));
  const respondToPermission = vi.fn(async () => {});
  const handle = {
    id: "h1",
    waitForFinish: vi.fn(async () => finish),
    archive,
    respondToPermission,
  } as unknown as PaseoAgentHandle;
  const create = vi.fn(async () => handle);
  const paseo = { workspaces: { ref: () => ({ agents: { create } }) } } as unknown as PaseoApi;
  return { paseo, create, helper: { handle, archive, respondToPermission } };
}

describe("DEFAULT_SUMMARIZER_FALLBACKS", () => {
  it("defaults to an empty opt-in list and preserves configured fallbacks", () => {
    expect(DEFAULT_SUMMARIZER_FALLBACKS).toEqual([]);
    expect(DEFAULT_CONFIG.summarizer.fallbackProviders).toEqual([]);
    expect(HeraldConfigSchema.parse({}).summarizer.fallbackProviders).toEqual([]);
    const configured = ["codex/gpt-5.1-codex-mini", "antigravity/gemini-3-flash"];
    expect(
      HeraldConfigSchema.parse({ summarizer: { fallbackProviders: configured } }).summarizer.fallbackProviders,
    ).toEqual(configured);
  });

  it("allocates fresh nested defaults on every parse omitting summarizer", () => {
    const first = HeraldConfigSchema.parse({});
    const second = HeraldConfigSchema.parse({});
    expect(first.summarizer).not.toBe(second.summarizer);
    expect(first.summarizer.fallbackProviders).not.toBe(second.summarizer.fallbackProviders);
    first.summarizer.fallbackProviders.push("codex/gpt-5.1-codex-mini");
    expect(second.summarizer.fallbackProviders).toEqual([]);
    expect(DEFAULT_SUMMARIZER.fallbackProviders).toEqual([]);
  });

  it("enforces MAX_SUMMARIZER_FALLBACKS in the config schema", () => {
    const tooMany = Array.from({ length: MAX_SUMMARIZER_FALLBACKS + 1 }, (_, i) => `codex/m-${i}`);
    expect(HeraldConfigSchema.safeParse({ summarizer: { fallbackProviders: tooMany } }).success).toBe(false);
    const exact = tooMany.slice(0, MAX_SUMMARIZER_FALLBACKS);
    expect(HeraldConfigSchema.safeParse({ summarizer: { fallbackProviders: exact } }).success).toBe(true);
  });
});

describe("normalizeProviderModel", () => {
  it("accepts trimmed provider/model values including slashes in the model id", () => {
    expect(normalizeProviderModel("claude/claude-haiku-4-5")).toBe("claude/claude-haiku-4-5");
    expect(normalizeProviderModel("  claude/claude-haiku-4-5  ")).toBe("claude/claude-haiku-4-5");
    expect(normalizeProviderModel("openrouter/openai/gpt-4o-mini")).toBe("openrouter/openai/gpt-4o-mini");
  });

  it("rejects empty, whitespace-only, bare-model, and malformed values", () => {
    for (const bad of [
      "",
      "   ",
      "claude-haiku-4-5",
      "/model",
      "provider/",
      "provider/   ",
      "provider /model",
      "provider/ model",
      "claude\n/haiku",
      "claude/haiku\n",
    ]) {
      expect(normalizeProviderModel(bad)).toBeNull();
    }
  });
});

describe("summarizerProviderChain", () => {
  it("preserves model-id slashes, drops invalid fallbacks, deduplicates, and caps length", () => {
    expect(
      summarizerProviderChain(" openrouter/openai/gpt-4o-mini ", [
        "",
        "   ",
        "bare-model",
        "codex/gpt-5.1-codex-mini",
        "openrouter/openai/gpt-4o-mini",
        " antigravity/gemini-3-flash ",
        "codex/gpt-5.1-codex-mini",
      ]),
    ).toEqual([
      "openrouter/openai/gpt-4o-mini",
      "codex/gpt-5.1-codex-mini",
      "antigravity/gemini-3-flash",
    ]);

    const many = Array.from({ length: MAX_SUMMARIZER_FALLBACKS + 4 }, (_, i) => `codex/m-${i}`);
    const capped = summarizerProviderChain("claude/claude-haiku-4-5", many);
    expect(capped).toHaveLength(1 + MAX_SUMMARIZER_FALLBACKS);
    expect(capped[0]).toBe("claude/claude-haiku-4-5");
    expect(capped[capped.length - 1]).toBe(`codex/m-${MAX_SUMMARIZER_FALLBACKS - 1}`);
  });

  it("rejects whitespace-only and bare-model primaries even when fallbacks exist", () => {
    expect(() => summarizerProviderChain("   ", ["codex/gpt-5.1-codex-mini"])).toThrow(/provider\/model/);
    expect(() => summarizerProviderChain("claude-haiku-4-5", ["codex/gpt-5.1-codex-mini"])).toThrow(/provider\/model/);
  });
});

describe("sanitizeDiagnostic", () => {
  it("strips ASCII/C1 controls and Unicode line separators and truncates long strings", () => {
    const cleaned = sanitizeDiagnostic(`first\r\nsecond\u2028third\u2029fourth\u0085\u009b\t\u0007${"x".repeat(200)}`, 60);
    expect(cleaned).not.toMatch(/[\r\n\u0000-\u001f\u007f-\u009f\u2028\u2029]/);
    expect(cleaned.length).toBeLessThanOrEqual(60);
    expect(cleaned.endsWith("…")).toBe(true);
  });
});

describe("isSummarizerQuotaFailure", () => {
  it("matches explicit billing, quota, and rate-limit errors", () => {
    expect(isSummarizerQuotaFailure(new Error("429 Too Many Requests"))).toBe(true);
    expect(isSummarizerQuotaFailure(new Error("RESOURCE_EXHAUSTED"))).toBe(true);
    expect(isSummarizerQuotaFailure(new Error("billing_hard_limit_reached"))).toBe(true);
    expect(isSummarizerQuotaFailure(new Error('{"code":"billing_hard_limit_reached"}'))).toBe(true);
    expect(isSummarizerQuotaFailure(new Error('{"status":429}'))).toBe(true);
    expect(isSummarizerQuotaFailure(new Error('{"status":"429"}'))).toBe(true);
    expect(isSummarizerQuotaFailure(new Error('{"status":"403.1","message":"Rate limit exceeded"}'))).toBe(true);
    expect(isSummarizerQuotaFailure(new Error('{"my_status":403,"message":"Rate limit exceeded"}'))).toBe(true);
    expect(isSummarizerQuotaFailure(new Error("status 403.1; Rate limit exceeded"))).toBe(true);
    expect(isSummarizerQuotaFailure(new Error('{"code":"\\u0072ate_limit_error"}'))).toBe(true);
    expect(isSummarizerQuotaFailure(new Error("Provider's response: {\"status\":429,\"message\":\"try again\"}"))).toBe(true);
    expect(isSummarizerQuotaFailure(new Error('prefix " {"status":429,"message":"try again"}'))).toBe(true);
    expect(isSummarizerQuotaFailure(new Error('{"status":429,"message":"Too many requests","metadata":{"status":403}}'))).toBe(true);
    expect(isSummarizerQuotaFailure(new Error('{"message":"Request failed","response":{"http_status":429}}'))).toBe(true);
    expect(isSummarizerQuotaFailure(new Error("Rate limit exceeded for {user_id}"))).toBe(true);
    expect(isSummarizerQuotaFailure(new Error("Rate limit exceeded for {forbidden}"))).toBe(true);
    expect(isSummarizerQuotaFailure(new Error("Rate limit exceeded for {invalid_api_key}"))).toBe(true);
    expect(isSummarizerQuotaFailure(new Error('{"status":429,"message":"invalid_api_key-policy"}'))).toBe(true);
    expect(isSummarizerQuotaFailure(new Error('{"status":429,"message":"my_invalid_api_key"}'))).toBe(true);
    expect(isSummarizerQuotaFailure(new Error("429 Too Many Requests: 403 requests/min exceeded"))).toBe(true);
    expect(isSummarizerQuotaFailure(new Error("You've hit your weekly limit (403 credits used)"))).toBe(true);
    expect(isSummarizerQuotaFailure(Object.assign(new Error("Request failed"), { status: 429 }))).toBe(true);
    expect(isSummarizerQuotaFailure(Object.assign(new Error("Request failed"), { status: 402 }))).toBe(true);
    expect(isSummarizerQuotaFailure(Object.assign(new Error("Request failed"), { code: "insufficient_quota" }))).toBe(true);
    expect(isSummarizerQuotaFailure(Object.assign(new Error("Request failed"), { code: "rate_limit_exceeded" }))).toBe(true);
    expect(isSummarizerQuotaFailure(new Error("You've hit your weekly limit"))).toBe(true);
    expect(isSummarizerQuotaFailure(new Error("out of usage credits"))).toBe(true);
    expect(isSummarizerQuotaFailure(new Error("Add a payment method to continue"))).toBe(true);
    expect(isSummarizerQuotaFailure(new Error("Your credit balance is too low"))).toBe(true);
    expect(isSummarizerQuotaFailure(new Error("spend cap reached"))).toBe(true);
    expect(isSummarizerQuotaFailure(new Error("rate limit exceeded"))).toBe(true);
  });

  it("rejects auth, permission, status-only 401/403, near-match values, over-cap scans, and non-exhaustion prose", () => {
    expect(isSummarizerQuotaFailure(new Error('{"status":"429.5","message":"Request failed"}'))).toBe(false);
    expect(isSummarizerQuotaFailure(new Error('{"status":429.5,"message":"Request failed"}'))).toBe(false);
    expect(isSummarizerQuotaFailure(new Error('{"code":"rate_limit_error-policy","message":"Request failed"}'))).toBe(false);
    expect(isSummarizerQuotaFailure(new Error('{"my_status":429,"message":"Request failed"}'))).toBe(false);
    expect(isSummarizerQuotaFailure(new Error("status=429.5"))).toBe(false);
    expect(isSummarizerQuotaFailure(new Error("HTTP 429.5"))).toBe(false);
    expect(isSummarizerQuotaFailure(new Error("code=rate_limit_error-policy"))).toBe(false);
    expect(isSummarizerQuotaFailure(new Error("rate_limit_error-policy"))).toBe(false);
    expect(isSummarizerQuotaFailure(new Error('{"status":"\\u0034\\u0030\\u0033","message":"rate limit exceeded"}'))).toBe(false);
    expect(isSummarizerQuotaFailure(new Error("Provider's response: {\"status\":403,\"message\":\"rate limit exceeded\"}"))).toBe(false);
    expect(isSummarizerQuotaFailure(new Error('prefix " {"status":403,"message":"rate limit exceeded"}'))).toBe(false);
    expect(isSummarizerQuotaFailure(new Error('{"message":"Request failed","metadata":{"status":429}}'))).toBe(false);
    expect(isSummarizerQuotaFailure(new Error('{"error":"invalid_api_key","message":"rate limit exceeded"}'))).toBe(false);
    expect(isSummarizerQuotaFailure(new Error('{"message":"Rate limit exceeded","response":{"message":"Forbidden"}}'))).toBe(false);
    expect(isSummarizerQuotaFailure(new Error('{"message":"Rate limit exceeded","response":{"http_status":403}}'))).toBe(false);
    expect(isSummarizerQuotaFailure(new Error('{"message":"Rate limit exceeded","response":{"error":{"http_status":403}}}'))).toBe(false);
    expect(isSummarizerQuotaFailure(new Error('{"message":"Rate limit exceeded","response":{"httpStatus":403}}'))).toBe(false);
    expect(isSummarizerQuotaFailure(new Error('{"message":"Rate limit exceeded","response":{"error":{"httpStatus":403}}}'))).toBe(false);
    expect(isSummarizerQuotaFailure(new Error('{"message":"Rate limit exceeded","response":{"status-code":403}}'))).toBe(false);
    expect(isSummarizerQuotaFailure(new Error('{"message":"Request failed","metadata":{"status":429},}'))).toBe(false);
    expect(isSummarizerQuotaFailure(new Error("{metadata {status 429}}"))).toBe(false);
    expect(isSummarizerQuotaFailure(new Error("{status: 429}"))).toBe(false);
    expect(isSummarizerQuotaFailure(new Error("{status=429}"))).toBe(false);
    expect(isSummarizerQuotaFailure(new Error("Unknown template variable {rate-limit-exceeded}"))).toBe(false);
    expect(isSummarizerQuotaFailure(new Error("HTTP{x}429"))).toBe(false);
    expect(isSummarizerQuotaFailure(new Error('HTTP{"a":1}429'))).toBe(false);
    expect(isSummarizerQuotaFailure(new Error("rate{x}limit{y}exceeded"))).toBe(false);
    expect(isSummarizerQuotaFailure(new Error("{prefix}status=429"))).toBe(false);
    expect(isSummarizerQuotaFailure(new Error("status=429{suffix}"))).toBe(false);
    expect(isSummarizerQuotaFailure(new Error('HTTP 403{"message":"rate limit exceeded"}'))).toBe(false);
    expect(isSummarizerQuotaFailure(new Error('{"message":"rate limit exceeded"}HTTP 403'))).toBe(false);
    expect(isSummarizerQuotaFailure(new Error('invalid_api_key{"status":429}'))).toBe(false);
    expect(isSummarizerQuotaFailure(new Error('{"status":429}invalid_api_key'))).toBe(false);
    expect(isSummarizerQuotaFailure(new Error('prefix {"status":429} invalid_api_key'))).toBe(false);
    expect(isSummarizerQuotaFailure(new Error('invalid_api_key\n{"status":429}'))).toBe(false);
    expect(isSummarizerQuotaFailure(new Error('{"status":429} API error: invalid_api_key'))).toBe(false);
    expect(isSummarizerQuotaFailure(new Error('{"status":429,"message":"API\\nerror - invalid_api_key"}'))).toBe(false);
    expect(
      isSummarizerQuotaFailure(
        new Error('{"status":429,"message":"API error - invalid_api_key\\nSee account settings for details."}'),
      ),
    ).toBe(false);
    expect(
      isSummarizerQuotaFailure(
        new Error('{"status":429,"message":"Details:\\ninvalid_api_key (check account settings)"}'),
      ),
    ).toBe(false);
    expect(isSummarizerQuotaFailure(new Error(`${"\u001f ".repeat(4000)}x`))).toBe(false);
    expect(
      isSummarizerQuotaFailure({ error: { message: '{"message":"Request failed","metadata":{"status":429}}' } }),
    ).toBe(false);
    expect(
      isSummarizerQuotaFailure(
        new Error('{"message":"{\\"message\\":\\"Request failed\\",\\"metadata\\":{\\"status\\":429}}"}'),
      ),
    ).toBe(false);
    expect(isSummarizerQuotaFailure(new Error('{"status":429,"message":"rate limit exceeded'))).toBe(false);
    expect(
      isSummarizerQuotaFailure({ message: "short", error: { message: `Rate limit exceeded ${"x".repeat(8200)}` } }),
    ).toBe(false);
    expect(isSummarizerQuotaFailure(new Error(`Rate limit exceeded ${"x".repeat(8200)}`))).toBe(false);
    const deepQuota = JSON.stringify({
      message: JSON.stringify({
        message: JSON.stringify({
          message: JSON.stringify({
            message: JSON.stringify({ status: 429, message: "Rate limit exceeded" }),
          }),
        }),
      }),
    });
    expect(isSummarizerQuotaFailure(new Error(deepQuota))).toBe(false);
    const deepTerminal = JSON.stringify({
      status: 429,
      message: JSON.stringify({
        message: JSON.stringify({
          message: JSON.stringify({
            message: JSON.stringify({ status: 403 }),
          }),
        }),
      }),
    });
    expect(isSummarizerQuotaFailure(new Error(deepTerminal))).toBe(false);
    const manyTextScans = JSON.stringify({
      status: 429,
      message: JSON.stringify({ message: "a", error: { message: "b" }, response: { error: { message: "c" } } }),
      error: {
        message: JSON.stringify({ message: "d", error: { message: "e" }, response: { error: { message: "f" } } }),
      },
      response: {
        error: {
          message: JSON.stringify({ message: "g", error: { message: "h" }, response: { error: { message: "i" } } }),
        },
      },
    });
    expect(isSummarizerQuotaFailure(new Error(manyTextScans))).toBe(false);
    expect(isSummarizerQuotaFailure(new Error('{}{}{}{}{"status":429}'))).toBe(false);
    expect(isSummarizerQuotaFailure(new Error('{"status":429}{}{}{}{}'))).toBe(false);
    expect(isSummarizerQuotaFailure(new Error(`${" ".repeat(8000)}x`))).toBe(false);
    expect(isSummarizerQuotaFailure(new Error(`${" ".repeat(8000)}rate_limit_error-policy`))).toBe(false);
    expect(isSummarizerQuotaFailure(new Error("Insufficient permissions for this API key"))).toBe(false);
    expect(
      isSummarizerQuotaFailure(new Error('{"code":"invalid_api_key","message":"Could not read the rate limit policy"}')),
    ).toBe(false);
    expect(
      isSummarizerQuotaFailure(new Error('{"code":"invalid_api_key","message":"rate limit exceeded"}')),
    ).toBe(false);
    expect(
      isSummarizerQuotaFailure(new Error('{"status":403,"message":"rate limit exceeded"}')),
    ).toBe(false);
    expect(
      isSummarizerQuotaFailure(new Error('{"status":"403","message":"rate limit exceeded"}')),
    ).toBe(false);
    expect(
      isSummarizerQuotaFailure(new Error('{"status":403,"message":"rate limit exceeded')),
    ).toBe(false);
    expect(isSummarizerQuotaFailure(new Error("Could not read the rate limit policy"))).toBe(false);
    expect(isSummarizerQuotaFailure(new Error("Could not read the rate_limit_error policy"))).toBe(false);
    expect(isSummarizerQuotaFailure(Object.assign(new Error("Request failed"), { status: 401 }))).toBe(false);
    expect(isSummarizerQuotaFailure(Object.assign(new Error("Request failed"), { status: 403 }))).toBe(false);
    expect(isSummarizerQuotaFailure(Object.assign(new Error("429 Too Many Requests"), { status: 403 }))).toBe(false);
    expect(isSummarizerQuotaFailure(Object.assign(new Error("Forbidden: quota check failed"), { status: 403 }))).toBe(false);
    expect(isSummarizerQuotaFailure(Object.assign(new Error("Unauthorized: rate limit"), { status: 401 }))).toBe(false);
    expect(isSummarizerQuotaFailure(Object.assign(new Error("Access denied"), { code: "permission_denied" }))).toBe(false);
    expect(isSummarizerQuotaFailure(new Error("HTTP 403 Forbidden: billing admin required"))).toBe(false);
    expect(isSummarizerQuotaFailure(new Error("Invalid API key"))).toBe(false);
    expect(isSummarizerQuotaFailure(new Error("quota metadata unavailable"))).toBe(false);
    expect(isSummarizerQuotaFailure(new Error("billing page moved"))).toBe(false);
    expect(isSummarizerQuotaFailure(new Error("insufficient context length"))).toBe(false);
    expect(isSummarizerQuotaFailure(new Error("The summary agent tried to use a tool."))).toBe(false);
    expect(isSummarizerQuotaFailure(new Error("The summary agent ended with status timeout."))).toBe(false);
  });

  it("fails closed on truncated cause chains and terminates cleanly on cyclic chains", () => {
    const depth5 = Object.assign(new Error("Request failed"), { status: 403 });
    const depth4 = new Error("wrap 4", { cause: depth5 });
    const depth3 = new Error("wrap 3", { cause: depth4 });
    const depth2 = new Error("wrap 2", { cause: depth3 });
    const depth1 = Object.assign(new Error("429 Too Many Requests", { cause: depth2 }), { status: 429 });
    expect(isSummarizerQuotaFailure(depth1)).toBe(false);

    const cycleA: Error & { cause?: unknown } = Object.assign(new Error("429 Too Many Requests"), { status: 429 });
    const cycleB = new Error("wrap", { cause: cycleA });
    cycleA.cause = cycleB;
    expect(isSummarizerQuotaFailure(cycleA)).toBe(true);

    const c1: Error & { cause?: unknown } = new Error("429 Too Many Requests");
    const c2 = new Error("wrap 2");
    const c3 = new Error("wrap 3");
    const c4 = Object.assign(new Error("wrap 4", { cause: c1 }), { status: 403 });
    (c1 as { cause?: unknown }).cause = c2;
    (c2 as { cause?: unknown }).cause = c3;
    (c3 as { cause?: unknown }).cause = c4;
    expect(isSummarizerQuotaFailure(c1)).toBe(false);

    const q1: Error & { cause?: unknown } = new Error("429 Too Many Requests");
    const q2 = new Error("wrap 2");
    const q3 = new Error("wrap 3");
    const q4 = new Error("wrap 4", { cause: q1 });
    (q1 as { cause?: unknown }).cause = q2;
    (q2 as { cause?: unknown }).cause = q3;
    (q3 as { cause?: unknown }).cause = q4;
    expect(isSummarizerQuotaFailure(q1)).toBe(true);
  });
});

describe("summarize", () => {
  it("tries the next configured pool when the primary hits quota", async () => {
    const finishes = [
      { status: "error" as const, final: null, error: "You've hit your weekly limit", lastMessage: null },
      { status: "idle" as const, final: null, error: null, lastMessage: '{"speech":"Backup worked."}' },
    ];
    const archives: Array<ReturnType<typeof vi.fn>> = [];
    let call = 0;
    const create = vi.fn(async (_options: { config: { provider: string } }) => {
      const finish = finishes[call] ?? finishes[finishes.length - 1]!;
      call += 1;
      const archive = vi.fn(async () => ({ archivedAt: "now" }));
      archives.push(archive);
      return {
        id: `h${call}`,
        waitForFinish: vi.fn(async () => finish),
        archive,
        respondToPermission: vi.fn(async () => {}),
      };
    });
    const paseo = { workspaces: { ref: () => ({ agents: { create } }) } } as unknown as PaseoApi;
    const seenHelpers: string[] = [];
    const logged = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      const summary = await summarize(request, {
        paseo,
        provider: "claude/claude-haiku-4-5",
        fallbackProviders: ["codex/gpt-5.1-codex-mini"],
        timeoutMs: 1000,
        onHelperCreated: (id) => seenHelpers.push(id),
      });
      expect(summary).toEqual({ text: "Backup worked.", model: "codex/gpt-5.1-codex-mini" });
      expect(create).toHaveBeenCalledTimes(2);
      expect(create.mock.calls[0]?.[0]?.config.provider).toBe("claude/claude-haiku-4-5");
      expect(create.mock.calls[1]?.[0]?.config.provider).toBe("codex/gpt-5.1-codex-mini");
      expect(seenHelpers).toEqual(["h1", "h2"]);
      expect(archives[0]).toHaveBeenCalled();
      expect(archives[1]).not.toHaveBeenCalled();
      expect(logged).toHaveBeenCalledTimes(1);
    } finally {
      logged.mockRestore();
    }
  });

  it("retries on bare 429 Too Many Requests and RESOURCE_EXHAUSTED errors", async () => {
    for (const errMessage of ["429 Too Many Requests", "RESOURCE_EXHAUSTED"]) {
      const finishes = [
        { status: "error" as const, final: null, error: errMessage, lastMessage: null },
        { status: "idle" as const, final: null, error: null, lastMessage: '{"speech":"Retried ok."}' },
      ];
      let call = 0;
      const create = vi.fn(async (_options: { config: { provider: string } }) => {
        const finish = finishes[call] ?? finishes[finishes.length - 1]!;
        call += 1;
        return {
          id: `h${call}`,
          waitForFinish: vi.fn(async () => finish),
          archive: vi.fn(async () => ({ archivedAt: "now" })),
          respondToPermission: vi.fn(async () => {}),
        };
      });
      const paseo = { workspaces: { ref: () => ({ agents: { create } }) } } as unknown as PaseoApi;
      const logged = vi.spyOn(console, "warn").mockImplementation(() => {});
      try {
        const summary = await summarize(request, {
          paseo,
          provider: "claude/claude-haiku-4-5",
          fallbackProviders: ["codex/gpt-5.1-codex-mini"],
          timeoutMs: 1000,
        });
        expect(summary).toEqual({ text: "Retried ok.", model: "codex/gpt-5.1-codex-mini" });
        expect(create).toHaveBeenCalledTimes(2);
      } finally {
        logged.mockRestore();
      }
    }
  });

  it("retries on OAuth/auth/401/403 errors, emits AUTH_FAILURE warning, and cools down the provider", async () => {
    for (const errText of [
      "Failed to authenticate: OAuth session expired and could not be refreshed",
      '{"code":"invalid_api_key","message":"rate limit exceeded"}',
      '{"status":403,"message":"Insufficient permissions"}',
      "403 Forbidden: Insufficient permissions for this API key",
    ]) {
      const health = new ProviderHealthTracker({ now: () => 10_000 });
      const finishes = [
        { status: "error" as const, final: null, error: errText, lastMessage: null },
        { status: "idle" as const, final: null, error: null, lastMessage: '{"speech":"Auth fallback worked."}' },
      ];
      let call = 0;
      const create = vi.fn(async (_options: { config: { provider: string } }) => {
        const finish = finishes[call] ?? finishes[finishes.length - 1]!;
        call += 1;
        return {
          id: `h${call}`,
          waitForFinish: vi.fn(async () => finish),
          archive: vi.fn(async () => ({ archivedAt: "now" })),
          respondToPermission: vi.fn(async () => {}),
        };
      });
      const paseo = { workspaces: { ref: () => ({ agents: { create } }) } } as unknown as PaseoApi;
      const warned = vi.spyOn(console, "warn").mockImplementation(() => {});
      try {
        expect(classifySummarizerFailure(new Error(errText))).toBe("auth");
        expect(isRetryableSummarizerFailure(new Error(errText))).toBe(true);
        const summary = await summarize(request, {
          paseo,
          provider: "claude/claude-haiku-4-5",
          fallbackProviders: ["codex/gpt-6-luna"],
          health,
          timeoutMs: 1000,
        });
        expect(summary).toEqual({ text: "Auth fallback worked.", model: "codex/gpt-6-luna" });
        expect(create).toHaveBeenCalledTimes(2);
        expect(String(warned.mock.calls[0]?.[0] ?? "")).toContain("AUTH_FAILURE");
        // Second summary immediately prefers healthy fallback because `claude` is cooled down.
        await summarize(request, {
          paseo,
          provider: "claude/claude-haiku-4-5",
          fallbackProviders: ["codex/gpt-6-luna"],
          health,
          timeoutMs: 1000,
        });
        expect(create.mock.calls[2]?.[0]?.config.provider).toBe("codex/gpt-6-luna");
      } finally {
        warned.mockRestore();
      }
    }
  });

  it("retries on timeout, empty reply, unavailable, and runtime errors", async () => {
    const cases: Array<{ finish: unknown; expectedKind: string }> = [
      { finish: { status: "timeout", final: null, error: null, lastMessage: null }, expectedKind: "timeout" },
      { finish: { status: "idle", final: null, error: null, lastMessage: "   " }, expectedKind: "empty" },
      {
        finish: { status: "error", final: null, error: "Provider is unavailable", lastMessage: null },
        expectedKind: "unavailable",
      },
      {
        finish: { status: "error", final: null, error: "Unexpected socket hang up", lastMessage: null },
        expectedKind: "error",
      },
    ];
    for (const testCase of cases) {
      const finishes = [
        testCase.finish,
        { status: "idle" as const, final: null, error: null, lastMessage: '{"speech":"Recovered."}' },
      ];
      let call = 0;
      const create = vi.fn(async (_options: { config: { provider: string } }) => {
        const finish = finishes[call] ?? finishes[finishes.length - 1]!;
        call += 1;
        return {
          id: `h${call}`,
          waitForFinish: vi.fn(async () => finish),
          archive: vi.fn(async () => ({ archivedAt: "now" })),
          respondToPermission: vi.fn(async () => {}),
        };
      });
      const paseo = { workspaces: { ref: () => ({ agents: { create } }) } } as unknown as PaseoApi;
      const warned = vi.spyOn(console, "warn").mockImplementation(() => {});
      try {
        const summary = await summarize(request, {
          paseo,
          provider: "claude/claude-haiku-4-5",
          fallbackProviders: ["codex/gpt-6-luna"],
          timeoutMs: 1000,
        });
        expect(summary).toEqual({ text: "Recovered.", model: "codex/gpt-6-luna" });
        expect(create).toHaveBeenCalledTimes(2);
        expect(String(warned.mock.calls[0]?.[0] ?? "")).toContain(`(${testCase.expectedKind}:`);
      } finally {
        warned.mockRestore();
      }
    }
  });

  it("appends Paseo metadataGeneration.providers entries after explicit fallbacks", async () => {
    const finishes = [
      { status: "error" as const, final: null, error: "OAuth session expired", lastMessage: null },
      { status: "idle" as const, final: null, error: null, lastMessage: '{"speech":"From metadata config."}' },
    ];
    let call = 0;
    const create = vi.fn(async (_options: { config: { provider: string } }) => {
      const finish = finishes[call] ?? finishes[finishes.length - 1]!;
      call += 1;
      return {
        id: `h${call}`,
        waitForFinish: vi.fn(async () => finish),
        archive: vi.fn(async () => ({ archivedAt: "now" })),
        respondToPermission: vi.fn(async () => {}),
      };
    });
    const paseo = {
      workspaces: { ref: () => ({ agents: { create } }) },
      config: {
        get: vi.fn(async () => ({
          requestId: "r1",
          config: {
            metadataGeneration: {
              providers: [{ provider: "antigravity", model: "gemini-4-carbon" }],
            },
          },
        })),
      },
    } as unknown as PaseoApi;
    const warned = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      const summary = await summarize(request, {
        paseo,
        provider: "claude/claude-haiku-4-5",
        fallbackProviders: [],
        inheritMetadataProviders: true,
        timeoutMs: 1000,
      });
      expect(summary).toEqual({
        text: "From metadata config.",
        model: "antigravity/gemini-4-carbon",
      });
      expect(create.mock.calls.map((c) => c[0].config.provider)).toEqual([
        "claude/claude-haiku-4-5",
        "antigravity/gemini-4-carbon",
      ]);
    } finally {
      warned.mockRestore();
    }
  });

  it("does not retry when respondToPermission rejects even with a 429 message", async () => {
    const archive = vi.fn(async () => ({ archivedAt: "now" }));
    const respondToPermission = vi.fn(async () => {
      throw new Error("429 Too Many Requests");
    });
    const handle = {
      id: "h1",
      waitForFinish: vi.fn(async () => ({
        status: "permission",
        final: { pendingPermissions: [{ id: "p9" }] },
        error: null,
        lastMessage: null,
      })),
      archive,
      respondToPermission,
    } as unknown as PaseoAgentHandle;
    const create = vi.fn(async (_options: { config: { provider: string } }) => handle);
    const paseo = { workspaces: { ref: () => ({ agents: { create } }) } } as unknown as PaseoApi;
    await expect(
      summarize(request, {
        paseo,
        provider: "claude/claude-haiku-4-5",
        fallbackProviders: ["codex/gpt-5.1-codex-mini"],
        timeoutMs: 1000,
      }),
    ).rejects.toThrow("429 Too Many Requests");
    expect(create).toHaveBeenCalledTimes(1);
    expect(archive).toHaveBeenCalled();
  });

  it("fails fast on whitespace-only and bare-model primaries without calling create or throwing undefined", async () => {
    const { paseo, create } = fakePaseo(null);
    await expect(
      summarize(request, {
        paseo,
        provider: "   ",
        fallbackProviders: ["codex/gpt-5.1-codex-mini"],
        timeoutMs: 1000,
      }),
    ).rejects.toThrow(/provider\/model/);
    await expect(
      summarize(request, {
        paseo,
        provider: "   ",
        fallbackProviders: [],
        timeoutMs: 1000,
      }),
    ).rejects.toThrow(/provider\/model/);
    await expect(
      summarize(request, {
        paseo,
        provider: "claude-haiku-4-5",
        fallbackProviders: ["codex/gpt-5.1-codex-mini"],
        timeoutMs: 1000,
      }),
    ).rejects.toThrow(/provider\/model/);
    expect(create).not.toHaveBeenCalled();
  });

  it("does not retry on quota failure when fallbackProviders is omitted or explicitly empty", async () => {
    const { paseo, create } = fakePaseo({
      status: "error",
      final: null,
      error: "You've hit your weekly limit",
      lastMessage: null,
    });
    await expect(
      summarize(request, {
        paseo,
        provider: "claude/claude-haiku-4-5",
        timeoutMs: 1000,
      }),
    ).rejects.toThrow("weekly limit");
    await expect(
      summarize(request, {
        paseo,
        provider: "claude/claude-haiku-4-5",
        fallbackProviders: [],
        timeoutMs: 1000,
      }),
    ).rejects.toThrow("weekly limit");
    expect(create).toHaveBeenCalledTimes(2);
  });

  it("retries configured fallbacks when the primary times out", async () => {
    const finishes = [
      { status: "timeout" as const, final: null, error: null, lastMessage: null },
      { status: "idle" as const, final: null, error: null, lastMessage: '{"speech":"Fallback after timeout."}' },
    ];
    let call = 0;
    const create = vi.fn(async (_options: { config: { provider: string } }) => {
      const finish = finishes[call] ?? finishes[finishes.length - 1]!;
      call += 1;
      return {
        id: `h${call}`,
        waitForFinish: vi.fn(async () => finish),
        archive: vi.fn(async () => ({ archivedAt: "now" })),
        respondToPermission: vi.fn(async () => {}),
      };
    });
    const paseo = { workspaces: { ref: () => ({ agents: { create } }) } } as unknown as PaseoApi;
    const warned = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      const summary = await summarize(request, {
        paseo,
        provider: "claude/claude-haiku-4-5",
        fallbackProviders: ["codex/gpt-5.1-codex-mini"],
        timeoutMs: 1000,
      });
      expect(summary).toEqual({ text: "Fallback after timeout.", model: "codex/gpt-5.1-codex-mini" });
      expect(create).toHaveBeenCalledTimes(2);
    } finally {
      warned.mockRestore();
    }
  });

  it("walks multiple configured fallbacks after quota and billing failures", async () => {
    const finishes = [
      { status: "error" as const, final: null, error: "You've hit your weekly limit", lastMessage: null },
      { status: "error" as const, final: null, error: "Add a payment method to continue", lastMessage: null },
      { status: "idle" as const, final: null, error: null, lastMessage: '{"speech":"Third pool worked."}' },
    ];
    let call = 0;
    const create = vi.fn(async (_options: { config: { provider: string } }) => {
      const finish = finishes[call] ?? finishes[finishes.length - 1]!;
      call += 1;
      return {
        id: `h${call}`,
        waitForFinish: vi.fn(async () => finish),
        archive: vi.fn(async () => ({ archivedAt: "now" })),
        respondToPermission: vi.fn(async () => {}),
      };
    });
    const paseo = { workspaces: { ref: () => ({ agents: { create } }) } } as unknown as PaseoApi;
    const logged = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      const summary = await summarize(request, {
        paseo,
        provider: "claude/claude-haiku-4-5",
        fallbackProviders: ["codex/gpt-5.1-codex-mini", "antigravity/gemini-3-flash"],
        timeoutMs: 1000,
      });
      expect(summary).toEqual({ text: "Third pool worked.", model: "antigravity/gemini-3-flash" });
      expect(create).toHaveBeenCalledTimes(3);
      expect(create.mock.calls.map((c) => c[0].config.provider)).toEqual([
        "claude/claude-haiku-4-5",
        "codex/gpt-5.1-codex-mini",
        "antigravity/gemini-3-flash",
      ]);
    } finally {
      logged.mockRestore();
    }
  });

  it("archives every attempt and rethrows the last error when all fallbacks are exhausted", async () => {
    const finishes = [
      { status: "error" as const, final: null, error: "You've hit your weekly limit", lastMessage: null },
      { status: "error" as const, final: null, error: "429 Too Many Requests", lastMessage: null },
      { status: "error" as const, final: null, error: "RESOURCE_EXHAUSTED", lastMessage: null },
    ];
    const archives: Array<ReturnType<typeof vi.fn>> = [];
    let call = 0;
    const create = vi.fn(async (_options: { config: { provider: string } }) => {
      const finish = finishes[call] ?? finishes[finishes.length - 1]!;
      call += 1;
      const archive = vi.fn(async () => ({ archivedAt: "now" }));
      archives.push(archive);
      return {
        id: `h${call}`,
        waitForFinish: vi.fn(async () => finish),
        archive,
        respondToPermission: vi.fn(async () => {}),
      };
    });
    const paseo = { workspaces: { ref: () => ({ agents: { create } }) } } as unknown as PaseoApi;
    const logged = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      await expect(
        summarize(request, {
          paseo,
          provider: "claude/claude-haiku-4-5",
          fallbackProviders: ["codex/gpt-5.1-codex-mini", "antigravity/gemini-3-flash"],
          timeoutMs: 1000,
        }),
      ).rejects.toThrow("RESOURCE_EXHAUSTED");
      expect(create).toHaveBeenCalledTimes(3);
      for (const archive of archives) expect(archive).toHaveBeenCalled();
    } finally {
      logged.mockRestore();
    }
  });

  it("continues retrying when deleteAgent and archive both reject on the failed first helper", async () => {
    const finishes = [
      { status: "error" as const, final: null, error: "You've hit your weekly limit", lastMessage: null },
      { status: "idle" as const, final: null, error: null, lastMessage: '{"speech":"Second worked."}' },
    ];
    const archives: Array<ReturnType<typeof vi.fn>> = [];
    let archiveRejected = false;
    let call = 0;
    const create = vi.fn(async (_options: { config: { provider: string } }) => {
      const finish = finishes[call] ?? finishes[finishes.length - 1]!;
      call += 1;
      const helperNumber = call;
      const archive = vi.fn(async () => {
        if (helperNumber === 1) {
          archiveRejected = true;
          throw new Error("archive failed");
        }
        return { archivedAt: "now" };
      });
      archives.push(archive);
      return {
        id: `h${helperNumber}`,
        waitForFinish: vi.fn(async () => finish),
        archive,
        respondToPermission: vi.fn(async () => {}),
      };
    });
    const deleteAgent = vi.fn(async (id: string) => {
      if (id === "h1") throw new Error("delete failed");
    });
    const paseo = { workspaces: { ref: () => ({ agents: { create } }) } } as unknown as PaseoApi;
    const warned = vi.spyOn(console, "warn").mockImplementation(() => {});
    const errored = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      const summary = await summarize(request, {
        paseo,
        provider: "claude/claude-haiku-4-5",
        fallbackProviders: ["codex/gpt-5.1-codex-mini"],
        timeoutMs: 1000,
        deleteHelper: true,
        deleteAgent,
      });
      expect(summary).toEqual({ text: "Second worked.", model: "codex/gpt-5.1-codex-mini" });
      await vi.waitFor(() => {
        expect(deleteAgent).toHaveBeenCalledWith("h1");
        expect(deleteAgent).toHaveBeenCalledWith("h2");
        expect(archives[0]).toHaveBeenCalled();
        expect(archiveRejected).toBe(true);
      });
    } finally {
      warned.mockRestore();
      errored.mockRestore();
    }
  });

  it("sanitizes and truncates intermediate retry warning logs", async () => {
    const noisyError = `You've hit your weekly limit\r\nsecond\u2028line\u2029here\u0085\u0007 ${"x".repeat(300)}`;
    const finishes = [
      { status: "error" as const, final: null, error: noisyError, lastMessage: null },
      { status: "idle" as const, final: null, error: null, lastMessage: '{"speech":"Recovered."}' },
    ];
    let call = 0;
    const create = vi.fn(async (_options: { config: { provider: string } }) => {
      const finish = finishes[call] ?? finishes[finishes.length - 1]!;
      call += 1;
      return {
        id: `h${call}`,
        waitForFinish: vi.fn(async () => finish),
        archive: vi.fn(async () => ({ archivedAt: "now" })),
        respondToPermission: vi.fn(async () => {}),
      };
    });
    const paseo = { workspaces: { ref: () => ({ agents: { create } }) } } as unknown as PaseoApi;
    const warned = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      await summarize(request, {
        paseo,
        provider: "claude/claude-haiku-4-5",
        fallbackProviders: ["codex/gpt-5.1-codex-mini"],
        timeoutMs: 1000,
      });
      expect(warned).toHaveBeenCalledTimes(1);
      const line = String(warned.mock.calls[0]?.[0] ?? "");
      expect(line).not.toMatch(/[\r\n\u0000-\u001f\u007f-\u009f\u2028\u2029]/);
      expect(line).toContain("…");
      expect(line.length).toBeLessThan(260);
    } finally {
      warned.mockRestore();
    }
  });

  it("creates a delegated, auto-archived helper and returns its sentence", async () => {
    const { paseo, create, helper } = fakePaseo({
      status: "idle",
      final: null,
      error: null,
      lastMessage: '{"speech":"Login fix is done."}',
    });
    const seen: string[] = [];
    const summary = await summarize(request, {
      paseo,
      provider: "claude/claude-haiku-4-5",
      timeoutMs: 1000,
      prompt: "Summarise {{agent}}.",
      onHelperCreated: (id) => seen.push(id),
    });
    expect(summary).toEqual({ text: "Login fix is done.", model: "claude/claude-haiku-4-5" });
    expect(seen).toEqual(["h1"]);
    const options = create.mock.calls[0]?.[0] as Record<string, unknown>;
    expect(options).toMatchObject({
      config: { provider: "claude/claude-haiku-4-5" },
      parent: "a1",
      title: HELPER_TITLE,
      autoArchive: true,
      labels: { "herald.role": "summarizer" },
    });
    expect(options.outputSchema).toMatchObject({ required: ["speech"] });
    expect(options.prompt).toBe("Summarise Login fix.");
    expect(helper.archive).not.toHaveBeenCalled();
  });

  it("denies a helper that asks for a tool, archives it, and fails", async () => {
    const { paseo, helper } = fakePaseo({
      status: "permission",
      final: { pendingPermissions: [{ id: "p9" }] },
      error: null,
      lastMessage: null,
    });
    await expect(summarize(request, { paseo, provider: "p/m", timeoutMs: 1000 })).rejects.toThrow(
      "tried to use a tool",
    );
    expect(helper.respondToPermission).toHaveBeenCalledWith({
      requestId: "p9",
      response: { behavior: "deny", message: "Herald summaries must not use tools.", interrupt: true },
    });
    expect(helper.archive).toHaveBeenCalled();
  });

  it("archives a helper that timed out or errored", async () => {
    const { paseo, helper } = fakePaseo({ status: "timeout", final: null, error: null, lastMessage: null });
    await expect(summarize(request, { paseo, provider: "p/m", timeoutMs: 1000 })).rejects.toThrow(
      "status timeout",
    );
    expect(helper.archive).toHaveBeenCalled();
  });

  it("deletes the helper when the config asks, without archiving it too", async () => {
    const { paseo, helper } = fakePaseo({
      status: "idle",
      final: null,
      error: null,
      lastMessage: '{"speech":"Done."}',
    });
    const deleteAgent = vi.fn(async () => {});
    await summarize(request, { paseo, provider: "p/m", timeoutMs: 1000, deleteHelper: true, deleteAgent });
    // Fire-and-forget: the sentence does not wait on a child process.
    await vi.waitFor(() => expect(deleteAgent).toHaveBeenCalledWith("h1"));
    expect(helper.archive).not.toHaveBeenCalled();
  });

  it("archives a helper whose delete failed, so it does not sit in the subagent track", async () => {
    const { paseo, helper } = fakePaseo({ status: "timeout", final: null, error: null, lastMessage: null });
    const deleteAgent = vi.fn(async () => {
      throw new Error("Cannot connect to daemon");
    });
    const logged = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      await expect(
        summarize(request, { paseo, provider: "p/m", timeoutMs: 1000, deleteHelper: true, deleteAgent }),
      ).rejects.toThrow("status timeout");
      await vi.waitFor(() => expect(helper.archive).toHaveBeenCalled());
    } finally {
      logged.mockRestore();
    }
  });

  it("leaves the helper alone when deleting is switched off", async () => {
    const { paseo, helper } = fakePaseo({
      status: "idle",
      final: null,
      error: null,
      lastMessage: '{"speech":"Done."}',
    });
    const deleteAgent = vi.fn(async () => {});
    await summarize(request, { paseo, provider: "p/m", timeoutMs: 1000, deleteAgent });
    expect(deleteAgent).not.toHaveBeenCalled();
    expect(helper.archive).not.toHaveBeenCalled();
  });

  it("refuses an agent without a workspace", async () => {
    const { paseo, create } = fakePaseo(null);
    await expect(
      summarize({ ...request, agent: { ...request.agent, workspaceId: null } }, { paseo, provider: "p/m", timeoutMs: 1 }),
    ).rejects.toThrow("no workspace");
    expect(create).not.toHaveBeenCalled();
  });

  it("treats deleted caller agent errors as terminal without retrying fallbacks or cooling down providers", async () => {
    const missingCaller = new Error("Caller agent c4504d16-319e-4c21-bb7a-63e452ebc77e not found");
    expect(classifySummarizerFailure(missingCaller)).toBe("terminal");
    expect(isRetryableSummarizerFailure(missingCaller)).toBe(false);
    expect(classifySummarizerFailure(new Error("Unknown agent c4504d16-319e-4c21-bb7a-63e452ebc77e"))).toBe("terminal");

    const create = vi.fn(async () => {
      throw missingCaller;
    });
    const onProviderFailure = vi.fn();
    const health = new ProviderHealthTracker();
    const recordFailure = vi.spyOn(health, "recordFailure");
    const paseo = { workspaces: { ref: () => ({ agents: { create } }) } } as unknown as PaseoApi;

    await expect(
      summarize(request, {
        paseo,
        provider: "codex/gpt-6-luna",
        fallbackProviders: ["antigravity/gemini-4-carbon", "grok/grok-4.7-build-fast"],
        health,
        onProviderFailure,
        timeoutMs: 1000,
      }),
    ).rejects.toThrow("Caller agent c4504d16-319e-4c21-bb7a-63e452ebc77e not found");

    expect(create).toHaveBeenCalledTimes(1);
    expect(recordFailure).not.toHaveBeenCalled();
    expect(onProviderFailure).not.toHaveBeenCalled();
  });
});

type Finish = { status: string; final: null; error: string | null; lastMessage: string | null };
const ok = (text: string): Finish => ({ status: "idle", final: null, error: null, lastMessage: JSON.stringify({ speech: text }) });
const fail = (error: string): Finish => ({ status: "error", final: null, error, lastMessage: null });
const hang = Symbol("hang");

/** A daemon whose helpers answer per provider: a finish, a thrown create error, or never (hang). */
function scriptedPaseo(
  script: Record<string, Finish | Error | typeof hang>,
  extra: Record<string, unknown> = {},
) {
  const calls: string[] = [];
  const timeouts: Array<number | undefined> = [];
  const archives: Array<ReturnType<typeof vi.fn>> = [];
  let n = 0;
  const create = vi.fn(async (options: { config: { provider: string } }) => {
    const provider = options.config.provider;
    calls.push(provider);
    const step = script[provider];
    if (step instanceof Error) throw step;
    n += 1;
    const archive = vi.fn(async () => ({ archivedAt: "now" }));
    archives.push(archive);
    return {
      id: `h${n}`,
      waitForFinish: vi.fn(async (timeoutMs?: number) => {
        timeouts.push(timeoutMs);
        if (step === hang || step === undefined) return new Promise(() => undefined);
        return step;
      }),
      archive,
      respondToPermission: vi.fn(async () => {}),
    };
  });
  const paseo = { workspaces: { ref: () => ({ agents: { create } }) }, ...extra } as unknown as PaseoApi;
  return { paseo, calls, timeouts, archives, create };
}

function metadataConfig(providers: Array<{ provider: string; model?: string }>) {
  return {
    config: {
      get: vi.fn(async () => ({ requestId: "r1", config: { metadataGeneration: { providers } } })),
    },
  };
}

describe("failover review changes (#145)", () => {
  it("does not inherit Paseo's metadata providers unless the setting is on", async () => {
    const { paseo, calls } = scriptedPaseo(
      { "claude/claude-haiku-4-5": fail("OAuth session expired"), "antigravity/gemini-4-carbon": ok("Inherited.") },
      metadataConfig([{ provider: "antigravity", model: "gemini-4-carbon" }]),
    );
    const warned = vi.spyOn(console, "warn").mockImplementation(() => {});
    const errors = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      await expect(
        summarize(request, { paseo, provider: "claude/claude-haiku-4-5", fallbackProviders: [], timeoutMs: 5_000 }),
      ).rejects.toThrow("OAuth session expired");
      expect(calls).toEqual(["claude/claude-haiku-4-5"]);
      expect(DEFAULT_CONFIG.summarizer.inheritMetadataProviders).toBe(false);

      const on = await summarize(request, {
        paseo,
        provider: "claude/claude-haiku-4-5",
        fallbackProviders: [],
        inheritMetadataProviders: true,
        timeoutMs: 5_000,
      });
      expect(on.model).toBe("antigravity/gemini-4-carbon");
    } finally {
      warned.mockRestore();
      errors.mockRestore();
    }
  });

  it("does not call an inherited provider first just because the primary's usage could not be read", async () => {
    const { paseo, calls } = scriptedPaseo(
      { "claude/claude-haiku-4-5": ok("Primary.") },
      {
        ...metadataConfig([{ provider: "antigravity", model: "gemini-4-carbon" }]),
        providers: {
          listUsage: vi.fn(async () => ({
            requestId: "r",
            fetchedAt: "now",
            providers: [
              { providerId: "claude", displayName: "Claude", status: "error", planLabel: null, windows: [], error: "timed out" },
            ],
          })),
        },
      },
    );
    const health = new ProviderHealthTracker();
    const summary = await summarize(request, {
      paseo,
      provider: "claude/claude-haiku-4-5",
      inheritMetadataProviders: true,
      health,
      timeoutMs: 5_000,
    });
    expect(summary.model).toBe("claude/claude-haiku-4-5");
    expect(calls).toEqual(["claude/claude-haiku-4-5"]);
  });

  it("holds a chain of hanging providers to one deadline for the whole event", async () => {
    vi.useFakeTimers();
    try {
      const script: Record<string, typeof hang> = { "p0/m": hang };
      const fallbacks: string[] = [];
      for (let i = 1; i <= 8; i++) {
        script[`p${i}/m`] = hang;
        fallbacks.push(`p${i}/m`);
      }
      const metadata = Array.from({ length: 8 }, (_, i) => ({ provider: `q${i}`, model: "m" }));
      for (let i = 0; i < 8; i++) script[`q${i}/m`] = hang;
      const { paseo, calls, timeouts } = scriptedPaseo(script, metadataConfig(metadata));
      const warned = vi.spyOn(console, "warn").mockImplementation(() => {});
      let settled = false;
      const run = summarize(request, {
        paseo,
        provider: "p0/m",
        fallbackProviders: fallbacks,
        inheritMetadataProviders: true,
        timeoutMs: 90_000,
      }).catch((error: unknown) => error);
      void run.then(() => {
        settled = true;
      });
      await vi.advanceTimersByTimeAsync(89_000);
      expect(settled).toBe(false);
      await vi.advanceTimersByTimeAsync(1_001);
      expect(settled).toBe(true);
      // Each attempt only got what was left of the one deadline.
      for (let i = 1; i < timeouts.length; i++) expect(timeouts[i]!).toBeLessThanOrEqual(timeouts[i - 1]!);
      expect(calls.length).toBeGreaterThan(0);
      warned.mockRestore();
    } finally {
      vi.useRealTimers();
    }
  });

  it("really skips cooling providers, including other models of a provider that just failed with 401", async () => {
    const health = new ProviderHealthTracker();
    const { paseo, calls } = scriptedPaseo({
      "claude/claude-haiku-4-5": fail("401 Unauthorized"),
      "claude/claude-sonnet-4-6": ok("Sibling."),
      "codex/gpt-6-luna": ok("Codex."),
    });
    const warned = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      const summary = await summarize(request, {
        paseo,
        provider: "claude/claude-haiku-4-5",
        fallbackProviders: ["claude/claude-sonnet-4-6", "codex/gpt-6-luna"],
        health,
        timeoutMs: 5_000,
      });
      expect(summary.model).toBe("codex/gpt-6-luna");
      expect(calls).toEqual(["claude/claude-haiku-4-5", "codex/gpt-6-luna"]);

      // Next event: everything left is cooling down, so nothing is called again.
      health.recordFailure("codex/gpt-6-luna", "quota", "429");
      calls.length = 0;
      await expect(
        summarize(request, {
          paseo,
          provider: "claude/claude-haiku-4-5",
          fallbackProviders: ["claude/claude-sonnet-4-6", "codex/gpt-6-luna"],
          health,
          timeoutMs: 5_000,
        }),
      ).rejects.toThrow("cooling down");
      expect(calls).toEqual([]);
    } finally {
      warned.mockRestore();
    }
  });

  it("stops the chain on a workspace with no available directory without cooling providers down", async () => {
    const health = new ProviderHealthTracker();
    const recordFailure = vi.spyOn(health, "recordFailure");
    const { paseo, calls } = scriptedPaseo({
      "claude/claude-haiku-4-5": new Error("Workspace w1 has no available directory"),
      "codex/gpt-6-luna": ok("Never."),
    });
    await expect(
      summarize(request, {
        paseo,
        provider: "claude/claude-haiku-4-5",
        fallbackProviders: ["codex/gpt-6-luna"],
        health,
        timeoutMs: 5_000,
      }),
    ).rejects.toThrow("no available directory");
    expect(calls).toEqual(["claude/claude-haiku-4-5"]);
    expect(recordFailure).not.toHaveBeenCalled();
  });

  it("stops the remaining attempts when the summary is cancelled", async () => {
    const controller = new AbortController();
    const { paseo, calls, archives } = scriptedPaseo({
      "claude/claude-haiku-4-5": hang,
      "codex/gpt-6-luna": ok("Never."),
    });
    const run = summarize(request, {
      paseo,
      provider: "claude/claude-haiku-4-5",
      fallbackProviders: ["codex/gpt-6-luna"],
      signal: controller.signal,
      timeoutMs: 5_000,
    });
    await vi.waitFor(() => expect(calls).toEqual(["claude/claude-haiku-4-5"]));
    controller.abort();
    await expect(run).rejects.toThrow("cancelled");
    expect(calls).toEqual(["claude/claude-haiku-4-5"]);
    expect(archives[0]).toHaveBeenCalled();
  });

  it("classifies Paseo's session limit, disabled provider and expired OAuth session as provider failures", () => {
    expect(classifySummarizerFailure(new Error("You've hit your session limit"))).toBe("quota");
    expect(classifySummarizerFailure(new Error("Provider 'claude' is disabled"))).toBe("unavailable");
    expect(classifySummarizerFailure(new Error("OAuth session expired"))).toBe("auth");
    expect(classifySummarizerFailure(new Error("Workspace w1 is not active or has no available directory"))).toBe(
      "terminal",
    );
  });
});
