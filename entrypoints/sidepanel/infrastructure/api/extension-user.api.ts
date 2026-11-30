import type { ExternalServiceClient } from "../../application/services/ExternalServiceClient";

export interface UpdateExtensionSessionPayload {
  schedule_start_time: string;
  schedule_end_time: string;
  automation?: boolean;
}

export const createExtensionUserApi = (externalServiceClient: ExternalServiceClient) => ({
  loginApi: (username: string, password: string, extensionId: string) =>
    externalServiceClient.request("login", { username, password, extensionId }),
  loginWithApikeyApi: (apiKey: string, extensionId: string) =>
    externalServiceClient.request("loginByApiKey", { apiKey, extensionId }),
  logoutApi: (extensionId: string) => externalServiceClient.request("logout", { extensionId }),
  updateExtensionSession: (extensionId: string, payload: UpdateExtensionSessionPayload) =>
    externalServiceClient.request("updateExtensionSession", { extensionId, payload }),
  getExtensionConfigInfo: (extensionConfigId: string, filter?: any) =>
    externalServiceClient.request("getExtensionConfigInfo", { extensionConfigId, filter }),
  deactivatePersona: (personaId: string) => externalServiceClient.request("deactivatePersona", { personaId }),
  activatePersonaSession: (personaId: string) =>
  externalServiceClient.request("activatePersonaSession", { personaId }),
});
