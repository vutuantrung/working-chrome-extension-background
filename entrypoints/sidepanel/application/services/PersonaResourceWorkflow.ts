import type { SocialAccount } from "../../types/types";

export type PersonaResourceSessionOptions = {
  applyAutoCookies?: boolean;
  reapplyPlatformLogin?: boolean;
};

export type PersonaAccountProxy = {
  personaAccountProxy?: unknown;
  extensionAccountProxy?: unknown;
};

/** Dependencies are supplied at operation time so a provider never captures stale UI callbacks. */
export type PersonaResourceSessionDependencies = {
  hasExtensionConfig(): Promise<boolean>;
  getPersonaId(persona: unknown): string | undefined;
  extractPersonaProxy(persona: unknown): Record<string, unknown>;
  resolvePersonaProxy(persona: unknown, personaId: string): Promise<Record<string, unknown>>;
  persistPersonaProxy(proxy: Record<string, unknown>): Promise<void>;
  readAccounts(refresh: boolean): Promise<SocialAccount[]>;
  getSelectedPlatform(): string;
  readLoginMode(platformId: string): Promise<{ mode: "auto" | "manual"; account_id?: string }>;
  isLoginModeSelected(): boolean;
  accountsForPlatform(accounts: SocialAccount[], platformId: string): SocialAccount[];
  findAccountProxy(accounts: SocialAccount[], accountId?: string): unknown;
  applyEffectiveProxy(options: PersonaAccountProxy): Promise<void>;
  reapplyPlatformLogin(accounts: SocialAccount[]): Promise<void>;
  applyAutoCookies(account: SocialAccount): Promise<void>;
};

/** Coordinates persona-scoped resource reads and their established proxy/cookie order. */
export async function applyPersonaResourceSession(
  dependencies: PersonaResourceSessionDependencies,
  persona: unknown,
  options: PersonaResourceSessionOptions = {},
): Promise<void> {
  const useExtensionConfig = await dependencies.hasExtensionConfig();
  if (useExtensionConfig) return;

  const personaId = dependencies.getPersonaId(persona);
  const personaProxy = personaId
    ? await dependencies.resolvePersonaProxy(persona, personaId)
    : dependencies.extractPersonaProxy(persona);
  await dependencies.persistPersonaProxy(personaProxy);

  // This reader is backed by SocialAccountResourceReader and validates the
  // source/revision before credential-bearing resources reach this workflow.
  const accounts = await dependencies.readAccounts(true);
  const platformId = dependencies.getSelectedPlatform();
  const loginMode = await dependencies.readLoginMode(platformId);
  const platformAccounts = dependencies.accountsForPlatform(accounts, platformId);

  let accountProxy: PersonaAccountProxy = {};
  if (loginMode.mode === "auto") {
    accountProxy.personaAccountProxy = dependencies.findAccountProxy(
      platformAccounts, loginMode.account_id,
    );
  }
  await dependencies.applyEffectiveProxy(accountProxy);

  if (options.reapplyPlatformLogin) {
    await dependencies.reapplyPlatformLogin(accounts);
    return;
  }

  if (options.applyAutoCookies !== true || loginMode.mode !== "auto" ||
      !dependencies.isLoginModeSelected() || platformAccounts.length === 0) return;
  const account = platformAccounts.find((entry) => entry.account_id === loginMode.account_id) ?? platformAccounts[0];
  if (account?.cookies) await dependencies.applyAutoCookies(account);
}

export type PersonaSwitchResourceDependencies<TPersona, TSession> = {
  personaClient: {
    getState(): Promise<{ revision: number }>;
    switch(personaId: string, expectedRevision: number): Promise<{
      resourceSetupPending?: boolean;
      revision: number;
    }>;
    completeSwitchResources(personaId: string, expectedRevision: number): Promise<unknown>;
  };
  initializeAfterLogin(session: TSession | undefined, context: Record<string, unknown>, requireAcknowledgment: boolean): Promise<void>;
  normalizePersonaId(personaId: string): string;
  clearTransientState(): void;
  loadPersona(personaId: string): Promise<TPersona>;
  mirrorPersona(persona: TPersona, personaId: string): void;
  applyResources(persona: TPersona): Promise<void>;
  getSession(): Promise<TSession | undefined>;
};

/** Runs only the Sidepanel resource phase after Background has acknowledged a persona switch. */
export async function completePersonaSwitchResourceSetup<TPersona, TSession>(
  dependencies: PersonaSwitchResourceDependencies<TPersona, TSession>,
  requestedPersonaId: string,
): Promise<boolean> {
  const current = await dependencies.personaClient.getState();
  const personaId = dependencies.normalizePersonaId(requestedPersonaId);
  const selection = await dependencies.personaClient.switch(personaId, current.revision);
  if (!selection.resourceSetupPending) return false;

  dependencies.clearTransientState();
  const persona = await dependencies.loadPersona(personaId);
  dependencies.mirrorPersona(persona, personaId);
  await dependencies.applyResources(persona);
  await dependencies.initializeAfterLogin(await dependencies.getSession(), {}, true);
  await dependencies.personaClient.completeSwitchResources(personaId, selection.revision);
  return true;
}
