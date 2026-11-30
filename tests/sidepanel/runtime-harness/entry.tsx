import React, { Profiler, StrictMode, useEffect, useState } from "react";
import { createRoot } from "react-dom/client";
import { MemoryRouter, useLocation } from "react-router-dom";
import { ApplicationServicesProvider, useApplicationServices } from "../../../entrypoints/sidepanel/contexts/ApplicationServicesContext";
import { AuthProvider } from "../../../entrypoints/sidepanel/contexts/AuthContext";
import { useAuth } from "../../../entrypoints/sidepanel/contexts/AuthContext";
import AppRoutes from "../../../entrypoints/sidepanel/routes/AppRoutes";
import BottomNav from "../../../entrypoints/sidepanel/components/Nav/BottomNav";
import TaskMonitorTab from "../../../entrypoints/sidepanel/components/Automation/TaskMonitorTab";
import AutomationPage from "../../../entrypoints/sidepanel/pages/automation/AutomationPage";

declare global {
  interface Window {
    __runtimeHarness?: any;
    __runtimeHarnessControl?: any;
  }
}

const h = window.__runtimeHarness;
const registrations = { storage: new Map<number, any>(), runtime: new Map<number, any>() };
const counters = {
  storage: { added: 0, removed: 0, delivered: 0, duplicateCleanup: 0 },
  runtime: { added: 0, removed: 0, delivered: 0, duplicateCleanup: 0 },
  timers: { added: {} as Record<string, number>, removed: {} as Record<string, number>, active: {} as Record<string, number> },
  auth: { autoLoginCalls: 0, getStateCalls: 0 },
  services: { getSettingsCalls: 0, getUserInfoCalls: 0 },
  identity: { effectSetup: 0, effectCleanup: 0, sameServiceReference: true, renderCount: 0 },
};
let nextRegistration = 0;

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
    if (typeof keys === "string") return { [keys]: undefined };
    if (Array.isArray(keys)) return Object.fromEntries(keys.map((key: string) => [key, undefined]));
    return {};
  },
  async getValue(_key: string, fallback?: unknown) { return fallback; },
  async set() {}, async setValue() {}, async remove() {}, async clear() {},
  subscribe(callback: Function) { return subscribe("storage", callback); },
  subscribeKey(key: string, callback: Function) { return subscribe("storage", callback, key); },
};

const runtime: any = {
  async sendMessage() { return {}; },
  sendMessageWithCallback(_message: unknown, callback: Function) { callback({}); },
  subscribe(callback: Function) { return subscribe("runtime", callback); },
  getExtensionId() { return "synthetic-extension"; },
  getVersion(fallback = "test") { return fallback; },
  async autoLogin() { counters.auth.autoLoginCalls++; return { status: "anonymous" }; },
  async getState() {
    counters.auth.getStateCalls++;
    return { user: { id: "synthetic-user", name: "Synthetic Harness User" }, isApikeySession: false };
  },
  async getSettings() { counters.services.getSettingsCalls++; return { activatingAutomation: false, scheduleStartTime: "", scheduleEndTime: "", proxy: "system" }; },
  async getUserInfo() { counters.services.getUserInfoCalls++; return { extension_session: { automation: false } }; },
  async getFacebookAccountCache() { return null; }, async cancelTask() {},
  async initializeAfterLogin() {}, async startPeriodicCheck() {}, async setProxy() {},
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

const services: any = {
  extensionStorage: storage,
  extensionCommands: runtime,
  authClient: runtime,
  appStorage: { async getItem() { return null; }, async setItem() {}, async removeItem() {} },
  localStorageService,
  browserTabs: { async getActiveTab() { return null; }, async getTab() { return null; }, async createTab() { return null; } },
  browserProxy: { async getCurrent() { return null; }, async clear() {} },
  browserCookies: { async getAllByDomain() { return []; }, async set() {}, async remove() {} },
  browserScripting: { async executeScript() { return []; } },
  browserRuntime: runtime,
  isChromeExtensionEnvironment: false,
};

const timerHandles = new Map<number, string>();
const realSetInterval = window.setInterval.bind(window);
const realClearInterval = window.clearInterval.bind(window);
const realSetTimeout = window.setTimeout.bind(window);
const realClearTimeout = window.clearTimeout.bind(window);
const trackedDelays = new Set(["5000", "2000", "300"]);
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
  const handle = realSetInterval(handler, timeout, ...args) as unknown as number;
  addTimer(handle, timeout ?? 0);
  return handle;
}) as typeof window.setInterval;
window.clearInterval = ((handle?: number) => {
  if (handle !== undefined) removeTimer(handle);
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

function RoutesScenario() {
  return <><AuthStatus /><AppRoutes /></>;
}

function MountedTree() {
  const [revision, setRevision] = useState(0);
  useEffect(() => { h.ready = true; }, []);
  const scenario = h.scenario;
  const serviceConsumer = scenario === "auth"
    ? <MemoryRouter initialEntries={["/login"]}><AuthProvider><IdentityProbe/><LocationProbe/><AuthStatus/></AuthProvider></MemoryRouter>
    : scenario === "app-routes"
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

const root = createRoot(document.getElementById("root")!);
root.render(<StrictMode><MountedTree /></StrictMode>);

const activeByKind = (kind: "storage" | "runtime") => [...registrations[kind].values()].map((item) => ({ registrationId: item.registrationId, key: item.key ?? null, ownerScenario: item.ownerScenario }));
h.snapshot = () => ({
  counters: structuredClone(counters),
  active: { storage: activeByKind("storage"), runtime: activeByKind("runtime"), timers: { ...counters.timers.active } },
  identity: { sameReference: h.serviceRefs.every((item: unknown) => item === h.serviceRefs[0]), renders: counters.identity.renderCount },
  location: h.location ?? null,
});
h.emitStorage = (changes: any, area = "local") => {
  let delivered = 0;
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
h.unmount = () => root.unmount();
h.restoreTimers = () => {
  window.setInterval = realSetInterval;
  window.clearInterval = realClearInterval;
  window.setTimeout = realSetTimeout;
  window.clearTimeout = realClearTimeout;
};
h.complete = true;
