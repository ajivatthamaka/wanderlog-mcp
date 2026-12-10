#!/usr/bin/env node
// Builds wanderlog-mcp.mcpb, a Claude Desktop extension bundle: dist/ plus production node_modules.
import { execFileSync } from "node:child_process";
import { cpSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("..", import.meta.url));
const stage = join(root, "build", "mcpb");
const out = join(root, "build", "wanderlog-mcp.mcpb");
const npm = process.platform === "win32" ? "npm.cmd" : "npm";
const npx = process.platform === "win32" ? "npx.cmd" : "npx";
const run = (cmd, args, cwd) =>
  execFileSync(cmd, args, { cwd, stdio: "inherit", shell: process.platform === "win32" });

run(npm, ["run", "build"], root);

rmSync(stage, { recursive: true, force: true });
mkdirSync(stage, { recursive: true });
for (const f of ["dist", "package.json", "package-lock.json", "README.md", "LICENSE"]) {
  cpSync(join(root, f), join(stage, f), { recursive: true });
}

// Keep the bundle's version in step with package.json so the extension and the MCP handshake agree.
const pkg = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));
const manifest = JSON.parse(readFileSync(join(root, "manifest.json"), "utf8"));
manifest.version = pkg.version;
writeFileSync(join(stage, "manifest.json"), JSON.stringify(manifest, null, 2) + "\n");

run(npm, ["ci", "--omit=dev", "--ignore-scripts", "--no-audit", "--no-fund"], stage);
run(npx, ["-y", "@anthropic-ai/mcpb@2.1.2", "pack", stage, out], root);
console.log(`\nBuilt ${out}`);
