import { afterEach, describe, expect, it, vi } from "vitest";
import { createApplicationServices } from "../../entrypoints/background/bootstrap";
import { createActionOnClickedHandler } from "../../entrypoints/background/handlers/extension/clickHandler";
import { handleScreenshotCropped } from "../../entrypoints/background/handlers/eviden-collection";
import { registerListeners } from "../../entrypoints/background/infrastructure/chrome-api/init";
import type { ApplicationServices } from "../../entrypoints/background/application-services";

const payload = {
  dataUrl: "data:image/png;base64,AAAA",
  caseId: "synthetic-case",
  windowId: 23,
};

function event() {
  return { addListener: vi.fn(), removeListener: vi.fn() };
}

function cropServices(options: { sidePanel?: ApplicationServices["sidePanel"]; tab?: any } = {}) {
  const calls: string[] = [];
  const getStorageByKeys = vi.fn(async () => {
    calls.push("get");
    return { "screenshots_synthetic-case": [{ dataUrl: "data:image/png;base64,BBBB", timestamp: 1 }] };
  });
  const setStorageCached = vi.fn(async (value: any) => { calls.push("set"); return value; });
  const services = {
    ...options,
    storage: { getStorageByKeys, setStorageCached },
    tab: options.tab ?? { getBrowserApi: () => ({
      safeGet: vi.fn(async (id: number) => ({ id, windowId: 23, active: true, status: "complete", url: "https://example.invalid/page" })),
      query: vi.fn(async () => [{ id: 7, windowId: 23, active: true }]),
    }) },
  } as unknown as ApplicationServices;
  return { services, calls, getStorageByKeys, setStorageCached };
}

afterEach(() => vi.unstubAllGlobals());

describe("BARO-C01 SidePanel composition regression", () => {
  it("composes the supported browser SidePanel capability through the production factory", async () => {
    const open = vi.fn(async () => undefined);
    vi.stubGlobal("chrome", { sidePanel: { open } });
    const services = await createApplicationServices("chrome");
    expect(services.sidePanel).toBeDefined();
    await services.sidePanel?.getBrowserApi().openSidePanel(23);
    expect(open).toHaveBeenCalledWith({ windowId: 23 });
  });

  it("keeps browser-managed toolbar opening and avoids a duplicate explicit request", () => {
    const registered: Record<string, any> = {};
    const namedEvent = () => ({ addListener: vi.fn((listener: any) => { registered.current = listener; }) });
    const chrome = {
      action: { onClicked: namedEvent() },
      runtime: { id: "synthetic-extension", onMessage: namedEvent(), onInstalled: event() },
      tabs: { onUpdated: event(), onRemoved: event(), onActivated: event() },
      alarms: { onAlarm: event() },
      storage: { onChanged: event() },
      windows: { onFocusChanged: event() },
      webRequest: { onAuthRequired: { addListener: vi.fn() } },
      proxy: { onProxyError: event(), settings: { onChange: event() } },
      sidePanel: { setPanelBehavior: vi.fn(async () => undefined) },
    };
    vi.stubGlobal("chrome", chrome);

    registerListeners({ http: {} } as ApplicationServices);

    expect(chrome.sidePanel.setPanelBehavior).toHaveBeenCalledWith({ openPanelOnActionClick: true });
    expect(typeof registered.current).toBe("function");
    const explicitOpen = vi.fn(async () => undefined);
    const click = createActionOnClickedHandler({
      http: {}, sidePanel: { getBrowserApi: () => ({ openSidePanel: explicitOpen }) },
    } as unknown as ApplicationServices);
    click({ windowId: 23 } as any);
    expect(explicitOpen).not.toHaveBeenCalled();
  });

  it("keeps the SidePanel capability safely absent when the browser does not support it", async () => {
    vi.stubGlobal("chrome", {});
    const services = await createApplicationServices("chrome");
    const click = createActionOnClickedHandler(services);
    expect(() => click({ windowId: 23 } as any)).not.toThrow();
    expect(services.sidePanel).toBeUndefined();
  });

  it("persists a valid crop with no SidePanel service", async () => {
    vi.stubGlobal("chrome", { runtime: { id: "synthetic-extension" } });
    const fixture = cropServices();
    const respond = vi.fn();

    await handleScreenshotCropped(fixture.services, payload as any, {
      id: "synthetic-extension", tab: { id: 7, windowId: 23 }, url: "https://example.invalid/page",
    } as any, respond);

    expect(fixture.calls).toEqual(["get", "set"]);
    expect(fixture.setStorageCached).toHaveBeenCalledWith(expect.objectContaining({
      "screenshots_synthetic-case": [
        { dataUrl: "data:image/png;base64,BBBB", timestamp: 1 },
        expect.objectContaining({ dataUrl: payload.dataUrl }),
      ],
      lastUnsavedProfileCase: expect.objectContaining({ id: "synthetic-case" }),
    }));
    expect(respond).toHaveBeenCalledWith({ ok: true });
  });

  it("routes a valid crop to the sender window when a fake service is injected", async () => {
    vi.stubGlobal("chrome", { runtime: { id: "synthetic-extension" } });
    const openSidePanel = vi.fn(async () => undefined);
    const fixture = cropServices({ sidePanel: { getBrowserApi: () => ({ openSidePanel }) } as any });
    const respond = vi.fn();

    await handleScreenshotCropped(fixture.services, payload as any, {
      id: "synthetic-extension", tab: { id: 7, windowId: 23 }, url: "https://example.invalid/page",
    } as any, respond);

    expect(openSidePanel).toHaveBeenCalledWith(23);
    expect(respond).toHaveBeenCalledWith({ ok: true });
  });

  it("routes a valid crop through the production factory's supported capability", async () => {
    const open = vi.fn(async () => undefined);
    vi.stubGlobal("chrome", { runtime: { id: "synthetic-extension" }, sidePanel: { open } });
    const services = await createApplicationServices("chrome");
    const fixture = cropServices({ sidePanel: services.sidePanel });
    const respond = vi.fn();

    await handleScreenshotCropped(fixture.services, payload as any, {
      id: "synthetic-extension", tab: { id: 7, windowId: 23 }, url: "https://example.invalid/page",
    } as any, respond);

    expect(open).toHaveBeenCalledWith({ windowId: 23 });
    expect(fixture.setStorageCached).toHaveBeenCalledOnce();
    expect(respond).toHaveBeenCalledWith({ ok: true });
  });

  it("characterizes opening rejection as logged while crop persistence still succeeds", async () => {
    vi.stubGlobal("chrome", { runtime: { id: "synthetic-extension" } });
    const error = new Error("synthetic panel rejection");
    const openSidePanel = vi.fn(() => Promise.reject(error));
    const fixture = cropServices({ sidePanel: { getBrowserApi: () => ({ openSidePanel }) } as any });
    const respond = vi.fn();
    const log = vi.spyOn(console, "error").mockImplementation(() => {});

    await handleScreenshotCropped(fixture.services, payload as any, {
      id: "synthetic-extension", tab: { id: 7, windowId: 23 }, url: "https://example.invalid/page",
    } as any, respond);
    await Promise.resolve();

    expect(openSidePanel).toHaveBeenCalledWith(23);
    expect(fixture.setStorageCached).toHaveBeenCalledOnce();
    expect(respond).toHaveBeenCalledWith({ ok: true });
    expect(log).toHaveBeenCalledWith(error);
    log.mockRestore();
  });

  it("preserves storage rejection when screenshot persistence fails", async () => {
    vi.stubGlobal("chrome", { runtime: { id: "synthetic-extension" } });
    const openSidePanel = vi.fn(async () => undefined);
    const fixture = cropServices({ sidePanel: { getBrowserApi: () => ({ openSidePanel }) } as any });
    fixture.getStorageByKeys.mockRejectedValue(new Error("synthetic storage rejection"));
    const respond = vi.fn();

    await expect(handleScreenshotCropped(fixture.services, payload as any, {
      id: "synthetic-extension", tab: { id: 7, windowId: 23 }, url: "https://example.invalid/page",
    } as any, respond)).rejects.toThrow("synthetic storage rejection");

    expect(openSidePanel).toHaveBeenCalledWith(23);
    expect(fixture.setStorageCached).not.toHaveBeenCalled();
    expect(respond).not.toHaveBeenCalledWith({ ok: true });
  });

  it("rejects a mismatched sender target before panel or storage effects", async () => {
    vi.stubGlobal("chrome", { runtime: { id: "synthetic-extension" } });
    const openSidePanel = vi.fn(async () => undefined);
    const fixture = cropServices({ sidePanel: { getBrowserApi: () => ({ openSidePanel }) } as any });
    const respond = vi.fn();

    await handleScreenshotCropped(fixture.services, payload as any, {
      id: "synthetic-extension", tab: { id: 7, windowId: 23 }, url: "https://other.invalid/page",
    } as any, respond);

    expect(respond).toHaveBeenCalledWith({ error: "Invalid screenshot target." });
    expect(openSidePanel).not.toHaveBeenCalled();
    expect(fixture.getStorageByKeys).not.toHaveBeenCalled();
    expect(fixture.setStorageCached).not.toHaveBeenCalled();
  });

  it("rejects an invalid sender before panel or storage effects", async () => {
    vi.stubGlobal("chrome", { runtime: { id: "synthetic-extension" } });
    const openSidePanel = vi.fn(async () => undefined);
    const fixture = cropServices({ sidePanel: { getBrowserApi: () => ({ openSidePanel }) } as any });
    const respond = vi.fn();

    await handleScreenshotCropped(fixture.services, payload as any, {
      id: "different-extension", tab: { id: 7, windowId: 23 }, url: "https://example.invalid/page",
    } as any, respond);

    expect(respond).toHaveBeenCalledWith({ error: "Invalid screenshot payload" });
    expect(openSidePanel).not.toHaveBeenCalled();
    expect(fixture.getStorageByKeys).not.toHaveBeenCalled();
    expect(fixture.setStorageCached).not.toHaveBeenCalled();
  });
});
