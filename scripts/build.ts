import { execFileSync } from "node:child_process";
import { resolve } from "node:path";

const root = resolve(import.meta.dirname, "..");

console.log("[build] 1/2 Building React UI with Vite...");
execFileSync("bunx", ["vite", "build"], { cwd: root, stdio: "inherit" });

console.log("[build] 2/2 Bundling MagPie plugin server (dist/plugin.mjs)...");
const result = await Bun.build({
  entrypoints: [resolve(root, "src/server/server.ts")],
  outdir: resolve(root, "dist"),
  naming: "plugin.mjs",
  target: "bun",
  format: "esm",
  minify: false,
  sourcemap: "none",
});

if (!result.success) {
  for (const log of result.logs) console.error(log);
  process.exit(1);
}

console.log("[build] Done: dist/plugin.mjs + dist/ui/");
