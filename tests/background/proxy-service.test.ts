import { afterEach, describe, expect, it, vi } from "vitest";
import { handleInitializeAfterLogin } from "../../entrypoints/background/handlers/extension/systemHandlers";
import { SyncService } from "../../entrypoints/background/services/sync.services";
import { ProxyService } from "../../entrypoints/background/services/proxy.services";

function makeProxyService(setOrClear: () => Promise<void>) {
  const browserProxyApi = {
    getProxySettings: () => ({ get: vi.fn(async () => ({ value: { mode: "system" } })) }),
    set: vi.fn(setOrClear),
    clear: vi.fn(setOrClear),
  };
  const storageService = {
    getStorageByKeys: vi.fn(async () => ({ proxyHealthV2: undefined })),
    getCachedStorage: () => ({}),
    setStorageCached: vi.fn(async (_patch?: Record<string, unknown>) => undefined),
    getStorageCachedByKeys: vi.fn(async () => ({ settings: undefined })),
  };
  const service = new ProxyService(browserProxyApi as any, storageService as any);
  vi.spyOn(service, "checkProxyStatus").mockResolvedValue(undefined);
  return { service, browserProxyApi, storageService };
}

const command = (extension_proxy: unknown) => ({
  type: "SET_PROXY",
  inputs: { extension_proxy },
}) as any;

afterEach(() => {
  vi.clearAllTimers();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

const PROBE_TEST_PROXY = { host: "probe.synthetic.invalid", port: 8080 };
const PROBE_TEST_URL = "https://www.google.com/generate_204";

function makeProxyHealthProbe(fetchMock: ReturnType<typeof vi.fn>, initialFailures = 0) {
  const values: Record<string, any> = {
    proxyHealth: { state: "ok", consecutiveFailures: initialFailures },
  };
  const browserProxyApi = {
    getProxySettings: () => ({ get: vi.fn(async () => ({
      value: {
        mode: "fixed_servers",
        rules: {
          proxyForHttp: { host: PROBE_TEST_PROXY.host, port: PROBE_TEST_PROXY.port },
          proxyForHttps: { host: PROBE_TEST_PROXY.host, port: PROBE_TEST_PROXY.port },
        },
      },
      levelOfControl: "controlled_by_this_extension",
    })) }),
    set: vi.fn(async () => undefined),
    clear: vi.fn(async () => undefined),
  };
  const storageService = {
    getStorageByKeys: vi.fn(async (keys: string[]) => Object.fromEntries(keys.map(key => [key, values[key]]))),
    getCachedStorage: () => values,
    setStorageCached: vi.fn(async (patch: Record<string, unknown>) => { Object.assign(values, patch); }),
    getStorageCachedByKeys: vi.fn(async () => ({ settings: undefined })),
  };

  // ProxyService reads fetch only when a probe starts; install the synthetic boundary before construction.
  vi.stubGlobal("fetch", fetchMock);
  const service = new ProxyService(browserProxyApi as any, storageService as any);
  return { service, values, browserProxyApi, storageService };
}

async function startProxyHealthProbe(service: ProxyService): Promise<void> {
  await service.setProxy(PROBE_TEST_PROXY, undefined);
  for (let i = 0; i < 30; i += 1) await Promise.resolve();
}

describe("Background proxy command completion", () => {
  it("preserves overlapping native call order and responses while publishing conflict as unknown", async () => {
    let finishSet!: () => void;
    let finishClear!: () => void;
    const setPending = new Promise<void>(resolve => { finishSet = resolve; });
    const clearPending = new Promise<void>(resolve => { finishClear = resolve; });
    const { service, browserProxyApi, storageService } = makeProxyService(async () => undefined);
    const nativeOrder: string[] = [];
    browserProxyApi.set.mockImplementation(() => { nativeOrder.push("set"); return setPending; });
    browserProxyApi.clear.mockImplementation(() => { nativeOrder.push("clear"); return clearPending; });
    const setResponses: unknown[] = [];
    const clearResponses: unknown[] = [];

    const setOperation = service.handleProxy(command({ host: "a.synthetic.invalid", port: 80 }), response => setResponses.push(response));
    await vi.waitFor(() => expect(browserProxyApi.set).toHaveBeenCalledOnce());
    const clearOperation = service.handleProxy(command("system"), response => clearResponses.push(response));
    await vi.waitFor(() => expect(browserProxyApi.clear).toHaveBeenCalledOnce());
    expect(nativeOrder).toEqual(["set", "clear"]);
    expect(setResponses).toEqual([]);
    expect(clearResponses).toEqual([]);

    finishClear();
    await clearOperation;
    expect(clearResponses).toEqual([expect.objectContaining({ success: true })]);
    expect(setResponses).toEqual([]);
    finishSet();
    await setOperation;
    expect(setResponses).toEqual([expect.objectContaining({ success: true })]);
    const healthWrites = storageService.setStorageCached.mock.calls
      .map(([patch]) => patch?.proxyHealthV2)
      .filter(Boolean);
    expect(healthWrites.some((state: any) => state.desired.requirement === "unknown" && state.desired.reason === "intent_conflict")).toBe(true);
  });

  it("keeps a SET_PROXY intent pending through mirror writes before allowing conflict recovery", async () => {
    let releaseSettingsRead!: (value: unknown) => void;
    const heldSettingsRead = new Promise(resolve => { releaseSettingsRead = resolve; });
    const { service, browserProxyApi, storageService } = makeProxyService(async () => undefined);
    storageService.setStorageCached.mockImplementation(async (patch?: Record<string, unknown>) => {
      if (patch?.proxyHealthV2) return;
    });
    storageService.getStorageCachedByKeys
      .mockImplementationOnce(() => heldSettingsRead as any)
      .mockResolvedValue({ settings: undefined } as any);
    const setResponses: unknown[] = [];
    const clearResponses: unknown[] = [];
    const setOperation = service.handleProxy(command({ host: "a.synthetic.invalid", port: 80 }), response => setResponses.push(response));
    await vi.waitFor(() => expect(storageService.getStorageCachedByKeys).toHaveBeenCalledOnce());
    const clearOperation = service.handleProxy(command("system"), response => clearResponses.push(response));
    await clearOperation;
    expect(browserProxyApi.set).toHaveBeenCalledOnce();
    expect(browserProxyApi.clear).toHaveBeenCalledOnce();
    expect(setResponses).toEqual([]);
    expect(clearResponses).toEqual([expect.objectContaining({ success: true })]);
    releaseSettingsRead({ settings: undefined });
    await setOperation;
    expect(setResponses).toEqual([expect.objectContaining({ success: true })]);
    const latestHealth = storageService.setStorageCached.mock.calls
      .map(([patch]) => patch?.proxyHealthV2)
      .filter(Boolean)
      .at(-1);
    expect(latestHealth).toMatchObject({ desired: { requirement: "unknown", reason: "intent_conflict" } });
  });

  it("coalesces concurrent passive health reconciliations", async () => {
    let release!: (value: unknown) => void;
    const pendingSettings = new Promise(resolve => { release = resolve; });
    const settingsGet = vi.fn(() => pendingSettings);
    const storageService = {
      getStorageByKeys: vi.fn(async () => ({ proxyHealthV2: undefined })),
      getCachedStorage: () => ({}),
      setStorageCached: vi.fn(async () => undefined),
    };
    const service = new ProxyService({ getProxySettings: () => ({ get: settingsGet }) } as any, storageService as any);
    const first = service.checkProxyStatus();
    const second = service.checkProxyStatus();
    expect(second).toBe(first);
    release({ value: { mode: "system" }, levelOfControl: "controlled_by_this_extension" });
    await Promise.all([first, second]);
    expect(settingsGet).toHaveBeenCalledOnce();
  });

  it.each([
    { retryStatus: 204, expectedState: "ok", expectedFailures: 0, expectedReason: "alarm_check_ok" },
    { retryStatus: 503, expectedState: "error", expectedFailures: 2, expectedReason: "alarm_check_bad_status" },
  ])("keeps the existing one-retry sequence with retry status $retryStatus", async ({ retryStatus, expectedState, expectedFailures, expectedReason }) => {
    vi.useFakeTimers();
    const originalFetch = globalThis.fetch;
    const values: Record<string, any> = { proxyHealth: { state: "ok", consecutiveFailures: 0 } };
    const storageService = {
      getStorageByKeys: vi.fn(async (keys: string[]) => Object.fromEntries(keys.map(key => [key, values[key]]))),
      getCachedStorage: () => values,
      setStorageCached: vi.fn(async (patch: Record<string, any>) => { Object.assign(values, patch); }),
      getStorageCachedByKeys: vi.fn(async () => ({ settings: undefined })),
    };
    const browserProxyApi = {
      getProxySettings: () => ({ get: vi.fn(async () => ({
        value: { mode: "fixed_servers", rules: { proxyForHttp: { host: "retry.synthetic.invalid", port: 8080 } } },
        levelOfControl: "controlled_by_this_extension",
      })) }),
      set: vi.fn(async () => undefined),
      clear: vi.fn(async () => undefined),
    };
    const mockedFetch = vi.fn()
      .mockResolvedValueOnce({ status: 503 })
      .mockResolvedValueOnce({ status: retryStatus });
    globalThis.fetch = mockedFetch as any;
    const flush = async () => { for (let i = 0; i < 30; i += 1) await Promise.resolve(); };
    try {
      const service = new ProxyService(browserProxyApi as any, storageService as any);
      await service.setProxy({ host: "retry.synthetic.invalid", port: 8080 }, undefined);
      await flush();
      expect(mockedFetch).toHaveBeenCalledOnce();
      expect(values.proxyHealth).toMatchObject({ state: "ok", consecutiveFailures: 1, reason: "alarm_check_bad_status_soft" });
      await vi.advanceTimersByTimeAsync(4_999);
      expect(mockedFetch).toHaveBeenCalledOnce();
      await vi.advanceTimersByTimeAsync(1);
      await flush();
      expect(mockedFetch).toHaveBeenCalledTimes(2);
      expect(values.proxyHealth).toMatchObject({ state: expectedState, consecutiveFailures: expectedFailures, reason: expectedReason });
      await vi.advanceTimersByTimeAsync(5_000);
      await flush();
      expect(mockedFetch).toHaveBeenCalledTimes(2);
    } finally {
      globalThis.fetch = originalFetch;
      vi.useRealTimers();
    }
  });

  it("accepts only an exact 204 and sends the constrained probe request", async () => {
    vi.useFakeTimers();
    let probeSignal: AbortSignal | undefined;
    const fetchMock = vi.fn(async (_url: string, options: any) => {
      probeSignal = options.signal;
      return { status: 204 };
    });
    const { service, values, browserProxyApi } = makeProxyHealthProbe(fetchMock);
    try {
      await startProxyHealthProbe(service);
      expect(fetchMock).toHaveBeenCalledOnce();
      const [url, options] = fetchMock.mock.calls[0];
      expect(url).toBe(PROBE_TEST_URL);
      expect(options).toMatchObject({ method: "GET", cache: "no-store", redirect: "error" });
      expect(options.signal).toBeInstanceOf(AbortSignal);
      expect(options).not.toHaveProperty("credentials");
      expect(probeSignal?.aborted).toBe(false);
      expect(values.proxyHealth).toMatchObject({ state: "ok", consecutiveFailures: 0, reason: "alarm_check_ok" });
      expect(browserProxyApi.set).toHaveBeenCalledOnce();

      await vi.advanceTimersByTimeAsync(7_001);
      expect(probeSignal?.aborted).toBe(false);
      expect(fetchMock).toHaveBeenCalledOnce();
    } finally {
      vi.clearAllTimers();
      vi.useRealTimers();
      vi.unstubAllGlobals();
    }
  });

  it.each([200, 403, 500])("treats HTTP %i as a soft probe failure", async status => {
    vi.useFakeTimers();
    const fetchMock = vi.fn().mockResolvedValue({ status });
    const { service, values } = makeProxyHealthProbe(fetchMock);
    try {
      await startProxyHealthProbe(service);
      expect(fetchMock).toHaveBeenCalledOnce();
      expect(values.proxyHealth).toMatchObject({
        state: "ok",
        consecutiveFailures: 1,
        reason: "alarm_check_bad_status_soft",
        details: { url: PROBE_TEST_URL, status },
      });
    } finally {
      vi.clearAllTimers();
      vi.useRealTimers();
      vi.unstubAllGlobals();
    }
  });

  it("records a redirect-mode fetch rejection as a soft probe failure", async () => {
    vi.useFakeTimers();
    const fetchMock = vi.fn().mockRejectedValue(new TypeError("synthetic redirect rejection"));
    const { service, values } = makeProxyHealthProbe(fetchMock);
    try {
      await startProxyHealthProbe(service);
      expect(fetchMock).toHaveBeenCalledOnce();
      expect(values.proxyHealth).toMatchObject({
        state: "ok",
        consecutiveFailures: 1,
        reason: "alarm_check_failed_soft",
        details: { url: PROBE_TEST_URL },
        error: "synthetic redirect rejection",
      });
      expect(Object.keys(values.proxyHealth.details).sort()).toEqual(["durationMs", "url"]);
    } finally {
      vi.clearAllTimers();
      vi.useRealTimers();
      vi.unstubAllGlobals();
    }
  });

  it("records a generic fetch rejection as a soft probe failure", async () => {
    vi.useFakeTimers();
    const fetchMock = vi.fn().mockRejectedValue(new Error("synthetic fetch failure"));
    const { service, values } = makeProxyHealthProbe(fetchMock);
    try {
      await startProxyHealthProbe(service);
      expect(fetchMock).toHaveBeenCalledOnce();
      expect(values.proxyHealth).toMatchObject({
        state: "ok",
        consecutiveFailures: 1,
        reason: "alarm_check_failed_soft",
        details: { url: PROBE_TEST_URL },
        error: "synthetic fetch failure",
      });
      expect(Object.keys(values.proxyHealth.details).sort()).toEqual(["durationMs", "url"]);
    } finally {
      vi.clearAllTimers();
      vi.useRealTimers();
      vi.unstubAllGlobals();
    }
  });

  it("aborts an unresolved probe at seven seconds", async () => {
    vi.useFakeTimers();
    let probeSignal: AbortSignal | undefined;
    const fetchMock = vi.fn((_url: string, options: any) => new Promise((_resolve, reject) => {
      probeSignal = options.signal;
      options.signal.addEventListener("abort", () => {
        reject(new DOMException("Synthetic abort", "AbortError"));
      }, { once: true });
    }));
    const { service, values } = makeProxyHealthProbe(fetchMock);
    try {
      await startProxyHealthProbe(service);
      expect(fetchMock).toHaveBeenCalledOnce();
      expect(probeSignal?.aborted).toBe(false);
      await vi.advanceTimersByTimeAsync(6_999);
      expect(probeSignal?.aborted).toBe(false);
      await vi.advanceTimersByTimeAsync(1);
      for (let i = 0; i < 30; i += 1) await Promise.resolve();
      expect(probeSignal?.aborted).toBe(true);
      expect(values.proxyHealth).toMatchObject({
        state: "ok",
        consecutiveFailures: 1,
        reason: "alarm_check_failed_soft",
        details: { url: PROBE_TEST_URL },
      });
    } finally {
      vi.clearAllTimers();
      vi.useRealTimers();
      vi.unstubAllGlobals();
    }
  });

  it("keeps a successful proxy command successful when V2 metadata read and writes fail", async () => {
    const v2Writes: any[] = [];
    const storageService = {
      getStorageByKeys: vi.fn(async (keys: string[]) => {
        if (keys.includes("proxyHealthV2")) throw new Error("synthetic metadata read failure");
        return {};
      }),
      getCachedStorage: () => ({}),
      setStorageCached: vi.fn(async (patch: Record<string, any>) => {
        if (Object.prototype.hasOwnProperty.call(patch, "proxyHealthV2")) {
          v2Writes.push(patch.proxyHealthV2);
          throw new Error("synthetic metadata write failure");
        }
      }),
      getStorageCachedByKeys: vi.fn(async () => ({ settings: undefined })),
    };
    const nativeSet = vi.fn(async () => undefined);
    const browserProxyApi = {
      getProxySettings: () => ({ get: vi.fn(async () => ({ value: { mode: "system" } })) }),
      set: nativeSet,
      clear: vi.fn(async () => undefined),
    };
    const service = new ProxyService(browserProxyApi as any, storageService as any);
    const responses: unknown[] = [];
    await service.handleProxy(command({ host: "proxy.synthetic.invalid", port: 8080 }), response => responses.push(response));
    expect(nativeSet).toHaveBeenCalledOnce();
    expect(responses).toEqual([expect.objectContaining({ success: true })]);
    expect(storageService.setStorageCached).toHaveBeenCalledWith({ activeProxy: { host: "proxy.synthetic.invalid", port: "8080" } });
    expect(v2Writes.length).toBeGreaterThan(0);
    expect(v2Writes.every(snapshot => snapshot.desired.requirement === "unknown")).toBe(true);
  });

  it("does not acknowledge SET_PROXY before native set and required writes complete", async () => {
    let completeNative!: () => void;
    const nativeWrite = new Promise<void>((resolve) => { completeNative = resolve; });
    const { service, browserProxyApi, storageService } = makeProxyService(() => nativeWrite);
    const responses: unknown[] = [];
    storageService.getStorageCachedByKeys.mockResolvedValue({ settings: { syntheticOnly: "not-returned" } } as any);
    const pending = service.handleProxy(command({ host: " proxy.synthetic.invalid ", port: " +0080 " }), response => responses.push(response));

    await vi.waitFor(() => expect(browserProxyApi.set).toHaveBeenCalledOnce());
    expect(browserProxyApi.set).toHaveBeenCalledWith(expect.objectContaining({
      value: expect.objectContaining({
        mode: "fixed_servers",
        rules: expect.objectContaining({
          proxyForHttp: { scheme: "http", host: "proxy.synthetic.invalid", port: 80 },
          proxyForHttps: { scheme: "http", host: "proxy.synthetic.invalid", port: 80 },
        }),
      }),
    }));
    expect(responses).toEqual([]);
    completeNative();
    await pending;
    expect(responses).toHaveLength(1);
    expect(responses[0]).toMatchObject({ success: true, updated: true });
    expect(responses[0]).not.toHaveProperty("settings");
    expect(JSON.stringify(responses)).not.toContain("not-returned");
    expect(storageService.setStorageCached).toHaveBeenCalledWith(expect.objectContaining({ proxyHealthV2: expect.objectContaining({ schemaVersion: 1 }) }));
    expect(storageService.setStorageCached).toHaveBeenCalledWith({
      activeProxy: { host: "proxy.synthetic.invalid", port: "80" },
    });
    expect(service.checkProxyStatus).toHaveBeenCalledOnce();
  });

  it("waits for native clear and preserves legacy clear request shapes", async () => {
    let completeNative!: () => void;
    const nativeClear = new Promise<void>((resolve) => { completeNative = resolve; });
    const { service, browserProxyApi } = makeProxyService(() => nativeClear);
    const responses: unknown[] = [];
    const pending = service.handleProxy(command("system"), response => responses.push(response));

    await vi.waitFor(() => expect(browserProxyApi.clear).toHaveBeenCalledOnce());
    expect(browserProxyApi.clear).toHaveBeenCalledWith({ scope: "regular" });
    expect(responses).toEqual([]);
    completeNative();
    await pending;
    expect(responses[0]).toMatchObject({ success: true });

    for (const legacyClear of [undefined, null, false, 0, "", {}]) {
      await service.handleProxy(command(legacyClear), () => undefined);
    }
    expect(browserProxyApi.clear).toHaveBeenCalledTimes(7);
  });

  it("reports inactive legacy proxy values as not applied without changing native settings", async () => {
    const { service, browserProxyApi, storageService } = makeProxyService(async () => undefined);
    const responses: unknown[] = [];
    await service.handleProxy(command({ active: false, host: "inactive.synthetic.invalid", port: "80" }), response => responses.push(response));

    expect(browserProxyApi.set).not.toHaveBeenCalled();
    expect(browserProxyApi.clear).not.toHaveBeenCalled();
    expect(storageService.setStorageCached).toHaveBeenCalledWith({ activeProxy: {} });
    expect(storageService.setStorageCached).toHaveBeenCalledWith({ activeProxy: {} });
    expect(responses).toEqual([expect.objectContaining({
      success: false,
      code: "PROXY_NOT_APPLIED",
      error: "Inactive proxy configuration was not applied",
    })]);
  });

  it("sanitizes promise rejection and synchronous native throws", async () => {
    const sentinel = "synthetic-proxy-error-sentinel";
    const rejected = makeProxyService(() => Promise.reject(new Error(sentinel)));
    const rejectedResponses: unknown[] = [];
    await rejected.service.handleProxy(command({ host: "proxy.synthetic.invalid", port: 8080 }), response => rejectedResponses.push(response));
    expect(rejectedResponses).toEqual([expect.objectContaining({
      success: false,
      code: "PROXY_APPLY_FAILED",
      error: "Proxy application failed; native effect may have completed",
    })]);
    expect(JSON.stringify(rejectedResponses)).not.toContain(sentinel);

    const syncThrow = makeProxyService(() => { throw new Error(sentinel); });
    const syncResponses: unknown[] = [];
    await syncThrow.service.handleProxy(command("system"), response => syncResponses.push(response));
    expect(syncResponses[0]).toMatchObject({ success: false, code: "PROXY_APPLY_FAILED" });
    expect(JSON.stringify(syncResponses)).not.toContain(sentinel);
  });

  it("validates endpoints from direct Background callers before native effects", async () => {
    const { service, browserProxyApi, storageService } = makeProxyService(async () => undefined);
    await expect(service.setProxy(undefined, { host: "proxy.synthetic.invalid", port: "0x50" }))
      .rejects.toThrow("Invalid proxy endpoint");
    expect(browserProxyApi.set).not.toHaveBeenCalled();
    expect(storageService.setStorageCached).not.toHaveBeenCalled();
  });

  it.each([
    ["exponent", "1e3"],
    ["hex", "0x50"],
    ["fraction", "80.5"],
    ["internal whitespace", "8 0"],
    ["suffix", "80proxy"],
    ["zero", 0],
    ["too large", 65536],
    ["negative", -1],
  ])("rejects malformed port (%s) without native or storage effects", async (_label, port) => {
    const { service, browserProxyApi, storageService } = makeProxyService(async () => undefined);
    const responses: unknown[] = [];
    await service.handleProxy(command({ host: "proxy.synthetic.invalid", port }), response => responses.push(response));
    expect(responses[0]).toMatchObject({ success: false, code: "INVALID_PROXY" });
    expect(browserProxyApi.set).not.toHaveBeenCalled();
    expect(browserProxyApi.clear).not.toHaveBeenCalled();
    expect(storageService.setStorageCached).not.toHaveBeenCalled();
  });

  it.each([
    ["URL host", { host: "https://proxy.synthetic.invalid", port: "80" }],
    ["whitespace host", { host: "proxy synthetic.invalid", port: "80" }],
    ["non-boolean active flag", { host: "proxy.synthetic.invalid", port: "80", active: "false" }],
    ["missing endpoint field", { host: "proxy.synthetic.invalid" }],
  ])("rejects malformed proxy input (%s) without native or storage effects", async (_label, config) => {
    const { service, browserProxyApi, storageService } = makeProxyService(async () => undefined);
    const responses: unknown[] = [];
    await service.handleProxy(command(config), response => responses.push(response));
    expect(responses[0]).toMatchObject({ success: false, code: "INVALID_PROXY" });
    expect(browserProxyApi.set).not.toHaveBeenCalled();
    expect(browserProxyApi.clear).not.toHaveBeenCalled();
    expect(storageService.setStorageCached).not.toHaveBeenCalled();
  });

  it("reports a bounded uncertain failure when a required storage write fails after native success", async () => {
    const { service, browserProxyApi, storageService } = makeProxyService(async () => undefined);
    storageService.setStorageCached.mockImplementation(async (patch?: Record<string, unknown>) => {
      if (patch && Object.prototype.hasOwnProperty.call(patch, "settings")) throw new Error("synthetic storage failure");
    });
    const responses: unknown[] = [];

    await service.handleProxy(command({ host: "proxy.synthetic.invalid", port: "8080" }), response => responses.push(response));

    expect(browserProxyApi.set).toHaveBeenCalledOnce();
    expect(browserProxyApi.clear).not.toHaveBeenCalled();
    expect(storageService.setStorageCached).toHaveBeenCalledWith({
      activeProxy: { host: "proxy.synthetic.invalid", port: "8080" },
    });
    expect(responses).toEqual([expect.objectContaining({
      success: false,
      code: "PROXY_APPLY_FAILED",
      error: "Proxy application failed; native effect may have completed",
    })]);
    expect(JSON.stringify(responses)).not.toContain("synthetic storage failure");
  });
});

describe("proxy native failure adoption", () => {
  it("keeps Background sync failure handled and does not proceed to mirror writes", async () => {
    const { service } = makeProxyService(() => Promise.reject(new Error("synthetic native failure")));
    const storage = {
      getStorageByKeys: vi.fn(async (keys: string[]) => keys.includes("settings")
        ? { settings: {}, user: {}, fbLoginMode: { mode: "manual" } }
        : { personaProxy: { host: "proxy.synthetic.invalid", port: "8080" } }),
      setStorageCached: vi.fn(async () => undefined),
    };
    const sync = new SyncService(storage as any, service, {} as any, {} as any, {} as any, {} as any, {} as any);
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => undefined);

    await expect(sync.handleSyncExtensionInfo()).resolves.toBeUndefined();
    expect(storage.setStorageCached).not.toHaveBeenCalled();
    expect(JSON.stringify(errorSpy.mock.calls)).not.toContain("synthetic native failure");
  });

  it("returns a sanitized login failure when native proxy application rejects", async () => {
    const { service } = makeProxyService(() => Promise.reject(new Error("synthetic native failure")));
    const storage = {
      getStorageByKeys: vi.fn(async () => ({
        settings: {}, taskList: [], activities: [], automationByUser: true,
        user: {}, personaProxy: { host: "proxy.synthetic.invalid", port: "8080" },
        fbLoginMode: { mode: "manual" },
      })),
      setStorageCached: vi.fn(async () => undefined),
    };
    const responses: unknown[] = [];
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => undefined);

    await handleInitializeAfterLogin({ storage: storage as any, proxy: service } as any, { inputs: {} }, response => responses.push(response));

    expect(storage.setStorageCached).not.toHaveBeenCalled();
    expect(responses).toEqual([expect.objectContaining({
      success: false,
      error: "Proxy native operation failed; native effect may have completed",
    })]);
    expect(JSON.stringify(errorSpy.mock.calls)).not.toContain("synthetic native failure");
  });
});
