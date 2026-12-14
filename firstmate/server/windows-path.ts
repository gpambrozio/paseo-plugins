/** A spread of process.env loses Windows' case-insensitive property lookup.
 * Quoted portions may include semicolons. Empty entries never imply cwd. */
export function windowsPath(env: NodeJS.ProcessEnv): string[] {
  const key = Object.keys(env).find((name) => name.toUpperCase() === "PATH");
  const path = key ? env[key] : undefined;
  return (path?.match(/(?:[^";]|"[^"]*")+/g) ?? []).map((dir) => dir.replaceAll('"', "")).filter(Boolean);
}
