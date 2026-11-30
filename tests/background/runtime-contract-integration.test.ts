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
