import { Message, Screenshot } from "../../types/types";
import { ApplicationServices } from "../../application-services";

export function handleCaptureScreenshot(
  applicationServices: ApplicationServices,
  sendResponse: (resp: any) => void
) {
  applicationServices.tab?.getBrowserApi().captureVisibleTab(
    { format: "png" },
    (dataUrl) => {
      const error = applicationServices.runtime?.getBrowserApi().getRuntimeLastError();
      if (error) {
        sendResponse({ error: error.message });
      } else {
        sendResponse({ dataUrl });
      }
    }
  );
}

export async function handleScreenshotCropped(
  applicationServices: ApplicationServices,
  message: Message,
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
  if (!validCaseId || !validWindowId || !validDataUrl) {
    sendResponse({ error: "Invalid screenshot payload" });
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
