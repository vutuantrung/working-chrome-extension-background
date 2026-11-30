import type { ExternalServiceClient } from "../../application/services/ExternalServiceClient";

import type { GetProfileCasesResponse, ProfileCase, RequestResult } from "../../types/types";

type EvidenceMetadata = { name: string; description: string; capture_time: number };
type CaseInfo = Partial<Pick<ProfileCase, "name" | "platform" | "profile_url" | "origin_url" | "description">>;
type ImageUpdate = { id: string; name: string; description: string };

export const createProfileCaseApi = (externalServiceClient: ExternalServiceClient) => ({
  getProfileCases: (filter?: any) =>
    externalServiceClient.request<GetProfileCasesResponse>("getProfileCases", { filter }),
  createProfileCase: (profileCase: ProfileCase, dataUrls: string[], metadata: EvidenceMetadata[]) =>
    externalServiceClient.request<ProfileCase>("createProfileCase", { profileCase, dataUrls, metadata }),
  patchCaseInfo: (profileCaseId: string, info: CaseInfo, updateImages: ImageUpdate[], deleteIds: string[]) =>
    externalServiceClient.request<ProfileCase>("patchCaseInfo", { profileCaseId, info, updateImages, deleteIds }),
  postCaseImages: async (profileCaseId: string, dataUrls: string[], metadata: EvidenceMetadata[]) => {
    const response = await externalServiceClient.request<true | RequestResult<null>>("postCaseImages", {
      profileCaseId, dataUrls, metadata,
    });
    return response === true ? { success: true, data: null } : response;
  },
});
