import { afterEach, describe, expect, it, vi } from "vitest";
import { handleBeginCapture, handleCaptureScreenshot } from "../../entrypoints/background/handlers/eviden-collection";

const pageTab = { id: 7, windowId: 9, active: true, status: "complete", url: "https://example.invalid/page" };
const extensionSender = { id: "synthetic-extension", url: "chrome-extension://synthetic-extension/sidepanel.html" };
const tabSender = { id: "synthetic-extension", tab: { id: 7, windowId: 9 } };

function fixture(tab: any = pageTab) {
  const order: string[] = [];
  const getTab = vi.fn(async () => tab);
  const query = vi.fn(async () => [tab]);
  const setStorageCached = vi.fn(async () => { order.push("marker"); });
  const injectScreenshotSelector = vi.fn(async () => { order.push("inject"); });
  const captureVisibleTab = vi.fn(async () => "data:image/png;base64,AAAA");
  const sendResponse = vi.fn((response) => { order.push(response.success === true || response.dataUrl ? "success" : "failure"); });
  const services: any = {
    tab: { getBrowserApi: () => ({ safeGet: getTab, query, captureVisibleTab }) },
    storage: { setStorageCached, getStorageByKeys: vi.fn(), },
    script: { injectScreenshotSelector },
    sidePanel: { getBrowserApi: () => ({ openSidePanel: vi.fn(async () => {}) }) },
  };
  return { order, getTab, query, setStorageCached, injectScreenshotSelector, captureVisibleTab, sendResponse, services };
}

afterEach(() => vi.unstubAllGlobals());

describe("Background screenshot workflow", () => {
  it("validates target, writes the existing marker, injects the known selector, then acknowledges initialization", async () => {
    vi.stubGlobal("chrome", { runtime: { id: "synthetic-extension" } });
    const f = fixture();
    await handleBeginCapture(f.services, { type: "EVIDENCE_BEGIN_CAPTURE", inputs: { caseId: " case-original ", target: { tabId: 7, windowId: 9 } } } as any, extensionSender as any, f.sendResponse);
    expect(f.order).toEqual(["marker", "inject", "success"]);
    expect(f.setStorageCached).toHaveBeenCalledWith({ lastUnsavedProfileCase: expect.objectContaining({ id: " case-original " }) });
    expect(f.injectScreenshotSelector).toHaveBeenCalledWith(7, " case-original ", 9);
    expect(f.sendResponse).toHaveBeenCalledWith({ success: true });
  });

  it.each([
    ["sender", {}, pageTab],
    ["missing target", extensionSender, null],
    ["inactive", extensionSender, { ...pageTab, active: false }],
    ["loading", extensionSender, { ...pageTab, status: "loading" }],
    ["restricted", extensionSender, { ...pageTab, url: "chrome://settings" }],
    ["wrong window", extensionSender, { ...pageTab, windowId: 11 }],
  ])("rejects %s before marker or injection", async (_label, sender, tab) => {
    vi.stubGlobal("chrome", { runtime: { id: "synthetic-extension" } });
    const f = fixture(tab);
    await handleBeginCapture(f.services, { type: "EVIDENCE_BEGIN_CAPTURE", inputs: { caseId: "case", target: { tabId: 7, windowId: 9 } } } as any, sender as any, f.sendResponse);
    expect(f.setStorageCached).not.toHaveBeenCalled();
    expect(f.injectScreenshotSelector).not.toHaveBeenCalled();
    expect(f.sendResponse).toHaveBeenCalledWith(expect.objectContaining({ success: false }));
  });

  it("keeps marker-before-injection failure behavior and never acknowledges failed injection", async () => {
    vi.stubGlobal("chrome", { runtime: { id: "synthetic-extension" } });
    const f = fixture();
    f.injectScreenshotSelector.mockRejectedValueOnce(new Error("private error"));
    await handleBeginCapture(f.services, { type: "EVIDENCE_BEGIN_CAPTURE", inputs: { caseId: "case", target: { tabId: 7, windowId: 9 } } } as any, extensionSender as any, f.sendResponse);
    expect(f.order).toEqual(["marker", "failure"]);
    expect(f.sendResponse).toHaveBeenCalledWith({ success: false, code: "CAPTURE_INIT_FAILED", error: "Could not start screenshot capture." });
  });

  it("does not inject when marker persistence fails", async () => {
    vi.stubGlobal("chrome", { runtime: { id: "synthetic-extension" } });
    const f = fixture();
    f.setStorageCached.mockRejectedValueOnce(new Error("storage detail"));
    await handleBeginCapture(f.services, { type: "EVIDENCE_BEGIN_CAPTURE", inputs: { caseId: "case", target: { tabId: 7, windowId: 9 } } } as any, extensionSender as any, f.sendResponse);
    expect(f.setStorageCached).toHaveBeenCalledOnce();
    expect(f.injectScreenshotSelector).not.toHaveBeenCalled();
    expect(f.sendResponse).toHaveBeenCalledWith({ success: false, code: "CAPTURE_INIT_FAILED", error: "Could not start screenshot capture." });
  });

  it("captures only the sender tab window and discards detected pre/post target changes", async () => {
    vi.stubGlobal("chrome", { runtime: { id: "synthetic-extension" } });
    const f = fixture();
    await handleCaptureScreenshot(f.services, tabSender as any, f.sendResponse);
    expect(f.captureVisibleTab).toHaveBeenCalledWith(9, { format: "png" });
    expect(f.sendResponse).toHaveBeenCalledWith({ dataUrl: "data:image/png;base64,AAAA" });

    f.sendResponse.mockClear();
    f.getTab.mockResolvedValueOnce(pageTab).mockResolvedValueOnce({ ...pageTab, url: "https://example.invalid/changed" });
    await handleCaptureScreenshot(f.services, tabSender as any, f.sendResponse);
    expect(f.sendResponse).toHaveBeenCalledWith({ error: "Screenshot target changed during capture." });
  });
});
