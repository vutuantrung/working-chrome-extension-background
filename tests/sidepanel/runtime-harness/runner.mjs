import { build } from "esbuild";
import { chromium } from "playwright";
import { randomUUID } from "node:crypto";
import { writeFile } from "node:fs/promises";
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
const diagnostics = { pageErrors: [], consoleErrors: [], failedRequests: [], browserProcessLogs: [], runnerStderr: [], browserClosed: false };
const originalStderrWrite = process.stderr.write.bind(process.stderr);
process.stderr.write = ((chunk, ...args) => {
  const text = Buffer.isBuffer(chunk) ? chunk.toString("utf8") : String(chunk);
  diagnostics.runnerStderr.push(text.replace(/\/tmp\/playwright_chromiumdev_profile-[^\s]+/g, "[disposable-profile]").slice(0, 500));
  return originalStderrWrite(chunk, ...args);
});
let stage = "build";
let browser;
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

try {
  if (!(["smoke", "failure", "lifecycle"].includes(mode))) throw new Error(`unknown mode: ${mode}`);
  stage = "bundle";
  const built = await build({
    absWorkingDir: root,
    entryPoints: [path.join(here, "entry.tsx")],
    bundle: true,
    write: false,
    format: "esm",
    platform: "browser",
    target: "chrome120",
    loader: { ".css": "empty" },
    define: { "process.env.NODE_ENV": '"development"' },
    logLevel: "silent",
  });
  const bundle = built.outputFiles[0].text;

  stage = "browser-launch";
  browser = await chromium.launch({
    headless: true,
    executablePath: process.env.CHROME_BIN || "/usr/bin/google-chrome",
    args: ["--disable-background-networking", "--disable-sync", "--no-first-run", "--no-default-browser-check"],
    logger: {
      isEnabled(_name, severity) { return severity === "error" || severity === "warning"; },
      log(name, severity, message) {
        const safeMessage = String(message).replace(/\/tmp\/playwright_chromiumdev_profile-[^\s]+/g, "[disposable-profile]").slice(0, 400);
        diagnostics.browserProcessLogs.push(`${name}:${severity}:${safeMessage}`);
      },
    },
  });
  page = await browser.newPage();
  page.on("pageerror", error => diagnostics.pageErrors.push(String(error).slice(0, 500)));
  page.on("console", msg => { if (msg.type() === "error") diagnostics.consoleErrors.push(msg.text().slice(0, 500)); });
  page.on("requestfailed", request => diagnostics.failedRequests.push(`${request.url().slice(0, 180)}: ${request.failure()?.errorText ?? "failed"}`));
  await page.route("**/*", route => route.request().url().startsWith("about:") ? route.continue() : route.abort());

  const runScenario = async scenario => {
    stage = `${scenario}:document`;
    await page.setContent("<!doctype html><html><body><div id=\"root\"></div></body></html>", { waitUntil: "domcontentloaded" });
    await page.evaluate((scenarioName) => {
      window.__runtimeHarness = { scenario: scenarioName, ready: false, complete: false, serviceRefs: [], location: null, automationCommits: 0 };
    }, scenario);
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
    } else if (scenario === "auth" || scenario === "app-routes") {
      const callsBeforeStorage = (await page.evaluate(() => window.__runtimeHarness.snapshot())).counters.auth.autoLoginCalls;
      const storageDelivered = await page.evaluate(() => window.__runtimeHarness.emitStorage({ apikey: { oldValue: undefined, newValue: "synthetic-key" } }));
      await page.waitForFunction((before) => window.__runtimeHarness.snapshot().counters.auth.autoLoginCalls === before + 1, callsBeforeStorage, { timeout: 1500 });
      event.storage = { delivered: storageDelivered, autoLoginCallsDelta: (await page.evaluate(() => window.__runtimeHarness.snapshot())).counters.auth.autoLoginCalls - callsBeforeStorage };
      event.delivered = await page.evaluate(() => window.__runtimeHarness.emitRuntime({ type: "AUTH_STATE_CHANGED", reason: "recovery", success: true }));
      await page.waitForFunction(() => document.querySelector('[data-testid="auth-state"]')?.textContent === "authenticated", null, { timeout: 1500 });
      if (scenario === "app-routes") {
        await page.waitForFunction(() => window.__runtimeHarness.snapshot().active.storage.length === 2, null, { timeout: 1500 });
        const dependencyDelivered = await page.evaluate(() => window.__runtimeHarness.emitStorage({ activeProxy: { oldValue: undefined, newValue: { host: "synthetic.invalid", port: 8080 } } }));
        await page.waitForFunction(() => window.__runtimeHarness.snapshot().active.timers["5000"] === 1, null, { timeout: 1500 });
        event.dependency = { delivered: dependencyDelivered, activeNavigationPolls: (await page.evaluate(() => window.__runtimeHarness.snapshot())).active.timers["5000"] };
      }
      event.observable = await page.locator('[data-testid="auth-state"]').textContent();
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

  stage = "result-transport";
  const assertions = [];
  const resources = {};
  if (mode === "smoke" || mode === "failure") {
    resources.smoke = await runScenario("smoke");
    const pass = resources.smoke.initial.identity.renders >= 2 && resources.smoke.rerendered.identity.renders > resources.smoke.initial.identity.renders;
    assertions.push({ id: "smoke-browser-document-script-react-result", pass, detail: pass ? "mount and rerender observed" : "React mount/rerender signal missing" });
    if (mode === "failure") assertions.push({ id: "deliberate-failure-sentinel", pass: false, detail: "intentional false assertion validates nonzero failure propagation" });
  } else {
    for (const scenario of (scenarios.length ? scenarios : ["auth", "bottom-nav", "task-monitor", "automation-page", "automation-event", "app-routes"])) {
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
        "app-routes": { storage: 2, runtime: 1, timers: { "5000": 1 } },
      }[scenario];
      if (expectedInitial) {
        const observedInitial = { storage: run.initial.active.storage.length, runtime: run.initial.active.runtime.length, timers: run.initial.active.timers };
        assertions.push({ id: `${scenario}:expected-active-resources-after-settle`, pass: observedInitial.storage === expectedInitial.storage && observedInitial.runtime === expectedInitial.runtime && JSON.stringify(observedInitial.timers) === JSON.stringify(expectedInitial.timers), observed: observedInitial, expected: expectedInitial });
      }
      const expectedAfterEvent = {
        auth: { storage: 1, runtime: 1, timers: { "5000": 0 } },
        "app-routes": { storage: 2, runtime: 1, timers: { "5000": 1 } },
      }[scenario];
      if (expectedAfterEvent) {
        const observedAfterEvent = { storage: run.afterEvent.active.storage.length, runtime: run.afterEvent.active.runtime.length, timers: run.afterEvent.active.timers };
        assertions.push({ id: `${scenario}:dependency-transition-resource-counts`, pass: observedAfterEvent.storage === expectedAfterEvent.storage && observedAfterEvent.runtime === expectedAfterEvent.runtime && JSON.stringify(observedAfterEvent.timers) === JSON.stringify(expectedAfterEvent.timers), observed: observedAfterEvent, expected: expectedAfterEvent });
      }
      if (scenario === "auth" || scenario === "app-routes") {
        assertions.push({ id: `${scenario}:synthetic-storage-event-handled`, pass: run.event.storage?.delivered === 2 && run.event.storage?.autoLoginCallsDelta === 1, observed: run.event.storage });
        assertions.push({ id: `${scenario}:synthetic-runtime-transition`, pass: run.event.delivered === 1 && run.event.observable === "authenticated", observed: run.event });
      }
      if (scenario === "app-routes") assertions.push({ id: "app-routes:active-proxy-dependency-starts-navigation-poll", pass: run.event.dependency?.delivered === 2 && run.event.dependency?.activeNavigationPolls === 1, observed: run.event.dependency });
      if (scenario === "bottom-nav") assertions.push({ id: "bottom-nav:synthetic-storage-change-visible", pass: run.event.delivered === 1 && run.event.observable === 1, observed: run.event });
      if (scenario === "automation-page") assertions.push({ id: "automation-page:pending-300ms-timeout-cleaned", pass: (run.unmounted.active.timers["300"] ?? 0) === 0, observed: { added: run.unmounted.counters.timers.added["300"], removed: run.unmounted.counters.timers.removed["300"], active: run.unmounted.active.timers["300"] ?? 0 } });
      if (scenario === "automation-event") assertions.push({ id: "automation-event:synthetic-settings-visible-transition", pass: run.event.delivered === 1 && run.event.observable.controlTitleCountBefore === 0 && run.event.observable.controlTitleCountAfter === 1, observed: run.event });
    }
  }
  stage = "complete";
  const failedAssertions = assertions.filter(assertion => !assertion.pass);
  envelope = publish(failedAssertions.length ? "fail" : "pass", assertions, resources);
  if (diagnostics.pageErrors.length || diagnostics.consoleErrors.length) {
    envelope.status = "fail";
    envelope.diagnostics.sanitizedError = "browser page/console errors observed";
  }
} catch (error) {
  failure = error;
  envelope = publish("fail", [], {}, String(error).slice(0, 700));
} finally {
  if (browser) {
    try { await browser.close(); diagnostics.browserClosed = true; }
    catch (error) { diagnostics.sanitizedError = `browser close failed: ${String(error).slice(0, 300)}`; }
  }
  process.stderr.write = originalStderrWrite;
}

if (!envelope) envelope = publish("fail", [], {}, "result envelope was not produced");
envelope.diagnostics = { ...diagnostics, sanitizedError: envelope.diagnostics?.sanitizedError ?? diagnostics.sanitizedError ?? null };
envelope.diagnostics.processExitCode = failure || envelope.status !== "pass" ? 1 : 0;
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
