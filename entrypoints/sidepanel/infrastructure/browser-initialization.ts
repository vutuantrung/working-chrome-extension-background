import type {
  AppStoragePort,
  BrowserCookiesPort,
  BrowserProxyPort,
  BrowserScriptingPort,
  BrowserTabsPort,
  ExtensionRuntimePort,
  ExtensionStoragePort,
  LocalUiStoragePort,
} from "../types/BrowserPorts";

export type BrowserTarget = "chrome" | "firefox" | "safari" | "edge" | "opera" | "unknown";
export type SidepanelExecutionMode = "extension" | "development-preview";

export interface SidepanelBrowserDependencies {
  extensionStorage: ExtensionStoragePort;
  appStorage: AppStoragePort;
  localStorageService: LocalUiStoragePort;
  extensionRuntime: ExtensionRuntimePort;
  browserTabs: BrowserTabsPort;
  browserCookies: BrowserCookiesPort;
  browserProxy: BrowserProxyPort;
  browserScripting: BrowserScriptingPort;
}

export interface SidepanelBrowserInitialization {
  target: BrowserTarget;
  mode: SidepanelExecutionMode;
  dependencies: SidepanelBrowserDependencies;
}

export interface BrowserAdapterFactories {
  chrome: () => SidepanelBrowserDependencies;
  web: () => SidepanelBrowserDependencies;
}

export function normalizeBrowserTarget(value: string): BrowserTarget {
  switch (value.toLowerCase()) {
    case "chrome": return "chrome";
    case "firefox": return "firefox";
    case "safari": return "safari";
    case "edge": return "edge";
    case "opera": return "opera";
    default: return "unknown";
  }
}

export function initializeSidepanelBrowser(
  target: BrowserTarget,
  mode: SidepanelExecutionMode,
  factories: BrowserAdapterFactories,
  chromeCapabilitiesAvailable = true,
  developmentBuild = import.meta.env?.COMMAND !== "build",
): SidepanelBrowserInitialization {
  if (mode === "development-preview") {
    if (!developmentBuild) {
      throw new Error("Standalone Side Panel preview adapters are development-only.");
    }
    return { target, mode, dependencies: factories.web() };
  }

  if (target !== "chrome") {
    throw new Error(`Unsupported Side Panel extension target: ${target}. Only Chrome is implemented.`);
  }
  if (!chromeCapabilitiesAvailable) {
    throw new Error("Chrome Side Panel APIs are unavailable for the selected Chrome target.");
  }
  return { target, mode, dependencies: factories.chrome() };
}
