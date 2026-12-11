/**
 * Workers cannot read package.json from disk, which src/version.ts does at start-up.
 * wrangler.jsonc aliases `node:fs` to this file: readFileSync serves package.json from
 * the bundle, and everything else comes from the Workers `node:fs` (an in-memory /tmp).
 */
import pkg from "../../package.json";
export * from "fs";

export function readFileSync(path: unknown, ..._rest: unknown[]): string {
  if (String(path).endsWith("package.json")) return JSON.stringify({ version: pkg.version });
  throw new Error(`readFileSync is not available on Workers: ${String(path)}`);
}
