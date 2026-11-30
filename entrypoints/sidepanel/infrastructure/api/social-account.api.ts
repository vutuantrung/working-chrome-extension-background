import type { ExternalServiceClient } from "../../application/services/ExternalServiceClient";

export const createSocialAccountApi = (externalServiceClient: ExternalServiceClient) => ({
  getSocialAccountProxy: (id: string) => externalServiceClient.request("getSocialAccountProxy", { id }),
  getSocialAccountGroups: (id: string, offset?: number, limit?: number) => externalServiceClient.request("getSocialAccountGroups", { id, offset, limit }),
  getSocialAccountsByPersona: (personaId: string, filter?: any) => externalServiceClient.request("getSocialAccountsByPersona", { personaId, filter }),
});
