#!/usr/bin/env node
import { createHash } from "node:crypto";
import { createServer } from "node:http";
import { lstat, readFile, opendir, realpath } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

const FORMAT = "ups11-interactive-auth-artifact";
const ENTRY_ROUTE = "/tests/sidepanel/interactive-auth/index.html";
const ENTRY_FILE = "tests/sidepanel/interactive-auth/index.html";
const HOST = "127.0.0.1";
const PORT = 4173;
const MAX_HEADER_BYTES = 8192;
const MAX_MANIFEST_BYTES = 1024 * 1024;
const MAX_FILE_BYTES = 8 * 1024 * 1024;
const MAX_TOTAL_BYTES = 64 * 1024 * 1024;
const MAX_FILES = 512;
// Shared with build.mjs: directory count includes the root; entry count is
// every child file or directory, counted before inspection or descent.
const MAX_ARTIFACT_DIRECTORIES = 1024;
const MAX_ARTIFACT_ENTRIES = 1536;
const MAX_CONNECTIONS = 32;
const MAX_REQUESTS = 10000;
const MAX_SERVER_MS = 15 * 60 * 1000;
const MIME_BY_EXTENSION = Object.freeze({
  ".css": "text/css; charset=utf-8",
  ".html": "text/html; charset=utf-8",
  ".ico": "image/x-icon",
  ".jpeg": "image/jpeg",
  ".jpg": "image/jpeg",
  ".js": "text/javascript; charset=utf-8",
  ".png": "image/png",
  ".svg": "image/svg+xml",
  ".webp": "image/webp",
  ".woff": "font/woff",
  ".woff2": "font/woff2",
});
const CSP = [
  "default-src 'none'",
  "base-uri 'none'",
  "object-src 'none'",
  "script-src 'self'",
  "style-src 'self' 'unsafe-inline'",
  "img-src 'self' data:",
  "font-src 'self' data:",
  "connect-src 'none'",
  "worker-src 'none'",
  "frame-src 'none'",
  "media-src 'none'",
  "form-action 'none'",
  "manifest-src 'none'",
  "frame-ancestors 'none'",
].join("; ");

function stop(code) {
  throw new Error(code);
}

function sha256(bytes) {
  return createHash("sha256").update(bytes).digest("hex");
}

function isWithin(parent, child) {
  const relative = path.relative(parent, child);
  return relative === "" || (!relative.startsWith(`..${path.sep}`) && relative !== ".." && !path.isAbsolute(relative));
}

function exactKeys(value, keys) {
  return value !== null && typeof value === "object" && !Array.isArray(value) &&
    Object.keys(value).sort().join("\0") === [...keys].sort().join("\0");
}

function safeRelative(value) {
  if (typeof value !== "string" || value.length === 0 || value.length > 240 ||
      value.startsWith("/") || value.includes("\\") || value.includes("%") ||
      !/^[A-Za-z0-9._/-]+$/.test(value)) return false;
  const parts = value.split("/");
  return parts.every(part => part !== "" && part !== "." && part !== "..") &&
    path.posix.normalize(value) === value;
}

function ordinalPathCompare(a, b) {
  return a < b ? -1 : a > b ? 1 : 0;
}

function canonicalJson(value) {
  return `${JSON.stringify(value, null, 2)}\n`;
}

async function checkedPath(input, kind) {
  if (typeof input !== "string" || !path.isAbsolute(input)) stop("absolute-path-required");
  const resolved = path.resolve(input);
  const parsed = path.parse(resolved);
  let current = parsed.root;
  for (const segment of resolved.slice(parsed.root.length).split(path.sep).filter(Boolean)) {
    current = path.join(current, segment);
    let info;
    try { info = await lstat(current); } catch { stop("required-path-missing"); }
    if (info.isSymbolicLink()) stop("symlink-path-rejected");
  }
  const canonical = await realpath(resolved);
  if (canonical !== resolved) stop("noncanonical-path-rejected");
  const info = await lstat(resolved);
  if (kind === "directory" && !info.isDirectory()) stop("directory-required");
  if (kind === "file" && !info.isFile()) stop("regular-file-required");
  return { resolved, info };
}

function parseExpectedDigest(argv) {
  if (argv.length !== 2 || argv[0] !== "--manifest-sha256" || !/^[0-9a-f]{64}$/.test(argv[1] ?? "")) {
    stop("usage: node serve.mjs --manifest-sha256 <human-reviewed-sha256>");
  }
  return argv[1];
}

async function enumerateArtifactFiles(dist) {
  const rootInfo = await checkedPath(dist, "directory");
  if ((process.getuid && rootInfo.info.uid !== process.getuid()) || (rootInfo.info.mode & 0o077) !== 0) stop("artifact-root-metadata-rejected");
  const files = new Map();
  let total = 0;
  const budget = { directories: 0, entries: 0 };
  async function walk(directory, prefix = "") {
    if (budget.directories >= MAX_ARTIFACT_DIRECTORIES) stop("artifact-directory-bound-exceeded");
    budget.directories += 1;
    for await (const item of await opendir(directory)) {
      if (++budget.entries > MAX_ARTIFACT_ENTRIES) stop("artifact-entry-bound-exceeded");
      if (!/^[A-Za-z0-9._-]+$/.test(item.name) || item.name === "." || item.name === "..") stop("unsafe-artifact-name");
      const relative = prefix ? `${prefix}/${item.name}` : item.name;
      if (!safeRelative(relative)) stop("unsafe-artifact-path");
      const full = path.join(directory, item.name);
      const info = await lstat(full);
      if (info.isSymbolicLink()) stop("artifact-symlink-rejected");
      if (info.isDirectory()) { if ((process.getuid && info.uid !== process.getuid()) || (info.mode & 0o022) !== 0) stop("artifact-directory-metadata-rejected"); await walk(full, relative); continue; }
      if (!info.isFile() || info.nlink !== 1 || (process.getuid && info.uid !== process.getuid()) || (info.mode & 0o022) !== 0 || info.size > MAX_FILE_BYTES || relative.endsWith(".map")) stop("artifact-file-rejected");
      if (files.size >= MAX_FILES) stop("artifact-file-count-exceeded");
      const mime = MIME_BY_EXTENSION[path.extname(relative).toLowerCase()];
      if (!mime) stop("artifact-mime-rejected");
      const bytes = await readFile(full);
      if (bytes.length !== info.size) stop("artifact-size-race");
      total += bytes.length;
      if (total > MAX_TOTAL_BYTES) stop("artifact-bounds-exceeded");
      files.set(relative, { bytes, size: bytes.length, sha256: sha256(bytes), mime });
    }
  }
  await walk(rootInfo.resolved);
  if (files.size === 0) stop("empty-artifact");
  return { files, total };
}

async function verifyWorkspaceNames(workspace) {
  const expected = ["build.mjs", "entrypoints", "node_modules", "package.json", "pnpm-lock.yaml", "serve.mjs", "tests"].sort();
  const found = [];
  for await (const item of await opendir(workspace)) {
    found.push(item.name);
    const info = await lstat(path.join(workspace, item.name));
    if (info.isSymbolicLink()) stop("workspace-top-level-link-rejected");
    if (["entrypoints", "node_modules", "tests"].includes(item.name)) { if (!info.isDirectory()) stop("workspace-top-level-type-mismatch"); }
    else if (!info.isFile() || info.nlink !== 1 || (process.getuid && info.uid !== process.getuid()) || (info.mode & 0o022) !== 0) stop("workspace-top-level-type-mismatch");
  }
  found.sort();
  if (found.join("\0") !== expected.join("\0")) stop("workspace-top-level-inventory-mismatch");
}

async function loadVerifiedSnapshot(runRoot, expectedDigest) {
  const workspace = path.join(runRoot, "workspace");
  const dist = path.join(runRoot, "dist");
  const manifestPath = path.join(runRoot, "artifact-manifest.json");
  const workspaceInfo = await checkedPath(workspace, "directory");
  if (path.dirname(await realpath(fileURLToPath(import.meta.url))) !== workspaceInfo.resolved) stop("serve-from-disposable-workspace-only");
  const manifestInfo = await checkedPath(manifestPath, "file");
  if (manifestInfo.info.size > MAX_MANIFEST_BYTES || manifestInfo.info.nlink !== 1 ||
      (process.getuid && manifestInfo.info.uid !== process.getuid()) || (manifestInfo.info.mode & 0o077) !== 0) {
    stop("manifest-file-rejected");
  }
  const manifestBytes = await readFile(manifestPath);
  if (sha256(manifestBytes) !== expectedDigest) stop("human-manifest-digest-mismatch");
  let manifest;
  try { manifest = JSON.parse(manifestBytes.toString("utf8")); } catch { stop("manifest-json-invalid"); }
  if (!exactKeys(manifest, ["format", "schemaVersion", "entryRoute", "entryFile", "totalBytes", "files"]) ||
      manifest.format !== FORMAT || manifest.schemaVersion !== 1 || manifest.entryRoute !== ENTRY_ROUTE ||
      manifest.entryFile !== ENTRY_FILE || !Number.isSafeInteger(manifest.totalBytes) ||
      !Array.isArray(manifest.files) || manifest.files.length === 0 || manifest.files.length > MAX_FILES ||
      canonicalJson(manifest) !== manifestBytes.toString("utf8")) stop("manifest-schema-invalid");

  const seen = new Set();
  let listedTotal = 0;
  let priorPath = "";
  for (const item of manifest.files) {
    if (!exactKeys(item, ["path", "bytes", "sha256", "mime"]) || !safeRelative(item.path) ||
        seen.has(item.path) || ordinalPathCompare(item.path, priorPath) <= 0 || !Number.isSafeInteger(item.bytes) ||
        item.bytes < 0 || item.bytes > MAX_FILE_BYTES || !/^[0-9a-f]{64}$/.test(item.sha256 ?? "") ||
        MIME_BY_EXTENSION[path.posix.extname(item.path).toLowerCase()] !== item.mime || item.path.endsWith(".map")) {
      stop("manifest-entry-invalid");
    }
    priorPath = item.path;
    seen.add(item.path);
    listedTotal += item.bytes;
  }
  if (!seen.has(ENTRY_FILE) || listedTotal !== manifest.totalBytes || listedTotal > MAX_TOTAL_BYTES) stop("manifest-total-or-entry-invalid");

  const actual = await enumerateArtifactFiles(dist);
  if (actual.total !== manifest.totalBytes || actual.files.size !== manifest.files.length) stop("artifact-inventory-mismatch");
  const snapshot = new Map();
  for (const item of manifest.files) {
    const actualFile = actual.files.get(item.path);
    if (!actualFile || actualFile.size !== item.bytes || actualFile.sha256 !== item.sha256 || actualFile.mime !== item.mime) {
      stop("artifact-integrity-mismatch");
    }
    snapshot.set(`/${item.path}`, actualFile);
  }
  return { snapshot, totalBytes: actual.total };
}

function responseHeaders(mime, length) {
  return {
    "Content-Type": mime,
    "Content-Length": String(length),
    "Content-Security-Policy": CSP,
    "X-Content-Type-Options": "nosniff",
    "Cache-Control": "no-store",
  };
}

function startServer(snapshot) {
  const state = { phase: "pending-listen", requests: 0, exitCode: 0, deadline: undefined, closeStarted: false, closeCallbackSeen: false };
  const sockets = new Set();
  const setExit = code => { state.exitCode = Math.max(state.exitCode, code); process.exitCode = state.exitCode; };
  const server = createServer({ maxHeaderSize: MAX_HEADER_BYTES }, handleRequest);
  // Disable Node's header truncation so the rawHeaders admission check sees the full count.
  server.maxHeadersCount = 0;
  server.headersTimeout = 5000;
  server.requestTimeout = 10000;
  server.keepAliveTimeout = 1000;
  server.maxRequestsPerSocket = MAX_REQUESTS;

  function rejectSocket(socket, status, phrase) {
    if (!socket || socket.destroyed) return;
    const body = `${phrase}\n`;
    try { socket.end(`HTTP/1.1 ${status} ${phrase}\r\nConnection: close\r\nContent-Type: text/plain; charset=utf-8\r\nContent-Length: ${Buffer.byteLength(body)}\r\nContent-Security-Policy: ${CSP}\r\nX-Content-Type-Options: nosniff\r\nCache-Control: no-store\r\n\r\n${body}`); }
    catch { socket.destroy(); }
  }
  function closeServer(code, reason) {
    setExit(code);
    if (state.phase === "closed" || state.phase === "closing") return;
    state.phase = "closing";
    if (state.deadline) { clearTimeout(state.deadline); state.deadline = undefined; }
    if (!state.closeStarted) {
      state.closeStarted = true;
      try { server.close(() => { state.closeCallbackSeen = true; finishClosed(); }); }
      catch (error) { if (server.listening) setExit(1); }
      // Also closes sockets accepted while listen was pending or while close is draining.
      for (const socket of sockets) socket.destroy();
      if (state.phase === "closing" && server.listening) for (const socket of sockets) socket.destroy();
    }
  }
  function finishClosed() {
    if (state.phase === "closed") return;
    if (state.phase === "closing" && !state.closeCallbackSeen && server.listening) return;
    state.phase = "closed";
    if (state.deadline) { clearTimeout(state.deadline); state.deadline = undefined; }
    process.exitCode = state.exitCode;
    process.stdout.write("Interactive fixture server closure observed.\n");
  }
  function admit(socket) {
    state.requests += 1;
    if (state.requests > MAX_REQUESTS) closeServer(0, "request-limit");
    return state.phase === "listening" && state.requests <= MAX_REQUESTS;
  }
  function handleRequest(request, response) {
    const socket = request.socket;
    const reject = (status, message, extra = {}) => {
      const body = Buffer.from(`${message}\n`);
      response.writeHead(status, { ...responseHeaders("text/plain; charset=utf-8", body.length), ...extra });
      response.end(request.method === "HEAD" ? undefined : body);
    };
    try {
      if (!admit(socket)) { if (!socket.destroyed) reject(503, "Request rejected"); return; }
      const raw = request.rawHeaders;
      if (!Array.isArray(raw) || raw.length % 2 !== 0 || raw.length / 2 > 32) { reject(431, "Header count rejected"); return; }
      const hostCount = raw.filter((_, i) => i % 2 === 0 && raw[i].toLowerCase() === "host").length;
      if (hostCount !== 1 || request.headers.host !== `${HOST}:${PORT}`) { reject(421, "Host rejected"); return; }
      if (request.headers.expect !== undefined || request.headers.upgrade !== undefined || /(?:^|,)\s*upgrade\s*(?:,|$)/i.test(request.headers.connection ?? "")) { reject(417, "Expectation or protocol upgrade rejected"); return; }
      if (request.method !== "GET" && request.method !== "HEAD") { reject(405, "Method not allowed", { Allow: "GET, HEAD" }); return; }
      if (request.headers["transfer-encoding"] !== undefined || (request.headers["content-length"] !== undefined && request.headers["content-length"] !== "0")) { socket.destroy(); return; }
      const target = request.url ?? "";
      if (!target || target.length > 2048 || !target.startsWith("/") || target.startsWith("//") || target.includes("#") || target.includes("%") || target.includes("\\") || /[\u0000-\u001f\u007f]/.test(target)) { reject(400, "Request target rejected"); return; }
      const qi = target.indexOf("?"), pathname = qi < 0 ? target : target.slice(0, qi), query = qi < 0 ? "" : target.slice(qi + 1);
      if (!/^\/[A-Za-z0-9._/-]+$/.test(pathname) || pathname.includes("//") || pathname.split("/").some(x => x === "." || x === "..")) { reject(400, "Path rejected"); return; }
      if (pathname === ENTRY_ROUTE) { if (!/^scenario=M0(?:1|2|4)$/.test(query)) { reject(400, "Scenario query rejected"); return; } }
      else if (qi >= 0) { reject(400, "Query rejected"); return; }
      const resource = snapshot.get(pathname);
      if (!resource) { reject(404, "Not found"); return; }
      response.writeHead(200, responseHeaders(resource.mime, resource.size));
      response.end(request.method === "HEAD" ? undefined : resource.bytes);
    } catch {
      if (response.headersSent) response.destroy(); else reject(500, "Request failed");
      closeServer(1, "request-error");
    }
  }

  server.on("connection", socket => {
    if (state.phase !== "pending-listen" && state.phase !== "listening") { socket.destroy(); return; }
    if (sockets.size >= MAX_CONNECTIONS) { socket.destroy(); return; }
    sockets.add(socket);
    socket.setTimeout(5000);
    socket.once("timeout", () => socket.destroy());
    socket.once("close", () => sockets.delete(socket));
  });
  const rejectProtocol = (response, status) => { const headers = responseHeaders("text/plain; charset=utf-8", 0); response.writeHead(status, { ...headers, "Content-Length": "0" }); response.end(); };
  server.on("checkContinue", (request, response) => { if (!admit(request.socket)) { if (!request.socket.destroyed) rejectProtocol(response, 503); return; } rejectProtocol(response, 417); });
  server.on("checkExpectation", (request, response) => { if (!admit(request.socket)) { if (!request.socket.destroyed) rejectProtocol(response, 503); return; } rejectProtocol(response, 417); });
  server.on("connect", (_request, socket) => { if (!admit(socket)) { rejectSocket(socket, 503, "Request rejected"); return; } rejectSocket(socket, 405, "CONNECT rejected"); });
  server.on("upgrade", (_request, socket) => { if (!admit(socket)) { rejectSocket(socket, 503, "Request rejected"); return; } rejectSocket(socket, 426, "Upgrade rejected"); });
  server.on("clientError", (_error, socket) => { state.requests += 1; if (state.requests > MAX_REQUESTS) closeServer(0, "request-limit"); if (socket && !socket.destroyed) socket.destroy(); });
  server.on("error", () => closeServer(1, "server-error"));
  server.on("close", finishClosed);

  process.once("SIGINT", () => closeServer(0, "SIGINT"));
  process.once("SIGTERM", () => closeServer(0, "SIGTERM"));
  state.deadline = setTimeout(() => closeServer(0, "time-limit"), MAX_SERVER_MS);
  try {
    server.listen(PORT, HOST, () => {
      if (state.phase !== "pending-listen") { if (server.listening) { state.phase = "closing"; try { server.close(() => { state.closeCallbackSeen = true; finishClosed(); }); } catch { setExit(1); } } for (const socket of sockets) socket.destroy(); return; }
      state.phase = "listening";
      if (!state.deadline) return;
      process.stdout.write(`Serving reviewed fixture at http://${HOST}:${PORT}${ENTRY_ROUTE}\n`);
    });
  } catch {
    closeServer(1, "listen-throw");
  }
}

async function main() {
  const expectedDigest = parseExpectedDigest(process.argv.slice(2));
  const workspace = (await checkedPath(process.cwd(), "directory")).resolved;
  const scriptDirectory = path.dirname(await realpath(fileURLToPath(import.meta.url)));
  if (scriptDirectory !== workspace) {
    stop("serve-from-disposable-workspace-only");
  }
  const runRoot = path.dirname(workspace);
  if (workspace !== path.join("/tmp/ups11b0", path.basename(runRoot), "workspace") ||
      !/^[A-Za-z0-9][A-Za-z0-9_-]{0,47}$/.test(path.basename(runRoot))) stop("invalid-run-layout");
  await verifyWorkspaceNames(workspace);
  const runInfo = await checkedPath(runRoot, "directory");
  const baseInfo = await checkedPath("/tmp/ups11b0", "directory");
  const workspaceInfo = await checkedPath(workspace, "directory");
  if (process.getuid && (runInfo.info.uid !== process.getuid() || baseInfo.info.uid !== process.getuid() || workspaceInfo.info.uid !== process.getuid())) {
    stop("run-owner-mismatch");
  }
  if ((runInfo.info.mode & 0o077) || (workspaceInfo.info.mode & 0o077) || (baseInfo.info.mode & 0o022)) {
    stop("run-directory-permissions-too-broad");
  }
  const { snapshot, totalBytes } = await loadVerifiedSnapshot(runRoot, expectedDigest);
  process.stdout.write(`Verified immutable artifact snapshot: files=${snapshot.size} bytes=${totalBytes}\n`);
  startServer(snapshot);
}

main().catch(error => {
  const code = error instanceof Error && /^[a-z0-9-]+(?::.*)?$/.test(error.message)
    ? error.message
    : "server-preflight-failed";
  process.stderr.write(`UPS1.1 static server stopped: ${code}\n`);
  process.exitCode = 1;
});
