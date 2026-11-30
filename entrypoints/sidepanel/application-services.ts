import type { SidepanelBrowserDependencies } from "./infrastructure/browser-initialization";
import type { ExtensionCommandService } from "./application/services/ExtensionCommandService";
import type { ExternalServiceClient } from "./application/services/ExternalServiceClient";
import type { AuthClient } from "./application/services/AuthClient";
import type { PersonaClient } from "./application/services/PersonaClient";
import type { SocialAccountClient } from "./application/services/SocialAccountClient";
import type { SocialAccountResourceReader } from "./application/services/SocialAccountResourceReader";
import type { ScreenshotCaptureService } from "./application/services/ScreenshotCaptureService";
import type { SidepanelApi } from "./infrastructure/api";

export interface ApplicationServices extends SidepanelBrowserDependencies {
  isChromeExtensionEnvironment: boolean;
  extensionCommands: ExtensionCommandService;
  externalServiceClient: ExternalServiceClient;
  authClient: AuthClient;
  personaClient: PersonaClient;
  socialAccountClient: SocialAccountClient;
  socialAccountResourceReader: SocialAccountResourceReader;
  screenshotCapture: ScreenshotCaptureService;
  api: SidepanelApi;
}
