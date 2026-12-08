import { createApplicationServices } from "../../entrypoints/sidepanel/bootstrap";
import { createChromeSidepanelDependencies } from "../../entrypoints/sidepanel/infrastructure/chrome/init";
import { createWebSidepanelDependencies } from "../../entrypoints/sidepanel/infrastructure/web/init";
import type { BrowserAdapterFactories } from "../../entrypoints/sidepanel/infrastructure/browser-initialization";
import type { AppTab, BrowserTabsPort } from "../../entrypoints/sidepanel/types/BrowserPorts";

const CASE_ID = "BAC21-SYNTH-001";
const STORAGE_KEY = `screenshots_${CASE_ID}`;
const MARKER_KEY = "lastUnsavedProfileCase";
const PNG_PREFIX = "data:image/png;base64,";
const TARGET_ORIGIN = "http://127.0.0.1:8765";
const FIXTURE_PATHS = new Set(["/A.html", "/B.html"]);

function element<T extends HTMLElement>(id: string): T {
  const found = document.getElementById(id);
  if (!found) throw new Error("Native harness panel is incomplete.");
  return found as T;
}

const targetOutput = element<HTMLOutputElement>("target-observation");
const captureButton = element<HTMLButtonElement>("begin-capture");
const captureOutput = element<HTMLOutputElement>("capture-status");
const storageOutput = element<HTMLParagraphElement>("storage-summary");
const preview = element<HTMLImageElement>("preview");

function fixtureLabel(tab: AppTab | null): "A" | "B" | null {
  const rawUrl = tab?.url ?? tab?.pendingUrl;
  if (!rawUrl) return null;
  try {
    const parsed = new URL(rawUrl);
    if (parsed.origin !== TARGET_ORIGIN || parsed.search || parsed.hash) return null;
    if (parsed.pathname === "/A.html") return "A";
    if (parsed.pathname === "/B.html") return "B";
    return null;
  } catch {
    return null;
  }
}

let captureQueryInProgress = false;
let latestFixture: "A" | "B" | null = null;

const browserFactories: BrowserAdapterFactories = {
  chrome: () => {
    const dependencies = createChromeSidepanelDependencies();
    const nativeTabs = dependencies.browserTabs;
    const observedTabs = new Proxy(nativeTabs, {
      get(target, property, receiver) {
        if (property === "getActiveTab") {
          return async () => {
            const tab = await target.getActiveTab();
            const label = fixtureLabel(tab);
            if (captureQueryInProgress) latestFixture = label;
            if (
              !label ||
              !tab ||
              !Number.isSafeInteger(tab.id) ||
              !Number.isSafeInteger(tab.windowId)
            ) {
              targetOutput.textContent = "No supported local fixture is active; capture will not start.";
              return null;
            }
            targetOutput.textContent = `Native ChromeTabsAdapter observed fixture ${label} (tab ${tab.id}, window ${tab.windowId}).`;
            return tab;
          };
        }
        const value = Reflect.get(target, property, receiver);
        return typeof value === "function" ? value.bind(target) : value;
      },
    }) as BrowserTabsPort;
    return { ...dependencies, browserTabs: observedTabs };
  },
  web: createWebSidepanelDependencies,
};

const services = createApplicationServices({
  target: "chrome",
  mode: "extension",
  developmentBuild: false,
  previewRequested: false,
  browserFactories,
});

async function refreshLocalResult(): Promise<void> {
  preview.hidden = true;
  preview.removeAttribute("src");
  storageOutput.textContent = "Reading only the synthetic screenshot key and marker…";
  try {
    const stored = await services.extensionStorage.get<Record<string, unknown>>([STORAGE_KEY, MARKER_KEY]);
    const entries = Array.isArray(stored[STORAGE_KEY]) ? stored[STORAGE_KEY] as unknown[] : [];
    const marker = stored[MARKER_KEY] as { id?: unknown; timestamp?: unknown } | undefined;
    const markerMatches = marker?.id === CASE_ID && Number.isFinite(marker.timestamp);
    storageOutput.textContent = `Stored synthetic screenshot entries: ${entries.length}. Marker schema: ${markerMatches ? "matching synthetic {id, timestamp}" : "not yet matching synthetic case"}.`;

    const last = entries.at(-1) as { dataUrl?: unknown } | undefined;
    if (typeof last?.dataUrl === "string" && last.dataUrl.startsWith(PNG_PREFIX)) {
      preview.src = last.dataUrl;
      preview.hidden = false;
    }
  } catch {
    storageOutput.textContent = "Could not read the two allowed synthetic local keys.";
  }
}

async function refreshTarget(): Promise<void> {
  captureQueryInProgress = false;
  try {
    const tab = await services.browserTabs.getActiveTab();
    latestFixture = fixtureLabel(tab);
    captureButton.disabled = latestFixture === null;
  } catch {
    latestFixture = null;
    captureButton.disabled = true;
    targetOutput.textContent = "Could not observe a supported local fixture.";
  }
}

element<HTMLButtonElement>("refresh-target").addEventListener("click", () => {
  void refreshTarget();
});

element<HTMLButtonElement>("refresh-storage").addEventListener("click", () => {
  void refreshLocalResult();
});

captureButton.addEventListener("click", async () => {
  captureButton.disabled = true;
  captureOutput.textContent = "Requesting initialization through the production ScreenshotCaptureService…";
  latestFixture = null;
  captureQueryInProgress = true;
  try {
    const result = await services.screenshotCapture.begin(CASE_ID);
    if (result.success) {
      captureOutput.textContent = `Initialization ACK received for fixture ${latestFixture ?? "(not observed)"}. This does not confirm selection, screenshot completion, or persistence.`;
      await refreshLocalResult();
    } else {
      captureOutput.textContent = `Initialization rejected: ${result.error}`;
      await refreshTarget();
    }
  } catch {
    captureOutput.textContent = "Runtime transport or initialization failed; no raw error details are displayed.";
    await refreshTarget();
  } finally {
    captureQueryInProgress = false;
  }
});

void Promise.all([refreshTarget(), refreshLocalResult()]);
