/**
 * Normalizes technical text (acronyms, code identifiers, version numbers,
 * file extensions, and common developer jargon) into natural spoken form
 * before handing it to macOS `say` or local `kokoro`.
 *
 * Kept intentionally conservative so ordinary English prose is untouched.
 */

/** Mixed-case tech names that must be matched before splitting camelCase. */
const MIXED_CASE_TERMS: ReadonlyArray<[RegExp, string]> = [
  [/\bOAuth\b/gi, "oh-auth"],
  [/\bPostgreSQL\b/gi, "post-gress"],
  [/\bSQLite\b/gi, "sequel-lite"],
  [/\bGraphQL\b/gi, "graph Q L"],
  [/\bkubectl\b/gi, "cube-control"],
  [/\bnginx\b/gi, "engine-x"],
  [/\bregex\b/gi, "reg-ex"],
  [/\bstdout\b/gi, "standard out"],
  [/\bstderr\b/gi, "standard error"],
  [/\bstdin\b/gi, "standard in"],
  [/\bmacOS\b/g, "mac O S"],
  [/\biOS\b/g, "eye O S"],
];

/**
 * Plural initialisms expanded after splitting `lowerUpper` boundaries and before
 * splitting uppercase runs (`[A-Z]+[A-Z][a-z]`), which would otherwise tear off
 * the final letter with the plural `s` (`APIs` → `AP Is`).
 */
const PLURAL_ACRONYM_TERMS: ReadonlyArray<[RegExp, string]> = [
  [/\bPRs\b/g, "P Rs"],
  [/\bAPIs\b/g, "A P Is"],
  [/\bCLIs\b/g, "C L Is"],
  [/\bURLs\b/g, "U R Ls"],
  [/\bRPCs\b/g, "R P Cs"],
  [/\bSDKs\b/g, "S D Ks"],
  [/\bMCPs\b/g, "M C Ps"],
  [/\bLLMs\b/g, "L L Ms"],
  [/\bJWTs\b/g, "J W Ts"],
  [/\bASTs\b/g, "A S Ts"],
  [/\bUUIDs\b/g, "U U I Ds"],
  [/\bPIDs\b/g, "P I Ds"],
  [/\bCPUs\b/g, "C P Us"],
  [/\bGPUs\b/g, "G P Us"],
];

/** Case-sensitive whole-word expansions for all-caps tech acronyms. */
const ACRONYM_TERMS: ReadonlyArray<[RegExp, string]> = [
  [/\bCI\/CD\b/g, "C I C D"],
  [/\bCI\b/g, "C I"],
  [/\bCD\b/g, "C D"],
  [/\bPR\b/g, "P R"],
  [/\bAPI\b/g, "A P I"],
  [/\bCLI\b/g, "C L I"],
  [/\bURL\b/g, "U R L"],
  [/\bRPC\b/g, "R P C"],
  [/\bSDK\b/g, "S D K"],
  [/\bMCP\b/g, "M C P"],
  [/\bSSH\b/g, "S S H"],
  [/\bTTS\b/g, "T T S"],
  [/\bSTT\b/g, "S T T"],
  [/\bLLM\b/g, "L L M"],
  [/\bJWT\b/g, "J W T"],
  [/\bTLS\b/g, "T L S"],
  [/\bSSL\b/g, "S S L"],
  [/\bDNS\b/g, "D N S"],
  [/\bTCP\b/g, "T C P"],
  [/\bUDP\b/g, "U D P"],
  [/\bHTTP\b/g, "H T T P"],
  [/\bHTTPS\b/g, "H T T P S"],
  [/\bHTML\b/g, "H T M L"],
  [/\bCSS\b/g, "C S S"],
  [/\bJSX\b/g, "J S X"],
  [/\bTSX\b/g, "T S X"],
  [/\bAST\b/g, "A S T"],
  [/\bUUID\b/g, "U U I D"],
  [/\bPID\b/g, "P I D"],
  [/\bCPU\b/g, "C P U"],
  [/\bGPU\b/g, "G P U"],
  [/\bRAM\b/g, "ram"],
  [/\bEOF\b/g, "E O F"],
  [/\bNPM\b/g, "N P M"],
  [/\bSQL\b/g, "sequel"],
  [/\bYAML\b/g, "yammel"],
  [/\bJSON\b/g, "jay-son"],
  [/\bTOML\b/g, "tommel"],
  [/\bONNX\b/g, "onnix"],
];

/** Common file extensions spoken cleanly when a filename slips through. */
const FILE_EXTENSIONS: ReadonlyArray<[RegExp, string]> = [
  [/\.json\b/gi, " dot jay-son"],
  [/\.tsx\b/gi, " dot T S X"],
  [/\.ts\b/gi, " dot T S"],
  [/\.jsx\b/gi, " dot J S X"],
  [/\.js\b/gi, " dot J S"],
  [/\.ya?ml\b/gi, " dot yammel"],
  [/\.toml\b/gi, " dot tommel"],
  [/\.md\b/gi, " dot M D"],
  [/\.py\b/gi, " dot pie"],
  [/\.sh\b/gi, " dot S H"],
  [/\.wav\b/gi, " dot wave"],
];

function applyTerms(text: string, terms: ReadonlyArray<[RegExp, string]>): string {
  let out = text;
  for (const [pattern, replacement] of terms) {
    out = out.replace(pattern, replacement);
  }
  return out;
}

/** Split `camelCase` (`fooBar` → `foo Bar`) before plural initialisms are expanded. */
function splitLowerToUpper(text: string): string {
  return text.replace(/([a-z0-9])([A-Z])/g, "$1 $2");
}

/** Split uppercase runs before a word (`HTTPServer` → `HTTP Server`), after plural initialisms are expanded. */
function splitUpperRunToWord(text: string): string {
  return text.replace(/([A-Z]+)([A-Z][a-z])/g, "$1 $2");
}

/** Split `snake_case` tokens (with at least one letter on each side) into words. */
function splitSnakeCase(text: string): string {
  return text.replace(/([A-Za-z0-9])_([A-Za-z0-9])/g, "$1 $2");
}

/** Turn `v0.17.5` or `1.2.3` into `version 0 point 17 point 5` / `1 point 2 point 3`. */
function normalizeVersions(text: string): string {
  return text
    .replace(/\bv(\d+(?:\.\d+)+)\b/g, (_match, nums: string) => `version ${nums.replace(/\./g, " point ")}`)
    .replace(/\b(\d+\.\d+\.\d+)\b/g, (_match, nums: string) => nums.replace(/\./g, " point "));
}

/**
 * Convert technical strings into cleaner spoken prose for both macOS `say` and
 * local `kokoro` TTS.
 */
export function normalizeForSpeech(text: string): string {
  let out = text.replace(/\[\[|\]\]/g, " ");
  out = applyTerms(out, FILE_EXTENSIONS);
  out = normalizeVersions(out);
  out = applyTerms(out, MIXED_CASE_TERMS);
  out = splitSnakeCase(out);
  out = splitLowerToUpper(out);
  out = applyTerms(out, PLURAL_ACRONYM_TERMS);
  out = splitUpperRunToWord(out);
  out = applyTerms(out, ACRONYM_TERMS);
  return out.replace(/\s+/g, " ").trim();
}
