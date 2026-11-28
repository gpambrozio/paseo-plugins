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
