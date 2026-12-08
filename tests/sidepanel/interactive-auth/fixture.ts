import type { SidepanelBrowserDependencies } from "../../../entrypoints/sidepanel/infrastructure/browser-initialization";
import type { CookieSetDetails, RuntimeMessage, RuntimeMessageListener, StorageChangeListener, StorageGetKeys } from "../../../entrypoints/sidepanel/types/BrowserPorts";
import type { GuardController } from "./guard";

type RecordValue = Record<string, unknown>;
const USER = Object.freeze({ id: "ats2-fixture-user", username: "ats2-fixture-user", name: "ATS2 Synthetic User", apikey: "ATS2-NOT-A-REAL-KEY", tenants: Object.freeze([]), extension_session: Object.freeze({}) });
const PREF = "hydra:ui-preferences";
const UI_READS = new Set([PREF, "fbLoginModeSelected", "selectedPersonaId", "selectedPersona", "selectedPlatform", "login:login-success-redirect", "rememberedCredentials"]);
const UI_REMOVALS = new Set(["fbLoginModeSelected", "selectedPersonaId", "selectedPersona"]);
const DURABLE_READS = new Set(["user", "isApikeySession", "activeProxy", "extensionProxy", "personaProxy", "fbLoginMode"]);
const EXTENSION_READS = new Set(["proxyHealth", "proxyHealthV2", "lastUnsavedProfileCase"]);
const LANGUAGE_ONLY = '{"language":"en"}';
const FULL_PREFERENCES = '{"density":"comfortable","reducedMotion":false,"theme":"light","language":"en"}';

const valueShape = (value: unknown): string => value === null ? "null" : Array.isArray(value) ? `array:${value.length}` : typeof value === "object" ? `object:${Object.keys(value as object).sort().join(",")}` : typeof value;
const exactObject = (value: unknown, expected: string[]): value is RecordValue => {
  try {
    if (value === null || typeof value !== "object" || Array.isArray(value)) return false;
    const prototype = Object.getPrototypeOf(value);
    if (prototype !== Object.prototype) return false;
    const keys = Reflect.ownKeys(value);
    if (keys.some(key => typeof key !== "string") || keys.length !== expected.length) return false;
    const actual = (keys as string[]).sort();
    const wanted = [...expected].sort();
    if (!actual.every((key, index) => key === wanted[index])) return false;
    const descriptors = Object.getOwnPropertyDescriptors(value);
    return actual.every(key => !!descriptors[key] && descriptors[key].enumerable && "value" in descriptors[key]);
  } catch {
    return false;
  }
};

export type Fixture = {
  dependencies: SidepanelBrowserDependencies;
  dispose: () => void;
  snapshot: () => RecordValue;
};

export function createFixture(controller: GuardController): Fixture {
  const ui = new Map<string, string>();
  const durable = new Map<string, unknown>();
  const extension = new Map<string, unknown>([["proxyHealth", null], ["proxyHealthV2", null], ["lastUnsavedProfileCase", null]]);
  const counters = new Map<string, number>();
  const activeSubscriptions = new Map<() => void, Function>();
  let disposed = false;
  let authStage = 0;
  let restoredAuthAccepted = false;
  let loggedOut = false;

  const count = (key: string, maximum: number): number => {
    controller.assertOpen(key);
    const ordinal = (counters.get(key) ?? 0) + 1;
    if (ordinal > maximum) controller.fail("operation-budget", key);
    counters.set(key, ordinal);
    return ordinal;
  };
  const record = (actor: string, operation: string, key: string, value?: unknown, trigger = "source-derived") => {
    controller.assertOpen(`${operation}.${key}`);
    controller.ledger.push({ actor, operation, key, trigger, ordinal: count(`${actor}:${operation}:${key}`, Number.MAX_SAFE_INTEGER),
      valueShape: value === undefined ? "none" : valueShape(value), disposition: "admitted" });
  };
  const appKey = (key: string) => key.startsWith("local:") ? key.slice(6) : key;
  const preferenceString = (value: string) => value === LANGUAGE_ONLY || value === FULL_PREFERENCES;
  const subscribe = (kind: "runtime-message" | "extension-storage", listener: Function) => {
    controller.assertOpen(`${kind}.subscribe`);
    controller.noteListenerAdd(kind);
    let active = true;
    const unsubscribe = () => {
      if (!active) return;
      active = false;
      activeSubscriptions.delete(unsubscribe);
      controller.noteListenerRemove(kind);
    };
    activeSubscriptions.set(unsubscribe, listener);
    return unsubscribe;
  };

  if (controller.scenario !== "M01") {
    durable.set("user", USER);
    durable.set("isApikeySession", false);
    durable.set("activeProxy", {});
    record("fixture-controller", "seed", "user", USER, "restored-session scenario entry");
    record("fixture-controller", "seed", "isApikeySession", false, "restored-session scenario entry");
    record("fixture-controller", "seed", "activeProxy", {}, "restored-session scenario entry");
  }

  controller.fixture = {
    getDirectStorage(key) {
      controller.assertOpen(`document-storage.read.${key}`);
      if (key !== PREF) controller.fail("ui-storage-policy", `direct-read.${key}`);
      return ui.get(key) ?? null;
    },
    setDirectStorage(key, value) {
      controller.noteStorage("direct-i18n-inferred", "write", key, value);
      if (key !== PREF || !preferenceString(value)) controller.fail("ui-storage-policy", `direct-write.${key}`);
      ui.set(key, value);
    },
  };

  const localStorageService = {
    getItem(key: string) {
      controller.assertOpen(`ui-storage.read.${key}`);
      if (!UI_READS.has(key)) controller.fail("ui-storage-policy", `service-read.${key}`);
      record("application-service", "read", key, undefined, "LocalUiStoragePort.getItem");
      return ui.get(key) ?? null;
    },
    setItem(key: string, value: string) {
      controller.noteStorage("localStorageService", "write", key, value);
      if (key !== PREF || !preferenceString(value)) controller.fail("ui-storage-policy", "service-write.<redacted>");
      record("application-service", "write", key, value, "SettingsPage preference effect");
      ui.set(key, value);
    },
    removeItem(key: string) {
      if (controller.scenario !== "M04" || !UI_REMOVALS.has(key)) controller.fail("ui-storage-policy", `service-remove.${key}`);
      controller.noteStorage("localStorageService", "remove", key);
      record("application-service", "remove", key, undefined, "AuthContext.resetSignedOutUi");
      ui.delete(key);
    },
    clear() { controller.fail("ui-storage-policy", "service-clear"); },
    getBoolean(key: string, fallback = false) { const value = this.getItem(key); return value === null ? fallback : value === "1" || value === "true"; },
    setBoolean(key: string, value: boolean) { this.setItem(key, value ? "1" : "0"); },
    getJson<T>(key: string, fallback?: T): T | null { const value = this.getItem(key); if (value === null) return fallback ?? null; try { return JSON.parse(value) as T; } catch { return fallback ?? null; } },
    setJson(key: string, value: unknown) { this.setItem(key, JSON.stringify(value)); },
  };

  const appStorage = {
    async getItem<T = unknown>(key: string): Promise<T | null> {
      const normalized = appKey(key);
      if (!DURABLE_READS.has(normalized)) controller.fail("app-storage-policy", `read.${normalized}`);
      record("application", "durable-read", normalized, undefined, "AppStoragePort.getItem");
      return (durable.get(normalized) as T | undefined) ?? null;
    },
    async setItem<T = unknown>(key: string, value: T) {
      const normalized = appKey(key);
      if (normalized !== "activeProxy" || !exactObject(value, [])) controller.fail("app-storage-policy", `write.${normalized}`);
      count("app-write.activeProxy", 1);
      record("application", "durable-write", normalized, value, "ProxyApplicationService.persistActiveProxy");
      durable.set(normalized, value);
    },
    async removeItem(key: string) { controller.fail("app-storage-policy", `remove.${appKey(key)}`); },
  };

  const runtime = {
    getExtensionId: () => controller.extensionId,
    getVersion: (fallback = "0.0.0") => fallback,
    subscribe(listener: RuntimeMessageListener) {
      return subscribe("runtime-message", listener);
    },
    async sendMessage<T = any>(message: RuntimeMessage): Promise<T> {
      controller.assertOpen("runtime.sendMessage");
      if (!exactObject(message, ["type"]) && !exactObject(message, ["type", "inputs"])) {
        controller.fail("request-contract", "message-envelope");
      }
      const typeValue = (message as RecordValue).type;
      if (typeof typeValue !== "string") controller.fail("request-contract", "message-type");
      const type = typeValue;
      const expectedEnvelope = type === "PERSONA_GET_STATE" ? ["type"] : ["type", "inputs"];
      if (!exactObject(message, expectedEnvelope)) controller.fail("request-contract", "message-envelope");
      const inputs = (message as RecordValue).inputs;
      let response: unknown;
      let commit: () => void = () => undefined;
      if (type === "AUTH_AUTO_LOGIN") {
        if (!exactObject(inputs, ["extensionId"]) || inputs.extensionId !== controller.extensionId) controller.fail("request-contract", "AUTH_AUTO_LOGIN");
        const nextAutoLogin = controller.anonymousRequests + 1;
        if (nextAutoLogin > 36) controller.fail("poll-budget", "AUTH_AUTO_LOGIN");
        const restored = controller.scenario !== "M01" && !loggedOut;
        if (restored) {
          count("AUTH_AUTO_LOGIN:restored", 1);
          response = { success: true, data: { status: "restored", user: USER, isApikeySession: false } };
          commit = () => { controller.anonymousRequests = nextAutoLogin; restoredAuthAccepted = true; };
        } else {
          if (controller.scenario !== "M01" && !loggedOut) controller.fail("request-order", "anonymous-before-logout");
          response = { success: true, data: { status: "anonymous" } };
          commit = () => { controller.anonymousRequests = nextAutoLogin; };
        }
      } else if (type === "PERSONA_GET_STATE") {
        if (controller.scenario === "M01" || !restoredAuthAccepted || authStage !== 0) controller.fail("request-order", "PERSONA_GET_STATE");
        count(type, 1);
        response = { success: false, error: "ATS fixture: persona state unavailable", code: "ATS_FIXTURE_PERSONA_UNSEEDED" };
        commit = () => { authStage = 1; };
      } else if (type === "SET_PROXY") {
        if (!restoredAuthAccepted || authStage !== 1 || !exactObject(inputs, ["extension_proxy"]) || !exactObject(inputs.extension_proxy, [])) controller.fail("request-contract", type);
        count(type, 1);
        response = { success: true, initialized: false, updated: false, timestamp: "2030-01-01T00:00:00.000Z" };
        commit = () => { authStage = 2; };
      } else if (type === "INITIALIZE_AFTER_LOGIN") {
        if (!restoredAuthAccepted || authStage !== 2 || !exactObject(inputs, ["extension_session"]) || !exactObject(inputs.extension_session, [])) controller.fail("request-contract", type);
        count(type, 1);
        response = { success: true };
        commit = () => { authStage = 3; };
      } else if (type === "AUTH_LOGOUT") {
        if (controller.scenario !== "M04" || !restoredAuthAccepted || authStage !== 3 || controller.logoutCount !== 0 || !exactObject(inputs, ["extensionId"]) || inputs.extensionId !== controller.extensionId) controller.fail("logout-contract", type);
        count(type, 1);
        response = { success: true, data: { cleared: true, snapshotPreserved: false, signoutConfirmed: true } };
        commit = () => {
          controller.logoutCount += 1; loggedOut = true;
          record("fake-background", "durable-remove", "user", undefined, "AUTH_LOGOUT response");
          record("fake-background", "durable-remove", "isApikeySession", undefined, "AUTH_LOGOUT response");
          record("fake-background", "durable-remove", "activeProxy", undefined, "AUTH_LOGOUT response");
          durable.delete("user"); durable.delete("isApikeySession"); durable.delete("activeProxy");
        };
      } else {
        controller.fail("unknown-runtime-command", typeof type === "string" ? type : "missing-type");
      }

      controller.beginRequest(type);
      try {
        if (disposed || controller.closed) controller.fail("request-closed", type);
        commit();
      } catch (error) {
        return await Promise.reject(error).finally(() => controller.settleRequest(type, "rejected"));
      }
      return await Promise.resolve(response as T).finally(() => controller.settleRequest(type, "resolved"));
    },
    sendMessageWithCallback<T = any>(message: RuntimeMessage, callback: (response: T) => void): void {
      controller.callbacksScheduled += 1;
      void this.sendMessage(message).then(response => {
        if (disposed || controller.closed) { controller.callbacksSuppressed += 1; return; }
        controller.callbacksDelivered += 1;
        callback(response as T);
      }, () => { controller.callbacksSuppressed += 1; }).catch(() => undefined);
    },
  };

  const extensionStorage = {
    async get<T extends Record<string, any> = Record<string, any>>(keys?: StorageGetKeys): Promise<T> {
      controller.assertOpen("extension-storage.read");
      const requested = typeof keys === "string" ? [keys] : Array.isArray(keys) ? keys : Object.keys(keys ?? {});
      const output: RecordValue = {};
      for (const key of requested) {
        if (!EXTENSION_READS.has(key)) controller.fail("extension-storage-policy", `read.${key}`);
        const max = key === "proxyHealth" || key === "proxyHealthV2" ? (controller.scenario === "M01" ? 2 : controller.scenario === "M02" ? 3 : 4) : 2;
        count(`extension-read:${key}`, max);
        if (key === "proxyHealth" || key === "proxyHealthV2") controller.healthReads += 1;
        output[key] = extension.get(key) ?? null;
      }
      record("application", "extension-read", requested.join(","), undefined, "AppRoutes initial read");
      return output as T;
    },
    async getValue<T = unknown>(key: string, fallback?: T): Promise<T | undefined> { const values = await this.get<RecordValue>([key]); return (values[key] as T | undefined) ?? fallback; },
    async set(_items: Record<string, any>) { controller.fail("extension-storage-policy", "write"); },
    async setValue<T = unknown>(key: string, _value: T) { controller.fail("extension-storage-policy", `write.${key}`); },
    async remove(key: string | string[]) { controller.fail("extension-storage-policy", `remove.${String(key)}`); },
    async clear() { controller.fail("extension-storage-policy", "clear"); },
    subscribe(listener: StorageChangeListener) {
      return subscribe("extension-storage", listener);
    },
    subscribeKey<T = unknown>(key: string, listener: (newValue: T | undefined, oldValue: T | undefined) => void) {
      if (key !== "proxyHealth" && key !== "proxyHealthV2") controller.fail("extension-storage-policy", `subscribe.${key}`);
      return this.subscribe(listener);
    },
  };

  const browserTabs = {
    async getActiveTab() { count("tabs.getActiveTab", 2); record("application", "browser-tab-read", "active-tab", null); return null; },
    async getTab(_tabId: number) { controller.fail("browser-effect", "tabs.getTab"); },
    async createTab(_url: string, _active?: boolean) { controller.fail("browser-effect", "tabs.createTab"); },
  };
  const browserCookies = {
    async getAllByDomain(_domain: string) { controller.fail("browser-effect", "cookies.getAllByDomain"); },
    async set(_details: CookieSetDetails) { controller.fail("browser-effect", "cookies.set"); },
    async remove(_url: string, _name: string) { controller.fail("browser-effect", "cookies.remove"); },
  };
  const browserProxy = { async getCurrent() { controller.fail("browser-effect", "proxy.getCurrent"); }, async clear() { controller.fail("browser-effect", "proxy.clear"); } };

  const dependencies: SidepanelBrowserDependencies = { extensionStorage, appStorage, localStorageService, extensionRuntime: runtime, browserTabs, browserCookies, browserProxy };
  return {
    dependencies,
    dispose() {
      if (disposed) return;
      disposed = true;
      const pendingAtDispose = controller.activeRequests;
      let removed = 0;
      let failed = false;
      for (const unsubscribe of [...activeSubscriptions.keys()]) {
        try { unsubscribe(); removed += 1; }
        catch { failed = true; }
      }
      controller.cleanupOutcomes.push({ phase: "fixture-subscriptions", outcome: !failed && activeSubscriptions.size === 0 ? "completed" : "failed" });
      controller.ledger.push({ actor: "fixture", operation: "cleanup", key: "port-subscriptions",
        ordinal: controller.listenerRemovals, valueShape: `removed:${removed};remaining:${activeSubscriptions.size}`, disposition: !failed && activeSubscriptions.size === 0 ? "completed" : "failed" });
      controller.ledger.push({ actor: "fixture", operation: "cleanup-observation", key: "runtime-transport",
        ordinal: controller.settledRequests, valueShape: `active-at-dispose:${pendingAtDispose}`, disposition: "observed" });
      ui.clear(); durable.clear(); extension.clear();
    },
    snapshot() { return { uiKeys: [...ui.keys()].sort(), appStorageKeys: [...durable.keys()].sort(), activePortSubscriptions: activeSubscriptions.size,
      preferenceAttempts: controller.preferenceAttempts, healthReads: controller.healthReads, autoLoginRequests: controller.anonymousRequests, logoutCount: controller.logoutCount }; },
  };
}
