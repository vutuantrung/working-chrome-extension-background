import { Message, Screenshot } from "../../types/types";
import { ApplicationServices } from "../../application-services";
import type { EvidenceBeginCaptureRequest } from "../../../shared/runtime-contracts";

const isId = (value: unknown): value is number => Number.isSafeInteger(value) && (value as number) >= 0;

const isRestrictedUrl = (url: string | undefined): boolean => {
  if (!url) return true;
  return url.startsWith("chrome://") || url.startsWith("chrome-extension://") ||
    url.startsWith("https://chrome.google.com/webstore") || url.startsWith("edge://") ||
    url.startsWith("about:") || url.startsWith("data:") || url.startsWith("chrome-error://");
};

function validSidepanelSender(sender: chrome.runtime.MessageSender): boolean {
  if (typeof chrome === "undefined" || !chrome.runtime?.id) return false;
  const extensionId = chrome.runtime.id;
  return sender.id === extensionId && typeof sender.url === "string" &&
    sender.url.startsWith(`chrome-extension://${extensionId}/`) && sender.tab == null;
}

async function activeTarget(services: ApplicationServices, tabId: number, windowId: number) {
  const tab = await services.tab?.getBrowserApi().safeGet(tabId);
  if (!tab || tab.id !== tabId || tab.windowId !== windowId || tab.active !== true ||
      tab.status === "loading" || isRestrictedUrl(tab.url ?? tab.pendingUrl)) return null;
  const [active] = await services.tab?.getBrowserApi().query({ active: true, windowId }) ?? [];
  if (!active || active.id !== tabId || active.windowId !== windowId) return null;
  return tab;
}

export async function handleBeginCapture(
  services: ApplicationServices,
  message: Message,
  sender: chrome.runtime.MessageSender,
  sendResponse: (response: any) => void,
): Promise<void> {
  const inputs = (message as EvidenceBeginCaptureRequest).inputs;
  if (!validSidepanelSender(sender) || !inputs || typeof inputs.caseId !== "string" || !inputs.caseId.trim() ||
      !isId(inputs.target?.tabId) || !isId(inputs.target?.windowId)) {
    sendResponse({ success: false, code: "INVALID_REQUEST", error: "Invalid screenshot capture request." });
    return;
  }
  const { tabId, windowId } = inputs.target;
  try {
    if (!services.tab || !services.storage || !services.script) {
      sendResponse({ success: false, code: "UNAVAILABLE", error: "Screenshot capture is unavailable." });
      return;
    }
    const beforeInjection = await activeTarget(services, tabId, windowId);
    if (!beforeInjection) {
      sendResponse({ success: false, code: "INVALID_TARGET", error: "The selected page is no longer available for capture." });
      return;
    }
    await services.storage.setStorageCached({
      lastUnsavedProfileCase: { id: inputs.caseId, timestamp: Date.now() },
    });
    await services.script.injectScreenshotSelector(tabId, inputs.caseId, windowId);
    const afterInjection = await activeTarget(services, tabId, windowId);
    if (!afterInjection || afterInjection.url !== beforeInjection.url ||
        afterInjection.pendingUrl !== beforeInjection.pendingUrl) {
      sendResponse({ success: false, code: "INVALID_TARGET", error: "The selected page changed during capture setup." });
      return;
    }
    sendResponse({ success: true });
  } catch {
    sendResponse({ success: false, code: "CAPTURE_INIT_FAILED", error: "Could not start screenshot capture." });
  }
}

export async function handleCaptureScreenshot(
  applicationServices: ApplicationServices,
  sender: chrome.runtime.MessageSender,
  sendResponse: (resp: any) => void
) {
    const tabId = sender.tab?.id;
    const windowId = sender.tab?.windowId;
    if (sender.id !== chrome.runtime.id || !isId(tabId) || !isId(windowId) || !applicationServices.tab) {
      sendResponse({ error: "Invalid screenshot target." });
      return;
    }
    try {
      const before = await activeTarget(applicationServices, tabId, windowId);
      if (!before) { sendResponse({ error: "Screenshot target is no longer active." }); return; }
      if (sender.url && before.url && sender.url !== before.url) {
        sendResponse({ error: "Screenshot sender no longer matches its tab." });
        return;
      }
      const dataUrl = await applicationServices.tab.getBrowserApi().captureVisibleTab(windowId, { format: "png" });
      if (typeof dataUrl !== "string" || !dataUrl.startsWith("data:image/png")) {
        sendResponse({ error: "Screenshot capture failed." });
        return;
      }
      const after = await activeTarget(applicationServices, tabId, windowId);
      if (!after || after.url !== before.url || after.pendingUrl !== before.pendingUrl) {
        sendResponse({ error: "Screenshot target changed during capture." });
        return;
      }
      sendResponse({ dataUrl });
    } catch {
      sendResponse({ error: "Screenshot capture failed." });
    }
}

export async function handleScreenshotCropped(
  applicationServices: ApplicationServices,
  message: Message,
  sender: chrome.runtime.MessageSender,
  sendResponse: (resp: any) => void
) {
  const { dataUrl, caseId, windowId } = message;

  // The injected selector sends a string case id, a browser window id, and
  // canvas.toDataURL("image/png") output. Reject malformed handoffs before
  // opening UI or touching storage.
  const validCaseId = typeof caseId === "string" && caseId.trim().length > 0;
  const validWindowId = typeof windowId === "number" && Number.isSafeInteger(windowId) && windowId >= 0;
  const pngDataUrlPrefix = "data:image/png;base64,";
  const validDataUrl = typeof dataUrl === "string" && dataUrl.length > pngDataUrlPrefix.length &&
    /^data:image\/png;base64,(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(dataUrl);
  const senderTabId = sender.tab?.id;
  const senderWindowId = sender.tab?.windowId;
  const validSender = typeof chrome !== "undefined" && sender.id === chrome.runtime?.id && isId(senderTabId) && isId(senderWindowId) &&
    senderWindowId === windowId;
  if (!validCaseId || !validWindowId || !validDataUrl || !validSender) {
    sendResponse({ error: "Invalid screenshot payload" });
    return;
  }

  let currentTab;
  try { currentTab = await activeTarget(applicationServices, senderTabId!, windowId as number); }
  catch { currentTab = null; }
  if (!currentTab) {
    sendResponse({ error: "Invalid screenshot target." });
    return;
  }
  if (sender.url && currentTab.url && sender.url !== currentTab.url) {
    sendResponse({ error: "Invalid screenshot target." });
    return;
  }

  applicationServices.sidePanel?.getBrowserApi().openSidePanel(windowId).catch(console.error)

  const storageKey = `screenshots_${caseId}`;
  const timestamp = Date.now();
  const entry: Screenshot = { dataUrl, timestamp };

  if (!applicationServices.storage) {
    sendResponse({ error: "Storage service not available" });
    return;
  }

  const data = await applicationServices.storage?.getStorageByKeys([storageKey]);
  const list = [...((data[storageKey] ?? []) as typeof entry[]), entry];
  await applicationServices.storage?.setStorageCached({
    [storageKey]: list,
    lastUnsavedProfileCase: { id: caseId, timestamp },
  });

  sendResponse({ ok: true });
}
