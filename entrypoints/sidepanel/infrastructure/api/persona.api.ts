import type { ExternalServiceClient } from "../../application/services/ExternalServiceClient";

export const createPersonaApi = (externalServiceClient: ExternalServiceClient) => ({
  getPersonas: (userId: string, filter?: any) => externalServiceClient.request("getPersonas", { userId, filter }),
  createPersona: () => externalServiceClient.request("createPersona"),
  getPersonaById: (persona_id: string) => externalServiceClient.request("getPersonaById", { persona_id }),
});
