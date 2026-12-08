import { afterEach, describe, expect, it, vi } from "vitest";

const apiMocks = vi.hoisted(() => ({
  login: vi.fn(),
  postCaseImages: vi.fn(),
}));

vi.mock("../../entrypoints/background/infrastructure/api", () => ({
  default: {
    extensionUser: { login: apiMocks.login },
    persona: {}, socialAccount: {}, proxy: {}, profileCase: { postCaseImages: apiMocks.postCaseImages }, sourceMember: {},
  },
}));

import { createRunTimeOnMessageHandler } from "../../entrypoints/background/handlers/extension/runtimeHandler";
import type { ApplicationServices } from "../../entrypoints/background/application-services";
import { StorageService } from "../../entrypoints/background/services/storage.services";
import { BrowserApplicationStorageApi } from "../../entrypoints/background/services/storage.api";
import { AuthClient } from "../../entrypoints/sidepanel/application/services/AuthClient";
import { ExternalServiceClient } from "../../entrypoints/sidepanel/application/services/ExternalServiceClient";
import type { ExtensionRuntimePort, RuntimeMessage } from "../../entrypoints/sidepanel/types/BrowserPorts";

type RoundTrip<T> = { value: T; count: number; channelOpen: boolean };

function makeRuntime(services: ApplicationServices) {
  const listener = createRunTimeOnMessageHandler(services);
  const requests: RuntimeMessage[] = [];
  const responses: Array<{ count: number; channelOpen: boolean }> = [];
  const responseValues: unknown[] = [];
  let duplicateResponses = 0;
  const roundTrip = <T>(message: RuntimeMessage, deadlineMs = 250): Promise<RoundTrip<T>> => new Promise((resolve, reject) => {
    requests.push(message);
    let count = 0;
    let settled = false;
    let invocationComplete = false;
    let channelOpen = false;
    const pendingResponses: unknown[] = [];
    const acceptResponse = (response: unknown) => {
      count += 1;
      if (count > 1) {
        duplicateResponses += 1;
        if (!settled) {
          settled = true;
          clearTimeout(timer);
          reject(new Error("Synthetic runtime sent duplicate responses"));
        }
        return;
      }
      settled = true;
      clearTimeout(timer);
      responseValues.push(response);
      responses.push({ count, channelOpen });
      resolve({ value: response as T, count, channelOpen });
    };
    const timer = setTimeout(() => {
      if (!settled) {
        settled = true;
        reject(new Error("Synthetic runtime response deadline exceeded"));
      }
    }, deadlineMs);
    channelOpen = listener(message as Parameters<typeof listener>[0], {} as chrome.runtime.MessageSender, response => {
      if (!invocationComplete) pendingResponses.push(response);
      else acceptResponse(response);
    });
    invocationComplete = true;
    pendingResponses.forEach(acceptResponse);
  });
  const port: ExtensionRuntimePort = {
    sendMessage: async <T>(message: RuntimeMessage) => (await roundTrip<T>(message)).value,
    sendMessageWithCallback: () => { throw new Error("Callback transport is outside this request-response test"); },
    subscribe: () => () => undefined,
    getExtensionId: () => "synthetic-extension",
    getVersion: fallback => fallback ?? "0.0.0",
  };
  return { roundTrip, port, requests, responses, responseValues, duplicateResponses: () => duplicateResponses };
}

function services(storage: unknown): ApplicationServices {
  return {
    http: { getHttpInstance: () => ({}) } as ApplicationServices["http"],
    storage: storage as ApplicationServices["storage"],
  };
}

afterEach(() => vi.clearAllMocks());

describe("focused runtime contracts through production dispatcher", () => {
  it("accepts SET_PROXY only from the internal Sidepanel extension document", async () => {
    vi.stubGlobal("chrome", {
      runtime: { id: "synthetic-extension", getURL: (path: string) => `chrome-extension://synthetic-extension${path}` },
    });
    const handleProxy = vi.fn(async (_message, respond) => respond({ success: true }));
    const proxyServices = {
      http: { getHttpInstance: () => ({}) },
      proxy: { handleProxy },
    } as unknown as ApplicationServices;
    const listener = createRunTimeOnMessageHandler(proxyServices);
    const message = { type: "SET_PROXY", inputs: { extension_proxy: { host: "proxy.synthetic.invalid", port: "8080" } } } as any;
    const send = (sender: Partial<chrome.runtime.MessageSender>) => new Promise<unknown>(resolve => {
      listener(message, sender as chrome.runtime.MessageSender, resolve);
    });

    await expect(send({ id: "synthetic-extension", url: "chrome-extension://synthetic-extension/sidepanel.html" }))
      .resolves.toEqual({ success: true });
    expect(handleProxy).toHaveBeenCalledOnce();
    handleProxy.mockClear();
    await expect(send({ id: "synthetic-extension", url: "chrome-extension://synthetic-extension/content.js", tab: { id: 7 } as any }))
      .resolves.toMatchObject({ success: false, code: "NOT_AUTHORIZED" });
    await expect(send({ id: "synthetic-extension", url: "chrome-extension://synthetic-extension/popup.html" }))
      .resolves.toMatchObject({ success: false, code: "NOT_AUTHORIZED" });
    await expect(send({ id: "synthetic-extension", url: "chrome-extension://synthetic-extension/sidepanel.html", tab: { id: 7 } as any }))
      .resolves.toMatchObject({ success: false, code: "NOT_AUTHORIZED" });
    await expect(send({ id: "other-extension", url: "chrome-extension://other-extension/sidepanel.html" }))
      .resolves.toMatchObject({ success: false, code: "NOT_AUTHORIZED" });
    expect(handleProxy).not.toHaveBeenCalled();
    vi.unstubAllGlobals();
  });

  it("authorizes only the Sidepanel automation command and rejects malformed input without writes", async () => {
    vi.stubGlobal("chrome", {
      runtime: { id: "synthetic-extension", getURL: (path: string) => `chrome-extension://synthetic-extension${path}` },
    });
    const setAutomationEnabled = vi.fn(async (_enabled: boolean) => undefined);
    const listener = createRunTimeOnMessageHandler(services({ setAutomationEnabled }));
    const send = (message: unknown, sender: Partial<chrome.runtime.MessageSender>) => new Promise<unknown>(resolve => {
      listener(message as any, sender as chrome.runtime.MessageSender, resolve);
    });
    const trusted = { id: "synthetic-extension", url: "chrome-extension://synthetic-extension/sidepanel.html" };

    await expect(send({ type: "SET_AUTOMATION_ENABLED", inputs: { enabled: true } }, trusted))
      .resolves.toEqual({ success: true });
    await expect(send({ type: "SET_AUTOMATION_ENABLED", inputs: { enabled: false } }, trusted))
      .resolves.toEqual({ success: true });
    expect(setAutomationEnabled.mock.calls.map(([enabled]) => enabled)).toEqual([true, false]);

    for (const sender of [
      { id: "other-extension", url: "chrome-extension://other-extension/sidepanel.html" },
      { id: "synthetic-extension", url: "chrome-extension://synthetic-extension/popup.html" },
      { ...trusted, tab: { id: 8 } as any },
    ]) {
      await expect(send({ type: "SET_AUTOMATION_ENABLED", inputs: { enabled: true } }, sender))
        .resolves.toEqual({ success: false, code: "NOT_AUTHORIZED" });
    }
    for (const inputs of [undefined, {}, { enabled: "true" }, { enabled: true, key: "settings" }]) {
      await expect(send({ type: "SET_AUTOMATION_ENABLED", inputs }, trusted))
        .resolves.toEqual({ success: false, code: "INVALID_INPUT" });
    }
    await expect(send({ type: "SET_AUTOMATION_ENABLED", inputs: { enabled: true }, key: "automationByUser" }, trusted))
      .resolves.toEqual({ success: false, code: "INVALID_INPUT" });
    expect(setAutomationEnabled).toHaveBeenCalledTimes(2);
    vi.unstubAllGlobals();
  });

  it("waits for exact-key StorageService persistence and returns bounded failure", async () => {
    vi.stubGlobal("chrome", {
      runtime: { id: "synthetic-extension", getURL: (path: string) => `chrome-extension://synthetic-extension${path}` },
    });
    let finishWrite!: () => void;
    const get = vi.fn(async () => ({ automationByUser: false }));
    const set = vi.fn(() => new Promise<void>(resolve => { finishWrite = resolve; }));
    const storage = new StorageService(new BrowserApplicationStorageApi({ get, set } as any));
    const listener = createRunTimeOnMessageHandler(services(storage));
    const sender = { id: "synthetic-extension", url: "chrome-extension://synthetic-extension/sidepanel.html" } as chrome.runtime.MessageSender;
    let response: unknown;
    listener({ type: "SET_AUTOMATION_ENABLED", inputs: { enabled: true } } as any, sender, value => { response = value; });
    await Promise.resolve();
    await Promise.resolve();
    expect(get).not.toHaveBeenCalled();
    expect(set).toHaveBeenCalledWith({ automationByUser: true });
    expect(response).toBeUndefined();
    finishWrite();
    await vi.waitFor(() => expect(response).toEqual({ success: true }));
    expect(storage.getCachedStorage()).toEqual({ automationByUser: true });

    const secret = "synthetic-storage-error-detail";
    const failedStorage = new StorageService(new BrowserApplicationStorageApi({
      get: vi.fn(async () => ({ automationByUser: true })),
      set: vi.fn(async () => { throw new Error(secret); }),
    } as any));
    const failed = createRunTimeOnMessageHandler(services(failedStorage));
    await new Promise<void>(resolve => failed(
      { type: "SET_AUTOMATION_ENABLED", inputs: { enabled: false } } as any,
      sender,
      value => { expect(value).toEqual({ success: false, code: "STORAGE_WRITE_FAILED" }); resolve(); },
    ));
    expect(failedStorage.getCachedStorage()).toEqual({});
    vi.unstubAllGlobals();
  });

  it("passes external service success unchanged and preserves upload acknowledgement", async () => {
    const { port, requests, responses, duplicateResponses, roundTrip } = makeRuntime(services(undefined));
    const client = new ExternalServiceClient(port, 500);
    const upstream = { data: { session: "synthetic" } };
    apiMocks.login.mockResolvedValueOnce(upstream);

    await expect(client.request("login", { username: "sample", password: "value", extensionId: "ext" })).resolves.toEqual(upstream);
    expect(responses.at(-1)).toEqual({ count: 1, channelOpen: true });
    expect(duplicateResponses()).toBe(0);
    expect(apiMocks.login).toHaveBeenCalledWith({}, "sample", "value", "ext");
    expect(requests[0]).toEqual({ type: "CALL_EXTERNAL_SERVICE", inputs: {
      serviceName: "login", body: { username: "sample", password: "value", extensionId: "ext" },
    } });

    apiMocks.postCaseImages.mockResolvedValueOnce(true);
    await expect(client.request("postCaseImages", { profileCaseId: "case", dataUrls: [], metadata: {} })).resolves.toBe(true);
    expect(apiMocks.postCaseImages).toHaveBeenCalledWith({}, "case", [], {});
    expect(requests[1]).toEqual({ type: "CALL_EXTERNAL_SERVICE", inputs: {
      serviceName: "postCaseImages", body: { profileCaseId: "case", dataUrls: [], metadata: {} },
    } });

    const unknown = await roundTrip<unknown>({ type: "CALL_EXTERNAL_SERVICE", inputs: { serviceName: "unknown", body: {} } });
    expect(unknown.value).toBeNull();
    expect(unknown.count).toBe(1);
  });

  it("returns a bounded, redacted failure for an upstream rejection exactly once", async () => {
    const observedUnhandled: unknown[] = [];
    const observe = (reason: unknown) => observedUnhandled.push(reason);
    const sentinel = "async-synthetic-secret-sentinel";
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => undefined);
    process.on("unhandledRejection", observe);
    try {
      const { port, responses, responseValues, duplicateResponses } = makeRuntime(services(undefined));
      const client = new ExternalServiceClient(port, 500);
      apiMocks.login.mockRejectedValueOnce(new Error(`token=${sentinel}&url=https://example.invalid/?key=${sentinel}`));

      await expect(client.request("login", { username: "sample", password: "private", extensionId: "ext" }))
        .rejects.toThrow("Background service request failed");
      expect(responses.at(-1)).toEqual({ count: 1, channelOpen: true });
      expect(duplicateResponses()).toBe(0);
      expect(responseValues[0]).toEqual({ success: false, error: "External service request failed" });
      expect(JSON.stringify(responseValues)).not.toContain(sentinel);
      expect(JSON.stringify(errorSpy.mock.calls)).not.toContain(sentinel);
      await new Promise(resolve => setTimeout(resolve, 0));
      expect(observedUnhandled).toEqual([]);
    } finally {
      process.off("unhandledRejection", observe);
      errorSpy.mockRestore();
    }
  });

  it("redacts a synchronous external dispatch throw and responds exactly once", async () => {
    const { port, responses, responseValues, duplicateResponses } = makeRuntime(services(undefined));
    const client = new ExternalServiceClient(port, 500);
    const sentinel = "synthetic-secret-sentinel";
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => undefined);
    apiMocks.login.mockImplementationOnce(() => { throw new Error(sentinel); });

    try {
      await expect(client.request("login", { username: "sample", password: "synthetic", extensionId: "ext" }))
        .rejects.toThrow("Background service request failed");
      expect(responses).toEqual([{ count: 1, channelOpen: true }]);
      expect(duplicateResponses()).toBe(0);
      expect(responseValues).toEqual([{ success: false, error: "External service request failed" }]);
      expect(JSON.stringify(responseValues)).not.toContain(sentinel);
      expect(JSON.stringify(errorSpy.mock.calls)).not.toContain(sentinel);
    } finally {
      errorSpy.mockRestore();
    }
  });

  it("round-trips auth state success and handler failure in the auth envelope", async () => {
    const successfulStorage = {
      getStorageByKeys: vi.fn().mockResolvedValue({ user: null, isApikeySession: true }),
    };
    const successTransport = makeRuntime(services(successfulStorage));
    const auth = new AuthClient(successTransport.port, 500);
    await expect(auth.getState()).resolves.toEqual({ user: null, isApikeySession: false });
    const success = await successTransport.roundTrip({ type: "AUTH_GET_STATE" });
    expect(success.value).toEqual({ success: true, data: { user: null, isApikeySession: false } });
    expect(success.count).toBe(1);
    expect(success.channelOpen).toBe(true);
    expect(successTransport.duplicateResponses()).toBe(0);
    expect(successTransport.requests[0]).toEqual({ type: "AUTH_GET_STATE" });

    const failedStorage = { getStorageByKeys: vi.fn().mockRejectedValue(new Error("synthetic storage failure")) };
    const failureTransport = makeRuntime(services(failedStorage));
    await expect(new AuthClient(failureTransport.port, 500).getState())
      .rejects.toThrow("Unable to restore authentication state");
    const failure = await failureTransport.roundTrip({ type: "AUTH_GET_STATE" });
    expect(failure.value).toEqual({ success: false, error: "Unable to restore authentication state", code: "AUTH_STATE_UNAVAILABLE" });
    expect(failure.count).toBe(1);
    expect(failure.channelOpen).toBe(true);
    expect(failureTransport.duplicateResponses()).toBe(0);
  });
});
