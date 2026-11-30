import { describe, expect, it, vi } from "vitest";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { ApplicationServicesProvider, useApplicationServices } from "../../entrypoints/sidepanel/contexts/ApplicationServicesContext";
import { createApplicationServices } from "../../entrypoints/sidepanel/bootstrap";
import { createSidepanelApi } from "../../entrypoints/sidepanel/infrastructure/api";
import type { SidepanelBrowserDependencies } from "../../entrypoints/sidepanel/infrastructure/browser-initialization";
import PlatformMetaBar from "../../entrypoints/sidepanel/components/PlatformMetaBar";

function makeServices() {
  const empty = {};
  const dependencies: SidepanelBrowserDependencies = {
    extensionStorage: empty as SidepanelBrowserDependencies["extensionStorage"],
    appStorage: empty as SidepanelBrowserDependencies["appStorage"],
    localStorageService: empty as SidepanelBrowserDependencies["localStorageService"],
    extensionRuntime: empty as SidepanelBrowserDependencies["extensionRuntime"],
    browserTabs: empty as SidepanelBrowserDependencies["browserTabs"],
    browserCookies: empty as SidepanelBrowserDependencies["browserCookies"],
    browserProxy: empty as SidepanelBrowserDependencies["browserProxy"],
    browserScripting: empty as SidepanelBrowserDependencies["browserScripting"],
  };
  return createApplicationServices({
    target: "chrome",
    mode: "extension",
    chromeCapabilitiesAvailable: true,
    developmentBuild: true,
    browserFactories: { chrome: () => dependencies, web: () => dependencies },
  });
}

describe("ApplicationServicesProvider", () => {
  it("provides the exact container and isolates independent providers", () => {
    const first = makeServices();
    const second = makeServices();
    const seen: unknown[] = [];
    function Probe() {
      const services = useApplicationServices();
      seen.push(services);
      return <span>{services.isChromeExtensionEnvironment ? "extension" : "preview"}</span>;
    }

    expect(renderToStaticMarkup(<ApplicationServicesProvider services={first}><Probe /></ApplicationServicesProvider>))
      .toContain("extension");
    expect(renderToStaticMarkup(<ApplicationServicesProvider services={second}><Probe /></ApplicationServicesProvider>))
      .toContain("extension");
    expect(seen).toEqual([first, second]);
    expect(seen[0]).not.toBe(seen[1]);
  });

  it("fails clearly when a consumer is outside the provider", () => {
    function Probe() {
      useApplicationServices();
      return null;
    }
    expect(() => renderToStaticMarkup(<Probe />)).toThrow(/must be used within ApplicationServicesProvider/);
  });

  it("injects the provider container into a real React consumer", () => {
    const services = makeServices();
    expect(() => renderToStaticMarkup(
      <ApplicationServicesProvider services={services}><PlatformMetaBar platformLabel="Facebook" /></ApplicationServicesProvider>,
    )).not.toThrow();
  });
});

describe("injected API facade", () => {
  it("preserves request names, payloads and response mapping across all API groups", async () => {
    const request = vi.fn()
      .mockResolvedValueOnce({ success: true })
      .mockResolvedValueOnce({ persona_id: "persona-fixture" })
      .mockResolvedValueOnce([{ id: "account-fixture" }])
      .mockResolvedValueOnce({ id: "proxy-fixture" })
      .mockResolvedValueOnce({ id: "case-fixture" })
      .mockResolvedValueOnce(true)
      .mockResolvedValueOnce({ data: [], total: 0 });
    const api = createSidepanelApi({ request } as any);
    await expect(api.extensionUser.loginApi("sample-user", "sample-password", "extension-id"))
      .resolves.toEqual({ success: true });
    await expect(api.persona.getPersonaById("persona-fixture")).resolves.toEqual({ persona_id: "persona-fixture" });
    await expect(api.socialAccount.getSocialAccountGroups("account-fixture", 2, 10))
      .resolves.toEqual([{ id: "account-fixture" }]);
    await expect(api.proxy.getProxyInfo("proxy-fixture")).resolves.toEqual({ id: "proxy-fixture" });
    await expect(api.profileCase.createProfileCase({} as any, ["data:image/png;base64,AA=="], []))
      .resolves.toEqual({ id: "case-fixture" });
    await expect(api.profileCase.postCaseImages("case-fixture", [], []))
      .resolves.toEqual({ success: true, data: null });
    await expect(api.sourceMember.getMemberSourcesGroup("account-fixture", "joined", "query", 0, 10))
      .resolves.toEqual({ data: [], total: 0 });
    expect(request.mock.calls).toEqual([
      ["login", {
      username: "sample-user", password: "sample-password", extensionId: "extension-id",
      }],
      ["getPersonaById", { persona_id: "persona-fixture" }],
      ["getSocialAccountGroups", { id: "account-fixture", offset: 2, limit: 10 }],
      ["getProxyInfo", { proxy_id: "proxy-fixture" }],
      ["createProfileCase", { profileCase: {}, dataUrls: ["data:image/png;base64,AA=="], metadata: [] }],
      ["postCaseImages", { profileCaseId: "case-fixture", dataUrls: [], metadata: [] }],
      ["getMemberSourcesGroup", {
        accountId: "account-fixture", status: "joined", search: "query", offset: 0,
        limit: 10, platform: undefined, type: undefined,
      }],
    ]);
    const failure = new Error("synthetic request failure");
    request.mockRejectedValueOnce(failure);
    await expect(api.proxy.getProxyInfo("proxy-fixture")).rejects.toBe(failure);
  });
});
