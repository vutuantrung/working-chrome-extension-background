/** Focused Side Panel ↔ Background contracts. Legacy/content messages remain open-ended. */
export type RuntimeSuccess<T> = { success: true; data: T };
export type RuntimeFailure = { success: false; error?: string; code?: string };
export type RuntimeResult<T> = RuntimeSuccess<T> | RuntimeFailure;

export type AuthRequest =
  | { type: "AUTH_LOGIN"; inputs: { username: string; password: string; extensionId: string } }
  | { type: "AUTH_LOGIN_BY_API_KEY"; inputs: { apiKey: string; extensionId: string } }
  | { type: "AUTH_AUTO_LOGIN"; inputs: { extensionId: string } }
  | { type: "AUTH_LOGOUT" | "AUTH_RESTART"; inputs: { extensionId: string } }
  | { type: "AUTH_RECOVER_SESSION"; inputs: { extensionId: string; allowLegacyCredentials: boolean } }
  | { type: "AUTH_GET_STATE" };
export type AuthResponse<T = unknown> = RuntimeResult<T>;

export type PersonaSummary = {
  id: string; first_name: string; last_name: string; nickname: string; job: string;
  gender: string; country: string; status: string;
};
export type PersonaState = {
  selectedPersonaId: string | null;
  selectedPersona: PersonaSummary | null;
  mode: "config_bound" | "persona_bound";
  canSwitch: boolean;
  revision: number;
  resourceSetupPending: boolean;
  status: "unselected" | "selected" | "active" | "reconciliation_required";
};
export type PersonaPreparation = {
  state: PersonaState;
  candidates: PersonaSummary[];
  recommendedPersonaId: string | null;
  status: "ready" | "selection_required";
};
export type PersonaRequest =
  | { type: "PERSONA_GET_STATE" | "PERSONA_PREPARE_SELECTION" | "PERSONA_ENSURE_DEFAULT" }
  | { type: "PERSONA_ACTIVATE" | "PERSONA_SWITCH" | "PERSONA_SELECT"; inputs: { personaId: string; expectedRevision?: number } }
  | { type: "PERSONA_COMPLETE_SWITCH_RESOURCES"; inputs: { personaId: string; expectedRevision: number } };
export type PersonaResponse<T = unknown> = RuntimeResult<T>;

export const SOCIAL_ACCOUNT_PLATFORMS = ["facebook", "tiktok", "x", "threads"] as const;
export type SocialAccountPlatform = (typeof SOCIAL_ACCOUNT_PLATFORMS)[number];
export type AccountSource = { userId: string; sessionId: string } & (
  | { type: "extension_config"; extensionConfigId: string }
  | { type: "persona"; personaId: string }
);
export type SocialAccountSummary = {
  accountId: string; platform: SocialAccountPlatform; name?: string; status?: string;
  hasCookies: boolean; hasProxy: boolean;
};
type CatalogIdentity = { source: AccountSource; accounts: SocialAccountSummary[] };
export type SocialAccountState = CatalogIdentity & (
  | { status: "uninitialized"; revision: 0; refreshedAt: null }
  | { status: "cached"; revision: number; refreshedAt: number }
);
export type RefreshedSocialAccountState = Extract<SocialAccountState, { status: "cached" }>;
export type SocialAccountRequest =
  | { type: "SOCIAL_ACCOUNT_GET_STATE"; inputs?: { platform: SocialAccountPlatform } }
  | { type: "SOCIAL_ACCOUNT_REFRESH" };
export type SocialAccountErrorCode =
  | "AUTH_REQUIRED" | "PERSONA_REQUIRED" | "ACCOUNT_SOURCE_CHANGED" | "ACCOUNT_LOAD_FAILED"
  | "UNSUPPORTED_PLATFORM" | "INVALID_RESPONSE" | "REQUEST_TIMEOUT" | "TRANSPORT_FAILED" | "UNKNOWN_ERROR";
export type SocialAccountResponse = RuntimeResult<SocialAccountState>;

export type ExternalServiceName =
  | "login" | "loginByApiKey" | "logout" | "updateExtensionSession"
  | "getExtensionConfigInfo" | "deactivatePersona" | "activatePersonaSession"
  | "getPersonas" | "getPersonaById" | "createPersona"
  | "getProxiesByPersona" | "getProxyInfo"
  | "getSocialAccountProxy" | "getSocialAccountGroups"
  | "getSocialAccountsByPersona" | "getProfileCases" | "createProfileCase"
  | "patchCaseInfo" | "postCaseImages" | "getMemberSourcesGroup" | "getMemberSourcesApi";
/** Legacy service bodies are deliberately passthrough records; service-specific validation stays at existing boundaries. */
export type ExternalServiceRequest = {
  type: "CALL_EXTERNAL_SERVICE";
  inputs: { serviceName: ExternalServiceName; body: Record<string, any> };
};
export type ExternalServiceResponse = unknown;

export type ExtensionCommandRequest =
  | { type: "EVIDENCE_BEGIN_CAPTURE"; inputs: { caseId: string; target: { tabId: number; windowId: number } } }
  | { type: "SET_AUTOMATION_ENABLED"; inputs: { enabled: boolean } }
  | { type: "GET_SETTINGS" | "GET_USERINFO" | "START_PERIODIC_CHECK" | "CLEAR_DATA_AFTER_LOGOUT" | "GET_FB_ACCOUNT_CACHE" }
  | { type: "SET_SETTINGS"; inputs: { data: unknown } }
  | { type: "SET_PROXY"; inputs: { extension_proxy: ProxyConfigInput } }
  | { type: "INITIALIZE_AFTER_LOGIN"; inputs: { extension_session: unknown; [key: string]: unknown } }
  | { type: "CANCEL_TASK"; inputs: { taskId: string } };
/** Legacy SET_PROXY wire values retained; credentials and arbitrary API options are not part of the contract. */
export type ProxyConfigInput = "system" | "" | false | 0 | null | undefined | { host?: string; port?: string | number; active?: boolean };
export type ProxyCommandResponse =
  | { success: true; initialized: boolean; updated: boolean; timestamp: string }
  | { success: false; error: string; code: "INVALID_PROXY" | "NOT_AUTHORIZED" | "PROXY_APPLY_FAILED" | "PROXY_NOT_APPLIED"; timestamp: string };
/** Command response shapes remain operation-specific, and several commands ignore the acknowledgement. */
export type ExtensionCommandResponse<T = unknown> =
  | { success?: boolean; ok?: boolean; data?: T }
  | null
  | undefined;

export type EvidenceBeginCaptureRequest = Extract<ExtensionCommandRequest, { type: "EVIDENCE_BEGIN_CAPTURE" }>;
export type EvidenceBeginCaptureResponse = { success: true } | { success: false; error: string; code: string };
export type SetAutomationEnabledRequest = Extract<ExtensionCommandRequest, { type: "SET_AUTOMATION_ENABLED" }>;
export type SetAutomationEnabledResponse =
  | { success: true }
  | { success: false; code: "NOT_AUTHORIZED" | "INVALID_INPUT" | "STORAGE_WRITE_FAILED" };
