import { createHash, randomUUID } from "node:crypto";
import { cp, mkdir, readFile, realpath, rm, symlink, writeFile, readdir, lstat } from "node:fs/promises";
import { spawn } from "node:child_process";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const workspace = path.resolve(here, "../../..");
const stateName = ".sp143-diagnostic-state.json";
const backupName = ".sp143-diagnostic-backups";
const files = [
  "entrypoints/sidepanel/infrastructure/browser-initialization.ts",
  "entrypoints/sidepanel/bootstrap.ts",
  "entrypoints/sidepanel/main.tsx",
  "wxt.config.ts",
];
const hash = value => createHash("sha256").update(value).digest("hex");
const asJson = value => `${JSON.stringify(value, null, 2)}\n`;

function replaceOnce(source, anchor, replacement, label) {
  const index = source.indexOf(anchor);
  if (index < 0 || source.indexOf(anchor, index + anchor.length) >= 0) {
    throw new Error(`refusing patch: expected one exact anchor for ${label}`);
  }
  return source.slice(0, index) + replacement + source.slice(index + anchor.length);
}

const initHelpers = [
  "function sp143DiagnosticWrite(phase: string) {",
  "  const diagnostic = (globalThis as any).__SP143_DIAGNOSTIC__;",
  "  if (!diagnostic) return;",
  "  console.info(\"[SP143_DIAGNOSTIC]\" + JSON.stringify({",
  "    schemaVersion: 1, phase, buildMode: diagnostic.buildMode, wxtTarget: diagnostic.wxtTarget,",
  "    target: diagnostic.target, mode: diagnostic.mode, scenario: diagnostic.scenario,",
  "    chromeFactoryCalls: diagnostic.chromeFactoryCalls, webFactoryCalls: diagnostic.webFactoryCalls,",
  "    containerCount: diagnostic.containerCount, startupOutcome: diagnostic.startupOutcome,",
  "    consumer: diagnostic.consumer ?? null, uiCommitObserved: diagnostic.uiCommitObserved ?? null,",
  "    errorCategory: diagnostic.errorCategory ?? null,",
  "  }));",
  "}",
  "",
].join("\n");

function patchBrowserInit(source) {
  source = replaceOnce(source, "export function initializeSidepanelBrowser(\n", `${initHelpers}export function initializeSidepanelBrowser(\n`, "diagnostic logging helper");
  source = replaceOnce(source, "  if (mode === \"development-preview\") {\n", [
    "  const diagnosticHost = globalThis as any;",
    "  const diagnostic = diagnosticHost.__SP143_DIAGNOSTIC__ ??= {",
    "    schemaVersion: 1, buildMode: import.meta.env?.COMMAND ?? \"unknown\",",
    "    wxtTarget: import.meta.env?.BROWSER ?? null,",
    "    scenario: {",
    "      previewRequested: new URLSearchParams(globalThis.location?.search ?? \"\").get(\"preview\") === \"web\",",
    "      galleryRequested: new URLSearchParams(globalThis.location?.search ?? \"\").get(\"gallery\") === \"1\",",
    "    },",
    "    chromeFactoryCalls: 0, webFactoryCalls: 0, containerCount: 0, startupOutcome: \"pending\",",
    "  };",
    "  diagnostic.target = target;",
    "  diagnostic.mode = mode;",
    "  if (mode === \"development-preview\") {",
  ].join("\n"), "execution mode boundary");
  source = replaceOnce(source, "    return { target, mode, dependencies: factories.web() };\n", [
    "    diagnostic.webFactoryCalls++;",
    "    const dependencies = factories.web();",
    "    sp143DiagnosticWrite(\"factory-selection\");",
    "    return { target, mode, dependencies };",
    "",
  ].join("\n"), "Web factory boundary");
  source = replaceOnce(source, "  return { target, mode, dependencies: factories.chrome() };\n", [
    "  diagnostic.chromeFactoryCalls++;",
    "  const dependencies = factories.chrome();",
    "  sp143DiagnosticWrite(\"factory-selection\");",
    "  return { target, mode, dependencies };",
    "",
  ].join("\n"), "Chrome factory boundary");
  return source;
}

function patchBootstrap(source) {
  source = replaceOnce(source, "  return {\n    ...deps,\n", "  const services = {\n    ...deps,\n", "composition object");
  source = replaceOnce(source, "    api: createSidepanelApi(externalServiceClient),\n  };\n", [
    "    api: createSidepanelApi(externalServiceClient),",
    "  };",
    "  const diagnostic = (globalThis as any).__SP143_DIAGNOSTIC__;",
    "  if (diagnostic) {",
    "    diagnostic.containerCount++;",
    "    console.info(\"[SP143_DIAGNOSTIC]\" + JSON.stringify({",
    "      schemaVersion: 1, phase: \"container-created\", buildMode: diagnostic.buildMode,",
    "      wxtTarget: diagnostic.wxtTarget, target: diagnostic.target, mode: diagnostic.mode, scenario: diagnostic.scenario,",
    "      chromeFactoryCalls: diagnostic.chromeFactoryCalls, webFactoryCalls: diagnostic.webFactoryCalls,",
    "      containerCount: diagnostic.containerCount, startupOutcome: diagnostic.startupOutcome,",
    "    }));",
    "  }",
    "  return services;",
    "",
  ].join("\n"), "successful composition boundary");
  return source;
}

function patchMain(source) {
  const observer = [
    "function Sp143DiagnosticCommit({ consumer }: { consumer: string }) {",
    "  React.useEffect(() => {",
    "    const diagnostic = (globalThis as any).__SP143_DIAGNOSTIC__;",
    "    if (!diagnostic || diagnostic.startupOutcome !== \"pending\") return;",
    "    diagnostic.consumer = consumer;",
    "    diagnostic.uiCommitObserved = (document.getElementById(\"root\")?.childElementCount ?? 0) > 0;",
    "    diagnostic.startupOutcome = diagnostic.uiCommitObserved ? \"committed\" : \"commit-empty\";",
    "    console.info(\"[SP143_DIAGNOSTIC]\" + JSON.stringify({",
    "      schemaVersion: 1, phase: \"startup\", buildMode: diagnostic.buildMode, wxtTarget: diagnostic.wxtTarget,",
    "      target: diagnostic.target, mode: diagnostic.mode, scenario: diagnostic.scenario,",
    "      chromeFactoryCalls: diagnostic.chromeFactoryCalls, webFactoryCalls: diagnostic.webFactoryCalls,",
    "      containerCount: diagnostic.containerCount, startupOutcome: diagnostic.startupOutcome,",
    "      consumer: diagnostic.consumer, uiCommitObserved: diagnostic.uiCommitObserved,",
    "    }));",
    "  }, [consumer]);",
    "  return null;",
    "}",
    "",
  ].join("\n");
  source = replaceOnce(source, "async function startSidepanel() {\n", `${observer}async function startSidepanel() {\n`, "React commit observer");
  source = replaceOnce(source, "  ReactDOM.createRoot(root).render(\n", [
    "  const diagnostic = (globalThis as any).__SP143_DIAGNOSTIC__;",
    "  if (diagnostic) diagnostic.consumer = isGalleryMode ? \"gallery\" : \"app\";",
    "  ReactDOM.createRoot(root).render(",
    "",
  ].join("\n"), "selected consumer context");
  source = replaceOnce(source, "      <ApplicationServicesProvider services={services}>\n        <Consumer />\n", "      <ApplicationServicesProvider services={services}>\n        <Sp143DiagnosticCommit consumer={isGalleryMode ? \"gallery\" : \"app\"} />\n        <Consumer />\n", "committed UI observer mount");
  source = replaceOnce(source, "  console.error(\"Side Panel startup failed.\", error);\n", [
    "  const diagnostic = (globalThis as any).__SP143_DIAGNOSTIC__;",
    "  if (diagnostic) {",
    "    diagnostic.startupOutcome = \"failed\";",
    "    diagnostic.errorCategory = error instanceof Error ? error.name : \"non-error\";",
    "    console.info(\"[SP143_DIAGNOSTIC]\" + JSON.stringify({",
    "      schemaVersion: 1, phase: \"startup\", buildMode: diagnostic.buildMode, wxtTarget: diagnostic.wxtTarget,",
    "      target: diagnostic.target ?? null, mode: diagnostic.mode ?? null, scenario: diagnostic.scenario,",
    "      chromeFactoryCalls: diagnostic.chromeFactoryCalls, webFactoryCalls: diagnostic.webFactoryCalls,",
    "      containerCount: diagnostic.containerCount, startupOutcome: diagnostic.startupOutcome, errorCategory: diagnostic.errorCategory,",
    "    }));",
    "  }",
    "  console.error(\"Side Panel startup failed.\", error);",
    "",
  ].join("\n"), "sanitized startup failure record");
  return source;
}

function patchWxtConfig(source) {
  source = replaceOnce(source, "export default defineConfig({\n", "export default defineConfig({\n  webExt: { disabled: true },\n", "disable WXT automatic browser launch in copy");
  source = replaceOnce(source, "    <WxtViteConfig>{\n", "    <WxtViteConfig>{\n      cacheDir: \".sp143-cache/vite\",\n", "keep Vite cache inside copy");
  return source;
}

const transformers = new Map([[files[0], patchBrowserInit], [files[1], patchBootstrap], [files[2], patchMain], [files[3], patchWxtConfig]]);

function excluded(relative) {
  if (!relative) return false;
  const parts = relative.split(path.sep);
  const base = parts.at(-1) ?? "";
  const excludedNames = new Set([".git", "node_modules", ".output", ".wxt", ".aws", ".codex", ".agents", "reports", "prompts", "docs", "coverage", "playwright-report", "test-results", "dist"]);
  return parts.some(part => excludedNames.has(part) || /^\.env(?:\.|$)/.test(part)) ||
    /\.(?:pem|key|p12|pfx)$/i.test(base) || base === ".npmrc";
}

async function copyWorkspace() {
  const runId = randomUUID();
  const directory = path.join(os.tmpdir(), `sp143-diagnostic-${runId}`);
  await mkdir(directory, { recursive: false });
  try {
    await cp(workspace, directory, {
      recursive: true,
      filter: async source => {
        const relative = path.relative(workspace, source);
        if (excluded(relative)) return false;
        try { if ((await lstat(source)).isSymbolicLink()) return false; } catch { return false; }
        return true;
      },
    });
    await symlink(path.join(workspace, "node_modules"), path.join(directory, "node_modules"), "dir");
    const sourceHashes = {};
    for (const file of files) sourceHashes[file] = hash(await readFile(path.join(directory, file)));
    const state = { schemaVersion: 1, runId, status: "copied", sourceWorkspace: workspace, files, sourceHashes, patches: [] };
    await writeFile(path.join(directory, stateName), asJson(state), { mode: 0o600 });
    process.stdout.write(`${JSON.stringify({ schemaVersion: 1, runId, status: "copied", copyDirectory: directory, sourceHashes, envFilesCopied: false, originalWorkspaceModified: false })}\n`);
  } catch (error) {
    await rm(directory, { recursive: true, force: true });
    throw error;
  }
}

async function ownedCopy(argument) {
  if (!argument) throw new Error("copy directory is required");
  const candidate = path.resolve(argument);
  const basename = path.basename(candidate);
  if (!/^sp143-diagnostic-[0-9a-f-]{36}$/i.test(basename)) throw new Error("refusing path outside SP1.4.3 diagnostic naming scheme");
  const directory = await realpath(candidate);
  if (path.dirname(directory) !== await realpath(os.tmpdir())) throw new Error("refusing path outside system temporary directory");
  const statePath = path.join(directory, stateName);
  const state = JSON.parse(await readFile(statePath, "utf8"));
  if (state.schemaVersion !== 1 || basename !== `sp143-diagnostic-${state.runId}` || !Array.isArray(state.patches)) throw new Error("invalid diagnostic ownership marker");
  return { directory, statePath, state };
}

async function saveState(statePath, state) {
  await writeFile(statePath, asJson(state), { mode: 0o600 });
}

async function currentFileStates(directory, state, allowPreimage) {
  const results = [];
  for (const patch of state.patches) {
    const currentHash = hash(await readFile(path.join(directory, patch.file)));
    if (currentHash === patch.patchedHash) results.push({ file: patch.file, state: "diagnostic", currentHash });
    else if (allowPreimage && currentHash === patch.preimageHash) results.push({ file: patch.file, state: "preimage", currentHash });
    else throw new Error(`refusing operation: ${patch.file} no longer matches a recorded hash`);
  }
  return results;
}

async function applyCopy(argument) {
  const { directory, statePath, state } = await ownedCopy(argument);
  if (state.status !== "copied") throw new Error(`apply requires copied state, found ${state.status}`);
  const planned = [];
  for (const file of files) {
    const original = await readFile(path.join(directory, file), "utf8");
    const preimageHash = hash(original);
    if (preimageHash !== state.sourceHashes[file]) throw new Error(`refusing apply: preimage hash mismatch for ${file}`);
    const transformed = transformers.get(file)(original.replace(/\r\n/g, "\n"));
    const backupPath = path.join(backupName, `${file.replaceAll("/", "__")}.orig`);
    await mkdir(path.dirname(path.join(directory, backupPath)), { recursive: true });
    await writeFile(path.join(directory, backupPath), original, { mode: 0o600 });
    planned.push({ file, preimageHash, patchedHash: hash(transformed), backupPath, transformed });
  }
  state.patches = planned.map(({ file, preimageHash, patchedHash, backupPath }) => ({ file, preimageHash, patchedHash, backupPath }));
  state.status = "applied";
  await saveState(statePath, state);
  for (const item of planned) await writeFile(path.join(directory, item.file), item.transformed);
  process.stdout.write(`${JSON.stringify({ schemaVersion: 1, runId: state.runId, status: "applied", prefix: "[SP143_DIAGNOSTIC]", patches: state.patches.map(({ file, preimageHash, patchedHash }) => ({ file, preimageHash, patchedHash })), originalWorkspaceModified: false })}\n`);
}

async function restoreCopy(argument) {
  const { directory, statePath, state } = await ownedCopy(argument);
  if (state.status !== "applied") throw new Error(`restore requires applied state, found ${state.status}`);
  const current = await currentFileStates(directory, state, true);
  for (const result of current) {
    const patch = state.patches.find(item => item.file === result.file);
    const original = await readFile(path.join(directory, patch.backupPath));
    if (hash(original) !== patch.preimageHash) throw new Error(`refusing restore: exact preimage backup mismatch for ${patch.file}`);
  }
  for (const result of current) {
    if (result.state === "diagnostic") {
      const patch = state.patches.find(item => item.file === result.file);
      await writeFile(path.join(directory, patch.file), await readFile(path.join(directory, patch.backupPath)));
    }
  }
  const restored = await currentFileStates(directory, state, true);
  if (restored.some(item => item.state !== "preimage")) throw new Error("restore verification failed");
  state.status = "restored";
  await saveState(statePath, state);
  process.stdout.write(`${JSON.stringify({ schemaVersion: 1, runId: state.runId, status: "restored", files: restored.map(({ file, currentHash }) => ({ file, sha256: currentHash })), originalWorkspaceModified: false })}\n`);
}

async function runWxt(argument, operation, port) {
  const { directory, state } = await ownedCopy(argument);
  const requiredStatus = operation === "build-clean" ? "restored" : "applied";
  if (state.status !== requiredStatus) throw new Error(`${operation} requires ${requiredStatus} state, found ${state.status}`);
  if (state.status === "applied") await currentFileStates(directory, state, false);
  const executable = path.join(directory, "node_modules", ".bin", "wxt");
  const args = operation === "build-production" || operation === "build-clean" ? ["build"] : ["--host", "127.0.0.1", "--port", String(port)];
  if (operation === "serve-development" && (!Number.isInteger(Number(port)) || Number(port) < 1024 || Number(port) > 65535)) throw new Error("serve-development requires an approved unused port from 1024 to 65535");
  process.stdout.write(`${JSON.stringify({ schemaVersion: 1, runId: state.runId, operation, command: `${executable} ${args.join(" ")}`, cwd: directory, expectedOutput: path.join(directory, operation === "serve-development" ? ".output/chrome-mv3-dev" : ".output/chrome-mv3"), diagnosticCopy: true })}\n`);
  const child = spawn(executable, args, { cwd: directory, env: Object.fromEntries(["PATH", "TMPDIR", "TEMP", "TMP"].filter(key => process.env[key]).map(key => [key, process.env[key]])), stdio: "inherit" });
  const forward = signal => { if (!child.killed) child.kill(signal); };
  const onInt = () => forward("SIGINT");
  const onTerm = () => forward("SIGTERM");
  process.once("SIGINT", onInt);
  process.once("SIGTERM", onTerm);
  const exitCode = await new Promise((resolve, reject) => {
    child.once("error", reject);
    child.once("exit", (code, signal) => resolve(code ?? (signal ? 128 : 1)));
  }).finally(() => {
    process.removeListener("SIGINT", onInt);
    process.removeListener("SIGTERM", onTerm);
  });
  if (operation === "build-clean" && exitCode === 0) await checkCleanBuild(directory, state);
  process.stdout.write(`${JSON.stringify({ schemaVersion: 1, runId: state.runId, operation, exitCode })}\n`);
  if (exitCode !== 0) process.exitCode = Number(exitCode) || 1;
}

async function checkCleanBuild(directory, state) {
  const sourceStates = await currentFileStates(directory, state, true);
  if (sourceStates.some(item => item.state !== "preimage")) throw new Error("clean source still has diagnostic instrumentation");
  const outputDirectory = path.join(directory, ".output/chrome-mv3");
  const forbidden = ["[SP143_DIAGNOSTIC]", "__SP143_DIAGNOSTIC__", "Sp143DiagnosticCommit"];
  const matches = [];
  async function walk(folder) {
    let entries;
    try { entries = await readdir(folder, { withFileTypes: true }); } catch { return; }
    for (const entry of entries) {
      const fullPath = path.join(folder, entry.name);
      if (entry.isDirectory()) await walk(fullPath);
      else if (entry.isFile() && /\.(?:js|html|json|css)$/.test(entry.name)) {
        const contents = await readFile(fullPath, "utf8");
        if (forbidden.some(marker => contents.includes(marker))) matches.push(path.relative(directory, fullPath));
      }
    }
  }
  await walk(outputDirectory);
  if (matches.length) throw new Error(`clean production output contains diagnostic markers in ${matches.join(", ")}`);
  process.stdout.write(`${JSON.stringify({ schemaVersion: 1, runId: state.runId, cleanSource: true, cleanProductionOutput: true, diagnosticMarkersFound: 0 })}\n`);
}

async function cleanupCopy(argument) {
  const { directory, state } = await ownedCopy(argument);
  if (state.patches.length) await currentFileStates(directory, state, true);
  await rm(directory, { recursive: true, force: false });
  process.stdout.write(`${JSON.stringify({ schemaVersion: 1, runId: state.runId, cleanedDirectory: directory, removedOwnedCopyOnly: true, originalWorkspaceModified: false })}\n`);
}

async function main() {
  const [command, argument, port] = process.argv.slice(2);
  if (command === "copy") return copyWorkspace();
  if (command === "apply") return applyCopy(argument);
  if (command === "verify") {
    const { directory, state } = await ownedCopy(argument);
    const result = state.patches.length ? await currentFileStates(directory, state, state.status === "restored") : [];
    process.stdout.write(`${JSON.stringify({ schemaVersion: 1, runId: state.runId, status: state.status, files: result, originalWorkspaceModified: false })}\n`);
    return;
  }
  if (command === "build-production" || command === "serve-development") return runWxt(argument, command, port);
  if (command === "restore") return restoreCopy(argument);
  if (command === "build-clean") return runWxt(argument, command);
  if (command === "check-clean") {
    const { directory, state } = await ownedCopy(argument);
    if (state.status !== "restored") throw new Error(`check-clean requires restored state, found ${state.status}`);
    return checkCleanBuild(directory, state);
  }
  if (command === "cleanup") return cleanupCopy(argument);
  throw new Error("usage: diagnostic.mjs copy | apply <copy> | verify <copy> | build-production <copy> | serve-development <copy> <port> | restore <copy> | build-clean <copy> | check-clean <copy> | cleanup <copy>");
}

main().catch(error => {
  process.stderr.write(`${JSON.stringify({ schemaVersion: 1, status: "error", category: error instanceof Error ? error.name : "non-error", message: String(error?.message ?? "diagnostic failed").slice(0, 500) })}\n`);
  process.exitCode = 1;
});
