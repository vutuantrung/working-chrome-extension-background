import type { ExternalServiceClient } from "../../application/services/ExternalServiceClient";

export const createProxyApi = (externalServiceClient: ExternalServiceClient) => ({
  getProxiesByPersona: (personaId: string, filter?: any) => externalServiceClient.request("getProxiesByPersona", { personaId, filter }),
  getProxyInfo: (proxy_id: string) => externalServiceClient.request("getProxyInfo", { proxy_id }),
});
