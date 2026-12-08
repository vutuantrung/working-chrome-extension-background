import React, { Profiler, StrictMode, useEffect, useState } from "react";
import { createRoot } from "react-dom/client";
import { flushSync } from "react-dom";
import { MemoryRouter, useLocation } from "react-router-dom";
import "../../../entrypoints/sidepanel/assets/css/main.css";

// Application modules are loaded only after the runner installs scenario-owned
// controls. This keeps route imports, i18n and document storage behind the
// same deny boundary as rendered effects.
let ApplicationServicesProvider: typeof import("../../../entrypoints/sidepanel/contexts/ApplicationServicesContext").ApplicationServicesProvider;
let useApplicationServices: typeof import("../../../entrypoints/sidepanel/contexts/ApplicationServicesContext").useApplicationServices;
let AuthProvider: typeof import("../../../entrypoints/sidepanel/contexts/AuthContext").AuthProvider;
let useAuth: typeof import("../../../entrypoints/sidepanel/contexts/AuthContext").useAuth;
let ProxyHealthStatus: typeof import("../../../entrypoints/sidepanel/components/ProxyHealthStatus").ProxyHealthStatus;
let AppRoutes: typeof import("../../../entrypoints/sidepanel/routes/AppRoutes").default;
let App: typeof import("../../../entrypoints/sidepanel/App").default;
let BottomNav: typeof import("../../../entrypoints/sidepanel/components/Nav/BottomNav").default;
let TaskMonitorTab: typeof import("../../../entrypoints/sidepanel/components/Automation/TaskMonitorTab").default;
let AutomationPage: typeof import("../../../entrypoints/sidepanel/pages/automation/AutomationPage").default;

declare global {
  interface Window {
    __runtimeHarness?: any;
    __runtimeHarnessControl?: any;
  }
}

const h = window.__runtimeHarness;
const registrations = { storage: new Map<number, any>(), runtime: new Map<number, any>() };
const storageValues = new Map<string, unknown>(Object.entries(h.initialStorage ?? {}));
const healthIntervalCallbacks = new Map<number, TimerHandler>();
const healthListeners = { window: new Map<any, number>(), document: new Map<any, number>() };
const counters = {
  storage: { added: 0, removed: 0, delivered: 0, duplicateCleanup: 0 },
  runtime: { added: 0, removed: 0, delivered: 0, duplicateCleanup: 0 },
  timers: { added: {} as Record<string, number>, removed: {} as Record<string, number>, active: {} as Record<string, number> },
  auth: { autoLoginCalls: 0, getStateCalls: 0 },
  services: { getSettingsCalls: 0, getUserInfoCalls: 0 },
  proxy: { settingsReads: 0, mutations: 0 },
  health: {
    intervalFired: 0, reevaluations: 0, windowFocusAdded: 0, windowFocusRemoved: 0, visibilityAdded: 0, visibilityRemoved: 0,
    listenerAdds: { window: [] as string[], document: [] as string[] },
    listenerRemoves: { window: [] as string[], document: [] as string[] },
  },
  identity: { effectSetup: 0, effectCleanup: 0, sameServiceReference: true, renderCount: 0 },
};
let nextRegistration = 0;
let nextHealthTimer = 100000;
let nextListenerIdentity = 0;
const listenerIdentities = new WeakMap<object, string>();
const listenerIdentity = (listener: EventListenerOrEventListenerObject) => {
  let identity = listenerIdentities.get(listener as object);
  if (!identity) {
    identity = `health-listener-${++nextListenerIdentity}`;
    listenerIdentities.set(listener as object, identity);
  }
  return identity;
};
const originalDateNow = Date.now;
if (h.scenario === "proxy-health") Date.now = () => h.clock.now;

const originalWindowAddEventListener = window.addEventListener.bind(window);
const originalWindowRemoveEventListener = window.removeEventListener.bind(window);
const originalDocumentAddEventListener = document.addEventListener.bind(document);
const originalDocumentRemoveEventListener = document.removeEventListener.bind(document);
if (h.scenario === "proxy-health") {
  window.addEventListener = ((type: string, listener: EventListenerOrEventListenerObject | null, options?: boolean | AddEventListenerOptions) => {
    if (listener === null) return;
    if (type === "focus" && listener) {
      healthListeners.window.set(listener, (healthListeners.window.get(listener) ?? 0) + 1);
      counters.health.windowFocusAdded++;
      counters.health.listenerAdds.window.push(listenerIdentity(listener));
    }
    return originalWindowAddEventListener(type, listener, options);
  }) as typeof window.addEventListener;
  window.removeEventListener = ((type: string, listener: EventListenerOrEventListenerObject | null, options?: boolean | EventListenerOptions) => {
    if (listener === null) return;
    if (type === "focus" && listener) {
      const count = healthListeners.window.get(listener) ?? 0;
      if (count <= 1) healthListeners.window.delete(listener);
      else healthListeners.window.set(listener, count - 1);
      counters.health.windowFocusRemoved++;
      counters.health.listenerRemoves.window.push(listenerIdentity(listener));
    }
    return originalWindowRemoveEventListener(type, listener, options);
  }) as typeof window.removeEventListener;
  document.addEventListener = ((type: string, listener: EventListenerOrEventListenerObject | null, options?: boolean | AddEventListenerOptions) => {
    if (listener === null) return;
    if (type === "visibilitychange" && listener) {
      healthListeners.document.set(listener, (healthListeners.document.get(listener) ?? 0) + 1);
      counters.health.visibilityAdded++;
      counters.health.listenerAdds.document.push(listenerIdentity(listener));
    }
    return originalDocumentAddEventListener(type, listener, options);
  }) as typeof document.addEventListener;
  document.removeEventListener = ((type: string, listener: EventListenerOrEventListenerObject | null, options?: boolean | EventListenerOptions) => {
    if (listener === null) return;
    if (type === "visibilitychange" && listener) {
      const count = healthListeners.document.get(listener) ?? 0;
      if (count <= 1) healthListeners.document.delete(listener);
      else healthListeners.document.set(listener, count - 1);
      counters.health.visibilityRemoved++;
      counters.health.listenerRemoves.document.push(listenerIdentity(listener));
    }
    return originalDocumentRemoveEventListener(type, listener, options);
  }) as typeof document.removeEventListener;
}

const subscribe = (kind: "storage" | "runtime", callback: Function, key?: string) => {
  const id = ++nextRegistration;
  registrations[kind].set(id, { registrationId: id, callback, key, ownerScenario: h.scenario });
  counters[kind].added++;
  let active = true;
  return () => {
    if (!active) {
      counters[kind].duplicateCleanup++;
      return;
    }
    active = false;
    registrations[kind].delete(id);
    counters[kind].removed++;
  };
};

const storage: any = {
  async get(keys: any) {
    if (typeof keys === "string") return { [keys]: storageValues.get(keys) };
    if (Array.isArray(keys)) return Object.fromEntries(keys.map((key: string) => [key, storageValues.get(key)]));
    if (keys && typeof keys === "object") return Object.fromEntries(Object.entries(keys).map(([key, fallback]) => [key, storageValues.get(key) ?? fallback]));
    return Object.fromEntries(storageValues.entries());
  },
  async getValue(key: string, fallback?: unknown) { return storageValues.get(key) ?? fallback; },
  async set(values: Record<string, unknown>) { Object.entries(values).forEach(([key, value]) => storageValues.set(key, value)); },
  async setValue(key: string, value: unknown) { storageValues.set(key, value); },
  async remove(key: string) { storageValues.delete(key); },
  async clear() { storageValues.clear(); },
  subscribe(callback: Function) { return subscribe("storage", callback); },
  subscribeKey(key: string, callback: Function) { return subscribe("storage", callback, key); },
};

const runtime: any = {
  async sendMessage(message: unknown) {
    if (h.mode === "composition" && h.composition?.sendMessage) return h.composition.sendMessage(message, h.composition.probeActive ? "probe" : "application");
    return {};
  },
  sendMessageWithCallback(_message: unknown, callback: Function) { callback({}); },
  subscribe(callback: Function) { return subscribe("runtime", callback); },
  getExtensionId() { return h.mode === "composition" ? h.composition?.extensionId ?? "ats2-fixture-extension" : "synthetic-extension"; },
  getVersion(fallback = "test") { return fallback; },
  async autoLogin() { counters.auth.autoLoginCalls++; return { status: "anonymous" }; },
  async getState() {
    counters.auth.getStateCalls++;
    return { user: { id: "synthetic-user", name: "Synthetic Harness User" }, isApikeySession: false };
  },
  async getSettings() { counters.services.getSettingsCalls++; return { activatingAutomation: false, scheduleStartTime: "", scheduleEndTime: "", proxy: "system" }; },
  async getUserInfo() { counters.services.getUserInfoCalls++; return { extension_session: { automation: false } }; },
  async getFacebookAccountCache() { return null; }, async cancelTask() {},
  async initializeAfterLogin() {}, async startPeriodicCheck() {}, async setProxy() { counters.proxy.mutations++; },
};

const localData = new Map<string, string>();
const localStorageService: any = {
  getItem(key: string) { return localData.get(key) ?? null; },
  setItem(key: string, value: string) { localData.set(key, value); },
  removeItem(key: string) { localData.delete(key); }, clear() { localData.clear(); },
  getBoolean(key: string, fallback = false) { return localData.has(key) ? localData.get(key) === "true" : fallback; },
  setBoolean(key: string, value: boolean) { localData.set(key, String(value)); },
  getJson(key: string, fallback?: unknown) { try { return JSON.parse(localData.get(key) ?? "null") ?? fallback ?? null; } catch { return fallback ?? null; } },
  setJson(key: string, value: unknown) { localData.set(key, JSON.stringify(value)); },
};

let services: any = {
  extensionStorage: storage,
  extensionCommands: runtime,
  authClient: runtime,
  appStorage: { async getItem() { return null; }, async setItem() {}, async removeItem() {} },
  localStorageService,
  browserTabs: { async getActiveTab() { return null; }, async getTab() { return null; }, async createTab() { return null; } },
  browserProxy: {
    async getCurrent() { counters.proxy.settingsReads++; return h.syntheticProxySettings ?? null; },
    async clear() { counters.proxy.mutations++; },
  },
  browserCookies: { async getAllByDomain() { return []; }, async set() {}, async remove() {} },
  browserRuntime: runtime,
  isChromeExtensionEnvironment: false,
};

const timerHandles = new Map<number, string>();
const realSetInterval = window.setInterval.bind(window);
const realClearInterval = window.clearInterval.bind(window);
const realSetTimeout = window.setTimeout.bind(window);
const realClearTimeout = window.clearTimeout.bind(window);
const trackedDelays = new Set(["5000", "2000", "300", "15000"]);
const addTimer = (handle: number, delay: number) => {
  const label = String(delay);
  if (!trackedDelays.has(label)) return;
  timerHandles.set(handle, label);
  counters.timers.added[label] = (counters.timers.added[label] ?? 0) + 1;
  counters.timers.active[label] = (counters.timers.active[label] ?? 0) + 1;
};
const removeTimer = (handle: number) => {
  const label = timerHandles.get(handle);
  if (!label) return;
  timerHandles.delete(handle);
  counters.timers.removed[label] = (counters.timers.removed[label] ?? 0) + 1;
  counters.timers.active[label] = Math.max(0, (counters.timers.active[label] ?? 0) - 1);
};
window.setInterval = ((handler: TimerHandler, timeout?: number, ...args: any[]) => {
  if (h.scenario === "proxy-health" && timeout === 15_000) {
    const handle = ++nextHealthTimer;
    healthIntervalCallbacks.set(handle, handler);
    addTimer(handle, timeout);
    return handle;
  }
  const handle = realSetInterval(handler, timeout, ...args) as unknown as number;
  addTimer(handle, timeout ?? 0);
  return handle;
}) as typeof window.setInterval;
window.clearInterval = ((handle?: number) => {
  if (handle !== undefined) removeTimer(handle);
  if (handle !== undefined) healthIntervalCallbacks.delete(handle);
  return realClearInterval(handle);
}) as typeof window.clearInterval;
window.setTimeout = ((handler: TimerHandler, timeout?: number, ...args: any[]) => {
  let handle: number;
  const callback: TimerHandler = typeof handler === "function"
    ? (...callbackArgs: any[]) => { removeTimer(handle); handler(...callbackArgs); }
    : handler;
  handle = realSetTimeout(callback, timeout, ...args) as unknown as number;
  addTimer(handle, timeout ?? 0);
  return handle;
}) as typeof window.setTimeout;
window.clearTimeout = ((handle?: number) => {
  if (handle !== undefined) removeTimer(handle);
  return realClearTimeout(handle);
}) as typeof window.clearTimeout;

function IdentityProbe() {
  const current = useApplicationServices();
  h.serviceRefs.push(current);
  counters.identity.renderCount++;
  useEffect(() => {
    counters.identity.effectSetup++;
    return () => { counters.identity.effectCleanup++; };
  }, []);
  return <span data-testid="identity-probe">services injected</span>;
}

function LocationProbe() {
  const location = useLocation();
  useEffect(() => { h.location = location.pathname; }, [location.pathname]);
  return null;
}

function AuthStatus() {
  const { isAuthenticated } = useAuth();
  return <output data-testid="auth-state">{isAuthenticated ? "authenticated" : "anonymous"}</output>;
}

function ProxyHealthScenario() {
  const [value, setValue] = useState<unknown>(h.initialProxyHealthV2 ?? null);
  h.setProxyHealthSnapshot = (next: unknown) => flushSync(() => setValue(next));
  h.healthRenderCount = (h.healthRenderCount ?? 0) + 1;
  return <ProxyHealthStatus value={value} />;
}

function RoutesScenario() {
  return <><AuthStatus /><AppRoutes /></>;
}

function MountedTree() {
  const [revision, setRevision] = useState(0);
  useEffect(() => { h.ready = true; }, []);
  const scenario = h.scenario;
  const serviceConsumer = scenario === "proxy-health"
    ? <ProxyHealthScenario />
    : scenario === "auth"
    ? <MemoryRouter initialEntries={["/login"]}><AuthProvider><IdentityProbe/><LocationProbe/><AuthStatus/></AuthProvider></MemoryRouter>
    : scenario === "app-routes" || scenario === "app-routes-health"
      ? <MemoryRouter initialEntries={["/login"]}><AuthProvider><IdentityProbe/><LocationProbe/><RoutesScenario/></AuthProvider></MemoryRouter>
    : scenario === "bottom-nav" ? <><IdentityProbe/><BottomNav activeTab="automation" onTabChange={() => {}} /></>
    : scenario === "task-monitor" ? <><IdentityProbe/><TaskMonitorTab /></>
    : scenario === "automation-page" ? <><IdentityProbe/><AutomationPage activeView="config" setActiveSubTab={() => {}} /></>
    : scenario === "automation-event" ? <><IdentityProbe/><Profiler id="AutomationPage" onRender={() => { h.automationCommits++; }}><AutomationPage activeView="config" setActiveSubTab={() => {}} /></Profiler></>
    : <><IdentityProbe/><output data-testid="smoke">mounted</output></>;
  return <ApplicationServicesProvider services={services}>
    <button id="rerender" onClick={() => setRevision((value) => value + 1)}>rerender {revision}</button>
    {serviceConsumer}
  </ApplicationServicesProvider>;
}

let root: ReturnType<typeof createRoot>;
const mount = (tree: React.ReactNode = <MountedTree />) => {
  root = createRoot(document.getElementById("root")!);
  root.render(<StrictMode>{tree}</StrictMode>);
};

function CompositionReady() {
  useEffect(() => { h.ready = true; }, []);
  return <App />;
}

async function startHarness() {
  if (h.mode === "composition") {
    const durable = new Map<string, unknown>(Object.entries(h.composition.initialDurable ?? {}));
    const localUi = window.localStorage;
    const allowedDurableReads = new Set(["lastUnsavedProfileCase", "proxyHealth", "proxyHealthV2", "user", "activeProxy", "extensionProxy", "personaProxy", "fbLoginMode", "rememberedCredentials"]);
    const normalizeKey = (key: string) => key.startsWith("local:") ? key.slice(6) : key;
    const expectedTrigger = (operation: string, key: string, actor: string) => {
      if (actor === "fake-background") return h.scenario === "UI03" ? "AUTH_LOGIN fixture response" : h.scenario === "UI05" ? "AUTH_LOGOUT fixture response" : "unknown/inferred controller callsite";
      if (key === "draftCredentials") return "LoginPage.persistRememberedCredentials (inferred by scenario/key)";
      if (key === "rememberedCredentials") return "LoginPage.persistRememberedCredentials (inferred by scenario/key)";
      if (key === "activeProxy") return "AuthContext.applyEffectiveProxy (inferred by scenario/key)";
      return "unknown/inferred; no source attribution proof";
    };
    const valueShape = (value: unknown) => value === undefined ? "none"
      : value === null ? "null"
      : Array.isArray(value) ? `array:${value.length}`
      : typeof value === "object" ? `object:${Object.keys(value as object).sort().join(",")}`
      : typeof value;
    const audit = (operation: string, key: string, actor = "application", value?: unknown) => {
      h.composition.assertOperational();
      const normalized = normalizeKey(key);
      const trigger = expectedTrigger(operation, normalized, actor);
      const ordinal = h.composition.operations.filter((item: any) => item.operation === operation && item.normalizedKey === normalized && item.actor === actor).length + 1;
      let allowed = operation === "read" ? allowedDurableReads.has(normalized) : false;
      if (actor === "fake-background" && operation === "background-write") allowed = h.scenario === "UI03" && ((normalized === "user" && !!value && typeof value === "object" && (value as any).username === "ats2-fixture-user" && (value as any).apikey === "ATS2-NOT-A-REAL-KEY") || (normalized === "isApikeySession" && value === false));
      if (actor === "fake-background" && operation === "background-remove") allowed = h.scenario === "UI05" && ["user", "isApikeySession"].includes(normalized);
      if (actor === "application" && operation === "write" && normalized === "draftCredentials") allowed = ["UI03", "UI04"].includes(h.scenario) && !!value && typeof value === "object" && Object.keys(value as object).sort().join(",") === "username" && typeof (value as any).username === "string";
      if (actor === "application" && operation === "remove" && normalized === "rememberedCredentials") allowed = ["UI03", "UI04"].includes(h.scenario);
      if (actor === "application" && operation === "write" && normalized === "activeProxy") allowed = ["UI02", "UI03"].includes(h.scenario) && !!value && typeof value === "object" && Object.keys(value as object).length === 0;
      const maxCount = normalized === "user" || normalized === "isApikeySession" ? 1
        : normalized === "activeProxy" || normalized === "draftCredentials" || normalized === "rememberedCredentials" && operation !== "read" ? 1
        : normalized === "rememberedCredentials" ? 2
        : normalized === "proxyHealth" || normalized === "proxyHealthV2" ? 2
        : normalized === "lastUnsavedProfileCase" ? 2
        : 8;
      if (ordinal > maxCount) allowed = false;
      const event = { scenario: h.scenario, operation, normalizedKey: normalized, actor, source: actor === "fake-background" ? "fake-background/controller" : "unknown/inferred", expectedTrigger: trigger, ordinal, valueShape: operation.includes("write") ? valueShape(value) : "not-recorded", disposition: allowed ? "allowed" : "denied", attributionBasis: actor === "fake-background" ? "owned runner response branch" : "scenario/key inference only; no call-stack proof" };
      h.composition.operations.push(event);
      if (!allowed) {
        h.composition.deny({ kind: "durable-policy", operation, normalizedKey: normalized, actor, ordinal, effect: `storage.${operation}.${normalized}` });
      }
      return normalized;
    };
    const denyCredentialPersistence = (value: unknown) => {
      if (JSON.stringify(value)?.includes("ATS2-NOT-A-CREDENTIAL")) {
        h.composition.deny({ kind: "credential-persistence", operation: "write" });
        throw new Error("ATS fixture denied credential persistence");
      }
    };
    const extensionStorage = {
      async get(keys?: any) {
        const selected = typeof keys === "string" ? [keys] : Array.isArray(keys) ? keys : keys && typeof keys === "object" ? Object.keys(keys) : [];
        const result: Record<string, unknown> = {};
        for (const key of selected) { const normalized = audit("read", key); result[key] = durable.get(normalized); }
        return result;
      },
      async getValue(key: string, fallback?: unknown) { const normalized = audit("read", key); return durable.get(normalized) ?? fallback; },
      async set(values: Record<string, unknown>) { for (const [key, value] of Object.entries(values)) { denyCredentialPersistence(value); const normalized = audit("write", key, "application", value); durable.set(normalized, value); } },
      async setValue(key: string, value: unknown) { denyCredentialPersistence(value); durable.set(audit("write", key, "application", value), value); },
      async remove(keys: string | string[]) { for (const key of Array.isArray(keys) ? keys : [keys]) durable.delete(audit("remove", key)); },
      async clear() { h.composition.deny({ kind: "durable-policy", operation: "clear" }); throw new Error("ATS fixture denied durable clear"); },
      subscribe: (callback: Function) => subscribe("storage", callback),
      subscribeKey: (key: string, callback: Function) => subscribe("storage", callback, key),
    };
    const appStorage = {
      async getItem(key: string) { return durable.get(audit("read", key)) ?? null; },
      async setItem(key: string, value: unknown) { denyCredentialPersistence(value); durable.set(audit("write", key, "application", value), value); },
      async removeItem(key: string) { durable.delete(audit("remove", key)); },
    };
    const deny = (effect: string): never => {
      h.composition.deny({ kind: "browser-policy", effect });
      throw new Error(`ATS fixture denied browser effect: ${effect}`);
    };
    h.composition.durableRead = (key: string) => durable.get(normalizeKey(key));
    h.composition.durableWrite = (key: string, value: unknown) => { denyCredentialPersistence(value); durable.set(audit("background-write", key, "fake-background", value), value); };
    h.composition.durableRemove = (key: string) => durable.delete(audit("background-remove", key, "fake-background"));
    h.composition.durableContainsCredentialSentinel = () => JSON.stringify([...durable.entries()]).includes("ATS2-NOT-A-CREDENTIAL");
    h.composition.durableFingerprint = () => JSON.stringify([...durable.entries()].map(([key, value]) => [key, typeof value, value && typeof value === "object" ? Object.keys(value as object).sort() : null]).sort((a, b) => a[0].localeCompare(b[0])));
    const dependencies = {
      extensionStorage,
      appStorage,
      localStorageService: {
        getItem: (key: string) => localUi.getItem(key),
        setItem: (key: string, value: string) => { if (key !== "hydra:ui-preferences" && !["fbLoginModeSelected", "selectedPersonaId", "selectedPersona", "selectedPlatform", "login:login-success-redirect"].includes(key)) deny("document storage key"); localUi.setItem(key, value); },
        removeItem: (key: string) => { if (!["fbLoginModeSelected", "selectedPersonaId", "selectedPersona"].includes(key)) deny("document storage removal"); localUi.removeItem(key); },
        clear: () => deny("document storage clear"),
        getBoolean: (key: string, fallback = false) => { const value = localUi.getItem(key); return value === null ? fallback : value === "true"; },
        setBoolean: (key: string, value: boolean) => { if (!["fbLoginModeSelected", "selectedPersonaId", "selectedPersona", "selectedPlatform", "login:login-success-redirect"].includes(key)) deny("document storage boolean key"); localUi.setItem(key, String(value)); },
        getJson: (key: string, fallback?: unknown) => { try { return JSON.parse(localUi.getItem(key) ?? "null") ?? fallback ?? null; } catch { return fallback ?? null; } },
        setJson: (key: string, value: unknown) => { if (key !== "hydra:ui-preferences" && !["fbLoginModeSelected", "selectedPersonaId", "selectedPersona", "selectedPlatform", "login:login-success-redirect"].includes(key)) deny("document storage JSON key"); localUi.setItem(key, JSON.stringify(value)); },
      },
      extensionRuntime: runtime,
      browserTabs: { async getActiveTab() { return null; }, async getTab() { return deny("tabs.getTab"); }, async createTab() { return deny("tabs.createTab"); } },
      browserCookies: { async getAllByDomain() { return deny("cookies.getAllByDomain"); }, async set() { return deny("cookies.set"); }, async remove() { return deny("cookies.remove"); } },
      browserProxy: { async getCurrent() { return null; }, async clear() { return deny("proxy.clear"); } },
    };
    h.composition.dependencies = dependencies;
    if (h.scenario === "UI02" || h.scenario === "UI05") {
      const user = { id: "ats2-fixture-user", username: "ats2-fixture-user", name: "ATS2 Synthetic User", apikey: "ATS2-NOT-A-REAL-KEY", tenants: [], extension_session: {} };
      h.composition.operations.push({ scenario: h.scenario, operation: "seed", normalizedKey: "user", actor: "fixture-controller", source: "controller", expectedTrigger: "restored-session fixture setup", ordinal: 1, valueShape: "user-shape-only", disposition: "allowed", attributionBasis: "owned initial fixture setup" });
      h.composition.operations.push({ scenario: h.scenario, operation: "seed", normalizedKey: "isApikeySession", actor: "fixture-controller", source: "controller", expectedTrigger: "restored-session fixture setup", ordinal: 1, valueShape: "boolean", disposition: "allowed", attributionBasis: "owned initial fixture setup" });
      h.composition.operations.push({ scenario: h.scenario, operation: "seed", normalizedKey: "activeProxy", actor: "fixture-controller", source: "controller", expectedTrigger: "restored-session fixture setup", ordinal: 1, valueShape: "object:empty", disposition: "allowed", attributionBasis: "owned initial fixture setup" });
      durable.set("user", user);
      durable.set("isApikeySession", false);
      durable.set("activeProxy", {});
    }
  }
  if (h.mode === "composition") {
    const { createApplicationServices } = await import("../../../entrypoints/sidepanel/bootstrap");
    const dependencies = h.composition.dependencies;
    services = createApplicationServices({
      target: "chrome",
      mode: "extension",
      chromeCapabilitiesAvailable: true,
      developmentBuild: true,
      previewRequested: false,
      browserFactories: { chrome: () => dependencies, web: () => dependencies },
    });
    const { initializeUiPreferences } = await import("../../../entrypoints/sidepanel/pages/settings/SettingsPage");
    initializeUiPreferences(services.localStorageService);
    const [contextModule, authModule, healthModule, routesModule, bottomNavModule, taskModule, automationModule, appModule] = await Promise.all([
      import("../../../entrypoints/sidepanel/contexts/ApplicationServicesContext"),
      import("../../../entrypoints/sidepanel/contexts/AuthContext"),
      import("../../../entrypoints/sidepanel/components/ProxyHealthStatus"),
      import("../../../entrypoints/sidepanel/routes/AppRoutes"),
      import("../../../entrypoints/sidepanel/components/Nav/BottomNav"),
      import("../../../entrypoints/sidepanel/components/Automation/TaskMonitorTab"),
      import("../../../entrypoints/sidepanel/pages/automation/AutomationPage"),
      import("../../../entrypoints/sidepanel/App"),
    ]);
    ApplicationServicesProvider = contextModule.ApplicationServicesProvider;
    useApplicationServices = contextModule.useApplicationServices;
    AuthProvider = authModule.AuthProvider;
    useAuth = authModule.useAuth;
    ProxyHealthStatus = healthModule.ProxyHealthStatus;
    AppRoutes = routesModule.default;
    BottomNav = bottomNavModule.default;
    TaskMonitorTab = taskModule.default;
    AutomationPage = automationModule.default;
    App = appModule.default;
    mount(<ApplicationServicesProvider services={services}><CompositionReady /></ApplicationServicesProvider>);
  } else {
    const [contextModule, authModule, healthModule, routesModule, bottomNavModule, taskModule, automationModule] = await Promise.all([
      import("../../../entrypoints/sidepanel/contexts/ApplicationServicesContext"),
      import("../../../entrypoints/sidepanel/contexts/AuthContext"),
      import("../../../entrypoints/sidepanel/components/ProxyHealthStatus"),
      import("../../../entrypoints/sidepanel/routes/AppRoutes"),
      import("../../../entrypoints/sidepanel/components/Nav/BottomNav"),
      import("../../../entrypoints/sidepanel/components/Automation/TaskMonitorTab"),
      import("../../../entrypoints/sidepanel/pages/automation/AutomationPage"),
    ]);
    ApplicationServicesProvider = contextModule.ApplicationServicesProvider;
    useApplicationServices = contextModule.useApplicationServices;
    AuthProvider = authModule.AuthProvider;
    useAuth = authModule.useAuth;
    ProxyHealthStatus = healthModule.ProxyHealthStatus;
    AppRoutes = routesModule.default;
    BottomNav = bottomNavModule.default;
    TaskMonitorTab = taskModule.default;
    AutomationPage = automationModule.default;
    mount();
  }
  h.complete = true;
}

void startHarness().catch((error) => {
  h.startupError = String(error).slice(0, 300);
  h.ready = true;
  h.complete = true;
});

const activeByKind = (kind: "storage" | "runtime") => [...registrations[kind].values()].map((item) => ({ registrationId: item.registrationId, key: item.key ?? null, ownerScenario: item.ownerScenario }));
h.snapshot = () => ({
  counters: structuredClone(counters),
  active: { storage: activeByKind("storage"), runtime: activeByKind("runtime"), timers: { ...counters.timers.active } },
  identity: { sameReference: h.serviceRefs.every((item: unknown) => item === h.serviceRefs[0]), renders: counters.identity.renderCount },
  location: h.location ?? null,
  health: {
    renderCount: h.healthRenderCount ?? 0,
    active15sIntervals: healthIntervalCallbacks.size,
    activeWindowFocusListeners: [...healthListeners.window.values()].reduce((sum, count) => sum + count, 0),
    activeVisibilityListeners: [...healthListeners.document.values()].reduce((sum, count) => sum + count, 0),
    activeWindowFocusListenerIdentities: [...healthListeners.window.keys()].map(listenerIdentity),
    activeVisibilityListenerIdentities: [...healthListeners.document.keys()].map(listenerIdentity),
    ...counters.health,
  },
});
h.emitStorage = (changes: any, area = "local") => {
  let delivered = 0;
  for (const [key, change] of Object.entries(changes) as [string, any][]) {
    if (change.newValue === undefined) storageValues.delete(key);
    else storageValues.set(key, change.newValue);
  }
  for (const item of [...registrations.storage.values()]) {
    if (item.key) {
      if (Object.prototype.hasOwnProperty.call(changes, item.key)) {
        item.callback(changes[item.key].newValue, changes[item.key].oldValue);
        delivered++;
      }
    } else { item.callback(changes, area); delivered++; }
  }
  counters.storage.delivered += delivered;
  return delivered;
};
h.emitRuntime = (message: any) => {
  let delivered = 0;
  for (const item of [...registrations.runtime.values()]) { item.callback(message, {}, () => {}); delivered++; }
  counters.runtime.delivered += delivered;
  return delivered;
};
h.unmount = () => {
  if (h.unmounted) return;
  h.unmounted = true;
  root.unmount();
};
h.remount = () => mount();
h.advanceHealthClock = (milliseconds: number) => { h.clock.now += milliseconds; };
h.fireHealthInterval = () => {
  let fired = 0;
  for (const callback of [...healthIntervalCallbacks.values()]) {
    if (typeof callback === "function") callback();
    fired++;
  }
  counters.health.intervalFired += fired;
  return fired;
};
h.dispatchHealthEvent = (type: "focus" | "visibilitychange") => {
  counters.health.reevaluations++;
  if (type === "focus") window.dispatchEvent(new Event("focus"));
  else document.dispatchEvent(new Event("visibilitychange"));
};
h.restoreTimers = () => {
  window.setInterval = realSetInterval;
  window.clearInterval = realClearInterval;
  window.setTimeout = realSetTimeout;
  window.clearTimeout = realClearTimeout;
  Date.now = originalDateNow;
  window.addEventListener = originalWindowAddEventListener;
  window.removeEventListener = originalWindowRemoveEventListener;
  document.addEventListener = originalDocumentAddEventListener;
  document.removeEventListener = originalDocumentRemoveEventListener;
};
