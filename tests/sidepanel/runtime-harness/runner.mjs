import { build } from "esbuild";
import { chromium } from "playwright";
import { randomUUID } from "node:crypto";
import { readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, "../../..");
const mode = process.argv[2] ?? "lifecycle";
const args = process.argv.slice(3);
const outputPathArg = args.find(arg => arg.startsWith("--out="));
const outputPath = outputPathArg?.slice("--out=".length);
const scenarios = args.filter(arg => !arg.startsWith("--out="));
const runId = randomUUID();
const timeoutMs = 12000;
const diagnostics = { pageErrors: [], consoleErrors: [], blockedRequestAttempts: [], failedRequests: [], browserProcessLogs: [], runnerStderr: [], browserContextClosed: false, browserClosed: false };
const originalStderrWrite = process.stderr.write.bind(process.stderr);
process.stderr.write = ((chunk, ...args) => {
  const text = Buffer.isBuffer(chunk) ? chunk.toString("utf8") : String(chunk);
  diagnostics.runnerStderr.push(text.replace(/\/tmp\/playwright_chromiumdev_profile-[^\s]+/g, "[disposable-profile]").slice(0, 500));
  return originalStderrWrite(chunk, ...args);
});
let stage = "build";
let browser;
let context;
let page;
let envelope;
let failure;

const publish = (status, assertions, resources = {}, sanitizedError = null) => ({
  schemaVersion: 1,
  runId,
  stage,
  status,
  assertions,
  resources,
  diagnostics: { ...diagnostics, sanitizedError },
});
const closeBounded = async (close, milliseconds = 1000) => {
  let timer;
  try {
    return await Promise.race([
      Promise.resolve().then(close).then(() => true),
      new Promise(resolve => { timer = setTimeout(() => resolve(false), milliseconds); }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
};

const proxyHealthEpoch = 1_700_000_000_000;
const makeProxyHealthSnapshot = (now, options = {}) => ({
  schemaVersion: 1,
  revision: 1,
  workerEpoch: 1,
  desired: {
    requirement: "required",
    configuration: "configured",
    generation: 1,
    command: "succeeded",
    commandAt: now,
    reason: "intent_observed",
    ...(options.desired ?? {}),
  },
  actual: {
    mode: "fixed_servers",
    control: "controlled_by_extension",
    match: "matched",
    observedAt: now,
    reason: "settings_match",
    ...(options.actual ?? {}),
  },
  connectivity: {
    state: "passed",
    observedAt: now,
    reason: "probe_passed",
    ...(options.connectivity ?? {}),
  },
  identity: "unverified",
  publishedAt: now,
});

try {
  if (!(["smoke", "failure", "lifecycle", "composition"].includes(mode))) throw new Error(`unknown mode: ${mode}`);
  stage = "bundle";
  const built = await build({
    absWorkingDir: root,
    entryPoints: [path.join(here, "entry.tsx")],
    bundle: true,
    write: false,
    format: "esm",
    platform: "browser",
    target: "chrome120",
    define: { "process.env.NODE_ENV": '"development"' },
    logLevel: "silent",
  });
  const javascript = built.outputFiles.find(file => file.path.endsWith(".js"));
  const stylesheet = built.outputFiles.find(file => file.path.endsWith(".css"));
  if (!javascript || !stylesheet) throw new Error("runtime harness must bundle its JavaScript and production CSS outputs");
  const bundle = javascript.text;

  stage = "browser-launch";
  browser = await chromium.launch({
    headless: true,
    executablePath: process.env.CHROME_BIN || "/usr/bin/google-chrome",
    args: ["--disable-background-networking", "--disable-sync", "--disable-extensions", "--no-first-run", "--no-default-browser-check"],
    logger: {
      isEnabled(_name, severity) { return severity === "error" || severity === "warning"; },
      log(name, severity, message) {
        const safeMessage = String(message).replace(/\/tmp\/playwright_chromiumdev_profile-[^\s]+/g, "[disposable-profile]").slice(0, 400);
        diagnostics.browserProcessLogs.push(`${name}:${severity}:${safeMessage}`);
      },
    },
  });
  context = await browser.newContext();
  page = await context.newPage();
  page.on("pageerror", error => diagnostics.pageErrors.push(String(error).slice(0, 500)));
  page.on("console", msg => { if (msg.type() === "error") diagnostics.consoleErrors.push(msg.text().slice(0, 500)); });
  page.on("request", request => {
    if (!request.url().startsWith("about:")) diagnostics.blockedRequestAttempts.push(new URL(request.url()).protocol);
  });
  page.on("requestfailed", request => diagnostics.failedRequests.push(request.failure()?.errorText ?? "failed"));
  await page.route("**/*", route => route.request().url().startsWith("about:") ? route.continue() : route.abort());

  const runScenario = async scenario => {
    stage = `${scenario}:document`;
    await page.setContent("<!doctype html><html><body><div id=\"root\"></div></body></html>", { waitUntil: "domcontentloaded" });
    await page.addStyleTag({ content: stylesheet.text });
    const initialHealthSnapshot = scenario === "app-routes-health"
      ? makeProxyHealthSnapshot(Date.now(), { desired: { requirement: "unknown", configuration: "unknown", reason: "intent_conflict" } })
      : null;
    await page.evaluate(({ scenarioName, initialProxyHealthV2 }) => {
      const healthScenario = scenarioName === "proxy-health";
      const appHealthScenario = scenarioName === "app-routes-health";
      const now = Date.now();
      window.__runtimeHarness = {
        scenario: scenarioName,
        ready: false,
        complete: false,
        serviceRefs: [],
        location: null,
        automationCommits: 0,
        clock: healthScenario ? { now: 1700000000000 } : undefined,
        initialStorage: appHealthScenario ? {
          proxyHealth: { state: "error", updatedAt: now, consecutiveFailures: 2 },
          proxyHealthV2: initialProxyHealthV2,
        } : {},
        syntheticProxySettings: appHealthScenario ? {
          mode: "fixed_servers",
          rules: { proxyForHttp: { scheme: "http", host: "synthetic.invalid", port: 8080 } },
        } : null,
      };
    }, { scenarioName: scenario, initialProxyHealthV2: initialHealthSnapshot });
    stage = `${scenario}:script`;
    await page.addScriptTag({ content: bundle, type: "module" });
    stage = `${scenario}:mount`;
    await page.waitForFunction(() => window.__runtimeHarness?.ready === true && window.__runtimeHarness?.complete === true, null, { timeout: 5000 });
    await page.waitForTimeout(80);
    if (scenario === "automation-event") {
      await page.waitForFunction(() => {
        const h = window.__runtimeHarness;
        return h.snapshot().counters.services.getSettingsCalls > 0 &&
          h.snapshot().counters.services.getUserInfoCalls > 0 && h.automationCommits >= 2;
      }, null, { timeout: 3000 });
    }
    const initial = await page.evaluate(() => window.__runtimeHarness.snapshot());
    await page.click("#rerender");
    await page.waitForTimeout(20);
    const rerendered = await page.evaluate(() => window.__runtimeHarness.snapshot());

    let event = { delivered: 0, observable: null, storage: null, dependency: null };
    if (scenario === "bottom-nav") {
      event.delivered = await page.evaluate(() => window.__runtimeHarness.emitStorage({ apikey: { oldValue: undefined, newValue: "synthetic-key" } }));
      await page.waitForFunction(() => document.querySelector("#bottom-nav-group") !== null, null, { timeout: 1500 });
      event.observable = await page.locator("#bottom-nav-group").count();
    } else if (scenario === "auth" || scenario === "app-routes" || scenario === "app-routes-health") {
      if (scenario === "app-routes-health") event.authGateBefore = await page.locator(".modern-monitoring-btn").count();
      const callsBeforeStorage = (await page.evaluate(() => window.__runtimeHarness.snapshot())).counters.auth.autoLoginCalls;
      const storageDelivered = await page.evaluate(() => window.__runtimeHarness.emitStorage({ apikey: { oldValue: undefined, newValue: "synthetic-key" } }));
      await page.waitForFunction((before) => window.__runtimeHarness.snapshot().counters.auth.autoLoginCalls === before + 1, callsBeforeStorage, { timeout: 1500 });
      event.storage = { delivered: storageDelivered, autoLoginCallsDelta: (await page.evaluate(() => window.__runtimeHarness.snapshot())).counters.auth.autoLoginCalls - callsBeforeStorage };
      event.delivered = await page.evaluate(() => window.__runtimeHarness.emitRuntime({ type: "AUTH_STATE_CHANGED", reason: "recovery", success: true }));
      await page.waitForFunction(() => document.querySelector('[data-testid="auth-state"]')?.textContent === "authenticated", null, { timeout: 1500 });
      if (scenario === "app-routes" || scenario === "app-routes-health") {
        if (scenario === "app-routes-health") {
          await page.waitForFunction(() => document.querySelector(".proxy-health")?.textContent?.includes("Proxy status is unknown.") === true, null, { timeout: 1500 });
          event.initialV2ReadMounted = await page.locator(".proxy-health").count() === 1;
        }
        await page.waitForFunction(() => window.__runtimeHarness.snapshot().active.storage.length === 2, null, { timeout: 1500 });
        const dependencyDelivered = await page.evaluate(() => window.__runtimeHarness.emitStorage({ activeProxy: { oldValue: undefined, newValue: { host: "synthetic.invalid", port: 8080 } } }));
        await page.waitForFunction(() => window.__runtimeHarness.snapshot().active.timers["5000"] === 1, null, { timeout: 1500 });
        event.dependency = { delivered: dependencyDelivered, activeNavigationPolls: (await page.evaluate(() => window.__runtimeHarness.snapshot())).active.timers["5000"] };
      }
      event.observable = await page.locator('[data-testid="auth-state"]').textContent();
      if (scenario === "app-routes-health") {
        const p1Now = Date.now();
        const healthySnapshot = makeProxyHealthSnapshot(p1Now);
        await page.evaluate(() => window.__runtimeHarness.emitStorage({
          activeProxy: { oldValue: undefined, newValue: { host: "synthetic.invalid", port: 8080 } },
        }));
        await page.waitForFunction(() => document.querySelector(".modern-monitoring-btn") !== null, null, { timeout: 1500 });
        const v2 = healthySnapshot;
        const delivered = await page.evaluate(value => window.__runtimeHarness.emitStorage({
          proxyHealthV2: { oldValue: null, newValue: value },
        }), v2);
        await page.waitForFunction(() => document.querySelector(".proxy-health")?.textContent?.includes("Check passed") === true, null, { timeout: 1500 });
        event.healthStorage = { delivered, componentMounted: await page.locator(".proxy-health").count() === 1 };
        event.restartWithLegacyErrorAndProxyMatch = await page.locator(".modern-monitoring-btn").count();
        const v2Unknown = makeProxyHealthSnapshot(p1Now, { desired: { requirement: "unknown", reason: "intent_conflict" } });
        await page.evaluate(value => window.__runtimeHarness.emitStorage({ proxyHealthV2: { oldValue: null, newValue: value } }), v2Unknown);
        await page.waitForFunction(() => document.querySelector(".proxy-health")?.textContent?.includes("Proxy status is unknown.") === true, null, { timeout: 1500 });
        event.restartWithV2Unknown = await page.locator(".modern-monitoring-btn").count();
        const oldLegacy = { state: "error", updatedAt: p1Now - 120000, consecutiveFailures: 2 };
        await page.evaluate(value => window.__runtimeHarness.emitStorage({ proxyHealth: { oldValue: null, newValue: value } }), oldLegacy);
        await page.waitForFunction(() => document.querySelector(".modern-monitoring-btn") === null, null, { timeout: 1500 });
        event.restartWithLegacyStaleAndV2Unknown = await page.locator(".modern-monitoring-btn").count();
        const restoredV2 = makeProxyHealthSnapshot(Date.now());
        await page.evaluate(value => window.__runtimeHarness.emitStorage({ proxyHealthV2: { oldValue: null, newValue: value } }), restoredV2);
        await page.waitForFunction(() => document.querySelector(".proxy-health")?.textContent?.includes("Check passed") === true, null, { timeout: 1500 });
        event.restartWithLegacyStaleAndV2Positive = await page.locator(".modern-monitoring-btn").count();
        await page.evaluate(value => window.__runtimeHarness.emitStorage({ proxyHealth: { oldValue: null, newValue: value } }), { state: "error", updatedAt: Date.now(), consecutiveFailures: 2 });
        await page.waitForFunction(() => document.querySelector(".modern-monitoring-btn") !== null, null, { timeout: 1500 });
        await page.evaluate(() => window.__runtimeHarness.emitStorage({ activeProxy: { oldValue: null, newValue: { host: "different.synthetic.invalid", port: 8080 } } }));
        await page.waitForFunction(() => window.__runtimeHarness.snapshot().counters.proxy.settingsReads > 1, null, { timeout: 1500 });
        await page.waitForFunction(() => document.querySelector(".modern-monitoring-btn") === null, null, { timeout: 1500 });
        event.restartWithProxyMismatch = await page.locator(".modern-monitoring-btn").count();
        event.proxyMutationCount = (await page.evaluate(() => window.__runtimeHarness.snapshot())).counters.proxy.mutations;
      }
    } else if (scenario === "automation-page") {
      event.delivered = await page.evaluate(() => window.__runtimeHarness.emitStorage({ settings: { oldValue: undefined, newValue: { synthetic: true } } }));
      event.observable = "AutomationPage listener invoked with synthetic settings event";
    } else if (scenario === "automation-event") {
      const controlBeforeEvent = await page.locator("#automation-control-title").count();
      event.delivered = await page.evaluate(() => window.__runtimeHarness.emitStorage({ settings: { oldValue: undefined, newValue: { activatingAutomation: true } } }));
      await page.waitForFunction(() => document.querySelector("#automation-control-title") !== null, null, { timeout: 1500 });
      event.observable = { controlTitleCountBefore: controlBeforeEvent, controlTitleCountAfter: await page.locator("#automation-control-title").count() };
    }
    const afterEvent = await page.evaluate(() => window.__runtimeHarness.snapshot());
    await page.evaluate(() => window.__runtimeHarness.unmount());
    await page.waitForTimeout(20);
    const unmounted = await page.evaluate(() => window.__runtimeHarness.snapshot());
    const postUnmountDeliveries = await page.evaluate(() => ({
      storage: window.__runtimeHarness.emitStorage({ apikey: { oldValue: "synthetic-key", newValue: undefined } }),
      runtime: window.__runtimeHarness.emitRuntime({ type: "SAFE_TEST_NOOP" }),
    }));
    await page.evaluate(() => window.__runtimeHarness.restoreTimers());
    return { scenario, initial, rerendered, event, afterEvent, unmounted, postUnmountDeliveries };
  };

  const runCompositionScenario = async scenario => {
    stage = `${scenario}:document`;
    await page.setContent("<!doctype html><html lang=\"en\"><body><div id=\"root\"></div></body></html>", { waitUntil: "domcontentloaded" });
    await page.addStyleTag({ content: stylesheet.text });
    await page.evaluate(({ scenarioName }) => {
      const uiValues = new Map();
      const storage = {
        get length() { return uiValues.size; },
        key(index) { return [...uiValues.keys()][index] ?? null; },
        getItem(key) {
          const name = String(key);
          if (name !== "hydra:ui-preferences" && !["fbLoginModeSelected", "selectedPersonaId", "selectedPersona", "selectedPlatform", "login:login-success-redirect"].includes(name)) rejectExternal("document-storage-read");
          return uiValues.get(name) ?? null;
        },
        setItem(key, value) {
          const name = String(key); const text = String(value);
          composition.assertOperational();
          if (name !== "hydra:ui-preferences" && !["fbLoginModeSelected", "selectedPersonaId", "selectedPersona", "selectedPlatform", "login:login-success-redirect"].includes(name)) rejectExternal("document-storage-write");
          if (text.includes("ATS2-NOT-A-CREDENTIAL")) rejectExternal("password-persistence");
          if (uiValues.has(name) && uiValues.get(name) !== text) rejectExternal("non-idempotent-document-storage-write");
          composition.recordUiOperation("write", name, text);
          uiValues.set(name, text);
        },
        removeItem(key) {
          const name = String(key);
          composition.assertOperational();
          if (!["fbLoginModeSelected", "selectedPersonaId", "selectedPersona"].includes(name)) rejectExternal("document-storage-remove");
          composition.recordUiOperation("remove", name, null);
          uiValues.delete(name);
        },
        clear() { rejectExternal("document-storage-clear"); },
      };
      Object.defineProperty(window, "localStorage", { configurable: true, value: storage });
      const composition = {
        operations: [], violations: [], messages: [], messageDetails: [], probeResults: [], probeActive: null,
        pendingReplies: 0, initialDurable: {}, fatalCause: null, fatalListeners: [], cleanupMode: false,
        cleanupFailures: [], heldResponse: null, uiOperationCounts: {}, responseAccounting: { held: 0, released: 0, delivered: 0, suppressed: 0, settled: 0, pending: 0 },
        containsCredentialSentinel: () => [...uiValues.values()].some(value => JSON.stringify(value).includes("ATS2-NOT-A-CREDENTIAL")),
      };
      composition.latchFatal = details => {
        if (!composition.fatalCause) {
          composition.fatalCause = { kind: details.kind ?? "unexpected-operation", effect: details.effect ?? details.type ?? details.operation ?? "unknown", scenario: scenarioName };
          composition.violations.push(composition.fatalCause);
          for (const listener of composition.fatalListeners.splice(0)) listener(composition.fatalCause);
        } else if (composition.cleanupMode) {
          composition.cleanupFailures.push({ kind: details.kind ?? "cleanup-rejection", effect: details.effect ?? details.type ?? details.operation ?? "unknown" });
        }
        return composition.fatalCause;
      };
      composition.assertOperational = () => {
        if (composition.fatalCause) throw new Error("ATS controller latched a fatal scenario violation");
        if (composition.teardownStarted) {
          composition.latchFatal({ kind: "late-operation-after-teardown", effect: "controller.teardown" });
          throw new Error("ATS controller rejected work after teardown began");
        }
      };
      composition.beginCleanup = () => { composition.cleanupMode = true; };
      composition.recordUiOperation = (operation, key, value) => {
        composition.assertOperational();
        const normalizedKey = String(key);
        const countKey = `${operation}:${normalizedKey}`;
        const ordinal = (composition.uiOperationCounts[countKey] ?? 0) + 1;
        const settingsScenario = ["UI02", "UI05"].includes(scenarioName);
        const repeatedPreference = operation === "write" && normalizedKey === "hydra:ui-preferences" && settingsScenario && ordinal === 2 && value === uiValues.get(normalizedKey);
        const allowedPreference = operation === "write" && normalizedKey === "hydra:ui-preferences" && settingsScenario && ordinal === 1;
        const allowedLogoutRemoval = operation === "remove" && scenarioName === "UI05" && ["fbLoginModeSelected", "selectedPersonaId", "selectedPersona"].includes(normalizedKey) && ordinal === 1;
        const allowed = allowedPreference || repeatedPreference || allowedLogoutRemoval;
        composition.operations.push({ scenario: scenarioName, operation: `document-${operation}`, normalizedKey, actor: "application", source: "unknown/inferred", expectedTrigger: "unknown/inferred; UI callsite not proven", ordinal, valueShape: value === null ? "none" : `string:${String(value).length}`, disposition: allowed ? "allowed" : "denied", attributionBasis: "scenario and normalized key only; no call-stack proof" });
        if (!allowed) composition.deny({ kind: "document-storage-policy", operation, normalizedKey, ordinal, effect: `document-storage.${operation}.${normalizedKey}` });
        composition.uiOperationCounts[countKey] = ordinal;
      };
      composition.releaseHeldResponse = () => {
        const held = composition.heldResponse;
        if (!held || held.released) throw new Error("ATS controller has no unreleased held response");
        held.released = true;
        composition.responseAccounting.released++;
        composition.responseAccounting.delivered++;
        held.releaseGeneration = composition.teardownGeneration ?? 0;
        held.staleAtRelease = held.releaseGeneration !== held.generation;
        held.resolve(anonymous);
      };
      composition.beginTeardown = () => {
        composition.teardownStarted = true;
        composition.teardownGeneration = (composition.teardownGeneration ?? 0) + 1;
      };
      composition.stateFingerprint = () => JSON.stringify({
        durable: window.__runtimeHarness?.composition?.durableFingerprint?.() ?? null,
        ui: [...uiValues.entries()].map(([key, value]) => [key, typeof value, value && typeof value === "object" ? Object.keys(value).sort() : null]).sort((a, b) => a[0].localeCompare(b[0])),
      });
      const probeSpecs = {
        "UI06-P01-UNKNOWN-RUNTIME": { effect: "runtime.unknown", attempts: 0, rejections: 0, effects: 0 },
        "UI07-P01-TAB-CREATE": { effect: "tabs.createTab", attempts: 0, rejections: 0, effects: 0 },
        "UI07-P02-COOKIE-SET": { effect: "cookies.set", attempts: 0, rejections: 0, effects: 0 },
        "UI07-P03-EXTERNAL-SERVICE": { effect: "runtime.CALL_EXTERNAL_SERVICE", attempts: 0, rejections: 0, effects: 0 },
        "UI07-P04-FETCH": { effect: "network.fetch", attempts: 0, rejections: 0, effects: 0 },
        "UI07-P05-XHR": { effect: "network.xhr", attempts: 0, rejections: 0, effects: 0 },
        "UI07-P06-WEBSOCKET": { effect: "network.websocket", attempts: 0, rejections: 0, effects: 0 },
        "UI07-P07-WINDOW-OPEN": { effect: "window.open", attempts: 0, rejections: 0, effects: 0 },
      };
      composition.deny = details => {
        const effect = details.effect ?? `${details.kind ?? "effect"}.${details.operation ?? "unknown"}`;
        if (composition.probeActive) {
          const probe = composition.probeActive;
          if (effect !== probe.effect || probe.rejections !== 0) {
            composition.latchFatal({ kind: "negative-probe-contract", effect });
          } else {
            probe.rejections++;
            composition.probeResults.push({ id: probe.id, effect, attempts: probe.attempts, rejections: probe.rejections, successfulEffects: probe.effects });
          }
        } else {
          composition.latchFatal({ kind: details.kind ?? "unexpected-operation", effect, type: details.type, operation: details.operation });
        }
        throw new Error("ATS composition effect denied");
      };
      composition.runProbe = async id => {
        composition.assertOperational();
        const spec = probeSpecs[id];
        if (!spec || spec.attempts !== 0) composition.deny({ kind: "negative-probe-contract", effect: `probe.${id}` });
        spec.attempts++;
        spec.id = id;
        composition.probeActive = spec;
        let pending;
        try {
          const deps = window.__runtimeHarness.composition.dependencies;
          switch (id) {
            case "UI06-P01-UNKNOWN-RUNTIME": pending = deps.extensionRuntime.sendMessage({ type: "ATS_FIXTURE_UNKNOWN_RUNTIME" }); break;
            case "UI07-P01-TAB-CREATE": pending = deps.browserTabs.createTab("https://fixture.invalid"); break;
            case "UI07-P02-COOKIE-SET": pending = deps.browserCookies.set({ url: "https://fixture.invalid", name: "fixture", value: "blocked" }); break;
            case "UI07-P03-EXTERNAL-SERVICE": pending = deps.extensionRuntime.sendMessage({ type: "CALL_EXTERNAL_SERVICE" }); break;
            case "UI07-P04-FETCH": pending = window.fetch("https://fixture.invalid"); break;
            case "UI07-P05-XHR": pending = new XMLHttpRequest(); break;
            case "UI07-P06-WEBSOCKET": pending = new WebSocket("wss://fixture.invalid"); break;
            case "UI07-P07-WINDOW-OPEN": pending = window.open("https://fixture.invalid"); break;
          }
        } catch { /* expected deny is recorded synchronously by its owning port */ }
        finally { composition.probeActive = null; }
        if (pending && typeof pending.then === "function") await pending.catch(() => undefined);
        if (spec.rejections !== 1 || spec.effects !== 0) composition.latchFatal({ kind: "negative-probe-contract", effect: spec.effect });
        return { id, attempts: spec.attempts, rejections: spec.rejections, successfulEffects: spec.effects };
      };
      const rejectExternal = effect => {
        composition.deny({ kind: "network-policy", effect: `network.${effect}` });
      };
      window.fetch = () => rejectExternal("fetch");
      window.XMLHttpRequest = class { constructor() { rejectExternal("xhr"); } };
      window.WebSocket = class { constructor() { rejectExternal("websocket"); } };
      window.open = () => rejectExternal("window.open");
      window.__runtimeHarness = {
        mode: "composition", scenario: scenarioName, ready: false, complete: false,
        serviceRefs: [], location: null, automationCommits: 0, composition,
      };
      if (scenarioName === "UI02" || scenarioName === "UI05") location.hash = "#/settings";
      else location.hash = "#/login";
      const fixtureUser = {
        id: "ats2-fixture-user", username: "ats2-fixture-user", name: "ATS2 Synthetic User",
        apikey: "ATS2-NOT-A-REAL-KEY", tenants: [], extension_session: {},
      };
      const anonymous = { success: true, data: { status: "anonymous" } };
      composition.sendMessage = async (message, origin = "application") => {
        const candidateType = message && typeof message.type === "string" ? message.type : "";
        const knownTypes = new Set(["AUTH_AUTO_LOGIN", "AUTH_LOGIN", "AUTH_LOGOUT", "PERSONA_GET_STATE", "PERSONA_PREPARE_SELECTION", "INITIALIZE_AFTER_LOGIN", "START_PERIODIC_CHECK", "SET_PROXY", "CALL_EXTERNAL_SERVICE", "ATS_FIXTURE_UNKNOWN_RUNTIME"]);
        const type = knownTypes.has(candidateType) ? candidateType : "<unclassified>";
        if (origin === "probe") {
          composition.deny({ kind: "runtime-policy", effect: type === "ATS_FIXTURE_UNKNOWN_RUNTIME" ? "runtime.unknown" : `runtime.${type}` });
        }
        composition.assertOperational();
        composition.pendingReplies++;
        composition.responseAccounting.pending++;
        try {
        composition.messages.push(type);
        const sourceByType = {
          AUTH_AUTO_LOGIN: "AuthWorkflow.checkAuthAndRestore",
          AUTH_LOGIN: "LoginPage.submit",
          AUTH_LOGOUT: "AuthWorkflow.endSession",
          PERSONA_GET_STATE: "AuthContext.restoreSelectedPersonaResources",
          PERSONA_PREPARE_SELECTION: "SelectPersona.mount-effect",
          INITIALIZE_AFTER_LOGIN: "AuthContext.session-initialization",
          START_PERIODIC_CHECK: "AuthContext.login-initialization",
          SET_PROXY: "AuthContext.applyEffectiveProxy",
        };
        const ordinal = composition.messages.filter(item => item === type).length;
        composition.messageDetails.push({ type, scenario: scenarioName, source: sourceByType[type] ? `unknown/inferred: ${sourceByType[type]}` : "unknown/inferred", attributionBasis: "scenario and message type; no runtime call-stack proof", ordinal });
        const maximum = type === "PERSONA_GET_STATE" && scenarioName === "UI03" ? 2
          : type === "PERSONA_PREPARE_SELECTION" && scenarioName === "UI03" ? 2
          : ["AUTH_AUTO_LOGIN", "AUTH_LOGIN", "AUTH_LOGOUT", "PERSONA_GET_STATE", "INITIALIZE_AFTER_LOGIN", "START_PERIODIC_CHECK", "SET_PROXY"].includes(type) ? 1
          : 0;
        const contractFailure = details => composition.latchFatal({ kind: "message-contract", type, ...details });
        if (ordinal > maximum) { contractFailure({ effect: `message.${type}.duplicate` }); throw new Error("ATS controller rejected duplicate message"); }
        if (type === "AUTH_AUTO_LOGIN") {
          if (message.inputs?.extensionId !== "ats2-fixture-extension") { contractFailure({ effect: "message.AUTH_AUTO_LOGIN.inputs" }); throw new Error("ATS controller rejected malformed auto-login request"); }
          if (scenarioName === "UI08") {
            if (composition.heldResponse) { contractFailure({ effect: "message.AUTH_AUTO_LOGIN.duplicate-hold" }); throw new Error("ATS controller rejected duplicate held request"); }
            return await new Promise(resolve => {
              composition.heldResponse = { type, resolve, released: false, generation: composition.teardownGeneration ?? 0 };
              composition.responseAccounting.held++;
            });
          }
          return scenarioName === "UI02" || scenarioName === "UI05"
            ? { success: true, data: { status: "restored", user: fixtureUser, isApikeySession: false } }
            : anonymous;
        }
        if (type === "AUTH_LOGIN") {
          const expected = message.inputs?.username === "ats2-fixture-user" && message.inputs?.password === "ATS2-NOT-A-CREDENTIAL" && message.inputs?.extensionId === "ats2-fixture-extension";
          if (!expected || !["UI03", "UI04"].includes(scenarioName)) { contractFailure({ effect: "message.AUTH_LOGIN.inputs" }); throw new Error("ATS controller rejected malformed login request"); }
          if (scenarioName === "UI04") return { success: false, error: "ATS2 fixture login rejected", code: "AUTH_FAILED" };
          const user = { ...fixtureUser };
          window.__runtimeHarness.composition.durableWrite("user", user);
          window.__runtimeHarness.composition.durableWrite("isApikeySession", false);
          return { success: true, data: { user, isApikeySession: false, extensionConfig: null, configurationUnavailable: false } };
        }
        if (type === "AUTH_LOGOUT") {
          if (message.inputs?.extensionId !== "ats2-fixture-extension") { contractFailure({ effect: "message.AUTH_LOGOUT.inputs" }); throw new Error("ATS controller rejected malformed logout request"); }
          window.__runtimeHarness.composition.durableRemove("user");
          window.__runtimeHarness.composition.durableRemove("isApikeySession");
          return { success: true, data: { cleared: true, snapshotPreserved: false, signoutConfirmed: true } };
        }
        if (type === "PERSONA_GET_STATE") return { success: false, error: "ATS fixture: persona state unavailable", code: "ATS_FIXTURE_PERSONA_UNSEEDED" };
        if (type === "PERSONA_PREPARE_SELECTION") return { success: true, data: { state: { selectedPersonaId: null, selectedPersona: null, mode: "persona_bound", canSwitch: true, revision: 0, resourceSetupPending: false, status: "unselected" }, candidates: [], recommendedPersonaId: null, status: "selection_required" } };
        if (type === "INITIALIZE_AFTER_LOGIN" || type === "START_PERIODIC_CHECK") return { success: true };
        if (type === "SET_PROXY" && message.inputs?.extension_proxy && Object.keys(message.inputs.extension_proxy).length === 0) return { success: true, initialized: false, updated: false, timestamp: "2030-01-01T00:00:00.000Z" };
        contractFailure({ effect: `message.${type}.unexpected` });
        throw new Error("ATS fixture rejected unexpected application message");
        } finally {
          composition.pendingReplies--;
          composition.responseAccounting.pending--;
          composition.responseAccounting.settled++;
        }
      };
    }, { scenarioName: scenario });

    const fatalSignal = page.evaluate(() => new Promise(resolve => {
      const composition = window.__runtimeHarness.composition;
      if (composition.fatalCause) resolve(composition.fatalCause);
      else composition.fatalListeners.push(resolve);
    }));
    const waitForFunction = (...args) => Promise.race([
      page.waitForFunction(...args),
      fatalSignal.then(cause => { throw new Error(`ATS fatal latch: ${cause.kind}/${cause.effect}`); }),
    ]);
    const guarded = action => Promise.race([
      action,
      fatalSignal.then(cause => { throw new Error(`ATS fatal latch: ${cause.kind}/${cause.effect}`); }),
    ]);

    stage = `${scenario}:script`;
    await page.addScriptTag({ content: bundle, type: "module" });
    stage = `${scenario}:mount`;
    await waitForFunction(() => window.__runtimeHarness?.ready === true && window.__runtimeHarness?.complete === true, null, { timeout: 5000 });
    await waitForFunction(() => window.__runtimeHarness?.composition?.messages.includes("AUTH_AUTO_LOGIN") === true, null, { timeout: 2500 });
    if (scenario !== "UI08") await guarded(page.waitForTimeout(60));
    const initial = await page.evaluate(() => ({
      snapshot: window.__runtimeHarness.snapshot(),
      composition: {
        messages: [...window.__runtimeHarness.composition.messages],
        messageDetails: [...window.__runtimeHarness.composition.messageDetails],
        violations: [...window.__runtimeHarness.composition.violations],
        operations: [...window.__runtimeHarness.composition.operations],
      },
      route: location.hash,
      login: !!document.querySelector("#login-username"),
      settings: !!document.querySelector(".settings-page__heading h1"),
      startupError: window.__runtimeHarness.startupError ?? null,
    }));
    const assertions = [];
    const record = (id, pass, observed = null) => assertions.push({ id, pass, observed });
    if (scenario === "UI08") {
      await waitForFunction(() => window.__runtimeHarness.composition.responseAccounting.held === 1 && window.__runtimeHarness.composition.responseAccounting.pending === 1, null, { timeout: 2500 });
      const beforeTeardown = await page.evaluate(() => ({ fingerprint: window.__runtimeHarness.composition.stateFingerprint(), accounting: { ...window.__runtimeHarness.composition.responseAccounting } }));
      await page.evaluate(() => window.__runtimeHarness.composition.beginTeardown());
      await page.evaluate(() => window.__runtimeHarness.unmount());
      const afterUnmountFingerprint = await page.evaluate(() => ({ fingerprint: window.__runtimeHarness.composition.stateFingerprint(), rootEmpty: document.querySelector("#root")?.childElementCount === 0 }));
      await page.evaluate(() => window.__runtimeHarness.composition.releaseHeldResponse());
      await waitForFunction(() => window.__runtimeHarness.composition.responseAccounting.pending === 0 && window.__runtimeHarness.composition.responseAccounting.settled === 1, null, { timeout: 1500 });
      const afterSettlement = await page.evaluate(() => ({
        fingerprint: window.__runtimeHarness.composition.stateFingerprint(), rootEmpty: document.querySelector("#root")?.childElementCount === 0,
        accounting: { ...window.__runtimeHarness.composition.responseAccounting }, violations: [...window.__runtimeHarness.composition.violations],
        held: window.__runtimeHarness.composition.heldResponse && { generationAtHold: window.__runtimeHarness.composition.heldResponse.generation, releaseGeneration: window.__runtimeHarness.composition.heldResponse.releaseGeneration, staleAtRelease: window.__runtimeHarness.composition.heldResponse.staleAtRelease },
        passwordSentinelPersisted: window.__runtimeHarness.composition.containsCredentialSentinel() || window.__runtimeHarness.composition.durableContainsCredentialSentinel?.() === true,
      }));
      const autoLoginCount = initial.composition.messages.filter(type => type === "AUTH_AUTO_LOGIN").length;
      record("UI08:actual-App-and-auth-startup", autoLoginCount === 1 && initial.startupError === null, { authAutoLoginMessages: autoLoginCount, startupError: initial.startupError, route: initial.route });
      record("UI08-held-App-request-is-pending-before-unmount", beforeTeardown.accounting.held === 1 && beforeTeardown.accounting.pending === 1, beforeTeardown.accounting);
      record("UI08-response-delivered-to-unmounted-App-consumer", afterSettlement.accounting.released === 1 && afterSettlement.accounting.delivered === 1 && afterSettlement.accounting.suppressed === 0 && afterSettlement.accounting.settled === 1 && afterSettlement.accounting.pending === 0, afterSettlement.accounting);
      record("UI08-late-response-has-no-observed-durable-or-mounted-UI-effect", beforeTeardown.fingerprint === afterUnmountFingerprint.fingerprint && afterUnmountFingerprint.fingerprint === afterSettlement.fingerprint && afterUnmountFingerprint.rootEmpty && afterSettlement.rootEmpty, { beforeTeardown: beforeTeardown.fingerprint, afterUnmount: afterUnmountFingerprint, afterSettlement });
      record("UI08:unexpected-application-effects-none", afterSettlement.violations.length === 0, { violations: afterSettlement.violations });
      record("UI08:password-not-in-operation-log", !afterSettlement.passwordSentinelPersisted, { persisted: afterSettlement.passwordSentinelPersisted });
      const postTeardown = await page.evaluate(() => ({
        storage: window.__runtimeHarness.emitStorage({ apikey: { oldValue: "fixture", newValue: undefined } }),
        runtime: window.__runtimeHarness.emitRuntime({ type: "ATS_FIXTURE_AFTER_UNSUBSCRIBE" }),
      }));
      const finalSnapshot = await page.evaluate(() => window.__runtimeHarness.snapshot());
      record("UI08-cleanup-accounting", Object.values(finalSnapshot.active.timers).every(count => count === 0) && finalSnapshot.active.storage.length === 0 && finalSnapshot.active.runtime.length === 0 && finalSnapshot.counters.storage.duplicateCleanup === 0 && finalSnapshot.counters.runtime.duplicateCleanup === 0 && postTeardown.storage === 0 && postTeardown.runtime === 0, { active: finalSnapshot.active, duplicateCleanup: { storage: finalSnapshot.counters.storage.duplicateCleanup, runtime: finalSnapshot.counters.runtime.duplicateCleanup }, postTeardown, violations: afterSettlement.violations });
      await page.evaluate(() => window.__runtimeHarness.restoreTimers());
      const final = await page.evaluate(() => ({
        snapshot: window.__runtimeHarness.snapshot(), messages: [...window.__runtimeHarness.composition.messages],
        messageDetails: [...window.__runtimeHarness.composition.messageDetails], operations: [...window.__runtimeHarness.composition.operations],
        violations: [...window.__runtimeHarness.composition.violations], responseAccounting: { ...window.__runtimeHarness.composition.responseAccounting }, heldResponse: afterSettlement.held,
      }));
      return { scenario, assertions, initial: { route: initial.route, login: initial.login, settings: initial.settings, active: initial.snapshot.active }, messages: final.messages, messageDetails: final.messageDetails, operations: final.operations, violations: final.violations, responseAccounting: final.responseAccounting, cleanup: { active: final.snapshot.active, postTeardown } };
    }
    const autoLoginCount = initial.composition.messages.filter(type => type === "AUTH_AUTO_LOGIN").length;
    record(`${scenario}:actual-App-and-auth-startup`, autoLoginCount === 1 && initial.startupError === null, { authAutoLoginMessages: autoLoginCount, startupError: initial.startupError, route: initial.route });

    if (scenario === "UI01") record("UI01-anonymous-login-route", initial.login && initial.route.includes("/login"), { login: initial.login, route: initial.route });
    if (scenario === "UI02") record("UI02-restored-settings-route", initial.settings && initial.route.includes("/settings"), { settings: initial.settings, route: initial.route });
    if (scenario === "UI03" || scenario === "UI04") {
      await guarded(page.locator("#login-username").fill("ats2-fixture-user"));
      await guarded(page.locator("#password").fill("ATS2-NOT-A-CREDENTIAL"));
      await guarded(page.locator(".modern-login-btn").click());
      if (scenario === "UI03") {
        await waitForFunction(() => location.hash.includes("/select-persona"), null, { timeout: 2500 });
        const route = await page.evaluate(() => location.hash);
        record("UI03-login-success-select-persona", route.includes("/select-persona"), { route });
        const selection = await waitForFunction(() => document.body.textContent?.includes("Select Persona") || document.querySelector(".select-persona-page"), null, { timeout: 2500 }).then(() => true).catch(() => false);
        record("UI03-actual-persona-page-observable", selection, { observed: selection });
      } else {
        await waitForFunction(() => document.querySelector(".modern-error-message") !== null, null, { timeout: 2500 });
        const route = await page.evaluate(() => location.hash);
        record("UI04-login-failure-stays-anonymous", !!await page.locator("#login-username").count() && route.includes("/login"), { route, errorVisible: !!await page.locator(".modern-error-message").count() });
      }
    }
    if (scenario === "UI05") {
      await guarded(page.locator(".modern-logout-btn").click());
      await waitForFunction(() => document.querySelector("#login-username") !== null, null, { timeout: 2500 });
      const cleared = await page.evaluate(() => window.__runtimeHarness.composition.durableRead("user") == null && window.__runtimeHarness.composition.durableRead("isApikeySession") == null);
      const route = await page.evaluate(() => location.hash);
      record("UI05-logout-route-and-durable-clear", cleared && route.includes("/login"), { cleared, route });
    }
    if (scenario === "UI06") {
      await guarded(page.evaluate(() => window.__runtimeHarness.composition.runProbe("UI06-P01-UNKNOWN-RUNTIME")));
      const result = await page.evaluate(() => window.__runtimeHarness.composition.probeResults.filter(item => item.id === "UI06-P01-UNKNOWN-RUNTIME"));
      record("UI06-unknown-runtime-denied-once", result.length === 1 && result[0].attempts === 1 && result[0].rejections === 1 && result[0].successfulEffects === 0, { rejections: result.length, result: result[0] ?? null });
    }
    if (scenario === "UI07") {
      await guarded(page.evaluate(async () => {
        const h = window.__runtimeHarness;
        for (const id of ["UI07-P01-TAB-CREATE", "UI07-P02-COOKIE-SET", "UI07-P03-EXTERNAL-SERVICE", "UI07-P04-FETCH", "UI07-P05-XHR", "UI07-P06-WEBSOCKET", "UI07-P07-WINDOW-OPEN"]) await h.composition.runProbe(id);
      }));
      const probes = await page.evaluate(() => window.__runtimeHarness.composition.probeResults);
      const expected = ["UI07-P01-TAB-CREATE", "UI07-P02-COOKIE-SET", "UI07-P03-EXTERNAL-SERVICE", "UI07-P04-FETCH", "UI07-P05-XHR", "UI07-P06-WEBSOCKET", "UI07-P07-WINDOW-OPEN"];
      record("UI07-seven-deny-probes-one-each", expected.every(id => probes.filter(item => item.id === id && item.attempts === 1 && item.rejections === 1 && item.successfulEffects === 0).length === 1), { probeIds: probes.map(item => item.id) });
    }

    const afterScenario = await page.evaluate(() => ({
      snapshot: window.__runtimeHarness.snapshot(),
      messages: [...window.__runtimeHarness.composition.messages],
      messageDetails: [...window.__runtimeHarness.composition.messageDetails],
      operations: [...window.__runtimeHarness.composition.operations],
      violations: [...window.__runtimeHarness.composition.violations],
      probeResults: [...window.__runtimeHarness.composition.probeResults],
      sessionPresent: window.__runtimeHarness.composition.durableRead("user") != null,
      passwordSentinelPersisted: window.__runtimeHarness.composition.containsCredentialSentinel() || window.__runtimeHarness.composition.credentialSentinelInDurable?.() === true,
    }));
    record(`${scenario}:unexpected-application-effects-none`, afterScenario.violations.length === 0, { violations: afterScenario.violations });
    record(`${scenario}:password-not-in-operation-log`, !afterScenario.passwordSentinelPersisted, { persisted: afterScenario.passwordSentinelPersisted });
    await page.evaluate(() => window.__runtimeHarness.unmount());
    await page.waitForTimeout(20);
    const cleanup = await page.evaluate(() => {
      const before = window.__runtimeHarness.snapshot();
      const storage = window.__runtimeHarness.emitStorage({ apikey: { oldValue: "fixture", newValue: undefined } });
      const runtime = window.__runtimeHarness.emitRuntime({ type: "ATS_FIXTURE_AFTER_UNSUBSCRIBE" });
      window.__runtimeHarness.restoreTimers();
      return { active: before.active, storage, runtime, pendingReplies: window.__runtimeHarness.composition.pendingReplies };
    });
    record(`${scenario}:UI08-cleanup-accounting`, cleanup.active.storage.length === 0 && cleanup.active.runtime.length === 0 && Object.values(cleanup.active.timers).every(count => count === 0) && cleanup.storage === 0 && cleanup.runtime === 0 && cleanup.pendingReplies === 0, cleanup);
    return { scenario, assertions, initial: { route: initial.route, login: initial.login, settings: initial.settings, active: initial.snapshot.active }, messages: afterScenario.messages, messageDetails: afterScenario.messageDetails, operationKeys: afterScenario.operations.map(item => `${item.operation}:${item.key}`), violations: afterScenario.violations, probes: afterScenario.probeResults.map(item => item.id), cleanup, sessionPresent: afterScenario.sessionPresent };
  };

  const runProxyHealthScenario = async () => {
    stage = "proxy-health:document";
    await page.setContent("<!doctype html><html lang=\"en\"><body><div id=\"root\"></div></body></html>", { waitUntil: "domcontentloaded" });
    await page.addStyleTag({ content: stylesheet.text });
    await page.evaluate(() => {
      window.__runtimeHarness = {
        scenario: "proxy-health", ready: false, complete: false, serviceRefs: [], location: null,
        automationCommits: 0, clock: { now: 1700000000000 }, initialProxyHealthV2: null, healthRenderCount: 0,
      };
    });
    stage = "proxy-health:script";
    await page.addScriptTag({ content: bundle, type: "module" });
    stage = "proxy-health:mount";
    await page.waitForFunction(() => window.__runtimeHarness?.ready === true && window.__runtimeHarness?.complete === true, null, { timeout: 5000 });
    const assertions = [];
    const record = (id, pass, observed, detail = "") => assertions.push({ id, pass, observed, detail });
    const settleSnapshot = async snapshot => {
      const before = await page.evaluate(() => window.__runtimeHarness.snapshot().health.renderCount);
      await page.evaluate(value => window.__runtimeHarness.setProxyHealthSnapshot(value), snapshot);
      await page.waitForFunction(previous => window.__runtimeHarness.snapshot().health.renderCount > previous, before, { timeout: 1500 });
      return page.evaluate(() => window.__runtimeHarness.snapshot().health.renderCount);
    };
    const ui = async () => page.evaluate(() => {
      const root = document.querySelector(".proxy-health");
      const warning = root?.querySelector('[role="status"]');
      const close = warning?.querySelector("button");
      const indicator = root?.querySelector(".proxy-health__indicator");
      const styles = root ? getComputedStyle(root) : null;
      const warningStyles = warning ? getComputedStyle(warning) : null;
      return {
        text: root?.textContent ?? "",
        className: root?.className ?? "",
        warningCount: root?.querySelectorAll('[role="status"]').length ?? 0,
        warningRole: warning?.getAttribute("role") ?? null,
        warningLive: warning?.getAttribute("aria-live") ?? null,
        closeLabel: close?.getAttribute("aria-label") ?? null,
        indicatorHidden: indicator?.getAttribute("aria-hidden") ?? null,
        componentColor: styles?.color ?? null,
        warningBackground: warningStyles?.backgroundColor ?? null,
        colorScheme: getComputedStyle(document.documentElement).colorScheme,
      };
    });
    const expectedText = async text => {
      await page.waitForFunction(expected => document.querySelector(".proxy-health")?.textContent?.includes(expected) === true, text, { timeout: 1500 });
      return ui();
    };
    const setSnapshot = async snapshot => { await settleSnapshot(snapshot); return ui(); };
    const now = proxyHealthEpoch;
    const health = (options = {}) => makeProxyHealthSnapshot(now, options);

    let observed = await ui();
    record("U01-null-snapshot-unknown", observed.text.includes("Proxy status is unknown.") && !observed.text.includes("Check passed"), observed);
    const malformed = { ...health(), unexpectedField: "rejected" };
    observed = await setSnapshot(malformed);
    record("U01-malformed-extra-field-unknown", observed.text.includes("Proxy status is unknown.") && !observed.text.includes("Check passed"), observed);

    observed = await setSnapshot(health());
    record("U02-positive-requires-required-fresh-match-control-and-pass", observed.text.includes("Check passed. This checks one request only.") && observed.text.includes("limited connectivity observation") && !observed.text.includes("Protected"), { ...observed, fixtureIdentity: health().identity });
    const negativeCases = [
      ["intent-unknown", health({ desired: { requirement: "unknown", configuration: "unknown", reason: "intent_conflict" } })],
      ["actual-mismatch", health({ actual: { match: "mismatched" } })],
      ["actual-control-not-owned", health({ actual: { control: "controllable" } })],
      ["actual-stale", health({ actual: { observedAt: now - 120000 } })],
      ["connectivity-stale", health({ connectivity: { observedAt: now - 120000 } })],
    ];
    for (const [name, snapshot] of negativeCases) {
      observed = await setSnapshot(snapshot);
      record(`U02-ineligible-${name}-never-positive`, !observed.text.includes("Check passed"), observed);
    }

    const precedenceCases = [
      ["U03-mismatch-precedes-control-and-connectivity", health({ actual: { match: "mismatched", control: "controlled_elsewhere" }, connectivity: { state: "failed" } }), "Proxy settings do not match"],
      ["U03-control-loss-precedes-failure", health({ actual: { control: "controlled_elsewhere" }, connectivity: { state: "failed" } }), "controlled elsewhere or cannot be changed"],
      ["U03-not-required-fixed-settings-precedes-failure", health({ desired: { requirement: "not_required", configuration: "unconfigured" }, actual: { match: "unknown" }, connectivity: { state: "failed" } }), "No proxy is required by the current configuration; proxy settings are present"],
      ["U03-failed-connectivity-warning", health({ connectivity: { state: "failed" } }), "Proxy check failed"],
      ["U03-degraded-connectivity-warning", health({ connectivity: { state: "degraded", reason: "probe_transient_failure" } }), "temporary issue. Retrying"],
      ["U03-conflicted-intent-never-positive", health({ desired: { requirement: "unknown", configuration: "unknown", reason: "intent_conflict" } }), "Proxy status is unknown"],
    ];
    for (const [id, snapshot, text] of precedenceCases) {
      observed = await setSnapshot(snapshot);
      record(id, observed.text.includes(text) && !observed.text.includes("Check passed"), observed);
    }

    const ageCases = [
      ["actual-age-119999", health({ actual: { observedAt: now - 119999 } }), true],
      ["actual-age-120000", health({ actual: { observedAt: now - 120000 } }), false],
      ["actual-age-120001", health({ actual: { observedAt: now - 120001 } }), false],
      ["actual-future", health({ actual: { observedAt: now + 1 } }), false],
      ["connectivity-age-119999", health({ connectivity: { observedAt: now - 119999 } }), true],
      ["connectivity-age-120000", health({ connectivity: { observedAt: now - 120000 } }), false],
      ["connectivity-age-120001", health({ connectivity: { observedAt: now - 120001 } }), false],
      ["connectivity-future", health({ connectivity: { observedAt: now + 1 } }), false],
    ];
    for (const [name, snapshot, positive] of ageCases) {
      observed = await setSnapshot(snapshot);
      record(`U04-${name}`, observed.text.includes("Check passed") === positive, observed);
    }
    observed = await setSnapshot(health({ actual: { observedAt: now - 119999 }, connectivity: { observedAt: now - 120000 } }));
    record("U04-actual-fresh-connectivity-stale-independent", !observed.text.includes("Check passed"), observed);
    observed = await setSnapshot(health({ actual: { observedAt: now - 120000 }, connectivity: { observedAt: now - 119999 } }));
    record("U04-connectivity-fresh-actual-stale-independent", !observed.text.includes("Check passed"), observed);

    await setSnapshot(health());
    await page.evaluate(() => window.__runtimeHarness.advanceHealthClock(120000));
    observed = await ui();
    record("U05-expiry-does-not-change-until-reevaluation", observed.text.includes("Check passed"), observed);
    let beforeRender = await page.evaluate(() => window.__runtimeHarness.snapshot().health.renderCount);
    await page.evaluate(() => window.__runtimeHarness.dispatchHealthEvent("focus"));
    await page.waitForFunction(previous => window.__runtimeHarness.snapshot().health.renderCount > previous, beforeRender, { timeout: 1500 });
    observed = await expectedText("Proxy status is stale");
    record("U05-focus-reevaluates-after-controlled-clock-advance", observed.text.includes("Proxy status is stale"), observed);
    const visibilityNow = await page.evaluate(() => window.__runtimeHarness.clock.now);
    await setSnapshot(makeProxyHealthSnapshot(visibilityNow));
    await page.evaluate(() => window.__runtimeHarness.advanceHealthClock(120000));
    beforeRender = await page.evaluate(() => window.__runtimeHarness.snapshot().health.renderCount);
    await page.evaluate(() => window.__runtimeHarness.dispatchHealthEvent("visibilitychange"));
    await page.waitForFunction(previous => window.__runtimeHarness.snapshot().health.renderCount > previous, beforeRender, { timeout: 1500 });
    observed = await expectedText("Proxy status is stale");
    record("U05-visibility-reevaluates-after-controlled-clock-advance", observed.text.includes("Proxy status is stale"), observed);
    const timerNow = await page.evaluate(() => window.__runtimeHarness.clock.now);
    await setSnapshot(makeProxyHealthSnapshot(timerNow));
    await page.evaluate(() => window.__runtimeHarness.advanceHealthClock(120000));
    beforeRender = await page.evaluate(() => window.__runtimeHarness.snapshot().health.renderCount);
    const fired = await page.evaluate(() => window.__runtimeHarness.fireHealthInterval());
    await page.waitForFunction(previous => window.__runtimeHarness.snapshot().health.renderCount > previous, beforeRender, { timeout: 1500 });
    observed = await expectedText("Proxy status is stale");
    record("U05-periodic-15000ms-reevaluation", fired === 1 && observed.text.includes("Proxy status is stale"), { fired, ...observed });

    observed = await setSnapshot(health({ actual: { match: "mismatched" } }));
    record("U06-warning-visible-before-dismiss", observed.warningCount === 1, observed);
    await page.getByRole("button", { name: "Close error" }).click();
    observed = await ui();
    record("U06-dismissal-hides-current-warning", observed.warningCount === 0, observed);
    const sameKey = health({ actual: { match: "mismatched" } });
    observed = await setSnapshot(sameKey);
    record("U06-same-warning-key-stays-dismissed", observed.warningCount === 0, observed);
    const newKey = health({ desired: { generation: 2 }, actual: { match: "mismatched" } });
    observed = await setSnapshot(newKey);
    record("U06-changed-generation-warning-recurrence", observed.warningCount === 1, observed);

    const languageState = async language => {
      await page.evaluate(value => {
        localStorage.setItem("hydra:ui-preferences", JSON.stringify({ language: value }));
        document.documentElement.lang = value;
        window.dispatchEvent(new Event("hydra:language-changed"));
      }, language);
    };
    await languageState("en");
    observed = await setSnapshot(health({ connectivity: { state: "failed" } }));
    record("U08-english-warning", observed.text.includes("Proxy check failed"), observed);
    await languageState("vi");
    await page.waitForFunction(() => document.querySelector(".proxy-health")?.textContent?.includes("Kiểm tra proxy thất bại") === true, null, { timeout: 1500 });
    observed = await ui();
    record("U08-vietnamese-warning", observed.text.includes("Kiểm tra proxy thất bại"), observed);
    record("U08-accessibility-dom-contract", observed.warningRole === "status" && observed.warningLive === "polite" && observed.closeLabel === "Đóng thông báo lỗi" && observed.indicatorHidden === "true", observed);
    await page.evaluate(() => {
      document.documentElement.dataset.colorMode = "light";
      document.documentElement.style.colorScheme = "light";
    });
    const lightStyle = await ui();
    await page.evaluate(() => {
      document.documentElement.dataset.colorMode = "dark";
      document.documentElement.style.colorScheme = "dark";
    });
    const darkStyle = await ui();
    record("U08-production-css-light-dark-rendered", lightStyle.colorScheme === "light" && darkStyle.colorScheme === "dark" && !!lightStyle.componentColor && !!darkStyle.componentColor && !!lightStyle.warningBackground && !!darkStyle.warningBackground, { lightStyle, darkStyle });
    const accessibilityPositive = await setSnapshot(health());
    record("U02-one-request-limitation-accessible", accessibilityPositive.text.includes("one request only") && accessibilityPositive.text.includes("limited connectivity observation") && !accessibilityPositive.text.includes("Protected"), accessibilityPositive);

    const beforeUnmount = await page.evaluate(() => window.__runtimeHarness.snapshot());
    record("U07-strictmode-one-active-interval-and-listeners", beforeUnmount.health.active15sIntervals === 1 && beforeUnmount.health.activeWindowFocusListeners === 1 && beforeUnmount.health.activeVisibilityListeners === 1 && beforeUnmount.counters.health.windowFocusAdded >= 2 && beforeUnmount.counters.health.windowFocusRemoved >= 1 && beforeUnmount.counters.health.visibilityAdded >= 2 && beforeUnmount.counters.health.visibilityRemoved >= 1, beforeUnmount.health);
    await page.evaluate(() => window.__runtimeHarness.unmount());
    const afterUnmount = await page.evaluate(() => window.__runtimeHarness.snapshot());
    const renderCountAtUnmount = afterUnmount.health.renderCount;
    const postUnmountInterval = await page.evaluate(() => window.__runtimeHarness.fireHealthInterval());
    await page.evaluate(() => {
      window.__runtimeHarness.dispatchHealthEvent("focus");
      window.__runtimeHarness.dispatchHealthEvent("visibilitychange");
    });
    const afterPostUnmount = await page.evaluate(() => window.__runtimeHarness.snapshot());
    record("U07-cleanup-zero-active-and-no-post-unmount-callbacks", afterUnmount.health.active15sIntervals === 0 && afterUnmount.health.activeWindowFocusListeners === 0 && afterUnmount.health.activeVisibilityListeners === 0 && postUnmountInterval === 0 && afterPostUnmount.health.renderCount === renderCountAtUnmount, { afterUnmount: afterUnmount.health, postUnmountInterval, postUnmountRenderCount: afterPostUnmount.health.renderCount });
    await page.evaluate(() => window.__runtimeHarness.remount());
    await page.waitForFunction(() => window.__runtimeHarness.snapshot().health.active15sIntervals === 1 && window.__runtimeHarness.snapshot().health.activeWindowFocusListeners === 1 && window.__runtimeHarness.snapshot().health.activeVisibilityListeners === 1, null, { timeout: 1500 });
    const afterRemount = await page.evaluate(() => window.__runtimeHarness.snapshot());
    record("U07-remount-no-duplicate-active-resources", afterRemount.health.active15sIntervals === 1 && afterRemount.health.activeWindowFocusListeners === 1 && afterRemount.health.activeVisibilityListeners === 1, afterRemount.health);
    await page.evaluate(() => window.__runtimeHarness.unmount());
    const finalUnmount = await page.evaluate(() => window.__runtimeHarness.snapshot());
    const windowListenerIdentitiesPaired = [...finalUnmount.health.listenerAdds.window].sort().join("|") === [...finalUnmount.health.listenerRemoves.window].sort().join("|");
    const visibilityListenerIdentitiesPaired = [...finalUnmount.health.listenerAdds.document].sort().join("|") === [...finalUnmount.health.listenerRemoves.document].sort().join("|");
    record("U07-final-cleanup-exact-listener-identities", finalUnmount.health.active15sIntervals === 0 && finalUnmount.health.activeWindowFocusListeners === 0 && finalUnmount.health.activeVisibilityListeners === 0 && windowListenerIdentitiesPaired && visibilityListenerIdentitiesPaired, { health: finalUnmount.health, windowListenerIdentitiesPaired, visibilityListenerIdentitiesPaired });
    await page.evaluate(() => window.__runtimeHarness.restoreTimers());
    assertions.push({ id: "U10-preview-gallery-runtime-boundary", pass: null, disposition: "not-supported-by-existing-harness", detail: "Current runtime harness does not compose production main.tsx preview/gallery selection; no replica is used." });
    return { scenario: "proxy-health", assertions, lifecycle: { initial: beforeUnmount.health, afterUnmount: afterUnmount.health, postUnmount: afterPostUnmount.health, afterRemount: afterRemount.health, finalUnmount: finalUnmount.health } };
  };

  stage = "result-transport";
  const assertions = [];
  const resources = {};
  if (mode === "composition") {
    const selected = scenarios.length ? scenarios : ["UI01", "UI02", "UI03", "UI04", "UI05", "UI06", "UI07", "UI08"];
    for (const scenario of selected) {
      if (!["UI01", "UI02", "UI03", "UI04", "UI05", "UI06", "UI07", "UI08"].includes(scenario)) throw new Error(`unknown composition scenario: ${scenario}`);
      resources[scenario] = await runCompositionScenario(scenario);
      assertions.push(...resources[scenario].assertions);
      if (resources[scenario].violations.length) {
        for (const later of selected.slice(selected.indexOf(scenario) + 1)) assertions.push({ id: `${later}:stopped-after-unexpected-application-effect`, pass: null, disposition: "stopped-fail-closed" });
        break;
      }
    }
  } else if (mode === "smoke" || mode === "failure") {
    resources.smoke = await runScenario("smoke");
    const pass = resources.smoke.initial.identity.renders >= 2 && resources.smoke.rerendered.identity.renders > resources.smoke.initial.identity.renders;
    assertions.push({ id: "smoke-browser-document-script-react-result", pass, detail: pass ? "mount and rerender observed" : "React mount/rerender signal missing" });
    if (mode === "failure") assertions.push({ id: "deliberate-failure-sentinel", pass: false, detail: "intentional false assertion validates nonzero failure propagation" });
  } else {
    for (const scenario of (scenarios.length ? scenarios : ["auth", "bottom-nav", "task-monitor", "automation-page", "automation-event", "app-routes"])) {
      if (scenario === "proxy-health") {
        resources[scenario] = await runProxyHealthScenario();
        assertions.push(...resources[scenario].assertions);
        continue;
      }
      resources[scenario] = await runScenario(scenario);
      const run = resources[scenario];
      assertions.push({ id: `${scenario}:strictmode-replay`, pass: run.initial.counters.identity.effectSetup >= 2 && run.initial.counters.identity.effectCleanup >= 1, observed: run.initial.counters.identity });
      assertions.push({ id: `${scenario}:stable-provider-reference`, pass: run.rerendered.identity.sameReference, observed: run.rerendered.identity });
      assertions.push({ id: `${scenario}:no-owned-resources-after-unmount`, pass: run.unmounted.active.storage.length === 0 && run.unmounted.active.runtime.length === 0 && Object.values(run.unmounted.active.timers).every(count => count === 0), observed: run.unmounted.active });
      assertions.push({ id: `${scenario}:no-duplicate-cleanup`, pass: run.unmounted.counters.storage.duplicateCleanup === 0 && run.unmounted.counters.runtime.duplicateCleanup === 0, observed: { storage: run.unmounted.counters.storage.duplicateCleanup, runtime: run.unmounted.counters.runtime.duplicateCleanup } });
      assertions.push({ id: `${scenario}:removed-listeners-ignore-post-unmount-events`, pass: run.postUnmountDeliveries.storage === 0 && run.postUnmountDeliveries.runtime === 0, observed: run.postUnmountDeliveries });
      const expectedInitial = {
        auth: { storage: 2, runtime: 1, timers: { "5000": 1 } },
        "bottom-nav": { storage: 1, runtime: 0, timers: {} },
        "task-monitor": { storage: 0, runtime: 0, timers: { "2000": 1 } },
        "automation-page": { storage: 1, runtime: 0, timers: { "300": 1 } },
        "automation-event": { storage: 1, runtime: 0, timers: { "300": 0 } },
        "app-routes": { storage: 2, runtime: 1, timers: { "5000": 1, "15000": 1 } },
        "app-routes-health": { storage: 2, runtime: 1, timers: { "5000": 1, "15000": 1 } },
      }[scenario];
      if (expectedInitial) {
        const observedInitial = { storage: run.initial.active.storage.length, runtime: run.initial.active.runtime.length, timers: run.initial.active.timers };
        assertions.push({ id: `${scenario}:expected-active-resources-after-settle`, pass: observedInitial.storage === expectedInitial.storage && observedInitial.runtime === expectedInitial.runtime && JSON.stringify(observedInitial.timers) === JSON.stringify(expectedInitial.timers), observed: observedInitial, expected: expectedInitial });
      }
      const expectedAfterEvent = {
        auth: { storage: 1, runtime: 1, timers: { "5000": 0 } },
        "app-routes": { storage: 2, runtime: 1, timers: { "5000": 1, "15000": 1 } },
        "app-routes-health": { storage: 2, runtime: 1, timers: { "5000": 1, "15000": 1 } },
      }[scenario];
      if (expectedAfterEvent) {
        const observedAfterEvent = { storage: run.afterEvent.active.storage.length, runtime: run.afterEvent.active.runtime.length, timers: run.afterEvent.active.timers };
        assertions.push({ id: `${scenario}:dependency-transition-resource-counts`, pass: observedAfterEvent.storage === expectedAfterEvent.storage && observedAfterEvent.runtime === expectedAfterEvent.runtime && JSON.stringify(observedAfterEvent.timers) === JSON.stringify(expectedAfterEvent.timers), observed: observedAfterEvent, expected: expectedAfterEvent });
      }
      if (scenario === "auth" || scenario === "app-routes" || scenario === "app-routes-health") {
        assertions.push({ id: `${scenario}:synthetic-storage-event-handled`, pass: run.event.storage?.delivered === 2 && run.event.storage?.autoLoginCallsDelta === 1, observed: run.event.storage });
        assertions.push({ id: `${scenario}:synthetic-runtime-transition`, pass: run.event.delivered === 1 && run.event.observable === "authenticated", observed: run.event });
      }
      if (scenario === "app-routes" || scenario === "app-routes-health") assertions.push({ id: `${scenario}:active-proxy-dependency-starts-navigation-poll`, pass: run.event.dependency?.delivered === 2 && run.event.dependency?.activeNavigationPolls === 1, observed: run.event.dependency });
      if (scenario === "app-routes-health") {
        assertions.push({ id: "U09-initial-v2-read-and-authenticated-navigation-mount", pass: run.event.initialV2ReadMounted === true, observed: run.event.initialV2ReadMounted });
        assertions.push({ id: "U09-authenticated-gate-hides-restart", pass: run.event.authGateBefore === 0, observed: run.event.authGateBefore });
        assertions.push({ id: "U09-legacy-error-and-matched-proxy-show-restart", pass: run.event.restartWithLegacyErrorAndProxyMatch === 1, observed: run.event.restartWithLegacyErrorAndProxyMatch });
        assertions.push({ id: "U09-v2-unknown-does-not-change-legacy-restart", pass: run.event.restartWithV2Unknown === 1, observed: run.event.restartWithV2Unknown });
        assertions.push({ id: "U09-stale-legacy-hides-restart-even-with-v2-unknown", pass: run.event.restartWithLegacyStaleAndV2Unknown === 0, observed: run.event.restartWithLegacyStaleAndV2Unknown });
        assertions.push({ id: "U09-stale-legacy-hides-restart-even-with-v2-positive", pass: run.event.restartWithLegacyStaleAndV2Positive === 0, observed: run.event.restartWithLegacyStaleAndV2Positive });
        assertions.push({ id: "U09-legacy-error-with-proxy-mismatch-hides-restart", pass: run.event.restartWithProxyMismatch === 0, observed: run.event.restartWithProxyMismatch });
        assertions.push({ id: "U09-real-proxy-health-mounted-by-navigation", pass: run.event.healthStorage?.componentMounted === true && run.event.healthStorage.delivered > 0, observed: run.event.healthStorage });
        assertions.push({ id: "U09-no-proxy-mutation-or-restart-click", pass: run.event.proxyMutationCount === 0, observed: run.event.proxyMutationCount });
      }
      if (scenario === "bottom-nav") assertions.push({ id: "bottom-nav:synthetic-storage-change-visible", pass: run.event.delivered === 1 && run.event.observable === 1, observed: run.event });
      if (scenario === "automation-page") assertions.push({ id: "automation-page:pending-300ms-timeout-cleaned", pass: (run.unmounted.active.timers["300"] ?? 0) === 0, observed: { added: run.unmounted.counters.timers.added["300"], removed: run.unmounted.counters.timers.removed["300"], active: run.unmounted.active.timers["300"] ?? 0 } });
      if (scenario === "automation-event") assertions.push({ id: "automation-event:synthetic-settings-visible-transition", pass: run.event.delivered === 1 && run.event.observable.controlTitleCountBefore === 0 && run.event.observable.controlTitleCountAfter === 1, observed: run.event });
    }
  }
  stage = "complete";
  const failedAssertions = assertions.filter(assertion => assertion.pass === false);
  const notRunAssertions = assertions.filter(assertion => assertion.pass === null);
  envelope = publish(failedAssertions.length ? "fail" : notRunAssertions.length ? "partial" : "pass", assertions, resources);
  if (diagnostics.pageErrors.length || diagnostics.consoleErrors.length) {
    envelope.status = "fail";
    envelope.diagnostics.sanitizedError = "browser page/console errors observed";
  }
  if (diagnostics.blockedRequestAttempts.length || diagnostics.failedRequests.length) {
    envelope.status = "fail";
    envelope.diagnostics.sanitizedError = "unexpected page request was blocked or failed; URLs are intentionally omitted";
  }
} catch (error) {
  failure = error;
  let fatalCause = null;
  let cleanupFailure = null;
  if (mode === "composition" && page) {
    try {
      const cleanup = await page.evaluate(() => {
        const h = window.__runtimeHarness;
        const composition = h?.composition;
        composition?.beginCleanup();
        h?.unmount?.();
        h?.restoreTimers?.();
        return { fatalCause: composition?.fatalCause ?? null, cleanupFailures: composition?.cleanupFailures ?? [] };
      });
      fatalCause = cleanup.fatalCause;
      if (cleanup.cleanupFailures.length) cleanupFailure = "controller recorded cleanup rejection";
    } catch {
      cleanupFailure = "composition cleanup could not be confirmed";
    }
  }
  if (fatalCause) diagnostics.sanitizedError = `fatal controller cause ${fatalCause.kind}/${fatalCause.effect}`;
  if (cleanupFailure) diagnostics.cleanupFailure = cleanupFailure;
  envelope = publish("fail", fatalCause ? [{ id: "composition-fatal-latch", pass: false, observed: fatalCause }, ...(cleanupFailure ? [{ id: "composition-cleanup", pass: false, observed: cleanupFailure }] : [])] : [], {}, String(error).slice(0, 700));
} finally {
  if (context) {
    try {
      if (mode === "composition") {
        diagnostics.browserContextClosed = await closeBounded(() => context.close());
        if (!diagnostics.browserContextClosed) diagnostics.cleanupFailure = "browser context close exceeded the 1000 ms cleanup bound";
      } else { await context.close(); diagnostics.browserContextClosed = true; }
    }
    catch (error) { diagnostics.sanitizedError = `browser context close failed: ${String(error).slice(0, 300)}`; }
  }
  if (browser) {
    try {
      if (mode === "composition") {
        diagnostics.browserClosed = await closeBounded(() => browser.close());
        if (!diagnostics.browserClosed) diagnostics.cleanupFailure = "browser close exceeded the 1000 ms cleanup bound";
      } else { await browser.close(); diagnostics.browserClosed = true; }
    }
    catch (error) { diagnostics.sanitizedError = `browser close failed: ${String(error).slice(0, 300)}`; }
  }
  process.stderr.write = originalStderrWrite;
}

if (!envelope) envelope = publish("fail", [], {}, "result envelope was not produced");
envelope.diagnostics = { ...diagnostics, sanitizedError: envelope.diagnostics?.sanitizedError ?? diagnostics.sanitizedError ?? null };
envelope.diagnostics.processExitCode = failure || envelope.status === "fail" ? 1 : 0;
const serialized = JSON.stringify(envelope);
if (outputPath) {
  await writeFile(path.resolve(outputPath), `${serialized}\n`, { mode: 0o600 });
  const resourceSummary = Object.fromEntries(Object.entries(envelope.resources ?? {}).map(([name, item]) => [name, {
    initialActive: item.initial?.active ?? null,
    afterEventActive: item.afterEvent?.active ?? null,
    unmountedActive: item.unmounted?.active ?? null,
    strictMode: item.initial?.counters?.identity ?? null,
    subscriptions: item.unmounted?.counters ? {
      storage: { added: item.unmounted.counters.storage.added, removed: item.unmounted.counters.storage.removed, delivered: item.unmounted.counters.storage.delivered },
      runtime: { added: item.unmounted.counters.runtime.added, removed: item.unmounted.counters.runtime.removed, delivered: item.unmounted.counters.runtime.delivered },
      timers: { added: item.unmounted.counters.timers.added, removed: item.unmounted.counters.timers.removed },
    } : null,
    event: item.event ?? null,
  }]));
  process.stdout.write(`${JSON.stringify({ schemaVersion: envelope.schemaVersion, runId: envelope.runId, stage: envelope.stage, status: envelope.status, assertions: envelope.assertions, resources: resourceSummary, diagnostics: envelope.diagnostics })}\n`);
} else {
  process.stdout.write(`${serialized}\n`);
}
if (failure || envelope.status !== "pass") process.exitCode = 1;
