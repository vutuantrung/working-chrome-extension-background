#!/usr/bin/env node
// Test-only, two-stage static preview. This launcher is not an OS sandbox.
import { createHash } from "node:crypto";
import { createServer } from "node:http";
import {
  lstat, mkdir, readFile, realpath, readdir, writeFile,
} from "node:fs/promises";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../..");
const FIXTURE = path.join(REPO, "tests/sidepanel/interactive-auth");
const ENTRY = path.join(FIXTURE, "index.html");
const CSS = path.join(REPO, "entrypoints/sidepanel/assets/css/main.css");
const HOST = "127.0.0.1";
const PORT = 4173;
const ENTRY_URL = "/tests/sidepanel/interactive-auth/index.html";
const MAX_FILES = 512;
const MAX_FILE = 8 * 1024 * 1024;
const MAX_TOTAL = 64 * 1024 * 1024;
const MAX_REQUESTS = 2048;
const MAX_CONNECTIONS = 16;
const MAX_LIFETIME_MS = 180_000;
const LOCK_SHA256 = "fffe9cdd189be56fe8eaa52b718239739c235ba330828a5c4f3a47ec1eaa5a35";
const TEMPLATE_SHA256 = "a79086dd04ce20c2d3e83f3ce0edcb5556eca64ea380186c9d4d50e557040586";
const VITE_MANIFEST_SHA256 = "267723454e82eb367ff2dcf71315953ea1b8ade6c0aa6b072421056c53e6cebe";
const VITE_ENTRY_SHA256 = "8b142bd1231a46bf2cad4c05b3f76de5b183064ee771b9934fbaffb70b914652";
const TAILWIND_VITE_MANIFEST_SHA256 = "28fdb712cd226c46d3c1d8eb8a2795abcbf2729f325dd495bc02ac07d6263bb8";
const TAILWIND_VITE_ENTRY_SHA256 = "fa2db356f727a52e80cc74d23ce5af5be96f21e7398202e6c4dc3c0a4aca61bd";
const ESBUILD_MANIFEST_SHA256 = "3d3a5408da21fc3b37d07818a566d320d0be34534696f475401f4ecc247a8f23";
const ESBUILD_LOCK_VERSION = "0.27.1";
const SOURCE_IDENTITIES = new Map([
  ["tests/sidepanel/interactive-auth/index.html", "266b3ac0dafe9de850818c0805486b0d8c82dece029bc7fbfd8092835b9689e7"],
  ["tests/sidepanel/interactive-auth/entry.tsx", "4d7af54b82b243c17526eb776bc7b37ad9a35ed5fb807bae5461a9a500989634"],
  ["tests/sidepanel/interactive-auth/fixture.ts", "c1f98bf10f637d00106c1ebbee0f7b2dd8ee40ed88a7e9d00d23851993a1b1b1"],
  ["tests/sidepanel/interactive-auth/guard.ts", "158795c7e282ea09d7f28ae25c8d9589bac0bced7723950ffcd4ddca09920889"],
  ["entrypoints/sidepanel/assets/css/main.css", "f3dcff2856331ddc33c25b5b1e0914a7cd0812d432401f13ac9fb4a0aa178be3"],
]);
const VITE_PNPM_KEY = "vite@7.3.0_@types+node@25.0.2_jiti@2.7.0_lightningcss@1.32.0";
const PLUGIN_PNPM_KEY = "@tailwindcss+vite@4.3.1_vite@7.3.0_@types+node@25.0.2_jiti@2.7.0_lightningcss@1.32.0_";
const MANIFEST = ".ul2-static-manifest.json";
const CSP = [
  "default-src 'none'", "base-uri 'none'", "object-src 'none'",
  "script-src 'self'", "style-src 'self' 'unsafe-inline'",
  "img-src 'self' data:", "font-src 'self' data:", "connect-src 'none'",
  "worker-src 'none'", "frame-src 'none'", "media-src 'none'",
  "form-action 'none'", "manifest-src 'none'", "frame-ancestors 'none'",
].join("; ");

function stop(message) { throw new Error(`preview-lite: ${message}`); }
function sha(bytes) { return createHash("sha256").update(bytes).digest("hex"); }
function canonical(value) { return `${JSON.stringify(value, null, 2)}\n`; }
function args(argv) {
  const [mode, flag, value, reviewFlag, reviewedHash, extra] = argv;
  if (extra !== undefined || !["build", "serve"].includes(mode) || flag !== "--output" || !value ||
      (mode === "build" && reviewFlag !== undefined) ||
      (mode === "serve" && (reviewFlag !== "--manifest-sha256" || !/^[0-9a-f]{64}$/.test(reviewedHash ?? "")))) {
    stop("usage: preview-lite.mjs build --output <fresh-private-directory> | serve --output <private-directory> --manifest-sha256 <Human-reviewed-sha256>");
  }
  return { mode, output: path.resolve(value), reviewedHash };
}
function inside(parent, child) {
  const rel = path.relative(parent, child);
  return rel === "" || (!rel.startsWith(`..${path.sep}`) && rel !== ".." && !path.isAbsolute(rel));
}
async function regular(pathname, limit = MAX_FILE, singleLink = true) {
  const info = await lstat(pathname);
  if (!info.isFile() || info.isSymbolicLink() || (singleLink && info.nlink !== 1) || info.size > limit) stop("unsafe or oversized file");
  return readFile(pathname);
}
async function packageAt(root, name, version, manifestHash, exportHash, exportRelative) {
  const resolvedRoot = await realpath(root);
  if (!inside(path.join(REPO, "node_modules/.pnpm"), resolvedRoot)) stop(`${name} escaped pnpm virtual store`);
  const manifestPath = path.join(resolvedRoot, "package.json");
  const bytes = await regular(manifestPath, 128 * 1024, false);
  const pkg = JSON.parse(bytes.toString("utf8"));
  if ((manifestHash && sha(bytes) !== manifestHash) || pkg.name !== name || pkg.version !== version) stop(`${name} metadata mismatch`);
  if (exportRelative) {
    const target = path.join(resolvedRoot, exportRelative);
    const targetBytes = await regular(target, 16 * 1024 * 1024, false);
    if (sha(targetBytes) !== exportHash) stop(`${name} ESM export identity mismatch`);
  }
  return { root: resolvedRoot, pkg };
}

async function admitToolchain() {
  const lock = await regular(path.join(REPO, "pnpm-lock.yaml"), 1024 * 1024);
  const template = await regular(path.join(FIXTURE, "toolchain/package.json"), 16 * 1024);
  if (sha(lock) !== LOCK_SHA256 || sha(template) !== TEMPLATE_SHA256) stop("lock or exact template changed");
  const virtual = path.join(REPO, "node_modules/.pnpm");
  const vitePath = path.join(virtual, VITE_PNPM_KEY, "node_modules/vite");
  const pluginPath = path.join(virtual, PLUGIN_PNPM_KEY, "node_modules/@tailwindcss/vite");
  const vite = await packageAt(vitePath, "vite", "7.3.0", VITE_MANIFEST_SHA256, VITE_ENTRY_SHA256, "dist/node/index.js");
  const plugin = await packageAt(pluginPath, "@tailwindcss/vite", "4.3.1", TAILWIND_VITE_MANIFEST_SHA256, TAILWIND_VITE_ENTRY_SHA256, "dist/index.mjs");
  const pluginNodeModules = path.dirname(path.dirname(plugin.root));
  const pluginVite = await realpath(path.join(pluginNodeModules, "vite"));
  if (pluginVite !== vite.root || !plugin.pkg.peerDependencies?.vite?.includes("^7")) stop("Tailwind Vite peer context mismatch");
  const viteModules = path.dirname(vite.root);
  const viteDirect = new Map([
    ["esbuild", "0.27.1"], ["fdir", "6.5.0"], ["picomatch", "4.0.3"],
    ["postcss", "8.5.6"], ["rollup", "4.53.4"], ["tinyglobby", "0.2.15"],
    ["@types/node", "25.0.2"], ["jiti", "2.7.0"], ["lightningcss", "1.32.0"],
  ]);
  for (const [name, version] of viteDirect) {
    const expectedHash = name === "esbuild" ? ESBUILD_MANIFEST_SHA256 : null;
    await packageAt(path.join(viteModules, ...name.split("/")), name, version, expectedHash, null, null);
  }
  const pluginModules = pluginNodeModules;
  for (const [name, version] of [["tailwindcss", "4.3.1"], ["@tailwindcss/node", "4.3.1"], ["@tailwindcss/oxide", "4.3.1"]]) {
    await packageAt(path.join(pluginModules, ...name.split("/")), name, version, null, null, null);
  }
  const lockText = lock.toString("utf8");
  const snapshotStart = lockText.indexOf("\nsnapshots:\n");
  if (snapshotStart < 0) stop("lock snapshot section missing");
  const snapshotLines = lockText.slice(snapshotStart).split("\n");
  for (const keyLine of [
    "  vite@7.3.0(@types/node@25.0.2)(jiti@2.7.0)(lightningcss@1.32.0):",
    "  '@tailwindcss/vite@4.3.1(vite@7.3.0(@types/node@25.0.2)(jiti@2.7.0)(lightningcss@1.32.0))':",
    "  esbuild@0.27.1:",
  ]) if (!snapshotLines.includes(keyLine)) stop("lock resolution evidence missing");
  return { vite, plugin };
}

async function verifySourceInputs() {
  for (const [relative, expected] of SOURCE_IDENTITIES) {
    const bytes = await regular(path.join(REPO, relative), 8 * 1024 * 1024);
    if (sha(bytes) !== expected) stop(`reviewed source identity changed: ${relative}`);
  }
}

async function makePrivateOutput(output) {
  if (inside(REPO, output) || inside(output, REPO)) stop("output must be outside repository");
  const parent = path.dirname(output);
  if (await realpath(parent) !== parent) stop("output parent is noncanonical");
  const parentInfo = await lstat(parent);
  if (!parentInfo.isDirectory() || parentInfo.isSymbolicLink() || (parentInfo.mode & 0o022) !== 0 || parentInfo.uid !== process.getuid?.()) {
    stop("output parent must be an existing private directory owned by this user");
  }
  try { await lstat(output); stop("output already exists"); }
  catch (error) { if (error.code !== "ENOENT") throw error; }
  await mkdir(output, { mode: 0o700 });
  const info = await lstat(output);
  if (!info.isDirectory() || info.isSymbolicLink() || (info.mode & 0o077) !== 0 || info.uid !== process.getuid?.()) stop("private output admission failed");
}

async function assertPrivateOutput(output) {
  if (inside(REPO, output) || inside(output, REPO)) stop("output must be outside repository");
  const parent = path.dirname(output);
  if (await realpath(parent) !== parent) stop("output parent is noncanonical");
  const parentInfo = await lstat(parent);
  if (!parentInfo.isDirectory() || parentInfo.isSymbolicLink() || (parentInfo.mode & 0o022) !== 0 || parentInfo.uid !== process.getuid?.()) stop("output parent is not private and user-owned");
  const info = await lstat(output);
  if (!info.isDirectory() || info.isSymbolicLink() || await realpath(output) !== output || (info.mode & 0o077) !== 0 || info.uid !== process.getuid?.()) stop("output directory is not canonical, private and user-owned");
}

async function walkFiles(root, allowManifest = false) {
  const result = [];
  let entries = 0;
  async function visit(dir, rel = "") {
    for (const entry of await readdir(dir, { withFileTypes: true })) {
      if (++entries > 1536) stop("output entry limit exceeded");
      const name = entry.name;
      if (!name || name === "." || name === ".." || name.includes("\\")) stop("unsafe output name");
      const childRel = rel ? `${rel}/${name}` : name;
      const child = path.join(dir, name);
      const info = await lstat(child);
      if (info.isSymbolicLink()) stop("symlink in output");
      if (info.isDirectory()) await visit(child, childRel);
      else if (info.isFile() && info.nlink === 1 && info.size <= MAX_FILE) result.push({ path: childRel, bytes: info.size, sha256: sha(await readFile(child)) });
      else stop("unexpected output entry");
      if (result.length > MAX_FILES + (allowManifest ? 1 : 0)) stop("output file limit exceeded");
    }
  }
  await visit(root);
  const total = result.reduce((sum, row) => sum + row.bytes, 0);
  if (!result.some(row => row.path === "index.html") || total > MAX_TOTAL) stop("output inventory incomplete or oversized");
  result.sort((a, b) => a.path < b.path ? -1 : a.path > b.path ? 1 : 0);
  return { files: result, total };
}

async function build(output) {
  await verifySourceInputs();
  const admitted = await admitToolchain();
  await makePrivateOutput(output);
  // Absolute export targets are imported only after lock, peer, package and ESM-file checks.
  const [viteModule, pluginModule] = await Promise.all([
    import(pathToFileURL(path.join(admitted.vite.root, "dist/node/index.js")).href),
    import(pathToFileURL(path.join(admitted.plugin.root, "dist/index.mjs")).href),
  ]);
  if (typeof viteModule.build !== "function" || typeof pluginModule.default !== "function") stop("unexpected Vite/plugin exports");
  const sourceFence = {
    name: "ul2-fixture-source-fence", enforce: "pre",
    transform(code, id) {
      if (id.split("?")[0] !== CSS) return null;
      const original = '@import "tailwindcss";';
      if (!code.includes(original) || code.indexOf(original) !== code.lastIndexOf(original)) stop("Tailwind source directive changed");
      return code.replace(original,
        '@import "tailwindcss" source(none);\n@source "../../../sidepanel";\n@source "../../../../tests/sidepanel/interactive-auth";');
    },
  };
  await viteModule.build({
    configFile: false,
    envFile: false,
    root: FIXTURE,
    publicDir: false,
    base: "/",
    logLevel: "warn",
    plugins: [sourceFence, pluginModule.default()],
    build: {
      outDir: output,
      emptyOutDir: false,
      sourcemap: false,
      minify: false,
      cssMinify: false,
      rollupOptions: { input: ENTRY, output: { entryFileNames: "assets/[name]-[hash].js", chunkFileNames: "assets/[name]-[hash].js", assetFileNames: "assets/[name]-[hash][extname]" } },
    },
  });
  const inventory = await walkFiles(output);
  const manifest = { format: "ul2-static-preview", schemaVersion: 1, entryPath: ENTRY_URL, files: inventory.files, totalBytes: inventory.total };
  await writeFile(path.join(output, MANIFEST), canonical(manifest), { flag: "wx", mode: 0o600 });
  process.stdout.write(`Build complete; files=${inventory.files.length}, bytes=${inventory.total}, manifest-sha256=${sha(Buffer.from(canonical(manifest)))}\n`);
}

async function readReviewedOutput(output, reviewedHash) {
  await assertPrivateOutput(output);
  const info = await lstat(output);
  if (!info.isDirectory() || info.isSymbolicLink() || (info.mode & 0o077) !== 0 || info.uid !== process.getuid?.()) stop("output directory is not private and user-owned");
  const bytes = await regular(path.join(output, MANIFEST), 1024 * 1024);
  if (sha(bytes) !== reviewedHash) stop("manifest is not the Human-reviewed identity");
  const manifest = JSON.parse(bytes.toString("utf8"));
  if (manifest.format !== "ul2-static-preview" || manifest.schemaVersion !== 1 || manifest.entryPath !== ENTRY_URL || !Array.isArray(manifest.files) || manifest.files.length < 1 || manifest.files.length > MAX_FILES) stop("manifest rejected");
  const seen = new Set(); let total = 0;
  for (const row of manifest.files) {
    if (!row || typeof row.path !== "string" || row.path.startsWith("/") || row.path.split("/").some(part => !part || part === "." || part === "..") || seen.has(row.path) || !Number.isSafeInteger(row.bytes) || row.bytes < 0 || row.bytes > MAX_FILE || !/^[0-9a-f]{64}$/.test(row.sha256)) stop("manifest entry rejected");
    seen.add(row.path); total += row.bytes;
    const file = await regular(path.join(output, ...row.path.split("/")), MAX_FILE);
    if (file.length !== row.bytes || sha(file) !== row.sha256) stop("reviewed output changed");
  }
  if (!seen.has("index.html") || total !== manifest.totalBytes || total > MAX_TOTAL) stop("manifest totals rejected");
  const actual = (await walkFiles(output, true)).files.map(x => x.path).filter(x => x !== MANIFEST).sort();
  if (actual.length !== seen.size || actual.some((x, i) => x !== [...seen].sort()[i])) stop("unexpected output files");
  return manifest;
}

async function serve(output, reviewedHash) {
  const manifest = await readReviewedOutput(output, reviewedHash);
  const reviewedRows = new Map(manifest.files.map(row => [row.path, row]));
  let requests = 0;
  const sockets = new Set();
  let closing = false;
  let stopReasonLogged = false;
  let closeStarted = false;
  let timer;
  const server = createServer(async (req, res) => {
    try {
      if (closing) { res.writeHead(503, { Connection: "close" }).end(); return; }
      if (++requests > MAX_REQUESTS) {
        closing = true;
        res.writeHead(429, { Connection: "close" }).end(() => shutdown("request budget exhausted"));
        return;
      }
      if (req.method !== "GET" && req.method !== "HEAD") { res.writeHead(405, { Allow: "GET, HEAD" }).end(); return; }
      if (req.headers.host !== `${HOST}:${PORT}` || req.headers.upgrade || req.headers.connection?.toLowerCase() === "upgrade") stop("host or upgrade rejected");
      if (req.headers["transfer-encoding"] || (req.headers["content-length"] && req.headers["content-length"] !== "0")) stop("request body rejected");
      if (req.headers.expect) { res.writeHead(417, { Connection: "close" }).end(); return; }
      const url = new URL(req.url, `http://${HOST}:${PORT}`);
      const rel = url.pathname === ENTRY_URL ? "index.html" : url.pathname.startsWith("/assets/") ? url.pathname.slice(1) : null;
      const row = rel ? reviewedRows.get(rel) : undefined;
      if (!rel || !row) { res.writeHead(404).end(); return; }
      let bytes;
      try {
        bytes = await regular(path.join(output, ...rel.split("/")), MAX_FILE);
        if (bytes.length !== row.bytes || sha(bytes) !== row.sha256) throw new Error("reviewed artifact digest mismatch");
      } catch {
        closing = true;
        res.writeHead(503, { Connection: "close" }).end(() => shutdown("artifact integrity/admission failure"));
        return;
      }
      const type = rel.endsWith(".html") ? "text/html; charset=utf-8" : rel.endsWith(".js") ? "text/javascript; charset=utf-8" : rel.endsWith(".css") ? "text/css; charset=utf-8" : rel.endsWith(".svg") ? "image/svg+xml" : rel.endsWith(".woff2") ? "font/woff2" : "application/octet-stream";
      res.writeHead(200, { "Content-Type": type, "Content-Length": bytes.length, "Content-Security-Policy": CSP, "X-Content-Type-Options": "nosniff", "Cache-Control": "no-store", "Referrer-Policy": "no-referrer" });
      if (req.method === "HEAD") res.end(); else res.end(bytes);
    } catch { if (!res.headersSent) res.writeHead(400); res.end(); }
  });
  server.on("connection", socket => {
    if (sockets.size >= MAX_CONNECTIONS) { socket.destroy(); return; }
    sockets.add(socket); socket.setTimeout(5000, () => socket.destroy()); socket.on("close", () => sockets.delete(socket));
  });
  const shutdown = reason => {
    closing = true;
    clearTimeout(timer);
    if (!closeStarted && server.listening) {
      closeStarted = true;
      server.close();
    }
    for (const socket of sockets) socket.destroy();
    if (reason && !stopReasonLogged) {
      stopReasonLogged = true;
      process.stderr.write(`preview-lite stopped: ${reason}\n`);
    }
  };
  server.on("connect", (_req, socket) => {
    socket.end("HTTP/1.1 405 Method Not Allowed\r\nConnection: close\r\n\r\n", () => shutdown("CONNECT rejected"));
  });
  server.on("upgrade", (_req, socket) => {
    socket.end("HTTP/1.1 426 Upgrade Required\r\nConnection: close\r\n\r\n", () => shutdown("protocol upgrade rejected"));
  });
  server.on("checkContinue", (_req, res) => res.writeHead(417, { Connection: "close" }).end());
  server.on("checkExpectation", (_req, res) => res.writeHead(417, { Connection: "close" }).end());
  server.on("error", error => shutdown(`server error: ${error.message}`));
  server.on("listening", () => {
    if (closing) shutdown("closed while listen was pending");
    else process.stdout.write(`Reviewed static fixture at http://${HOST}:${PORT}${ENTRY_URL}; bounded lifetime 180s\n`);
  });
  timer = setTimeout(() => shutdown("bounded lifetime expired"), MAX_LIFETIME_MS);
  timer.unref();
  server.headersTimeout = 5000;
  server.requestTimeout = 5000;
  server.maxHeadersCount = 32;
  server.maxRequestsPerSocket = 64;
  server.listen(PORT, HOST);
  process.once("SIGINT", () => shutdown("SIGINT")); process.once("SIGTERM", () => shutdown("SIGTERM"));
}

try {
  const { mode, output, reviewedHash } = args(process.argv.slice(2));
  if (mode === "build") await build(output); else await serve(output, reviewedHash);
} catch (error) {
  process.stderr.write(`${error instanceof Error ? error.message : "preview-lite failed"}\n`);
  process.exitCode = 1;
}
