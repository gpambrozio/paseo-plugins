/** Ignore empty entries so the watch home never becomes an implicit search directory. */
export function windowsPath(env: NodeJS.ProcessEnv): string[] {
  return (env.PATH ?? env.Path ?? "").split(";").map((dir) => dir.replace(/^"(.*)"$/, "$1")).filter(Boolean);
}
