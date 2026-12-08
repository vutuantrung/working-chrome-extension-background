import type {
  AppStoragePort,
  BrowserCookiesPort,
  BrowserProxyPort,
  BrowserTabsPort,
  ExtensionRuntimePort,
  ExtensionStoragePort,
  LocalUiStoragePort,
  StorageChangeListener,
} from "../../entrypoints/sidepanel/types/BrowserPorts";
import type { SidepanelBrowserDependencies } from "../../entrypoints/sidepanel/infrastructure/browser-initialization";
import type { PersonaPreparation, PersonaState } from "../../entrypoints/shared/runtime-contracts";
import type { ProxyHealthSnapshotV1 } from "../../entrypoints/shared/proxy-health-contracts";
import type { GetProfileCasesResponse, ProfileCase, Task } from "../../entrypoints/sidepanel/types/types";

export type PreviewScenario = "login" | "settings" | "authenticated-shell";
export type PreviewDataset = "populated" | "empty";
export type PreviewProxyState = "unknown" | "system" | "healthy" | "degraded" | "mismatch" | "failed";

function denied(operation: string): never {
  throw new Error(`Synthetic preview denied ${operation}.`);
}

export function createSyntheticDependencies(
  scenario: PreviewScenario,
  dataset?: PreviewDataset,
  proxyState?: PreviewProxyState,
): SidepanelBrowserDependencies {
  const extensionValues = new Map<string, unknown>();
  const appValues = new Map<string, unknown>();
  const uiValues = new Map<string, string>();
  const listeners = new Set<StorageChangeListener>();
  const keyListeners = new Map<string, Set<(next: unknown, previous: unknown) => void>>();

  const previewPersonaId = "preview-persona";
  const previewSource = {
    userId: "preview-user",
    sessionId: "preview-session",
    type: "persona" as const,
    personaId: previewPersonaId,
  };
  const previewPersonaSummary = {
    id: previewPersonaId,
    first_name: "Preview",
    last_name: "Persona",
    nickname: "Synthetic preview persona",
    job: "",
    gender: "",
    country: "",
    status: "active",
  };
  const personaState: PersonaState = scenario === "authenticated-shell"
    ? {
      selectedPersonaId: previewPersonaId,
      selectedPersona: previewPersonaSummary,
      mode: "persona_bound",
      canSwitch: false,
      revision: 1,
      resourceSetupPending: false,
      status: "active",
    }
    : {
      selectedPersonaId: null,
      selectedPersona: null,
      mode: "persona_bound",
      canSwitch: false,
      revision: 0,
      resourceSetupPending: false,
      status: "unselected",
    };
  const personaPreparation: PersonaPreparation = {
    state: personaState,
    candidates: [previewPersonaSummary],
    recommendedPersonaId: null,
    status: "selection_required",
  };
  const previewPersona = {
    ...previewPersonaSummary,
    address: "",
    user_id: "preview-user",
    platforms: [],
    extra_meta: {},
    created_time: 0,
    updated_time: 0,
    date_of_birth: "",
    marital_status: "",
    total_accounts: 0,
    assigned_emails: 0,
    logged_accounts: [],
    place_of_origin: "",
    assigned_mobiles: 0,
    assigned_proxies: 0,
  };
  const socialAccountState = {
    source: previewSource,
    accounts: [],
    revision: 1,
    refreshedAt: 0,
    status: "cached" as const,
  };
  if (scenario === "authenticated-shell") {
    // These are memory-only AppRoutes mirrors for the preview shell, not real onboarding.
    uiValues.set("selectedPersonaId", previewPersonaId);
    uiValues.set("selectedPlatform", "facebook");
    uiValues.set("fbLoginModeSelected", "1");
    extensionValues.set("socialAccountCatalog", {
      source: previewSource,
      accounts: [],
      revision: socialAccountState.revision,
      refreshedAt: socialAccountState.refreshedAt,
    });
    const previewTasks: Task[] = [
      {
        taskId: "preview-task-pending",
        activityId: "preview-activity-pending",
        activityName: "Preview queued activity",
        platform: "facebook",
        priority: 0,
        state: "pending",
        tabId: 101,
        createdTime: 1767225580000,
      },
      {
        taskId: "preview-task-running",
        activityId: "preview-activity-running",
        activityName: "Preview active activity",
        platform: "facebook",
        priority: 1,
        state: "running",
        tabId: 102,
        createdTime: 1767225690000,
        startTime: 1767225600000,
      },
      {
        taskId: "preview-task-finished",
        activityId: "preview-activity-finished",
        activityName: "Preview completed activity",
        platform: "facebook",
        priority: 2,
        state: "finished",
        tabId: 103,
        createdTime: 1767225570000,
        startTime: 1767225580000,
        endTime: 1767225590000,
        result: "Synthetic display-only result.",
      },
      {
        taskId: "preview-task-canceled",
        activityId: "preview-activity-canceled",
        activityName: "Preview stopped activity",
        platform: "facebook",
        priority: 3,
        state: "canceled",
        tabId: 104,
        createdTime: 1767225560000,
        startTime: 1767225570000,
        endTime: 1767225580000,
      },
    ];
    extensionValues.set("taskList", dataset === "populated" ? previewTasks : []);
    extensionValues.set("activities", []);
    extensionValues.set("automationByUser", false);

    if (proxyState) {
      const now = Date.now();
      const snapshot: ProxyHealthSnapshotV1 = {
        schemaVersion: 1,
        revision: 1,
        workerEpoch: 1,
        desired: { requirement: "unknown", configuration: "unknown", generation: 1, command: "unknown", reason: "intent_unknown" },
        actual: { mode: "unknown", control: "unknown", match: "unknown", reason: "settings_unavailable" },
        connectivity: { state: "unknown", reason: "startup_unobserved" },
        identity: "unverified",
        publishedAt: now,
      };

      const freshActual = { observedAt: now };
      const freshConnectivity = { observedAt: now };
      const snapshots: Record<PreviewProxyState, ProxyHealthSnapshotV1> = {
        unknown: snapshot,
        system: {
          ...snapshot,
          desired: { requirement: "not_required", configuration: "unconfigured", generation: 1, command: "idle", reason: "intent_observed" },
          actual: { mode: "system", control: "unknown", match: "unknown", ...freshActual, reason: "settings_observed" },
          connectivity: { state: "unknown", ...freshConnectivity, reason: "not_required" },
        },
        healthy: {
          ...snapshot,
          desired: { requirement: "required", configuration: "configured", generation: 1, command: "unknown", reason: "intent_observed" },
          actual: { mode: "fixed_servers", control: "controlled_by_extension", match: "matched", ...freshActual, reason: "settings_match" },
          connectivity: { state: "passed", ...freshConnectivity, reason: "probe_passed" },
        },
        degraded: {
          ...snapshot,
          desired: { requirement: "required", configuration: "configured", generation: 1, command: "unknown", reason: "intent_observed" },
          actual: { mode: "fixed_servers", control: "controlled_by_extension", match: "matched", ...freshActual, reason: "settings_match" },
          connectivity: { state: "degraded", ...freshConnectivity, reason: "probe_transient_failure" },
        },
        mismatch: {
          ...snapshot,
          desired: { requirement: "required", configuration: "configured", generation: 1, command: "unknown", reason: "intent_observed" },
          actual: { mode: "fixed_servers", control: "controlled_by_extension", match: "mismatched", ...freshActual, reason: "settings_mismatch" },
          connectivity: { state: "unknown", ...freshConnectivity, reason: "settings_mismatch" },
        },
        failed: {
          ...snapshot,
          desired: { requirement: "required", configuration: "configured", generation: 1, command: "unknown", reason: "intent_observed" },
          actual: { mode: "unavailable", control: "unknown", match: "unknown", ...freshActual, reason: "settings_unavailable" },
          connectivity: { state: "failed", ...freshConnectivity, reason: "probe_failed" },
        },
      };
      extensionValues.set("proxyHealthV2", snapshots[proxyState]);
    }
  }

  const previewCase: ProfileCase = {
    id: "preview-case-1",
    name: "Synthetic preview case",
    platform: "facebook",
    description: "Local fixture for route rendering.",
    profile_url: "https://example.invalid/preview-profile",
    origin_url: "https://example.invalid/preview-origin",
    profile_id: "preview-profile-1",
    created_time: 0,
    updated_time: 0,
    profileCaseEvidens: [],
  };
  const populatedCases: ProfileCase[] = Array.from({ length: 11 }, (_, index) => ({
    id: `preview-case-${index + 1}`,
    name: `Synthetic preview case ${String(index + 1).padStart(2, "0")}`,
    platform: "facebook",
    description: `Local synthetic case ${index + 1}.`,
    profile_url: `https://example.invalid/preview-profile-${index + 1}`,
    origin_url: `https://example.invalid/preview-origin-${index + 1}`,
    profile_id: `preview-profile-${index + 1}`,
    created_time: 1767225600000 + index * 1000,
    updated_time: 1767225600000 + index * 1000,
    profileCaseEvidens: [],
  }));
  const selectedCases = dataset === "populated"
    ? populatedCases
    : dataset === "empty"
      ? []
      : [previewCase];

  const getProfileCases = (body: Record<string, any>) => {
    const filter = body.filter && typeof body.filter === "object" ? body.filter : {};
    const pattern = filter.where?.name?.like;
    const query = typeof pattern === "string" ? pattern.replace(/%/g, "").toLowerCase() : "";
    const filtered = selectedCases
      .filter((profileCase) => !query || profileCase.name.toLowerCase().includes(query))
      .slice()
      .sort((left, right) => right.created_time - left.created_time);
    const offset = Number.isInteger(filter.offset) && filter.offset >= 0 ? filter.offset : 0;
    const limit = Number.isInteger(filter.limit) && filter.limit >= 0 ? filter.limit : 10;
    return {
      data: filtered.slice(offset, offset + limit),
      meta: { total_count: filtered.length, offset, limit },
    } satisfies GetProfileCasesResponse;
  };

  const extensionStorage: ExtensionStoragePort = {
    async get<T extends Record<string, any> = Record<string, any>>(keys: any): Promise<T> {
      const result: Record<string, unknown> = {};
      if (keys == null) {
        for (const [key, value] of extensionValues) result[key] = value;
      } else if (typeof keys === "string") {
        if (extensionValues.has(keys)) result[keys] = extensionValues.get(keys);
      } else if (Array.isArray(keys)) {
        for (const key of keys) if (extensionValues.has(key)) result[key] = extensionValues.get(key);
      } else {
        for (const [key, fallback] of Object.entries(keys)) result[key] = extensionValues.get(key) ?? fallback;
      }
      return result as T;
    },
    async getValue<T>(key: string, fallback?: T) {
      return (extensionValues.get(key) as T | undefined) ?? fallback;
    },
    async set(items) {
      const changes: Record<string, { oldValue?: unknown; newValue?: unknown }> = {};
      for (const [key, value] of Object.entries(items)) {
        changes[key] = { oldValue: extensionValues.get(key), newValue: value };
        extensionValues.set(key, value);
        for (const listener of keyListeners.get(key) ?? []) listener(value, changes[key].oldValue);
      }
      for (const listener of listeners) listener(changes, "local");
    },
    async setValue<T>(key: string, value: T) { await extensionStorage.set({ [key]: value }); },
    async remove(keys) {
      const changes: Record<string, { oldValue?: unknown }> = {};
      for (const key of Array.isArray(keys) ? keys : [keys]) {
        changes[key] = { oldValue: extensionValues.get(key) };
        extensionValues.delete(key);
        for (const listener of keyListeners.get(key) ?? []) listener(undefined, changes[key].oldValue);
      }
      for (const listener of listeners) listener(changes, "local");
    },
    async clear() { await extensionStorage.remove([...extensionValues.keys()]); },
    subscribe(listener) { listeners.add(listener); return () => listeners.delete(listener); },
    subscribeKey<T>(key: string, listener: (next: T | undefined, previous: T | undefined) => void) {
      const set = keyListeners.get(key) ?? new Set();
      set.add(listener as (next: unknown, previous: unknown) => void);
      keyListeners.set(key, set);
      return () => set.delete(listener as (next: unknown, previous: unknown) => void);
    },
  };

  const appStorage: AppStoragePort = {
    async getItem<T>(key: string) { return (appValues.get(key) as T | undefined) ?? null; },
    async setItem<T>(key: string, value: T) { appValues.set(key, value); },
    async removeItem(key: string) { appValues.delete(key); },
  };

  const localStorageService: LocalUiStoragePort = {
    getItem(key) { return uiValues.get(key) ?? null; },
    setItem(key, value) { uiValues.set(key, value); },
    removeItem(key) { uiValues.delete(key); },
    clear() { uiValues.clear(); },
    getBoolean(key, fallback = false) {
      const value = uiValues.get(key);
      return value === null || value === undefined ? fallback : value === "1" || value === "true";
    },
    setBoolean(key, value) { uiValues.set(key, value ? "1" : "0"); },
    getJson<T>(key: string, fallback?: T) {
      const value = uiValues.get(key);
      if (value === undefined) return fallback ?? null;
      try { return JSON.parse(value) as T; } catch { return fallback ?? null; }
    },
    setJson(key, value) { uiValues.set(key, JSON.stringify(value)); },
  };

  const extensionRuntime: ExtensionRuntimePort = {
    async sendMessage<T>(message: any): Promise<T> {
      if (message.type === "AUTH_AUTO_LOGIN") {
        const data = scenario === "settings" || scenario === "authenticated-shell"
          ? {
            status: "restored",
            user: {
              id: "preview-user",
              username: "preview-user",
              name: "Synthetic Preview User",
              apikey: "",
              tenants: [],
              extension_session: undefined,
            },
            isApikeySession: false,
          }
          : { status: "anonymous" };
        return { success: true, data } as T;
      }
      if (message.type === "PERSONA_GET_STATE") {
        return { success: true, data: personaState } as T;
      }
      if (message.type === "PERSONA_PREPARE_SELECTION") {
        return { success: true, data: personaPreparation } as T;
      }
      if (message.type === "SOCIAL_ACCOUNT_GET_STATE" && scenario === "authenticated-shell") {
        return { success: true, data: socialAccountState } as T;
      }
      if (message.type === "GET_SETTINGS" && scenario === "authenticated-shell") {
        return {
          success: true,
          data: { activatingAutomation: false, scheduleStartTime: "", scheduleEndTime: "", proxy: "system" },
        } as T;
      }
      if (message.type === "GET_USERINFO" && scenario === "authenticated-shell") {
        return {
          success: true,
          data: {
            id: "preview-user",
            username: "preview-user",
            name: "Synthetic Preview User",
            apikey: "",
            tenants: [],
            extension_session: undefined,
          },
        } as T;
      }
      if (message.type === "GET_FB_ACCOUNT_CACHE" && scenario === "authenticated-shell") {
        return { ok: false, data: null } as T;
      }
      if (message.type === "CALL_EXTERNAL_SERVICE" && scenario === "authenticated-shell") {
        const inputs = message.inputs as { serviceName?: unknown; body?: unknown } | undefined;
        if (!inputs?.body || typeof inputs.body !== "object") {
          return denied("malformed external service request");
        }
        const body = inputs.body as Record<string, any>;
        if (inputs.serviceName === "getPersonaById" && body.persona_id === previewPersonaId) {
          return previewPersona as T;
        }
        if (inputs.serviceName === "getProxiesByPersona" && body.personaId === previewPersonaId) {
          return [] as T;
        }
        if (inputs.serviceName === "getProfileCases") {
          return getProfileCases(body) as T;
        }
        return denied(`external service ${String(inputs.serviceName)}`);
      }
      return denied(`runtime command ${message.type}`);
    },
    sendMessageWithCallback<T>(message: any, callback: any) {
      void extensionRuntime.sendMessage<T>(message).then(callback);
    },
    subscribe(_listener) { return () => undefined; },
    getExtensionId() { return "sidepanel-development-preview"; },
    getVersion(fallback = "0.0.0") { return fallback; },
  };

  const browserTabs: BrowserTabsPort = {
    async getActiveTab() { return null; },
    async getTab(_tabId) { return null; },
    async createTab(_url) { return denied("tab creation"); },
  };
  const browserCookies: BrowserCookiesPort = {
    async getAllByDomain(_domain) { return []; },
    async set(_details) { return denied("cookie writes"); },
    async remove(_url, _name) { return denied("cookie removal"); },
  };
  const browserProxy: BrowserProxyPort = {
    async getCurrent() { return null; },
  };

  return { extensionStorage, appStorage, localStorageService, extensionRuntime, browserTabs, browserCookies, browserProxy };
}
