import fs from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "vite";

const rootDir = fileURLToPath(new URL("..", import.meta.url));

function assertVersionsMatch() {
  const pkg = JSON.parse(fs.readFileSync(resolve(rootDir, "package.json"), "utf8"));
  const manifest = JSON.parse(fs.readFileSync(resolve(rootDir, "public/manifest.json"), "utf8"));
  if (pkg.version !== manifest.version) {
    throw new Error(
      `Version mismatch: package.json (${pkg.version}) !== public/manifest.json (${manifest.version})`,
    );
  }
}

// MV3 loads content.js and background.js as classic scripts, not ESM.
// Omit `extend: true` and target es2022 so neither bundle leaks top-level globals.
async function runBuild() {
  assertVersionsMatch();

  await build({
    configFile: false,
    root: rootDir,
    base: "./",
    build: {
      outDir: resolve(rootDir, "dist"),
      emptyOutDir: true,
      sourcemap: false,
      modulePreload: false,
      target: "es2022",
      rollupOptions: {
        input: {
          popup: resolve(rootDir, "popup.html"),
        },
      },
    },
  });

  await build({
    configFile: false,
    root: rootDir,
    publicDir: false,
    build: {
      outDir: resolve(rootDir, "dist"),
      emptyOutDir: false,
      sourcemap: false,
      target: "es2022",
      lib: {
        entry: resolve(rootDir, "src/content/index.ts"),
        name: "SegueContent",
        formats: ["iife"],
        fileName: () => "content.js",
      },
    },
  });

  await build({
    configFile: false,
    root: rootDir,
    publicDir: false,
    build: {
      outDir: resolve(rootDir, "dist"),
      emptyOutDir: false,
      sourcemap: false,
      target: "es2022",
      lib: {
        entry: resolve(rootDir, "src/background/index.ts"),
        name: "SegueBackground",
        formats: ["iife"],
        fileName: () => "background.js",
      },
    },
  });

  for (const script of ["dist/content.js", "dist/background.js"]) {
    const head = fs.readFileSync(resolve(rootDir, script), "utf8").slice(0, 20);
    if (!head.startsWith("(function()")) {
      throw new Error(`${script} must start cleanly with an IIFE (got: ${JSON.stringify(head)})`);
    }
  }
}

runBuild().catch((err) => {
  console.error(err);
  process.exitCode = 1;
});
