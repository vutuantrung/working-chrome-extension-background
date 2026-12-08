import type { BrowserTabsPort } from "../../types/BrowserPorts";
import type { EvidenceClient } from "./EvidenceClient";

const isRestrictedUrl = (url: string | undefined): boolean => {
  if (!url) return true;
  return (
    url.startsWith("chrome://") ||
    url.startsWith("chrome-extension://") ||
    url.startsWith("https://chrome.google.com/webstore") ||
    url.startsWith("edge://") ||
    url.startsWith("about:") ||
    url.startsWith("data:") ||
    url.startsWith("chrome-error://")
  );
};

export type ScreenshotCaptureResult =
  | { success: true }
  | { success: false; error: string };

export class ScreenshotCaptureService {
  constructor(
    private readonly tabs: BrowserTabsPort,
    private readonly evidence: EvidenceClient,
    private readonly isChromeExtension: boolean,
  ) { }

  async begin(caseId: string): Promise<ScreenshotCaptureResult> {
    if (!this.isChromeExtension) {
      return { success: false, error: "Screenshot capture is only available in the Chrome extension." };
    }
    if (typeof caseId !== "string" || !caseId.trim()) {
      return { success: false, error: "A profile case is required." };
    }
    const tab = await this.tabs.getActiveTab();

    if (!tab || typeof tab.id !== "number" || !Number.isSafeInteger(tab.id) || tab.id < 0 ||
        typeof tab.windowId !== "number" || !Number.isSafeInteger(tab.windowId) || tab.windowId < 0) {
      return {
        success: false,
        error: "No active tab found."
      };
    }
    if (tab.status === "loading") {
      return {
        success: false,
        error: "Page is still loading. Wait for it to finish, then try again.",
      };
    }
    if (isRestrictedUrl(tab.url)) {
      return {
        success: false,
        error: "Can't capture this page. Navigate to a regular website first.",
      };
    }

    const response = await this.evidence.beginCapture(caseId, { tabId: tab.id, windowId: tab.windowId });
    if (response?.success !== true) {
      return { success: false, error: response?.error || "Could not start screenshot capture." };
    }

    return { success: true };
  }
}
