import { describe, expect, it } from "vitest";

import { normalizeForSpeech } from "./normalize";

describe("normalizeForSpeech", () => {
  it("expands common developer acronyms and jargon", () => {
    expect(normalizeForSpeech("Opened a PR for the CLI API with OAuth and YAML config.")).toBe(
      "Opened a P R for the C L I A P I with oh-auth and yammel config.",
    );
    expect(normalizeForSpeech("PostgreSQL and SQLite queries over SSH.")).toBe(
      "post-gress and sequel-lite queries over S S H.",
    );
  });

  it("splits camelCase and snake_case identifiers", () => {
    expect(normalizeForSpeech("Updated speechSettings and plugin_data.")).toBe(
      "Updated speech Settings and plugin data.",
    );
    expect(normalizeForSpeech("FastAPI uses JSON over HTTP.")).toBe(
      "Fast A P I uses jay-son over H T T P.",
    );
    expect(normalizeForSpeech("FastAPI and HTTPServer handle FastAPIs and HTTPServers.")).toBe(
      "Fast A P I and H T T P Server handle Fast A P Is and H T T P Servers.",
    );
    expect(normalizeForSpeech("parseURLsFromText and openPRs")).toBe(
      "parse U R Ls From Text and open P Rs",
    );
  });

  it("expands plural initialisms without splitting their plural suffix", () => {
    expect(normalizeForSpeech("Updated the APIs and SDKs used by the LLMs.")).toBe(
      "Updated the A P Is and S D Ks used by the L L Ms.",
    );
    expect(normalizeForSpeech("Merged PRs for CLIs, URLs, RPCs, and UUIDs.")).toBe(
      "Merged P Rs for C L Is, U R Ls, R P Cs, and U U I Ds.",
    );
  });

  it("normalizes version numbers and file extensions", () => {
    expect(normalizeForSpeech("Upgraded to v0.17.5 in speech.json and say.ts.")).toBe(
      "Upgraded to version 0 point 17 point 5 in speech dot jay-son and say dot T S.",
    );
  });

  it("strips embedded say brackets and folds whitespace", () => {
    expect(normalizeForSpeech("Done.\n\n[[slnc 500]] Next   line")).toBe("Done. slnc 500 Next line");
  });
});
