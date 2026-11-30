import type { ExtensionRuntimePort } from "../../types/BrowserPorts";
import type { User } from "../../types/types";
import type { AuthRequest, AuthResponse } from "../../../shared/runtime-contracts";

export type AuthState = { user: User | null; isApikeySession: boolean };
export type AuthLoginResult = {
  user: User;
  isApikeySession: boolean;
  extensionConfig: any;
  configurationUnavailable: boolean;
};

export type AutoLoginResult =
  | { status: "anonymous" }
  | { status: "restored"; user: User; isApikeySession: boolean }
  | { status: "authenticated"; session: AuthLoginResult };

export type SessionEndResult = {
  cleared: true;
  snapshotPreserved: boolean;
  signoutConfirmed: boolean | null;
};

export type RecoveryResult =
  | { status: "recovered"; session: AuthLoginResult }
  | { status: "signed_out"; snapshotPreserved: boolean };

export class AuthClient {
  constructor(private readonly runtime: ExtensionRuntimePort, private readonly timeoutMs = 125_000) { }

  private async request<T>(message: AuthRequest): Promise<T> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const timeout = new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error("Authentication request timed out")), this.timeoutMs);
      });
      const response = await Promise.race([
        this.runtime.sendMessage<AuthResponse<T>>(message),
        timeout,
      ]);
      if (!response || response.success !== true || response.data == null) {
        throw new Error(response?.success === false
          ? response.error || "Authentication failed"
          : "Invalid authentication response");
      }
      return response.data;
    } finally {
      if (timer !== undefined) clearTimeout(timer);
    }
  }

  login(username: string, password: string, extensionId: string): Promise<AuthLoginResult> {
    return this.request({ type: "AUTH_LOGIN", inputs: { username, password, extensionId } });
  }

  loginByApiKey(apiKey: string, extensionId: string): Promise<AuthLoginResult> {
    return this.request({ type: "AUTH_LOGIN_BY_API_KEY", inputs: { apiKey, extensionId } });
  }

  autoLogin(extensionId: string): Promise<AutoLoginResult> {
    return this.request({ type: "AUTH_AUTO_LOGIN", inputs: { extensionId } });
  }

  private async endSession(type: "AUTH_LOGOUT" | "AUTH_RESTART", extensionId: string): Promise<SessionEndResult> {
    const result = await this.request<SessionEndResult>({ type, inputs: { extensionId } });
    if (result.cleared !== true) throw new Error("Background did not acknowledge session cleanup");
    return result;
  }

  logout(extensionId: string): Promise<SessionEndResult> {
    return this.endSession("AUTH_LOGOUT", extensionId);
  }

  restart(extensionId: string): Promise<SessionEndResult> {
    return this.endSession("AUTH_RESTART", extensionId);
  }

  async recoverSession(extensionId: string, allowLegacyCredentials = false): Promise<RecoveryResult> {
    const result = await this.request<RecoveryResult>({ type: "AUTH_RECOVER_SESSION", inputs: { extensionId, allowLegacyCredentials } });
    if (result.status === "signed_out" && typeof result.snapshotPreserved === "boolean") return result;
    if (result.status === "recovered" && result.session?.user?.id) return result;
    throw new Error("Invalid session recovery response");
  }

  getState(): Promise<AuthState> {
    return this.request({ type: "AUTH_GET_STATE" });
  }
}
