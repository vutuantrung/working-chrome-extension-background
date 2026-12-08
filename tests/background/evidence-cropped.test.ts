import { beforeEach, describe, expect, it, vi } from "vitest";
import { handleScreenshotCropped } from "../../entrypoints/background/handlers/eviden-collection";

const validPayload = {
  type: "SCREENSHOT_CROPPED",
  caseId: "case-fixture",
  windowId: 9,
  dataUrl: "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jB7sAAAAASUVORK5CYII=",
};

function setup() {
  const order: string[] = [];
  const sendResponse = vi.fn((response: any) => { order.push(`response:${response.ok ? "ok" : "error"}`); });
  const openSidePanel = vi.fn(async () => { order.push("open-side-panel"); });
  const getStorageByKeys = vi.fn(async (keys: string[]) => {
    order.push(`read:${keys[0]}`);
    return { [keys[0]]: [] };
  });
  const setStorageCached = vi.fn(async (patch: Record<string, unknown>) => {
    order.push(`write:${Object.keys(patch).sort().join(",")}`);
  });
  const services: any = {
    sidePanel: { getBrowserApi: () => ({ openSidePanel }) },
    storage: { getStorageByKeys, setStorageCached },
    tab: { getBrowserApi: () => ({ safeGet: vi.fn(async (tabId: number) => ({ id: tabId, windowId: 9, active: true, url: "https://example.invalid", status: "complete" })), query: vi.fn(async () => [{ id: 7, windowId: 9, active: true, url: "https://example.invalid", status: "complete" }]) }) },
  };
  return { order, sendResponse, openSidePanel, getStorageByKeys, setStorageCached, services };
}

describe("cropped screenshot handler payload boundary", () => {
  beforeEach(() => vi.stubGlobal("chrome", { runtime: { id: "synthetic-extension" } }));
  it("preserves valid producer handoff, storage append, marker and acknowledgement order", async () => {
    const fixture = setup();
    await handleScreenshotCropped(fixture.services, validPayload as any, { id: "synthetic-extension", tab: { id: 7, windowId: 9 } } as any, fixture.sendResponse);

    expect(fixture.openSidePanel).toHaveBeenCalledWith(9);
    expect(fixture.getStorageByKeys).toHaveBeenCalledWith(["screenshots_case-fixture"]);
    expect(fixture.setStorageCached).toHaveBeenCalledWith(expect.objectContaining({
      "screenshots_case-fixture": [expect.objectContaining({ dataUrl: validPayload.dataUrl })],
      lastUnsavedProfileCase: expect.objectContaining({ id: "case-fixture" }),
    }));
    expect(fixture.sendResponse).toHaveBeenCalledTimes(1);
    expect(fixture.sendResponse).toHaveBeenCalledWith({ ok: true });
    expect(fixture.order).toEqual([
      "open-side-panel", "read:screenshots_case-fixture",
      "write:lastUnsavedProfileCase,screenshots_case-fixture", "response:ok",
    ]);
  });

  it.each([
    ["missing case id", { ...validPayload, caseId: undefined }],
    ["wrong case id type", { ...validPayload, caseId: 42 }],
    ["blank case id", { ...validPayload, caseId: "  " }],
    ["missing window id", { ...validPayload, windowId: undefined }],
    ["negative window id", { ...validPayload, windowId: -1 }],
    ["fractional window id", { ...validPayload, windowId: 1.5 }],
    ["empty image", { ...validPayload, dataUrl: "data:image/png;base64," }],
    ["non-image URL", { ...validPayload, dataUrl: "https://synthetic.invalid/image.png" }],
    ["wrong image MIME", { ...validPayload, dataUrl: "data:image/jpeg;base64,AAAA" }],
    ["malformed base64", { ...validPayload, dataUrl: "data:image/png;base64,not base64" }],
  ])("rejects %s before side effects", async (_name, payload) => {
    const fixture = setup();
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    await handleScreenshotCropped(fixture.services, payload as any, { id: "synthetic-extension", tab: { id: 7, windowId: 9 } } as any, fixture.sendResponse);

    expect(fixture.sendResponse).toHaveBeenCalledTimes(1);
    expect(fixture.sendResponse).toHaveBeenCalledWith({ error: "Invalid screenshot payload" });
    expect(fixture.openSidePanel).not.toHaveBeenCalled();
    expect(fixture.getStorageByKeys).not.toHaveBeenCalled();
    expect(fixture.setStorageCached).not.toHaveBeenCalled();
    expect(errorSpy).not.toHaveBeenCalled();
    errorSpy.mockRestore();
  });

  it.each([
    ["missing tab sender", { id: "synthetic-extension" }],
    ["wrong extension sender", { id: "other-extension", tab: { id: 7, windowId: 9 } }],
    ["window mismatch", { id: "synthetic-extension", tab: { id: 7, windowId: 10 } }],
  ])("rejects %s before panel or storage effects", async (_name, sender) => {
    const fixture = setup();
    await handleScreenshotCropped(fixture.services, validPayload as any, sender as any, fixture.sendResponse);
    expect(fixture.sendResponse).toHaveBeenCalledWith({ error: "Invalid screenshot payload" });
    expect(fixture.openSidePanel).not.toHaveBeenCalled();
    expect(fixture.getStorageByKeys).not.toHaveBeenCalled();
    expect(fixture.setStorageCached).not.toHaveBeenCalled();
  });
});
