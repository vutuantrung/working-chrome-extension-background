import { afterEach, describe, expect, it, vi } from "vitest";
import type { ExtensionRuntimePort, RuntimeMessage } from "../../entrypoints/sidepanel/types/BrowserPorts";
import { AuthClient } from "../../entrypoints/sidepanel/application/services/AuthClient";
import { PersonaClient } from "../../entrypoints/sidepanel/application/services/PersonaClient";
import { SocialAccountClient, SocialAccountClientError } from "../../entrypoints/sidepanel/application/services/SocialAccountClient";
import { SocialAccountResourceReader } from "../../entrypoints/sidepanel/application/services/SocialAccountResourceReader";
import { ScreenshotCaptureService } from "../../entrypoints/sidepanel/application/services/ScreenshotCaptureService";
import { ExtensionCommandService } from "../../entrypoints/sidepanel/application/services/ExtensionCommandService";
import { ExternalServiceClient } from "../../entrypoints/sidepanel/application/services/ExternalServiceClient";
import { ChromeExtensionStorageAdapter } from "../../entrypoints/sidepanel/infrastructure/chrome/ChromeExtensionStorageAdapter";
import { ChromeAppStorageAdapter } from "../../entrypoints/sidepanel/infrastructure/chrome/ChromeAppStorageAdapter";
import { getLanguage, setLanguage, translate } from "../../entrypoints/sidepanel/helpers/i18n";
import { resolveEffectiveProxy } from "../../entrypoints/sidepanel/utils/resolveEffectiveProxy";

function runtime(response: unknown): ExtensionRuntimePort & { sendMessage: ReturnType<typeof vi.fn> } {
  return {
    sendMessage: vi.fn(<T = any>(_message: RuntimeMessage): Promise<T> => Promise.resolve(response as T)),
    sendMessageWithCallback: vi.fn(), subscribe: vi.fn(() => () => {}),
    getExtensionId: () => "synthetic-extension", getVersion: () => "test",
  };
}

afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); });

describe("business service contracts", () => {
  it("preserves auth envelopes and validates session end/recovery outcomes", async () => {
    const user = { id: "user-fixture" } as any;
    const rt = runtime({ success: true, data: { user, isApikeySession: true, extensionConfig: null, configurationUnavailable: false } });
    const auth = new AuthClient(rt);
    expect((await auth.loginByApiKey("synthetic-key", "synthetic-extension")).user).toBe(user);
    expect(rt.sendMessage).toHaveBeenCalledWith({ type: "AUTH_LOGIN_BY_API_KEY", inputs: { apiKey: "synthetic-key", extensionId: "synthetic-extension" } });
    rt.sendMessage.mockResolvedValueOnce({ success: true, data: { cleared: false } });
    await expect(auth.logout("synthetic-extension")).rejects.toThrow("did not acknowledge");
    rt.sendMessage.mockResolvedValueOnce({ success: true, data: { status: "signed_out", snapshotPreserved: true } });
    await expect(auth.recoverSession("synthetic-extension")).resolves.toEqual({ status: "signed_out", snapshotPreserved: true });
  });

  it("turns an unresolved auth request into the existing timeout error", async () => {
    vi.useFakeTimers();
    const auth = new AuthClient(runtime(new Promise(() => {})), 5);
    const rejected = expect(auth.autoLogin("synthetic-extension")).rejects.toThrow("Authentication request timed out");
    await vi.advanceTimersByTimeAsync(5);
    await rejected;
  });

  it("validates persona activation and resource completion acknowledgements", async () => {
    const state = { status: "active", selectedPersonaId: "persona-fixture", revision: 4 } as any;
    const rt = runtime({ success: true, data: state });
    const client = new PersonaClient(rt);
    await expect(client.activate("persona-fixture", 3)).resolves.toEqual(state);
    expect(rt.sendMessage).toHaveBeenCalledWith({ type: "PERSONA_ACTIVATE", inputs: { personaId: "persona-fixture", expectedRevision: 3 } });
    rt.sendMessage.mockResolvedValueOnce({ success: true, data: { ...state, resourceSetupPending: true } });
    await expect(client.completeSwitchResources("persona-fixture", 4)).rejects.toThrow("Resource setup not acknowledged");
  });

  it("validates and allowlists social summaries, platform and refresh revision", async () => {
    const account = { accountId: "acct-fixture", platform: "facebook", status: "active", hasCookies: true, hasProxy: false, secret: "must-not-escape" };
    const source = { type: "persona", userId: "user-fixture", sessionId: "session-fixture", personaId: "persona-fixture" };
    const state = { success: true, data: { source, accounts: [account], status: "cached", revision: 2, refreshedAt: 10 } };
    const rt = runtime(state);
    const client = new SocialAccountClient(rt);
    const result = await client.getState("facebook");
    expect(rt.sendMessage).toHaveBeenCalledWith({ type: "SOCIAL_ACCOUNT_GET_STATE", inputs: { platform: "facebook" } });
    expect(result.accounts[0]).not.toHaveProperty("secret");
    rt.sendMessage.mockResolvedValueOnce({ success: true, data: { ...state.data, revision: 3 } });
    expect((await client.refresh()).revision).toBe(3);
    await expect(client.getState("not-platform" as any)).rejects.toMatchObject({ code: "UNSUPPORTED_PLATFORM" });
  });

  it("reports social account timeouts with a stable code", async () => {
    vi.useFakeTimers();
    const client = new SocialAccountClient(runtime(new Promise(() => {})), 5);
    const rejected = expect(client.getState()).rejects.toMatchObject({ code: "REQUEST_TIMEOUT" });
    await vi.advanceTimersByTimeAsync(5);
    await rejected;
  });

  it("rejects stale credential resource catalogs and returns only matching resources", async () => {
    const state: any = { source: { type: "persona", userId: "u", sessionId: "s", personaId: "p" }, accounts: [{ accountId: "a", platform: "facebook", status: "active", hasCookies: true, hasProxy: false }], status: "cached", revision: 2, refreshedAt: 10 };
    const rt = runtime({ success: true, data: state });
    const resource = { account_id: "a", platform: "facebook", status: "active", cookies: [{ name: "sid" }], proxy: null };
    const storage: any = { get: vi.fn(async () => ({ socialAccountCatalog: { ...state, accounts: [resource] } })) };
    const reader = new SocialAccountResourceReader(new SocialAccountClient(rt), storage);
    await expect(reader.read()).resolves.toEqual([resource]);
    rt.sendMessage.mockResolvedValueOnce({ success: true, data: { ...state, revision: 3 } });
    await expect(reader.read()).rejects.toMatchObject({ code: "ACCOUNT_SOURCE_CHANGED" });
  });

  it("preserves request-time target and rejects unsafe tabs before remote initialization", async () => {
    const tab = { id: 7, windowId: 9, url: "https://example.invalid", status: "complete" };
    const tabs: any = { getActiveTab: vi.fn(async () => tab) };
    const rt = runtime({ success: true });
    const evidence = new (await import("../../entrypoints/sidepanel/application/services/EvidenceClient")).EvidenceClient(rt);
    const service = new ScreenshotCaptureService(tabs, evidence, true);
    expect(await service.begin("case-fixture")).toEqual({ success: true });
    expect(rt.sendMessage).toHaveBeenCalledWith({ type: "EVIDENCE_BEGIN_CAPTURE", inputs: { caseId: "case-fixture", target: { tabId: 7, windowId: 9 } } });
    tabs.getActiveTab.mockResolvedValueOnce({ ...tab, url: "chrome://settings" });
    expect((await service.begin("case-fixture")).success).toBe(false);
    expect(rt.sendMessage).toHaveBeenCalledTimes(1);
  });

  it("propagates runtime transport failure and makes Preview non-native", async () => {
    const failure = new Error("synthetic injection failure");
    const tab = { id: 7, windowId: 9, url: "https://example.invalid", status: "complete" };
    const tabs: any = { getActiveTab: vi.fn(async () => tab) };
    const rt = runtime(null);
    rt.sendMessage.mockRejectedValueOnce(failure);
    const evidence = new (await import("../../entrypoints/sidepanel/application/services/EvidenceClient")).EvidenceClient(rt);
    const service = new ScreenshotCaptureService(tabs, evidence, true);

    await expect(service.begin("case-fixture")).rejects.toBe(failure);
    const preview = new ScreenshotCaptureService(tabs, evidence, false);
    expect(await preview.begin("case-fixture")).toMatchObject({ success: false });
    expect(rt.sendMessage).toHaveBeenCalledTimes(1);
  });

  it("keeps extension commands and external service legacy envelopes", async () => {
    const rt = runtime({ success: true, data: { ok: true } });
    const commands = new ExtensionCommandService(rt);
    await commands.saveSettings({ proxy: { host: "synthetic.invalid" } });
    expect(rt.sendMessage.mock.calls.slice(0, 2).map(([message]) => message)).toEqual([
      { type: "SET_SETTINGS", inputs: { data: { proxy: { host: "synthetic.invalid" } } } },
      { type: "SET_PROXY", inputs: { extension_proxy: { host: "synthetic.invalid" } } },
    ]);
    const external = new ExternalServiceClient(rt);
    await external.request("getPersonas", { page: 1 });
    expect(rt.sendMessage).toHaveBeenLastCalledWith({ type: "CALL_EXTERNAL_SERVICE", inputs: { serviceName: "getPersonas", body: { page: 1 } } });
  });

  it("keeps required proxy acknowledgement behavior and ignores non-required failures", async () => {
    const rt = runtime({ success: false, code: "PROXY_APPLY_FAILED" });
    const commands = new ExtensionCommandService(rt);

    await expect(commands.setProxy({ host: "proxy.synthetic.invalid", port: "8080" }, false)).resolves.toBeUndefined();
    await expect(commands.setProxy({ host: "proxy.synthetic.invalid", port: "8080" }, true))
      .rejects.toThrow("Proxy setup not acknowledged");
    expect(rt.sendMessage).toHaveBeenCalledTimes(2);
    expect(rt.sendMessage).toHaveBeenNthCalledWith(1, {
      type: "SET_PROXY",
      inputs: { extension_proxy: { host: "proxy.synthetic.invalid", port: "8080" } },
    });
  });

  it("awaits and validates the bounded automation persistence acknowledgement", async () => {
    const rt = runtime({ success: true });
    const commands = new ExtensionCommandService(rt);
    await commands.setAutomationEnabled(false);
    expect(rt.sendMessage).toHaveBeenCalledWith({
      type: "SET_AUTOMATION_ENABLED",
      inputs: { enabled: false },
    });

    rt.sendMessage.mockResolvedValueOnce({ success: false, code: "STORAGE_WRITE_FAILED" });
    await expect(commands.setAutomationEnabled(true)).rejects.toThrow("Automation setting was not saved");
    rt.sendMessage.mockRejectedValueOnce(new Error("synthetic transport detail"));
    await expect(commands.setAutomationEnabled(true)).rejects.toThrow("Automation setting was not saved");
  });

  it("preserves proxy precedence for extension-config and persona modes", () => {
    const config = { host: "config.synthetic.invalid", port: 8080 };
    const account = { host: "account.synthetic.invalid", port: 8081 };
    const persona = { host: "persona.synthetic.invalid", port: 8082 };
    expect(resolveEffectiveProxy({ hasExtensionConfig: true, extensionProxy: config, extensionAccountProxy: account }))
      .toEqual({ effective: account, source: "account" });
    expect(resolveEffectiveProxy({ hasExtensionConfig: true, extensionProxy: config }))
      .toEqual({ effective: config, source: "extension" });
    expect(resolveEffectiveProxy({ hasExtensionConfig: false, personaProxy: persona, personaAccountProxy: account }))
      .toEqual({ effective: account, source: "account" });
    expect(resolveEffectiveProxy({ hasExtensionConfig: false, personaProxy: persona }))
      .toEqual({ effective: persona, source: "persona" });
  });
});

describe("storage and preference compatibility", () => {
  it("preserves extension local area keys and change subscription cleanup", async () => {
    const listeners = new Set<Function>();
    const local = { get: vi.fn(async (key: string) => ({ [key]: "value" })), set: vi.fn(async () => {}), remove: vi.fn(async () => {}), clear: vi.fn(async () => {}) };
    vi.stubGlobal("chrome", { storage: { local, onChanged: { addListener: (fn: Function) => listeners.add(fn), removeListener: (fn: Function) => listeners.delete(fn) } } });
    const adapter = new ChromeExtensionStorageAdapter();
    await expect(adapter.getValue("apikey")).resolves.toBe("value");
    await adapter.setValue("activeProxy", { host: "synthetic.invalid" });
    expect(local.set).toHaveBeenCalledWith({ activeProxy: { host: "synthetic.invalid" } });
    const changes = vi.fn();
    const unsubscribe = adapter.subscribeKey("apikey", changes);
    [...listeners][0]({ apikey: { oldValue: "old", newValue: "new" } }, "sync");
    [...listeners][0]({ apikey: { oldValue: "old", newValue: "new" } }, "local");
    expect(changes).toHaveBeenCalledTimes(1);
    unsubscribe();
    expect(listeners.size).toBe(0);
  });

  it("retains app local: prefix normalization", async () => {
    const local = { get: vi.fn(async () => ({ activePersona: "p" })), set: vi.fn(async () => {}), remove: vi.fn(async () => {}) };
    vi.stubGlobal("chrome", { storage: { local } });
    const adapter = new ChromeAppStorageAdapter();
    await expect(adapter.getItem("local:activePersona")).resolves.toBe("p");
    await adapter.setItem("local:personaProxy", { host: "synthetic.invalid" });
    expect(local.get).toHaveBeenCalledWith("activePersona");
    expect(local.set).toHaveBeenCalledWith({ personaProxy: { host: "synthetic.invalid" } });
  });

  it("persists language in the existing shared JSON key and updates document language", () => {
    const data = new Map<string, string>();
    const storage = { getItem: (key: string) => data.get(key) ?? null, setItem: (key: string, value: string) => data.set(key, value) };
    const events: Event[] = [];
    vi.stubGlobal("localStorage", storage);
    vi.stubGlobal("document", { documentElement: { lang: "en" } });
    vi.stubGlobal("window", { dispatchEvent: (event: Event) => { events.push(event); } });
    expect(getLanguage()).toBe("en");
    setLanguage("vi");
    expect(JSON.parse(data.get("hydra:ui-preferences")!)).toEqual({ language: "vi" });
    expect(document.documentElement.lang).toBe("vi");
    expect(translate("vi", "settings")).not.toBe(translate("en", "settings"));
    expect(events).toHaveLength(1);
  });
});
