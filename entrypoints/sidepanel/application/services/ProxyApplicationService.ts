import type { SocialAccount } from "../../types/types";
import {
  findExtensionAccountProxyByPlatform,
  findPersonaSocialAccountProxy,
  resolveEffectiveProxy,
} from "../../../sidepanel/utils/resolveEffectiveProxy";

export type ProxyApplicationOptions = {
  personaAccountProxy?: unknown;
  extensionAccountProxy?: unknown;
  platform?: string;
};

export type ProxyApplicationDependencies = {
  readHasExtensionConfig(): Promise<boolean>;
  readExtensionProxy(): Promise<unknown>;
  readPersonaProxy(): Promise<unknown>;
  readLoginMode(): Promise<{ mode?: string; account_id?: string; platform?: string } | null | undefined>;
  getSelectedPlatform(): string | null;
  readAccounts(): Promise<SocialAccount[]>;
  accountsForPlatform(accounts: SocialAccount[], platformId: string): SocialAccount[];
  findPersonaAccountProxy(accounts: SocialAccount[], accountId?: string): unknown;
  findExtensionAccountProxy(accounts: SocialAccount[], platformId: string, accountId?: string): unknown;
  persistActiveProxy(proxy: Record<string, unknown>): Promise<void>;
  setProxy(proxy: Record<string, unknown>, requireAcknowledgment: boolean): Promise<void>;
  requireAcknowledgment(): boolean;
};

/** Resolve current proxy sources and retain mirror-before-runtime-command ordering. */
export async function applyEffectiveProxy(
  dependencies: ProxyApplicationDependencies,
  options: ProxyApplicationOptions = {},
): Promise<void> {
  const useExtensionConfig = await dependencies.readHasExtensionConfig();
  const extensionProxy = await dependencies.readExtensionProxy();
  const personaProxy = await dependencies.readPersonaProxy();
  const loginMode = await dependencies.readLoginMode();

  let extensionAccountProxy = options.extensionAccountProxy;
  let personaAccountProxy = options.personaAccountProxy;
  const activePlatform = options.platform ?? loginMode?.platform ??
    dependencies.getSelectedPlatform() ?? "facebook";

  if (useExtensionConfig && extensionAccountProxy === undefined && loginMode?.mode === "auto") {
    const accounts = await dependencies.readAccounts().catch(() => []);
    extensionAccountProxy = dependencies.findExtensionAccountProxy(
      accounts, activePlatform, loginMode.account_id,
    );
  }

  if (!useExtensionConfig && personaAccountProxy === undefined && loginMode?.mode === "auto") {
    const accounts = dependencies.accountsForPlatform(
      await dependencies.readAccounts().catch(() => []), activePlatform,
    );
    personaAccountProxy = dependencies.findPersonaAccountProxy(accounts, loginMode.account_id);
  }

  const { effective } = resolveEffectiveProxy({
    hasExtensionConfig: useExtensionConfig,
    extensionProxy,
    extensionAccountProxy: useExtensionConfig ? extensionAccountProxy : undefined,
    personaProxy: useExtensionConfig ? undefined : personaProxy,
    personaAccountProxy: useExtensionConfig ? undefined : personaAccountProxy,
  });
  await dependencies.persistActiveProxy(effective);
  await dependencies.setProxy(effective, dependencies.requireAcknowledgment());
}
