import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { build, version as esbuildVersion } from "esbuild";
import {
  copyFile,
  lstat,
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  realpath,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const workspace = path.resolve(here, "../..");
const productionArtifact = path.join(workspace, ".output/chrome-mv3");
const panelSource = path.join(here, "panel.ts");
const panelHtmlSource = path.join(here, "panel.html");
const OWNER_FILE = ".bac21-native-owner.json";
const OWNER_HASH_FILE = ".bac21-native-owner.sha256";
const INTEGRITY_FILE = ".bac21-native-integrity.json";
const INTEGRITY_HASH_FILE = ".bac21-native-integrity.sha256";
const OUTPUT_NAME = "extension";
const PREFIX = "bac21-native-test-";
const SYNTHETIC_SENTINELS = ["BAC21-SYNTH-001", "BAC21_NATIVE_HARNESS", "native-test.html", "native-test.js"];

const acceptedProductionHashes = new Map([
  ["assets/App-nHYv2yz4.css", "04de301529f525353390751144989dedd3fe5c65f9a8d46722e9eacb546bef13"],
  ["assets/DashboardPage-OeZq1Ld8.css", "883d350ac136b8e7a2d3c949adfe157b69fa78b3202f1181647e08ff798432c6"],
  ["assets/PlatformSelect-D0MB5sTy.css", "82c3e160a5038b67d49ec2a4b4100c1e69b2e036061b16d1b36276b707be7d11"],
  ["assets/StyleGallery-DDkHCYlS.css", "264b5981fbd8f994305893aad87f521117d17c33addbd2159fae02bb63f02c11"],
  ["assets/sidepanel-BVbqbSaO.css", "7a04a4b0db196f381f11170af53aea91d37f25c2ae4c6bb94c16f2afffde6f81"],
  ["background.js", "00368f3d547c5e1d6fc485932739445c066e63ea56d83c6f06eb8a223633ec8f"],
  ["chunks/App-D8qfwnNC.js", "5eed7e073dcb1d798cca8e0fb5aca7c3d45ab334a34d9df611d9c09dd107fd4b"],
  ["chunks/DashboardPage-p8xyRHTa.js", "b38577e9b23847111ac9c77d2f70a7dcebd2a3ca16400c3b1ebd5f0d9d6b9026"],
  ["chunks/PlatformSelect-JwSoDPzK.js", "d47f1c77623dfd71d4f5ee7aa955477674679b3501e06c98494f867ac2736571"],
  ["chunks/SettingsPage-DxTYvakE.js", "b717d9a96aee1af03c2b1f986e0abadd6f45a697417b2b26e6109ac58f2667e6"],
  ["chunks/StyleGallery-CyoadM_e.js", "13acccda9b810415fe0e5f734f55468e62e8aac22d329644b913f937757f9b77"],
  ["chunks/sidepanel-BkPEWNkW.js", "0bd67a2ef5f090a4c0281f17af70ce79cc999d21e5a70348b69ecb7ca9a07289"],
  ["content-scripts/content.js", "2d7c82394eb57872975a2d301308e6d9693c5071ccef6802e807ec3313723045"],
  ["manifest.json", "8fb3c0869e48f3ea345fc803291e82aca2f2cc03183ca6d29531aade88975101"],
  ["sidepanel.html", "e790abc7045979a4e53b253371380c0141a13efbe5baf84d93d00647098cafc3"],
]);

const hash = (bytes) => createHash("sha256").update(bytes).digest("hex");
const isInside = (parent, child) => {
  const relative = path.relative(parent, child);
  return relative === "" || (relative !== ".." && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative));
};

async function assertNoSymlinkTree(root) {
  const rootInfo = await lstat(root);
  if (rootInfo.isSymbolicLink() || !rootInfo.isDirectory()) throw new Error("artifact source/destination must be a real directory");
  for (const entry of await readdir(root, { withFileTypes: true })) {
    const absolute = path.join(root, entry.name);
    const info = await lstat(absolute);
    if (info.isSymbolicLink()) throw new Error(`symlink is not allowed in artifact tree: ${entry.name}`);
    if (info.isDirectory()) await assertNoSymlinkTree(absolute);
    else if (!info.isFile()) throw new Error(`non-regular artifact entry is not allowed: ${entry.name}`);
  }
}

async function inventoryTree(root) {
  await assertNoSymlinkTree(root);
  const result = new Map();
  async function visit(directory, prefix = "") {
    const entries = await readdir(directory, { withFileTypes: true });
    entries.sort((a, b) => a.name.localeCompare(b.name, "en"));
    for (const entry of entries) {
      const relative = prefix ? `${prefix}/${entry.name}` : entry.name;
      const absolute = path.join(directory, entry.name);
      if (entry.isDirectory()) await visit(absolute, relative);
      else result.set(relative, hash(await readFile(absolute)));
    }
  }
  await visit(root);
  return result;
}

function mapToObject(map) {
  return Object.fromEntries([...map.entries()].sort(([a], [b]) => a.localeCompare(b, "en")));
}

function assertInventory(actual, expected, label) {
  assert.deepEqual([...actual.entries()].sort(), [...expected.entries()].sort(), `${label} inventory does not match its approved hashes`);
}

function assertCopiedProductionUnchanged(source, copied) {
  for (const [relative, digest] of source) {
    if (relative === "manifest.json") continue;
    assert.equal(copied.get(relative), digest, `copied production file changed: ${relative}`);
  }
  assert.equal(copied.size, source.size + 2, "test artifact must contain only the copied files and two declared panel files");
  assert.equal(copied.has("native-test.html"), true);
  assert.equal(copied.has("native-test.js"), true);
}

function stripAllowedManifestChanges(manifest) {
  const value = structuredClone(manifest);
  delete value.name;
  if (value.side_panel) delete value.side_panel.default_path;
  return value;
}

function assertManifestAllowlist(original, candidate) {
  assert.equal(typeof original.name, "string", "production manifest must have a name");
  assert.equal(typeof original.side_panel?.default_path, "string", "production manifest must declare a Sidepanel path");
  assert.equal(candidate.name, `${original.name} BAC2.1 Native Test`, "test artifact name must be the declared test-only value");
  assert.equal(candidate.side_panel?.default_path, "native-test.html", "test artifact Sidepanel path must point to the test panel");
  assert.deepEqual(stripAllowedManifestChanges(candidate), stripAllowedManifestChanges(original), "manifest contains a change outside the two-field allowlist");
}

function assertNoProductionHarnessFiles(inventory, contentByPath) {
  for (const relative of inventory.keys()) {
    if (["native-test.html", "native-test.js"].includes(path.posix.basename(relative))) {
      throw new Error(`test-only file leaked into production artifact: ${relative}`);
    }
  }
  for (const [relative, content] of contentByPath) {
    for (const sentinel of SYNTHETIC_SENTINELS) {
      if (content.includes(sentinel)) throw new Error(`test-only marker leaked into production artifact file: ${relative}`);
    }
  }
}

function assertSafeTemporaryRoot(root, tempRoot, repoRoot) {
  const resolvedRoot = path.resolve(root);
  const resolvedTemp = path.resolve(tempRoot);
  const resolvedRepo = path.resolve(repoRoot);
  if (!isInside(resolvedTemp, resolvedRoot) || resolvedRoot === resolvedTemp || path.dirname(resolvedRoot) !== resolvedTemp) {
    throw new Error("owned output must be a direct child of the system temporary directory");
  }
  if (isInside(resolvedRepo, resolvedRoot)) throw new Error("owned output may not be inside the repository");
  if (!path.basename(resolvedRoot).startsWith(PREFIX)) throw new Error("owned output name is not recognized");
  return resolvedRoot;
}

async function copyTree(source, destination) {
  await assertNoSymlinkTree(source);
  await mkdir(destination, { recursive: false, mode: 0o700 });
  async function visit(from, to) {
    const entries = await readdir(from, { withFileTypes: true });
    entries.sort((a, b) => a.name.localeCompare(b.name, "en"));
    for (const entry of entries) {
      const sourcePath = path.join(from, entry.name);
      const targetPath = path.join(to, entry.name);
      if (!isInside(destination, targetPath)) throw new Error("copy path escaped the owned artifact directory");
      const info = await lstat(sourcePath);
      if (info.isSymbolicLink()) throw new Error(`symlink rejected during artifact copy: ${entry.name}`);
      if (info.isDirectory()) {
        await mkdir(targetPath, { recursive: false, mode: 0o700 });
        await visit(sourcePath, targetPath);
      } else if (info.isFile()) {
        await copyFile(sourcePath, targetPath);
      } else {
        throw new Error(`unsupported file type during artifact copy: ${entry.name}`);
      }
    }
  }
  await visit(source, destination);
}

async function readProductionText(root, inventory) {
  const result = new Map();
  for (const relative of inventory.keys()) {
    if (/\.(?:js|html|json|css)$/.test(relative)) {
      result.set(relative, await readFile(path.join(root, relative), "utf8"));
    }
  }
  return result;
}

async function verifyProductionArtifact(root) {
  const resolved = await realpath(root);
  const expectedRoot = await realpath(productionArtifact);
  if (resolved !== expectedRoot) throw new Error("production artifact resolved outside the approved output directory");
  const inventory = await inventoryTree(resolved);
  assertInventory(inventory, acceptedProductionHashes, "accepted production artifact");
  const manifest = JSON.parse(await readFile(path.join(resolved, "manifest.json"), "utf8"));
  if (manifest.manifest_version !== 3) throw new Error("accepted production artifact is not Manifest V3");
  if (manifest.background?.service_worker !== "background.js") throw new Error("unexpected production worker path");
  if (manifest.side_panel?.default_path !== "sidepanel.html") throw new Error("unexpected production Sidepanel path");
  if (!inventory.has(manifest.background.service_worker) || !inventory.has(manifest.side_panel.default_path)) {
    throw new Error("manifest references a missing production file");
  }
  for (const contentScript of manifest.content_scripts ?? []) {
    for (const file of contentScript.js ?? []) {
      if (!inventory.has(file)) throw new Error(`manifest references a missing content script: ${file}`);
    }
  }
  assertNoProductionHarnessFiles(inventory, await readProductionText(resolved, inventory));
  return { root: resolved, inventory, manifest };
}

async function buildPanelBundle() {
  const result = await build({
    absWorkingDir: workspace,
    entryPoints: [panelSource],
    bundle: true,
    write: false,
    format: "esm",
    platform: "browser",
    target: "chrome120",
    sourcemap: false,
    legalComments: "none",
    logLevel: "silent",
    define: {
      "import.meta.env.BROWSER": '"chrome"',
      "import.meta.env.COMMAND": '"build"',
      "import.meta.env.MODE": '"production"',
    },
  });
  if (result.errors.length || result.outputFiles.length !== 1) throw new Error("native test panel bundle did not produce exactly one local JavaScript file");
  return result.outputFiles[0].contents;
}

async function ensureLocalSources() {
  for (const file of [panelSource, panelHtmlSource]) {
    const info = await lstat(file);
    if (!info.isFile() || info.isSymbolicLink()) throw new Error("test panel source must be a regular repository file");
  }
}

async function verifyArtifactManifestDiff(original, candidate) {
  assertManifestAllowlist(original, candidate);
  const sourceHasKey = Object.hasOwn(original, "key");
  const candidateHasKey = Object.hasOwn(candidate, "key");
  if (sourceHasKey !== candidateHasKey) throw new Error("manifest key presence changed");
}

async function buildOwnedArtifact() {
  await ensureLocalSources();
  const production = await verifyProductionArtifact(productionArtifact);
  const temporaryBase = await realpath(os.tmpdir());
  const runRoot = await mkdtemp(path.join(temporaryBase, PREFIX));
  const safeRoot = assertSafeTemporaryRoot(runRoot, temporaryBase, workspace);
  const artifactRoot = path.join(safeRoot, OUTPUT_NAME);
  try {
    await copyTree(production.root, artifactRoot);
    const copiedBeforeOverlay = await inventoryTree(artifactRoot);
    assertInventory(copiedBeforeOverlay, production.inventory, "initial copied production artifact");

    const panelBundle = await buildPanelBundle();
    await copyFile(panelHtmlSource, path.join(artifactRoot, "native-test.html"));
    await writeFile(path.join(artifactRoot, "native-test.js"), panelBundle, { flag: "wx", mode: 0o600 });

    const copiedManifestPath = path.join(artifactRoot, "manifest.json");
    const testManifest = JSON.parse(await readFile(copiedManifestPath, "utf8"));
    testManifest.name = `${production.manifest.name} BAC2.1 Native Test`;
    testManifest.side_panel.default_path = "native-test.html";
    await verifyArtifactManifestDiff(production.manifest, testManifest);
    await writeFile(copiedManifestPath, `${JSON.stringify(testManifest, null, 2)}\n`, { flag: "w", mode: 0o600 });

    const finalArtifact = await inventoryTree(artifactRoot);
    assertCopiedProductionUnchanged(production.inventory, finalArtifact);
    assert.equal(finalArtifact.get("background.js"), production.inventory.get("background.js"), "production Background worker is not byte-identical");
    assert.equal(finalArtifact.get("content-scripts/content.js"), production.inventory.get("content-scripts/content.js"), "production content script is not byte-identical");
    const finalManifest = JSON.parse(await readFile(copiedManifestPath, "utf8"));
    await verifyArtifactManifestDiff(production.manifest, finalManifest);
    assert.deepEqual(finalManifest.permissions, production.manifest.permissions);
    assert.deepEqual(finalManifest.host_permissions, production.manifest.host_permissions);
    assert.deepEqual(finalManifest.content_scripts, production.manifest.content_scripts);
    assert.equal(finalManifest.background.service_worker, production.manifest.background.service_worker);
    assert.equal(finalManifest.key, production.manifest.key);
    assertNoProductionHarnessFiles(production.inventory, await readProductionText(production.root, production.inventory));

    const integrity = {
      schemaVersion: 1,
      runId: path.basename(safeRoot).slice(PREFIX.length),
      artifactDirectory: OUTPUT_NAME,
      productionArtifactDirectory: productionArtifact,
      builderSourceSha256: hash(await readFile(fileURLToPath(import.meta.url))),
      panelHtmlSourceSha256: hash(await readFile(panelHtmlSource)),
      panelTypeScriptSourceSha256: hash(await readFile(panelSource)),
      esbuildVersion,
      productionInventory: mapToObject(production.inventory),
      testArtifactInventory: mapToObject(finalArtifact),
      allowedManifestChanges: [
        { pointer: "/name", value: finalManifest.name },
        { pointer: "/side_panel/default_path", value: finalManifest.side_panel.default_path },
      ],
      identityFields: {
        keyPresent: Object.hasOwn(finalManifest, "key"),
        updateUrlPresent: Object.hasOwn(finalManifest, "update_url"),
        nativeDistinctExtensionIdVerified: false,
        nativeVerificationRequired: true,
      },
      copiedProductionFilesPreservedExceptManifest: true,
      productionArtifactUnmodified: true,
    };
    const integrityBytes = Buffer.from(`${JSON.stringify(integrity, null, 2)}\n`);
    await writeFile(path.join(safeRoot, INTEGRITY_FILE), integrityBytes, { flag: "wx", mode: 0o600 });
    const integrityDigest = hash(integrityBytes);
    await writeFile(path.join(safeRoot, INTEGRITY_HASH_FILE), `${integrityDigest}  ${INTEGRITY_FILE}\n`, { flag: "wx", mode: 0o600 });

    const owner = {
      schemaVersion: 1,
      purpose: "BAC2.1 native screenshot test artifact",
      runId: integrity.runId,
      ownedRoot: safeRoot,
      artifactDirectory: OUTPUT_NAME,
      integritySha256: integrityDigest,
      artifactInventory: mapToObject(finalArtifact),
    };
    const ownerBytes = Buffer.from(`${JSON.stringify(owner, null, 2)}\n`);
    await writeFile(path.join(safeRoot, OWNER_FILE), ownerBytes, { flag: "wx", mode: 0o600 });
    await writeFile(path.join(safeRoot, OWNER_HASH_FILE), `${hash(ownerBytes)}  ${OWNER_FILE}\n`, { flag: "wx", mode: 0o600 });

    const afterProduction = await verifyProductionArtifact(productionArtifact);
    assertInventory(afterProduction.inventory, production.inventory, "production artifact after overlay build");
    const rootEntries = (await readdir(safeRoot)).sort();
    assert.deepEqual(rootEntries, [INTEGRITY_FILE, INTEGRITY_HASH_FILE, OWNER_FILE, OWNER_HASH_FILE, OUTPUT_NAME].sort());

    process.stdout.write(`${JSON.stringify({
      status: "built-test-artifact",
      runId: integrity.runId,
      artifactPath: artifactRoot,
      integrityPath: path.join(safeRoot, INTEGRITY_FILE),
      inventoryFiles: finalArtifact.size,
      manifestSha256: finalArtifact.get("manifest.json"),
      backgroundSha256: finalArtifact.get("background.js"),
      contentScriptSha256: finalArtifact.get("content-scripts/content.js"),
      productionArtifactUnchanged: true,
      manifestChangedFieldsOnly: ["/name", "/side_panel/default_path"],
      permissionsUnchanged: true,
      extensionIdMustBeVerifiedNatively: true,
      chromeWasLaunched: false,
    }, null, 2)}\n`);
  } catch (error) {
    process.stderr.write(`${JSON.stringify({ status: "build-failed", ownedTemporaryPath: safeRoot, cleanup: "preserved for inspection; no automatic deletion", category: error?.name ?? "Error", message: String(error?.message ?? "artifact build failed").slice(0, 400) })}\n`);
    process.exitCode = 1;
  }
}

async function loadVerifiedOwnedArtifact(rootArgument) {
  const temporaryBase = await realpath(os.tmpdir());
  const root = assertSafeTemporaryRoot(rootArgument, temporaryBase, workspace);
  const info = await lstat(root);
  if (!info.isDirectory() || info.isSymbolicLink()) throw new Error("artifact root must be a real owned directory");
  const ownerPath = path.join(root, OWNER_FILE);
  const ownerHashPath = path.join(root, OWNER_HASH_FILE);
  const integrityPath = path.join(root, INTEGRITY_FILE);
  const integrityHashPath = path.join(root, INTEGRITY_HASH_FILE);
  for (const file of [ownerPath, ownerHashPath, integrityPath, integrityHashPath]) {
    const fileInfo = await lstat(file);
    if (!fileInfo.isFile() || fileInfo.isSymbolicLink()) throw new Error("ownership metadata is missing or unsafe");
  }
  const ownerBytes = await readFile(ownerPath);
  const ownerHashLine = (await readFile(ownerHashPath, "utf8")).trim();
  if (ownerHashLine !== `${hash(ownerBytes)}  ${OWNER_FILE}`) throw new Error("ownership marker hash mismatch");
  const owner = JSON.parse(ownerBytes.toString("utf8"));
  if (owner.schemaVersion !== 1 || owner.purpose !== "BAC2.1 native screenshot test artifact" || owner.ownedRoot !== root || owner.artifactDirectory !== OUTPUT_NAME || !owner.runId) {
    throw new Error("ownership marker does not match this generated artifact");
  }
  const integrityBytes = await readFile(integrityPath);
  const integrityHashLine = (await readFile(integrityHashPath, "utf8")).trim();
  if (integrityHashLine !== `${hash(integrityBytes)}  ${INTEGRITY_FILE}` || owner.integritySha256 !== hash(integrityBytes)) {
    throw new Error("integrity record hash mismatch");
  }
  const integrity = JSON.parse(integrityBytes.toString("utf8"));
  if (integrity.schemaVersion !== 1 || integrity.runId !== owner.runId || integrity.artifactDirectory !== OUTPUT_NAME) {
    throw new Error("integrity record does not match its ownership marker");
  }
  const production = await verifyProductionArtifact(productionArtifact);
  assertInventory(production.inventory, new Map(Object.entries(integrity.productionInventory)), "current production artifact");
  const artifactRoot = path.join(root, OUTPUT_NAME);
  const actual = await inventoryTree(artifactRoot);
  assertInventory(actual, new Map(Object.entries(owner.artifactInventory)), "owned test artifact");
  assertCopiedProductionUnchanged(production.inventory, actual);
  const testManifest = JSON.parse(await readFile(path.join(artifactRoot, "manifest.json"), "utf8"));
  assertManifestAllowlist(production.manifest, testManifest);
  assert.equal(testManifest.key, production.manifest.key);
  assert.deepEqual(testManifest.permissions, production.manifest.permissions);
  assert.deepEqual(testManifest.host_permissions, production.manifest.host_permissions);
  assert.deepEqual(testManifest.content_scripts, production.manifest.content_scripts);
  assert.equal(actual.get("background.js"), production.inventory.get("background.js"));
  assert.equal(actual.get("content-scripts/content.js"), production.inventory.get("content-scripts/content.js"));
  const entries = (await readdir(root)).sort();
  assert.deepEqual(entries, [INTEGRITY_FILE, INTEGRITY_HASH_FILE, OWNER_FILE, OWNER_HASH_FILE, OUTPUT_NAME].sort(), "owned directory contains unexpected files");
  return { root, owner, integrity, artifactRoot, actualInventory: actual };
}

async function verifyOwnedArtifact(rootArgument) {
  const { root, owner, integrity, actualInventory } = await loadVerifiedOwnedArtifact(rootArgument);
  process.stdout.write(`${JSON.stringify({
    status: "verified-owned-artifact",
    runId: owner.runId,
    artifactPath: path.join(root, OUTPUT_NAME),
    inventoryFiles: actualInventory.size,
    manifestSha256: actualInventory.get("manifest.json"),
    backgroundSha256: actualInventory.get("background.js"),
    contentScriptSha256: actualInventory.get("content-scripts/content.js"),
    productionArtifactUnchanged: integrity.productionArtifactUnmodified === true,
    nativeExtensionIdStillRequiresChromeCheck: integrity.identityFields?.nativeVerificationRequired === true,
  }, null, 2)}\n`);
}

async function cleanupOwnedArtifact(rootArgument) {
  const { root } = await loadVerifiedOwnedArtifact(rootArgument);
  await rm(root, { recursive: true, force: false });
  process.stdout.write(`${JSON.stringify({ status: "cleaned-owned-artifact", removedPath: root, onlyOwnedArtifactRemoved: true })}\n`);
}

async function runSelfTests() {
  const original = {
    name: "Production",
    version: "1.2.3",
    manifest_version: 3,
    background: { service_worker: "background.js" },
    side_panel: { default_path: "sidepanel.html" },
    permissions: ["tabs", "scripting"],
    host_permissions: ["<all_urls>"],
    content_scripts: [{ matches: ["<all_urls>"], js: ["content.js"] }],
  };
  const allowed = structuredClone(original);
  allowed.name = "Production BAC2.1 Native Test";
  allowed.side_panel.default_path = "native-test.html";
  assertManifestAllowlist(original, allowed);
  const changedPermission = structuredClone(allowed);
  changedPermission.permissions.push("cookies");
  assert.throws(() => assertManifestAllowlist(original, changedPermission));

  assertSafeTemporaryRoot(path.join(os.tmpdir(), `${PREFIX}selftest`), os.tmpdir(), workspace);
  assert.throws(() => assertSafeTemporaryRoot(path.join(workspace, `${PREFIX}unsafe`), os.tmpdir(), workspace));
  assert.throws(() => assertInventory(new Map([["background.js", "changed"]]), new Map([["background.js", "approved"]]), "negative inventory test"));
  assert.throws(() => assertCopiedProductionUnchanged(new Map([["background.js", "one"]]), new Map([["background.js", "two"]])));
  assertNoProductionHarnessFiles(new Map([["background.js", "approved-hash"]]), new Map([["background.js", "normal production text"]]));
  assert.throws(() => assertNoProductionHarnessFiles(new Map([["native-test.js", "hash"]]), new Map()));
  assert.throws(() => assertNoProductionHarnessFiles(new Map([["background.js", "hash"]]), new Map([["background.js", "BAC21-SYNTH-001"]])));

  const tempBase = await realpath(os.tmpdir());
  const temp = await mkdtemp(path.join(tempBase, "bac21-native-selftest-"));
  try {
    const source = path.join(temp, "source");
    const destination = path.join(temp, "destination");
    await mkdir(source);
    await writeFile(path.join(source, "target.txt"), "owned test file");
    await symlink(path.join(source, "target.txt"), path.join(source, "link.txt"));
    await assert.rejects(() => copyTree(source, destination));
    assert.equal(await lstat(destination).then(() => true, () => false), false, "symlink rejection must happen before destination creation");
  } finally {
    const resolved = await realpath(temp);
    if (path.dirname(resolved) !== tempBase || !path.basename(resolved).startsWith("bac21-native-selftest-")) {
      throw new Error("self-test temp ownership changed; refusing cleanup");
    }
    await rm(resolved, { recursive: true, force: false });
  }
  process.stdout.write("PASS: manifest allowlist, inventory mismatch, copy integrity, temp-path safety, symlink rejection, and production exclusion negative checks.\n");
}

async function main(argv) {
  if (argv.length === 0) return buildOwnedArtifact();
  if (argv.length === 1 && argv[0] === "--self-test") return runSelfTests();
  if (argv.length === 2 && argv[0] === "--verify") return verifyOwnedArtifact(argv[1]);
  if (argv.length === 2 && argv[0] === "--cleanup") return cleanupOwnedArtifact(argv[1]);
  throw new Error("usage: node tests/native/build-artifact.mjs [--self-test | --verify <owned-temp-path> | --cleanup <owned-temp-path>]");
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  main(process.argv.slice(2)).catch((error) => {
    process.stderr.write(`${JSON.stringify({ status: "error", category: error?.name ?? "Error", message: String(error?.message ?? "native artifact operation failed").slice(0, 400) })}\n`);
    process.exitCode = 1;
  });
}
