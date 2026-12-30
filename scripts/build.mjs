import fs from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "vite";

const rootDir = fileURLToPath(new URL("..", import.meta.url));
const defaultGeckoId = "segue@ysfw.github.io";

function buildFirefoxTarget() {
  const distDir = resolve(rootDir, "dist");
  const firefoxDir = resolve(rootDir, "dist-firefox");
  const manifestPath = resolve(distDir, "manifest.json");
  const manifest = JSON.parse(fs.readFileSync(manifestPath, "utf8"));

  if (!manifest.background?.service_worker) {
    throw new Error("Expected public/manifest.json to declare background.service_worker.");
  }

  fs.rmSync(firefoxDir, { recursive: true, force: true });
  fs.cpSync(distDir, firefoxDir, { recursive: true });

  const geckoId = process.env.GECKO_EXTENSION_ID?.trim() || defaultGeckoId;
  const firefoxManifest = {
    ...manifest,
    background: {
      scripts: [manifest.background.service_worker],
    },
    browser_specific_settings: {
      gecko: {
        id: geckoId,
        strict_min_version: "115.0",
        data_collection_permissions: {
          required: ["none"],
        },
      },
    },
  };
  delete firefoxManifest.minimum_chrome_version;

  fs.writeFileSync(
    resolve(firefoxDir, "manifest.json"),
    `${JSON.stringify(firefoxManifest, null, 2)}\n`,
  );
}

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

  buildFirefoxTarget();
}

runBuild().catch((err) => {
  console.error(err);
  process.exitCode = 1;
});
