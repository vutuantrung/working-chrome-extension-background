import type { ApplicationServices } from "./application-services";
import {
  initializeSidepanelBrowser,
  normalizeBrowserTarget,
  type BrowserAdapterFactories,
  type BrowserTarget,
  type SidepanelExecutionMode,
} from "./infrastructure/browser-initialization";
import { createChromeSidepanelDependencies } from "./infrastructure/chrome/init";
import { createWebSidepanelDependencies } from "./infrastructure/web/init";
import { ExtensionCommandService } from "./application/services/ExtensionCommandService";
import { ExternalServiceClient } from "./application/services/ExternalServiceClient";
import { AuthClient } from "./application/services/AuthClient";
import { PersonaClient } from "./application/services/PersonaClient";
import { SocialAccountClient } from "./application/services/SocialAccountClient";
import { SocialAccountResourceReader } from "./application/services/SocialAccountResourceReader";
import { ScreenshotCaptureService } from "./application/services/ScreenshotCaptureService";
import { EvidenceClient } from "./application/services/EvidenceClient";
import { createSidepanelApi } from "./infrastructure/api";

export interface ApplicationServicesOptions {
  target?: BrowserTarget;
  mode?: SidepanelExecutionMode;
  chromeCapabilitiesAvailable?: boolean;
  developmentBuild?: boolean;
  previewRequested?: boolean;
  browserFactories?: BrowserAdapterFactories;
}

export function createApplicationServices(options: ApplicationServicesOptions = {}): ApplicationServices {
  const target = options.target ?? normalizeBrowserTarget(import.meta.env.BROWSER);
  const developmentBuild = options.developmentBuild ?? import.meta.env.COMMAND === "serve";
  const requestedPreview = options.previewRequested ?? new URLSearchParams(globalThis.location?.search ?? "").get("preview") === "web";
  const mode = options.mode ?? (requestedPreview && developmentBuild ? "development-preview" : "extension");
  const chromeCapabilitiesAvailable = options.chromeCapabilitiesAvailable ?? (
    typeof globalThis.chrome !== "undefined" && !!globalThis.chrome?.runtime?.id && !!globalThis.chrome?.storage &&
    !!globalThis.chrome?.tabs && !!globalThis.chrome?.cookies && !!globalThis.chrome?.proxy && !!globalThis.chrome?.scripting
  );
  const browserFactories = options.browserFactories ?? {
    chrome: createChromeSidepanelDependencies,
    web: createWebSidepanelDependencies,
  };
  const browser = initializeSidepanelBrowser(
    target, mode, browserFactories, chromeCapabilitiesAvailable, developmentBuild,
  );
  const deps = browser.dependencies;
  const socialAccountClient = new SocialAccountClient(deps.extensionRuntime);

  const externalServiceClient = new ExternalServiceClient(deps.extensionRuntime);
  return {
    ...deps,
    isChromeExtensionEnvironment: browser.mode === "extension" && browser.target === "chrome",
    extensionCommands: new ExtensionCommandService(deps.extensionRuntime),
    externalServiceClient,
    authClient: new AuthClient(deps.extensionRuntime),
    personaClient: new PersonaClient(deps.extensionRuntime),
    socialAccountClient,
    socialAccountResourceReader: new SocialAccountResourceReader(socialAccountClient, deps.extensionStorage),
    screenshotCapture: new ScreenshotCaptureService(
      deps.browserTabs,
      new EvidenceClient(deps.extensionRuntime),
      browser.mode === "extension" && browser.target === "chrome",
    ),
    api: createSidepanelApi(externalServiceClient),
  };
}
