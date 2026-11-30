import { describe, expect, it, vi } from "vitest";
import {
  initializeSidepanelBrowser,
  normalizeBrowserTarget,
  type SidepanelBrowserDependencies,
} from "../../entrypoints/sidepanel/infrastructure/browser-initialization";
import { createApplicationServices } from "../../entrypoints/sidepanel/bootstrap";

function fakeDependencies(): SidepanelBrowserDependencies {
  const empty = {};
  return {
    extensionStorage: empty as SidepanelBrowserDependencies["extensionStorage"],
    appStorage: empty as SidepanelBrowserDependencies["appStorage"],
    localStorageService: empty as SidepanelBrowserDependencies["localStorageService"],
    extensionRuntime: empty as SidepanelBrowserDependencies["extensionRuntime"],
    browserTabs: empty as SidepanelBrowserDependencies["browserTabs"],
    browserCookies: empty as SidepanelBrowserDependencies["browserCookies"],
    browserProxy: empty as SidepanelBrowserDependencies["browserProxy"],
    browserScripting: empty as SidepanelBrowserDependencies["browserScripting"],
  };
}

describe("Side Panel browser selection", () => {
  it("selects Chrome only after capability validation", () => {
    const chrome = vi.fn(fakeDependencies);
    const web = vi.fn(fakeDependencies);
    expect(() => initializeSidepanelBrowser("chrome", "extension", { chrome, web }, false, true))
      .toThrow(/APIs are unavailable/);
    expect(chrome).not.toHaveBeenCalled();
    expect(initializeSidepanelBrowser("chrome", "extension", { chrome, web }, true, true).dependencies)
      .toBeDefined();
    expect(chrome).toHaveBeenCalledOnce();
    expect(web).not.toHaveBeenCalled();
  });

  it("requires an explicit development preview and rejects it in production", () => {
    const chrome = vi.fn(fakeDependencies);
    const web = vi.fn(fakeDependencies);
    initializeSidepanelBrowser("chrome", "development-preview", { chrome, web }, false, true);
    expect(web).toHaveBeenCalledOnce();
    expect(chrome).not.toHaveBeenCalled();
    expect(() => initializeSidepanelBrowser("chrome", "development-preview", { chrome, web }, false, false))
      .toThrow(/development-only/);
  });

  it("ignores a preview query at a production bootstrap boundary", () => {
    const chrome = vi.fn(fakeDependencies);
    const web = vi.fn(fakeDependencies);
    const services = createApplicationServices({
      target: "chrome", developmentBuild: false, previewRequested: true,
      chromeCapabilitiesAvailable: true, browserFactories: { chrome, web },
    });
    expect(services.isChromeExtensionEnvironment).toBe(true);
    expect(chrome).toHaveBeenCalledOnce();
    expect(web).not.toHaveBeenCalled();
  });

  it.each(["firefox", "safari", "edge", "opera", "unknown"] as const)(
    "rejects unsupported extension target %s", (target) => {
      expect(() => initializeSidepanelBrowser(target, "extension", {
        chrome: vi.fn(fakeDependencies), web: vi.fn(fakeDependencies),
      })).toThrow(/Unsupported Side Panel extension target/);
    },
  );

  it("normalizes WXT targets without browser-global inference", () => {
    expect(normalizeBrowserTarget("chrome")).toBe("chrome");
    expect(normalizeBrowserTarget("firefox")).toBe("firefox");
    expect(normalizeBrowserTarget("something-else")).toBe("unknown");
  });
});

describe("application service composition", () => {
  it("wires all dependencies once per independent container with shared identities", () => {
    const dependencies = fakeDependencies();
    const chrome = vi.fn(() => dependencies);
    const web = vi.fn(fakeDependencies);
    const factories = { chrome, web };
    const first = createApplicationServices({
      target: "chrome", mode: "extension", chromeCapabilitiesAvailable: true,
      developmentBuild: true, browserFactories: factories,
    });
    const second = createApplicationServices({
      target: "chrome", mode: "extension", chromeCapabilitiesAvailable: true,
      developmentBuild: true, browserFactories: factories,
    });

    expect(chrome).toHaveBeenCalledTimes(2);
    expect(first).not.toBe(second);
    expect(first.extensionStorage).toBe(dependencies.extensionStorage);
    expect(first.appStorage).toBe(dependencies.appStorage);
    expect(first.localStorageService).toBe(dependencies.localStorageService);
    expect(first.extensionRuntime).toBe(dependencies.extensionRuntime);
    expect(first.browserTabs).toBe(dependencies.browserTabs);
    expect(first.browserCookies).toBe(dependencies.browserCookies);
    expect(first.browserProxy).toBe(dependencies.browserProxy);
    expect(first.browserScripting).toBe(dependencies.browserScripting);
    const readerInternals = first.socialAccountResourceReader as unknown as { client: unknown; storage: unknown };
    const screenshotInternals = first.screenshotCapture as unknown as {
      tabs: unknown; scripting: unknown; storage: unknown;
    };
    expect(readerInternals.client).toBe(first.socialAccountClient);
    expect(readerInternals.storage).toBe(first.extensionStorage);
    expect(screenshotInternals.tabs).toBe(first.browserTabs);
    expect(screenshotInternals.scripting).toBe(first.browserScripting);
    expect(screenshotInternals.storage).toBe(first.extensionStorage);
    expect(first.extensionCommands).not.toBe(second.extensionCommands);
    expect(first.socialAccountClient).not.toBe(second.socialAccountClient);
    expect(web).not.toHaveBeenCalled();
  });

});
