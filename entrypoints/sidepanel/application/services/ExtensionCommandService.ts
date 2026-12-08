import type { ExtensionRuntimePort } from "../../types/BrowserPorts";
import type { ExtensionCommandRequest, ExtensionCommandResponse, ProxyCommandResponse, ProxyConfigInput, SetAutomationEnabledResponse } from "../../../shared/runtime-contracts";

export class ExtensionCommandService {
  constructor(private readonly runtime: ExtensionRuntimePort) { }

  private send<T = unknown>(message: ExtensionCommandRequest): Promise<T> {
    return this.runtime.sendMessage<T>(message);
  }

  getExtensionId(): string {
    return this.runtime.getExtensionId();
  }

  getVersion(fallback = "0.0.0"): string {
    return this.runtime.getVersion(fallback);
  }

  subscribe(listener: Parameters<ExtensionRuntimePort["subscribe"]>[0]) {
    return this.runtime.subscribe(listener);
  }

  async getSettings<T = any>(): Promise<T | null> {
    const response = await this.send<ExtensionCommandResponse<T>>({ type: "GET_SETTINGS" });
    return response?.data ?? null;
  }

  async getUserInfo<T = any>(): Promise<T | null> {
    const response = await this.send<ExtensionCommandResponse<T>>({ type: "GET_USERINFO" });
    return response?.data ?? null;
  }

  async saveSettings(data: any): Promise<boolean> {
    const setSettingsRes = await this.send<ExtensionCommandResponse>({
      type: "SET_SETTINGS",
      inputs: { data },
    });

    if (setSettingsRes?.success !== true) {
      return false;
    }

    const setProxyRes = await this.send<ExtensionCommandResponse>({
      type: "SET_PROXY",
      inputs: { extension_proxy: data?.proxy },
    });

    return setProxyRes?.success === true;
  }

  async initializeAfterLogin(
    extensionSession: unknown,
    context: Record<string, unknown> = {},
    requireAcknowledgment = false,
  ): Promise<void> {
    const response = await this.send<ExtensionCommandResponse>({
      type: "INITIALIZE_AFTER_LOGIN",
      inputs: {
        extension_session: extensionSession,
        ...context,
      },
    });
    if (requireAcknowledgment && response?.success !== true) throw new Error("Background initialization not acknowledged");
  }

  async startPeriodicCheck(): Promise<void> {
    await this.send({ type: "START_PERIODIC_CHECK" });
  }

  async clearDataAfterLogout(): Promise<void> {
    await this.send({ type: "CLEAR_DATA_AFTER_LOGOUT" });
  }

  async setProxy(extensionProxy: unknown, requireAcknowledgment = false): Promise<void> {
    const response = await this.send<ProxyCommandResponse>({
      type: "SET_PROXY",
      inputs: { extension_proxy: extensionProxy as ProxyConfigInput },
    });
    if (requireAcknowledgment && response?.success !== true) throw new Error("Proxy setup not acknowledged");
  }

  async setAutomationEnabled(enabled: boolean): Promise<void> {
    try {
      const response = await this.send<SetAutomationEnabledResponse>({
        type: "SET_AUTOMATION_ENABLED",
        inputs: { enabled },
      });
      if (response?.success === true) return;
    } catch {
      // Keep transport failures bounded at the UI boundary.
    }
    throw new Error("Automation setting was not saved");
  }

  async getFacebookAccountCache<T = any>(): Promise<T | null> {
    const response = await this.send<ExtensionCommandResponse<T>>({
      type: "GET_FB_ACCOUNT_CACHE",
    });
    return response?.ok && response?.data ? response.data : null;
  }

  async cancelTask(taskId: string): Promise<void> {
    await this.send({
      type: "CANCEL_TASK",
      inputs: { taskId },
    });
  }
}
