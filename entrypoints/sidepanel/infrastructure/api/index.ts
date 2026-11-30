import type { ExternalServiceClient } from "../../application/services/ExternalServiceClient";
import { createExtensionUserApi } from "./extension-user.api";
import { createPersonaApi } from "./persona.api";
import { createSocialAccountApi } from "./social-account.api";
import { createProxyApi } from "./proxy.api";
import { createProfileCaseApi } from "./profile-case.api";
import { createSourceMemberApi } from "./source-member.api";

export function createSidepanelApi(client: ExternalServiceClient) {
  return {
    extensionUser: createExtensionUserApi(client),
    persona: createPersonaApi(client),
    socialAccount: createSocialAccountApi(client),
    proxy: createProxyApi(client),
    profileCase: createProfileCaseApi(client),
    sourceMember: createSourceMemberApi(client),
  };
}

export type SidepanelApi = ReturnType<typeof createSidepanelApi>;
