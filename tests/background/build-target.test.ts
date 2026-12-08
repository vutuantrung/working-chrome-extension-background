import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

const { createApplicationServicesMock, registerListenersMock } = vi.hoisted(() => ({
  createApplicationServicesMock: vi.fn(),
  registerListenersMock: vi.fn(),
}));

vi.mock("../../entrypoints/background/bootstrap", () => ({
  createApplicationServices: createApplicationServicesMock,
}));

vi.mock("../../entrypoints/background/infrastructure/chrome-api/init", () => ({
  registerListeners: registerListenersMock,
}));

type BackgroundDefinition = { main: () => void };

let backgroundMain: () => void;

beforeAll(async () => {
  vi.stubGlobal("defineBackground", (callback: () => void) => ({ main: callback }));
  const { default: definition } = await import("../../entrypoints/background/index");
  backgroundMain = (definition as unknown as BackgroundDefinition).main;
});

beforeEach(() => {
  vi.unstubAllEnvs();
  createApplicationServicesMock.mockReset();
  registerListenersMock.mockReset();
});

afterAll(() => {
  vi.unstubAllGlobals();
});

function installChromeRuntime() {
  vi.stubGlobal("chrome", { runtime: {} });
}

function runBackgroundForTarget(target: string | undefined) {
  vi.stubEnv("BROWSER", target);
  backgroundMain();
}

function fakeServices() {
  return {
    alarm: {
      getBrowserApi: () => ({
        get: vi.fn((_name: string, callback: (alarm?: unknown) => void) => callback(undefined)),
        create: vi.fn(),
      }),
    },
    proxy: {
      initializeProxyHealth: vi.fn(async () => {}),
      storeProxyData: vi.fn(),
      checkProxyStatus: vi.fn(async () => {}),
    },
    storage: {
      getCachedStorage: () => ({}),
      setCachedStorage: vi.fn(),
    },
  };
}

describe("Background build-target startup boundary", () => {
  it.each([
    ["edge", true],
    ["firefox", true],
    ["firefox", false],
    ["unknown", true],
    [undefined, true],
  ] as const)(
    "rejects unsupported target %s before service composition (chrome runtime present: %s)",
    (target, hasChromeRuntime) => {
      if (hasChromeRuntime) installChromeRuntime();
      else vi.stubGlobal("chrome", undefined);
      const logError = vi.spyOn(console, "error").mockImplementation(() => {});

      runBackgroundForTarget(target);

      expect(createApplicationServicesMock).not.toHaveBeenCalled();
      expect(registerListenersMock).not.toHaveBeenCalled();
      expect(logError).toHaveBeenCalledWith(
        "Error initializing background services:",
        expect.objectContaining({
          message: expect.stringContaining(
            target === undefined ? "unknown" : target,
          ),
        }),
      );
      logError.mockRestore();
    },
  );

  it("preserves the Chrome runtime capability check before service composition", () => {
    vi.stubGlobal("chrome", undefined);
    const logError = vi.spyOn(console, "error").mockImplementation(() => {});

    runBackgroundForTarget("chrome");

    expect(createApplicationServicesMock).not.toHaveBeenCalled();
    expect(registerListenersMock).not.toHaveBeenCalled();
    expect(logError).toHaveBeenCalledWith(
      "Error initializing background services:",
      expect.objectContaining({ message: "Unsupported browser" }),
    );
    logError.mockRestore();
  });

  it("keeps Chrome service composition, listener registration, and state initialization order", async () => {
    installChromeRuntime();
    const services = fakeServices();
    createApplicationServicesMock.mockResolvedValue(services);

    runBackgroundForTarget("chrome");

    expect(createApplicationServicesMock).toHaveBeenCalledOnce();
    expect(createApplicationServicesMock).toHaveBeenCalledWith("chrome");
    await vi.waitFor(() => expect(registerListenersMock).toHaveBeenCalledOnce());
    expect(createApplicationServicesMock.mock.invocationCallOrder[0])
      .toBeLessThan(registerListenersMock.mock.invocationCallOrder[0]);
    await vi.waitFor(() => {
      expect(services.proxy.storeProxyData).toHaveBeenCalledOnce();
      expect(services.proxy.checkProxyStatus).toHaveBeenCalledOnce();
    });
  });

  it("holds listener registration until deferred composition completes", async () => {
    installChromeRuntime();
    const services = fakeServices();
    let resolveComposition!: (value: ReturnType<typeof fakeServices>) => void;
    createApplicationServicesMock.mockReturnValue(new Promise(resolve => { resolveComposition = resolve; }));

    runBackgroundForTarget("chrome");
    expect(createApplicationServicesMock).toHaveBeenCalledOnce();
    expect(registerListenersMock).not.toHaveBeenCalled();

    resolveComposition(services);
    await vi.waitFor(() => expect(registerListenersMock).toHaveBeenCalledOnce());
    expect(createApplicationServicesMock.mock.invocationCallOrder[0])
      .toBeLessThan(registerListenersMock.mock.invocationCallOrder[0]);
  });

});
