export type Scenario = "M01" | "M02" | "M04";
type Fatal = { kind: string; effect: string };
const STARTUP_STAGES = ["controller-setup", "manual-controller", "global-css", "history-normalization", "fixture-import", "fixture-construction", "application-imports", "service-composition", "preference-initialization", "root-creation", "render", "startup-complete"] as const;
const STARTUP_MODULES = ["entry", "global-css", "fixture", "react", "react-dom-client", "bootstrap", "settings-page", "services-context", "app"] as const;
const STARTUP_REASONS = ["TypeError", "ReferenceError", "SyntaxError", "SecurityError", "unknown", "guard-denial"] as const;
export type StartupStage = typeof STARTUP_STAGES[number];
export type StartupModule = typeof STARTUP_MODULES[number];
export type StartupReason = typeof STARTUP_REASONS[number];
type TimerKind = "timeout" | "interval" | "deadline";
type ListenerCapture = boolean | null;
type ApplicationListener = EventListenerOrEventListenerObject;
type ApplicationListenerRecord = {
  listener: ApplicationListener;
  capture: ListenerCapture;
  automaticRemovalPossible: boolean;
};
type GuardListenerRecord = {
  target: EventTarget;
  type: string;
  listener: EventListener;
  options?: boolean | AddEventListenerOptions;
  retainAfterClosure: boolean;
  active: boolean;
};

const SESSION_MS = 180_000;
const EXTENSION_ID = "ats2-fixture-extension";
const ORIGIN = "http://127.0.0.1:4173";
const PATH = "/tests/sidepanel/interactive-auth/index.html";
const PREFERENCE_KEY = "hydra:ui-preferences";
const LANGUAGE_ONLY = '{"language":"en"}';
const FULL_PREFERENCES = '{"density":"comfortable","reducedMotion":false,"theme":"light","language":"en"}';
const GLOBAL_KEY = "__ups11InteractiveAuthR2" as const;

export type GuardController = {
  scenario: Scenario;
  extensionId: string;
  startedAt: number;
  deadline: number;
  fatal: Fatal | null;
  startupDiagnostic: { stage: StartupStage; module: StartupModule; reason: StartupReason } | null;
  closed: boolean;
  logoutCount: number;
  reloadCount: number;
  anonymousRequests: number;
  preferenceAttempts: number;
  healthReads: number;
  focusEvents: number;
  visibilityEvents: number;
  activeRequests: number;
  settledRequests: number;
  callbacksScheduled: number;
  callbacksDelivered: number;
  callbacksSuppressed: number;
  activeListeners: number;
  listenerRegistrations: number;
  listenerRemovals: number;
  listenerAddAttempts: number;
  listenerAddFailures: number;
  listenerDuplicateAddAttempts: number;
  listenerRemoveAttempts: number;
  listenerRemoveFailures: number;
  listenerUntrackedRemovals: number;
  listenerUnknownOwnership: number;
  ownedListenerRegistrations: number;
  ownedListenerRemovals: number;
  ownedListenersActive: number;
  activeTimers: number;
  timerRegistrations: number;
  timerCancellations: number;
  timerFirings: number;
  cleanupOutcomes: Array<{ phase: string; outcome: "completed" | "failed" }>;
  ledger: Array<Record<string, string | number | boolean>>;
  fixture?: {
    getDirectStorage: (key: string) => string | null;
    setDirectStorage: (key: string, value: string) => void;
  };
  registerCleanup: (phase: string, cleanup: () => void) => void;
  assertOpen: (effect: string) => void;
  fail: (kind: string, effect: string) => never;
  recordStartupDiagnostic: (stage: StartupStage, module: StartupModule, reason: StartupReason) => void;
  admitTimer: (kind: "timeout" | "interval", delay: number) => void;
  noteIntervalTick: (delay: number) => void;
  noteStorage: (actor: string, operation: string, key: string, value?: string) => void;
  admitListenerAdd: (type: string) => void;
  noteListenerAdd: (type: string, alreadyAdmitted?: boolean) => void;
  noteListenerAddFailure: (type: string) => void;
  noteListenerDuplicateAdd: (type: string) => void;
  noteListenerRemoveAttempt: (type: string) => void;
  noteListenerRemoveFailure: (type: string) => void;
  noteListenerUntrackedRemove: (type: string, unknownCapture: boolean) => void;
  noteListenerRemove: (type: string) => void;
  beginRequest: (type: string) => void;
  settleRequest: (type: string, settlement: "resolved" | "rejected") => void;
  cleanup: () => void;
};

declare global {
  interface Window { __ups11InteractiveAuthR2?: GuardController; }
}

function readScenario(): Scenario {
  if (location.origin !== ORIGIN || location.pathname !== PATH) {
    throw new Error("Interactive fixture rejected origin or path");
  }
  const params = new URLSearchParams(location.search);
  if (params.size !== 1 || [...params.keys()].some(key => key !== "scenario")) {
    throw new Error("Interactive fixture rejected query shape");
  }
  const scenario = params.get("scenario");
  if (scenario !== "M01" && scenario !== "M02" && scenario !== "M04") {
    throw new Error("Interactive fixture rejected scenario");
  }
  return scenario;
}

export function installGuard(): GuardController {
  if (window[GLOBAL_KEY]) throw new Error("Interactive fixture already initialized");
  const scenario = readScenario();
  const startedAt = Date.now();
  const native = {
    setTimeout: window.setTimeout.bind(window), setInterval: window.setInterval.bind(window),
    clearTimeout: window.clearTimeout.bind(window), clearInterval: window.clearInterval.bind(window),
    add: EventTarget.prototype.addEventListener, remove: EventTarget.prototype.removeEventListener,
    pushState: history.pushState.bind(history), replaceState: history.replaceState.bind(history),
    go: history.go.bind(history), back: history.back.bind(history), forward: history.forward.bind(history),
  };
  const timerRegistry = new Map<number, { kind: TimerKind; delay: number }>();
  const timerAdmissions = new Map<string, number>();
  const uiOperationCounts = new Map<string, number>();
  const requestOrdinalByType = new Map<string, number>();
  const listenerAdmissions = new Map<string, number>();
  const listenerRegistry = new WeakMap<EventTarget, Map<string, ApplicationListenerRecord[]>>();
  const guardListeners: GuardListenerRecord[] = [];
  const cleanupHooks: Array<{ phase: string; cleanup: () => void }> = [];
  let cleanupStarted = false;
  let cleaned = false;
  let authPollTicks = 0;
  let proxyRefreshTicks = 0;
  let lastAuthorizedHash = location.hash;
  let realLocalStorage: Storage;
  let virtualLocalStorage: Storage;
  let deadlineId = 0;

  const describePreference = (value?: string): string => {
    if (value === undefined) return "none";
    if (value === LANGUAGE_ONLY) return "json:language-only";
    if (value === FULL_PREFERENCES) return "json:four-default-fields";
    return "unrecognized-string";
  };
  const preferenceWriteExpected = (actor: string, ordinal: number, value?: string): boolean => {
    if (ordinal === 1) return actor === "direct-i18n-inferred" && value === LANGUAGE_ONLY;
    if (ordinal === 2) return actor === "localStorageService" && value === FULL_PREFERENCES;
    if (ordinal === 3) return actor === "direct-i18n-inferred" && value === FULL_PREFERENCES;
    if (ordinal === 4) return actor === "localStorageService" && value === FULL_PREFERENCES;
    return false;
  };

  const controller: GuardController = {
    scenario, extensionId: EXTENSION_ID, startedAt, deadline: startedAt + SESSION_MS,
    fatal: null, startupDiagnostic: null, closed: false, logoutCount: 0, reloadCount: 0, anonymousRequests: 0,
    preferenceAttempts: 0, healthReads: 0, focusEvents: 0, visibilityEvents: 0,
    activeRequests: 0, settledRequests: 0, callbacksScheduled: 0, callbacksDelivered: 0,
    callbacksSuppressed: 0, activeListeners: 0, listenerRegistrations: 0, listenerRemovals: 0,
    listenerAddAttempts: 0, listenerAddFailures: 0, listenerDuplicateAddAttempts: 0,
    listenerRemoveAttempts: 0, listenerRemoveFailures: 0, listenerUntrackedRemovals: 0,
    listenerUnknownOwnership: 0,
    ownedListenerRegistrations: 0, ownedListenerRemovals: 0, ownedListenersActive: 0,
    activeTimers: 0, timerRegistrations: 0, timerCancellations: 0, timerFirings: 0,
    cleanupOutcomes: [], ledger: [],
    registerCleanup(phase, cleanup) {
      if (cleanupStarted || cleaned || this.closed) {
        try { cleanup(); this.cleanupOutcomes.push({ phase, outcome: "completed" }); }
        catch { this.cleanupOutcomes.push({ phase, outcome: "failed" }); }
        return;
      }
      cleanupHooks.push({ phase, cleanup });
    },
    assertOpen(effect) {
      if (this.fatal) throw new Error("Interactive fixture is closed after a fatal violation");
      if (this.closed || Date.now() >= this.deadline) this.fail("session-expired", effect);
    },
    fail(kind, effect) {
      if (!this.fatal) this.fatal = { kind, effect };
      this.closed = true;
      this.ledger.push({ actor: "guard", operation: "denied", key: kind,
        ordinal: this.ledger.length + 1, valueShape: "effect-detail-redacted", disposition: "denied" });
      this.cleanup();
      throw new Error("Interactive fixture denied an operation");
    },
    recordStartupDiagnostic(stage, module, reason) {
      if (this.startupDiagnostic !== null || !STARTUP_STAGES.includes(stage) ||
          !STARTUP_MODULES.includes(module) || !STARTUP_REASONS.includes(reason)) return;
      this.startupDiagnostic = { stage, module, reason };
    },
    admitTimer(kind, delay) {
      this.assertOpen(`timer.${kind}.${delay}`);
      const timerKey = `${kind}:${delay}`;
      const count = (timerAdmissions.get(timerKey) ?? 0) + 1;
      timerAdmissions.set(timerKey, count);
      const limits: Record<string, number> = {
        "timeout:125000": 37,
        "interval:5000": 3,
        "interval:15000": 2,
      };
      if (!(timerKey in limits) || count > limits[timerKey]) this.fail("timer-policy", `timer.${kind}.${delay}`);
    },
    noteIntervalTick(delay) {
      this.assertOpen(`timer.tick.${delay}`);
      if (delay === 5000 && ++authPollTicks > 35) this.fail("poll-budget", "anonymous-auth-poll");
      if (delay === 15000 && ++proxyRefreshTicks > 11) this.fail("timer-budget", "proxy-health-refresh");
    },
    noteStorage(actor, operation, key, value) {
      this.assertOpen(`storage.${operation}`);
      const preference = key === PREFERENCE_KEY;
      const removalKey = operation === "remove" &&
        ["fbLoginModeSelected", "selectedPersonaId", "selectedPersona"].includes(key) ? key : "<unlisted>";
      const countKey = `${actor}:${operation}:${preference ? PREFERENCE_KEY : removalKey}`;
      const ordinal = (uiOperationCounts.get(countKey) ?? 0) + 1;
      uiOperationCounts.set(countKey, ordinal);
      let allowed = false;
      let safeKey = preference ? PREFERENCE_KEY : "<unlisted>";
      if (operation === "write" && preference) {
        this.preferenceAttempts += 1;
        allowed = preferenceWriteExpected(actor, this.preferenceAttempts, value);
      } else if (operation === "remove" && actor === "localStorageService" && scenario === "M04" &&
          ["fbLoginModeSelected", "selectedPersonaId", "selectedPersona"].includes(key)) {
        safeKey = key;
        allowed = ordinal === 1;
      }
      this.ledger.push({ actor, operation, key: safeKey,
        ordinal: preference && operation === "write" ? this.preferenceAttempts : ordinal,
        valueShape: preference ? describePreference(value) : value === undefined ? "none" : typeof value,
        disposition: allowed ? "admitted" : "denied" });
      if (!allowed) this.fail("storage-policy", `${operation}.${safeKey}`);
    },
    admitListenerAdd(type) {
      this.assertOpen(`listener.add.${type}`);
      const caps: Record<string, number> = {
        focus: 2, visibilitychange: 2, "AUTH_EXPIRED": 2, "localStorageSync": 2,
        storage: 64, "hydra:language-changed": 64, "extension-storage": 8,
        "runtime-message": 2,
      };
      const count = (listenerAdmissions.get(type) ?? 0) + 1;
      listenerAdmissions.set(type, count);
      this.listenerAddAttempts += 1;
      if (!(type in caps) || count > caps[type]) this.fail("listener-budget", `listener.${type}`);
    },
    noteListenerAdd(type, alreadyAdmitted = false) {
      if (!alreadyAdmitted) this.admitListenerAdd(type);
      this.listenerRegistrations += 1;
      this.activeListeners += 1;
    },
    noteListenerAddFailure(type) {
      this.listenerAddFailures += 1;
      this.ledger.push({ actor: "guard", operation: "listener-add-failed", key: type,
        ordinal: this.listenerAddAttempts, valueShape: "native-call-threw", disposition: "failed" });
    },
    noteListenerDuplicateAdd(type) {
      this.listenerDuplicateAddAttempts += 1;
      this.ledger.push({ actor: "guard", operation: "listener-add-duplicate", key: type,
        ordinal: this.listenerDuplicateAddAttempts, valueShape: "same-target-type-callback-capture", disposition: "native-call-forwarded" });
    },
    noteListenerRemoveAttempt(type) {
      this.listenerRemoveAttempts += 1;
      this.ledger.push({ actor: "guard", operation: "listener-remove-attempt", key: type,
        ordinal: this.listenerRemoveAttempts, valueShape: "capture-normalized", disposition: "pending-native-call" });
    },
    noteListenerRemoveFailure(type) {
      this.listenerRemoveFailures += 1;
      this.ledger.push({ actor: "guard", operation: "listener-remove-failed", key: type,
        ordinal: this.listenerRemoveAttempts, valueShape: "native-call-threw;ownership-retained", disposition: "failed" });
    },
    noteListenerUntrackedRemove(type, unknownCapture) {
      this.listenerUntrackedRemovals += 1;
      if (unknownCapture) this.listenerUnknownOwnership += 1;
      this.ledger.push({ actor: "guard", operation: "listener-remove-untracked", key: type,
        ordinal: this.listenerUntrackedRemovals, valueShape: unknownCapture ? "capture-or-tuple-unobservable" : "no-matching-owned-tuple",
        disposition: "native-call-returned;no-owned-record-retired" });
    },
    noteListenerRemove(type) {
      if (this.activeListeners <= 0) {
        this.cleanupOutcomes.push({ phase: `listener-underflow:${type}`, outcome: "failed" });
        return;
      }
      this.listenerRemovals += 1;
      this.activeListeners -= 1;
    },
    beginRequest(type) {
      this.assertOpen(`request.${type}`);
      if (this.activeRequests >= 1) this.fail("request-concurrency", type);
      this.activeRequests += 1;
      const ordinal = (requestOrdinalByType.get(type) ?? 0) + 1;
      requestOrdinalByType.set(type, ordinal);
      this.ledger.push({ actor: "application", operation: "runtime-request-start", key: type,
        ordinal, valueShape: "request-schema-validated", disposition: "admitted" });
    },
    settleRequest(type, settlement) {
      if (this.activeRequests > 0) this.activeRequests -= 1;
      else this.cleanupOutcomes.push({ phase: `request-underflow:${type}`, outcome: "failed" });
      this.settledRequests += 1;
      this.ledger.push({ actor: "fixture", operation: "synthetic-transport-settled", key: type,
        ordinal: this.settledRequests, valueShape: settlement === "resolved" ? "fixed-response-resolved" : "request-rejected",
        disposition: "transport-settled" });
    },
    cleanup() {
      if (cleaned || cleanupStarted) return;
      cleanupStarted = true;
      for (const [id, timer] of [...timerRegistry.entries()]) {
        try {
          if (timer.kind === "interval") native.clearInterval(id);
          else native.clearTimeout(id);
          timerRegistry.delete(id);
          this.timerCancellations += 1;
          this.activeTimers = Math.max(0, this.activeTimers - 1);
        } catch {
          this.cleanupOutcomes.push({ phase: `timer:${timer.kind}`, outcome: "failed" });
        }
      }
      for (const item of cleanupHooks.reverse()) {
        try { item.cleanup(); this.cleanupOutcomes.push({ phase: item.phase, outcome: "completed" }); }
        catch { this.cleanupOutcomes.push({ phase: item.phase, outcome: "failed" }); }
      }
      cleanupHooks.length = 0;
      this.cleanupOutcomes.push({ phase: "tracked-listener-ownership-records", outcome: this.activeListeners === 0 ? "completed" : "failed" });
      this.ledger.push({ actor: "guard", operation: "cleanup-observation", key: "tracked-listener-ownership-records",
        ordinal: this.listenerRemovals, valueShape: `remaining-records:${this.activeListeners};unknown-cases-total:${this.listenerUnknownOwnership};queued-callbacks-unobservable`,
        disposition: this.activeListeners === 0 ? "records-retired" : "incomplete" });
      let retainedProtections = 0;
      let removableProtectionRecords = 0;
      for (const item of [...guardListeners].reverse()) {
        if (!item.active) continue;
        if (item.retainAfterClosure) {
          retainedProtections += 1;
          this.ledger.push({ actor: "guard", operation: "listener-retained-after-closure", key: item.type,
            ordinal: retainedProtections, valueShape: "deny-only-until-document-teardown", disposition: "intentionally-retained" });
          continue;
        }
        try {
          native.remove.call(item.target, item.type, item.listener, item.options);
          item.active = false;
          this.ownedListenerRemovals += 1;
          this.ownedListenersActive -= 1;
          removableProtectionRecords += 1;
          this.ledger.push({ actor: "guard", operation: "listener-removed", key: item.type,
            ordinal: this.ownedListenerRemovals, valueShape: "controller-owned;native-remove-returned",
            disposition: "record-retired" });
        } catch {
          this.cleanupOutcomes.push({ phase: `guard-listener:${item.type}`, outcome: "failed" });
        }
      }
      const removableRemaining = guardListeners.filter(item => item.active && !item.retainAfterClosure).length;
      this.cleanupOutcomes.push({ phase: "removable-guard-listeners", outcome: removableRemaining === 0 ? "completed" : "failed" });
      if (retainedProtections > 0) {
        this.cleanupOutcomes.push({ phase: `deny-only-protections-retained:${retainedProtections}`, outcome: "completed" });
      }
      this.ledger.push({ actor: "guard", operation: "cleanup-observation", key: "guard-listener-ownership",
        ordinal: this.ownedListenerRemovals, valueShape: `retained-deny-only:${retainedProtections};removable-removed:${removableProtectionRecords};removable-remaining:${removableRemaining}`,
        disposition: removableRemaining === 0 ? "retained-protections-excluded-from-cleanup-completion" : "incomplete" });
      cleaned = true;
      cleanupStarted = false;
    },
  };

  Object.defineProperty(window, GLOBAL_KEY, { value: controller, configurable: false, writable: false });

  const addGuardListener = (
    target: EventTarget,
    type: string,
    listener: EventListener,
    options?: boolean | AddEventListenerOptions,
    retainAfterClosure = false,
  ) => {
    native.add.call(target, type, listener, options);
    guardListeners.push({ target, type, listener, options, retainAfterClosure, active: true });
    controller.ownedListenerRegistrations += 1;
    controller.ownedListenersActive += 1;
    controller.ledger.push({ actor: "guard", operation: "listener-registered", key: type,
      ordinal: controller.ownedListenerRegistrations, valueShape: "controller-owned", disposition: "admitted" });
  };

  const schedule = (kind: "timeout" | "interval", handler: TimerHandler, delayInput?: number, ...args: unknown[]) => {
    const delay = Number(delayInput ?? 0);
    controller.admitTimer(kind, delay);
    let id = 0;
    const callback = () => {
      if (kind === "timeout") {
        if (timerRegistry.delete(id)) controller.activeTimers = Math.max(0, controller.activeTimers - 1);
      }
      controller.timerFirings += 1;
      if (controller.closed || Date.now() >= controller.deadline) {
        controller.fail("late-timer-callback", `timer.${kind}.${delay}`);
      }
      if (kind === "interval") controller.noteIntervalTick(delay);
      if (typeof handler === "function") handler(...args);
    };
    id = kind === "timeout"
      ? native.setTimeout(callback, delay)
      : native.setInterval(callback, delay);
    timerRegistry.set(id, { kind, delay });
    controller.timerRegistrations += 1;
    controller.activeTimers += 1;
    return id;
  };
  window.setTimeout = ((handler: TimerHandler, delay?: number, ...args: unknown[]) => schedule("timeout", handler, delay, ...args)) as typeof window.setTimeout;
  window.setInterval = ((handler: TimerHandler, delay?: number, ...args: unknown[]) => schedule("interval", handler, delay, ...args)) as typeof window.setInterval;
  window.clearTimeout = ((id?: number) => {
    if (id !== undefined && timerRegistry.has(id)) { timerRegistry.delete(id); controller.timerCancellations += 1; controller.activeTimers = Math.max(0, controller.activeTimers - 1); }
    native.clearTimeout(id);
  }) as typeof window.clearTimeout;
  window.clearInterval = ((id?: number) => {
    if (id !== undefined && timerRegistry.has(id)) { timerRegistry.delete(id); controller.timerCancellations += 1; controller.activeTimers = Math.max(0, controller.activeTimers - 1); }
    native.clearInterval(id);
  }) as typeof window.clearInterval;

  const originalStorage = window.localStorage;
  realLocalStorage = originalStorage;
  const directGet = (key: string) => {
    controller.assertOpen("storage.read");
    if (key !== PREFERENCE_KEY) {
      controller.noteStorage("direct-i18n-inferred", "read", key);
      return null;
    }
    controller.ledger.push({ actor: "direct-i18n-inferred", operation: "read", key: PREFERENCE_KEY,
      ordinal: (uiOperationCounts.get("direct-read:hydra:ui-preferences") ?? 0) + 1,
      valueShape: "string-or-null", disposition: "admitted" });
    uiOperationCounts.set("direct-read:hydra:ui-preferences", (uiOperationCounts.get("direct-read:hydra:ui-preferences") ?? 0) + 1);
    return controller.fixture?.getDirectStorage(key) ?? null;
  };
  const directSet = (key: string, value: string) => {
    if (!controller.fixture) {
      controller.noteStorage("direct-i18n-inferred", "write", key, String(value));
      controller.fail("fixture-not-ready", "direct-storage");
    }
    controller.fixture.setDirectStorage(key, String(value));
  };
  const directRemove = (key: string) => controller.noteStorage("direct-i18n-inferred", "remove", key);
  const directClear = () => controller.noteStorage("direct-i18n-inferred", "clear", "<all>");
  const storageMethods = {
    getItem: directGet, setItem: directSet, removeItem: directRemove, clear: directClear,
    key: (_index: number) => controller.fail("storage-policy", "direct-key-enumeration"),
  };
  virtualLocalStorage = new Proxy(originalStorage, {
    get(_target, property) {
      if (property in storageMethods) return storageMethods[property as keyof typeof storageMethods];
      return controller.fail("storage-policy", "direct-storage-property-read");
    },
    set(_target, _property, value) { directSet("<property-write>", String(value)); return true; },
    ownKeys() { return controller.fail("storage-policy", "direct-storage-enumeration"); },
    defineProperty() { return controller.fail("storage-policy", "direct-storage-define-property"); },
    deleteProperty() { return controller.fail("storage-policy", "direct-storage-delete-property"); },
  });
  try {
    Object.defineProperty(window, "localStorage", { configurable: false, get: () => virtualLocalStorage });
    Object.defineProperty(window, "sessionStorage", { configurable: false, get: () => controller.fail("storage-policy", "sessionStorage") });
  } catch { controller.fail("guard-installation", "document-storage-accessors"); }
  Storage.prototype.getItem = function (key: string) {
    if (this !== virtualLocalStorage) return controller.fail("storage-policy", "unvirtualized-storage-read");
    return directGet(key);
  };
  Storage.prototype.setItem = function (key: string, value: string) {
    if (this !== virtualLocalStorage) return controller.fail("storage-policy", "unvirtualized-storage-write");
    directSet(key, value);
  };
  Storage.prototype.removeItem = function (key: string) {
    if (this !== virtualLocalStorage) return controller.fail("storage-policy", "unvirtualized-storage-remove");
    directRemove(key);
  };
  Storage.prototype.clear = function () {
    if (this !== virtualLocalStorage) return controller.fail("storage-policy", "unvirtualized-storage-clear");
    directClear();
  };
  Storage.prototype.key = function (_index: number) { return controller.fail("storage-policy", "direct-key-enumeration"); };

  // Count only application-relevant lifecycle events; React's delegated event surface is not the subject of this fixture.
  const controlledEvents = new Set(["focus", "visibilitychange", "storage", "hydra:language-changed", "localStorageSync", "AUTH_EXPIRED"]);
  // Keep the original options object for the native call. If the capture descriptor is opaque or throws,
  // count the native call as ownership-uncertain rather than inventing a tuple.
  const normalizeCapture = (options?: boolean | AddEventListenerOptions): ListenerCapture => {
    if (typeof options === "boolean") return options;
    if (options == null) return false;
    try {
      let current: object | null = options;
      while (current !== null) {
        const descriptor = Object.getOwnPropertyDescriptor(current, "capture");
        if (descriptor) return "value" in descriptor ? Boolean(descriptor.value) : null;
        current = Object.getPrototypeOf(current);
      }
      return false;
    }
    catch { return null; }
  };
  const mayAutoRemove = (options?: boolean | AddEventListenerOptions): boolean =>
    options !== undefined && options !== null && typeof options === "object";

  EventTarget.prototype.addEventListener = function (type, listener, options) {
    if (!controlledEvents.has(type) || !listener) return native.add.call(this, type, listener, options);

    controller.assertOpen(`listener.add.${type}`);
    const capture = normalizeCapture(options);
    const byType = listenerRegistry.get(this) ?? new Map<string, ApplicationListenerRecord[]>();
    const current = byType.get(type) ?? [];
    const matching = capture === null ? undefined : current.find(item =>
      item.listener === listener && item.capture === capture);
    const knownDuplicate = matching !== undefined && !matching.automaticRemovalPossible;
    if (knownDuplicate) {
      controller.noteListenerDuplicateAdd(type);
      try { return native.add.call(this, type, listener, options); }
      catch (error) { controller.noteListenerAddFailure(type); throw error; }
    }

    controller.admitListenerAdd(type);
    let result: void;
    try { result = native.add.call(this, type, listener, options); }
    catch (error) { controller.noteListenerAddFailure(type); throw error; }

    if (matching) {
      // An object options value can include once/signal. Native auto-removal is not observable here,
      // so a later same-tuple add is forwarded but is not represented as an exact live-count change.
      matching.automaticRemovalPossible = true;
      controller.listenerUnknownOwnership += 1;
      controller.ledger.push({ actor: "guard", operation: "listener-add-ambiguous", key: type,
        ordinal: controller.listenerAddAttempts, valueShape: `capture:${capture};prior-auto-removal-possible`,
        disposition: "native-call-returned;ownership-ambiguous" });
      return result;
    }

    const record: ApplicationListenerRecord = {
      listener, capture, automaticRemovalPossible: mayAutoRemove(options),
    };
    current.push(record);
    byType.set(type, current);
    listenerRegistry.set(this, byType);
    controller.noteListenerAdd(type, true);
    if (capture === null || record.automaticRemovalPossible) controller.listenerUnknownOwnership += 1;
    controller.ledger.push({ actor: "guard", operation: "listener-add-returned", key: type,
      ordinal: controller.listenerRegistrations,
      valueShape: `capture:${capture === null ? "unknown" : capture};auto-removal-possible:${record.automaticRemovalPossible}`,
      disposition: capture === null || record.automaticRemovalPossible ? "tracked-with-lifecycle-uncertainty" : "tracked" });
    return result;
  };
  EventTarget.prototype.removeEventListener = function (type, listener, options) {
    if (!controlledEvents.has(type)) return native.remove.call(this, type, listener, options);

    const capture = normalizeCapture(options);
    controller.noteListenerRemoveAttempt(type);
    let result: void;
    try { result = native.remove.call(this, type, listener, options); }
    catch (error) { controller.noteListenerRemoveFailure(type); throw error; }

    if (!listener) {
      controller.noteListenerUntrackedRemove(type, capture === null);
      return result;
    }
    const byType = listenerRegistry.get(this);
    const current = byType?.get(type) ?? [];
    const index = capture === null ? -1 : current.findIndex(item =>
      item.listener === listener && item.capture === capture);
    if (index < 0) {
      controller.noteListenerUntrackedRemove(type, capture === null || current.some(item =>
        item.listener === listener && item.capture === null));
      return result;
    }

    const [removed] = current.splice(index, 1);
    if (current.length === 0) byType?.delete(type);
    controller.noteListenerRemove(type);
    controller.ledger.push({ actor: "guard", operation: "listener-remove-returned", key: type,
      ordinal: controller.listenerRemovals,
      valueShape: `capture:${capture};auto-removal-possible:${removed.automaticRemovalPossible};native-api-returns-void`,
      disposition: "ownership-record-retired;callback-cessation-unproven" });
    return result;
  };

  const failEffect = (effect: string) => (..._args: unknown[]): never => controller.fail("forbidden-effect", effect);
  window.fetch = failEffect("fetch") as typeof window.fetch;
  window.open = failEffect("window.open") as typeof window.open;
  const blockedConstructor = (effect: string) => class {
    constructor(..._args: unknown[]) { controller.fail("forbidden-effect", effect); }
  };
  Object.defineProperty(window, "XMLHttpRequest", { configurable: false, get: () => blockedConstructor("XMLHttpRequest") });
  Object.defineProperty(window, "WebSocket", { configurable: false, get: () => blockedConstructor("WebSocket") });
  Object.defineProperty(window, "EventSource", { configurable: false, get: () => blockedConstructor("EventSource") });
  try { Object.defineProperty(navigator, "sendBeacon", { configurable: false, value: failEffect("navigator.sendBeacon") }); }
  catch { controller.fail("guard-installation", "sendBeacon"); }
  try { Object.defineProperty(navigator, "clipboard", { configurable: false, get: () => controller.fail("forbidden-effect", "clipboard") }); }
  catch { controller.fail("guard-installation", "clipboard"); }
  try { Object.defineProperty(navigator, "serviceWorker", { configurable: false, get: () => controller.fail("forbidden-effect", "serviceWorker") }); }
  catch { controller.fail("guard-installation", "serviceWorker"); }
  try {
    Object.defineProperty(Document.prototype, "cookie", { configurable: false,
      get: () => controller.fail("persistent-storage", "document.cookie.read"),
      set: () => controller.fail("persistent-storage", "document.cookie.write") });
  } catch { controller.fail("guard-installation", "document.cookie"); }
  try { Object.defineProperty(window, "indexedDB", { configurable: false, get: () => controller.fail("persistent-storage", "indexedDB") }); }
  catch { controller.fail("guard-installation", "indexedDB"); }
  try { Object.defineProperty(window, "caches", { configurable: false, get: () => controller.fail("persistent-storage", "CacheStorage") }); }
  catch { controller.fail("guard-installation", "CacheStorage"); }

  const routeAllowed = (hash: string) => {
    const route = hash.replace(/^#/, "") || "/";
    if (scenario === "M01") return route === "/login";
    if (scenario === "M02") return route === "/settings";
    return controller.logoutCount === 0 ? route === "/settings" : route === "/login";
  };
  const validateHistory = (method: string, url?: string | URL | null) => {
    controller.assertOpen(`navigation.${method}`);
    const next = url == null ? new URL(location.href) : new URL(String(url), location.href);
    if (next.origin !== ORIGIN || next.pathname !== PATH || next.search !== location.search || !routeAllowed(next.hash)) {
      controller.fail("navigation-policy", method);
    }
    controller.ledger.push({ actor: "application", operation: `navigation.${method}`, key: next.hash,
      ordinal: 1, valueShape: "fixed-route", disposition: "admitted" });
  };
  history.pushState = ((data: unknown, unused: string, url?: string | URL | null) => {
    validateHistory("pushState", url);
    native.pushState(data, unused, url);
    lastAuthorizedHash = location.hash;
  }) as typeof history.pushState;
  history.replaceState = ((data: unknown, unused: string, url?: string | URL | null) => {
    validateHistory("replaceState", url);
    native.replaceState(data, unused, url);
    lastAuthorizedHash = location.hash;
  }) as typeof history.replaceState;
  history.go = ((_delta?: number) => controller.fail("navigation-policy", "history.go")) as typeof history.go;
  history.back = (() => controller.fail("navigation-policy", "history.back")) as typeof history.back;
  history.forward = (() => controller.fail("navigation-policy", "history.forward")) as typeof history.forward;
  // hashchange is observed after location may have changed; this denies app listeners but is not universal navigation prevention.
  addGuardListener(window, "hashchange", ((event: Event) => {
    if (controller.closed) {
      event.preventDefault();
      event.stopImmediatePropagation();
      controller.ledger.push({ actor: "guard", operation: "post-closure-hashchange-observed", key: "hashchange",
        ordinal: controller.ledger.length + 1, valueShape: "post-event;location-may-already-have-changed", disposition: "application-listeners-denied" });
      return;
    }
    if (!routeAllowed(location.hash)) {
      event.preventDefault();
      event.stopImmediatePropagation();
      native.replaceState(null, "", `${PATH}${location.search}${lastAuthorizedHash}`);
      controller.fail("navigation-policy", "hashchange");
    }
    lastAuthorizedHash = location.hash;
  }) as EventListener, true, true);
  addGuardListener(document, "submit", ((event: Event) => {
    event.preventDefault(); event.stopImmediatePropagation();
    if (controller.closed) {
      controller.ledger.push({ actor: "guard", operation: "post-closure-submit-denied", key: "submit",
        ordinal: controller.ledger.length + 1, valueShape: "deny-only;no-application-mutation", disposition: "denied" });
      return;
    }
    controller.fail("disabled-operation", "login-submit");
  }) as EventListener, true, true);
  addGuardListener(document, "click", ((event: Event) => {
    const target = event.target;
    if (!(target instanceof Element)) return;
    const anchor = target.closest("a[href]") as HTMLAnchorElement | null;
    if (!anchor) return;
    if (controller.closed) {
      event.preventDefault(); event.stopImmediatePropagation();
      controller.ledger.push({ actor: "guard", operation: "post-closure-anchor-denied", key: "click",
        ordinal: controller.ledger.length + 1, valueShape: "deny-only;no-application-mutation", disposition: "denied" });
      return;
    }
    const next = new URL(anchor.href, location.href);
    if (next.origin !== ORIGIN || next.pathname !== PATH || next.search !== location.search || !routeAllowed(next.hash)) {
      event.preventDefault(); event.stopImmediatePropagation();
      controller.fail("navigation-policy", "anchor");
    }
  }) as EventListener, true, true);

  addGuardListener(window, "focus", (() => {
    controller.assertOpen("event.focus");
    if (++controller.focusEvents > 12) controller.fail("event-budget", "focus");
  }) as EventListener, true);
  addGuardListener(document, "visibilitychange", (() => {
    controller.assertOpen("event.visibilitychange");
    if (++controller.visibilityEvents > 12) controller.fail("event-budget", "visibilitychange");
  }) as EventListener, true);

  deadlineId = native.setTimeout(() => {
    timerRegistry.delete(deadlineId);
    controller.timerFirings += 1;
    controller.activeTimers = Math.max(0, controller.activeTimers - 1);
    controller.closed = true;
    controller.cleanup();
  }, SESSION_MS);
  timerRegistry.set(deadlineId, { kind: "deadline", delay: SESSION_MS });
  controller.timerRegistrations += 1;
  controller.activeTimers += 1;
  controller.ledger.push({ actor: "guard", operation: "session-start", key: "none", ordinal: 1,
    valueShape: "180000ms", disposition: "admitted" });
  addGuardListener(window, "pagehide", (() => { controller.closed = true; controller.cleanup(); }) as EventListener);
  return controller;
}
