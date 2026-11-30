import {
  createContext,
  useContext,
  useState,
  useEffect,
  ReactNode,
} from "react";
import { useNavigate } from "react-router-dom";
import { useApplicationServices } from "./ApplicationServicesContext";
import type { ApplicationServices } from "../application-services";
import type { BrowserCookie, CookieSetDetails, StorageChangeMap } from "../types/BrowserPorts";
import type { AuthLoginResult } from "../application/services/AuthClient";
import { AuthWorkflow } from "../application/services/AuthWorkflow";
import {
  applyPersonaResourceSession,
  completePersonaSwitchResourceSetup,
} from "../application/services/PersonaResourceWorkflow";
import { applyEffectiveProxy as applyProxySources } from "../application/services/ProxyApplicationService";
import { getLoginModeKey, writeLoginMode } from "../application/services/loginModeStorage";
import {
  getPlatformCookieDomains,
} from "../../sidepanel/utils/social-cookie-domains";
import {
  getSelectedPlatformId,
  normalizeSameSite,
  parsePersonaRecord
} from "../helpers/helpers";
import type {
  PlatformId,
  AuthContextType,
  LoginResult,
  NonFacebookPlatform,
  SocialAccount,
  User
} from "../types/types";
import {
  extractPersonaProxy,
  findPersonaSocialAccountProxy,
  hasExtensionConfigId,
  findExtensionAccountProxyByPlatform,
  isActiveProxy,
} from "../../sidepanel/utils/resolveEffectiveProxy";
import { decryptCookieString } from "../../sidepanel/utils/cookieCipher";
import { PLATFORM_URLS } from "../helpers/constants";
import { useTranslation } from "../helpers/i18n";

const MANUAL_PLATFORM_COOKIES_KEY = "local:manualPlatformCookies";
const LEGACY_MANUAL_FB_COOKIES_KEY = "local:manualFacebookCookies";

const toCookieDetails = (cookie: any): CookieSetDetails => {
  const domain = typeof cookie?.domain === "string" ? cookie.domain : "";
  const path = typeof cookie?.path === "string" ? cookie.path : "/";
  const urlDomain = domain.startsWith(".") ? domain.substring(1) : domain;
  const details: CookieSetDetails = {
    url: `https://${urlDomain}${path}`,
    name: cookie.name,
    value: cookie.value,
    domain,
    path,
    secure: cookie.secure,
    httpOnly: cookie.httpOnly,
    sameSite: normalizeSameSite(cookie.sameSite),
  };

  if (!cookie.session && cookie.expirationDate) {
    details.expirationDate = cookie.expirationDate;
  }

  return details;
};

const applyCookieList = async (cookiesRaw: any, browserCookies: ApplicationServices["browserCookies"]): Promise<boolean> => {
  try {
    const decrypted = decryptCookieString(cookiesRaw);
    const cookiesData = typeof decrypted === "string" ? JSON.parse(decrypted) : decrypted;
    if (!Array.isArray(cookiesData) || !cookiesData.length) return false;

    for (const cookie of cookiesData) {
      await browserCookies.set(toCookieDetails(cookie));
    }
    return true;
  } catch (cookieError) {
    console.error("[AuthContext] Failed to restore cookies:", cookieError);
    return false;
  }
};

const cookieRemovalUrl = (cookie: BrowserCookie): string => {
  const host = cookie.domain.startsWith(".")
    ? cookie.domain.slice(1)
    : cookie.domain;
  const path = cookie.path || "/";
  return `https://${host}${path}`;
};

const clearCookiesForDomain = async (domain: string, browserCookies: ApplicationServices["browserCookies"]): Promise<void> => {
  try {
    const cookies = await browserCookies.getAllByDomain(domain);
    await Promise.all(cookies.map((cookie) => browserCookies.remove(cookieRemovalUrl(cookie), cookie.name)));
  } catch {
    // Best-effort cleanup.
  }
};

const clearPlatformBrowserCookies = async (platformId: string, browserCookies: ApplicationServices["browserCookies"]): Promise<void> => {
  const domains = getPlatformCookieDomains(platformId);
  await Promise.all(domains.map((d) => clearCookiesForDomain(d, browserCookies)));
};

const readPlatformLoginMode = async (platformId: string, appStorage: ApplicationServices["appStorage"], extensionStorage: ApplicationServices["extensionStorage"]): Promise<{ mode: "auto" | "manual"; account_id?: string }> => {
  const stored = await appStorage.getItem<{
    mode?: string;
    account_id?: string;
  }>("local:fbLoginMode");

  try {
    const chromeResult = await extensionStorage.get(getLoginModeKey(platformId));
    const chromeMode = chromeResult?.[getLoginModeKey(platformId)] as
      | "auto"
      | "manual"
      | undefined;
    if (chromeMode === "auto" || chromeMode === "manual") {
      return {
        mode: chromeMode,
        account_id: stored?.account_id,
      };
    }
  } catch { }

  if (stored?.mode === "auto" || stored?.mode === "manual") {
    return {
      mode: stored.mode,
      account_id: stored.account_id,
    };
  }

  return { mode: "manual" };
};

const accountsForPlatform = (accounts: SocialAccount[], platformId: string): SocialAccount[] =>
  accounts.filter((a) => {
    const p = String(a.platform ?? "").toLowerCase();
    const normalized = p === "twitter" ? "x" : p;
    return (
      normalized === platformId &&
      String(a.status ?? "active").toLowerCase() === "active"
    );
  });

const applyStoredManualSocialCookies = async (stored: unknown, browserCookies: ApplicationServices["browserCookies"]): Promise<boolean> => {
  let parsed = stored;
  if (typeof stored === "string") {
    try {
      parsed = JSON.parse(stored);
    } catch {
      return false;
    }
  }

  if (Array.isArray(parsed)) {
    return applyCookieList(parsed, browserCookies);
  }

  if (parsed && typeof parsed === "object") {
    let anyApplied = false;
    for (const value of Object.values(parsed as Record<string, unknown>)) {
      if (Array.isArray(value) && value.length) {
        const ok = await applyCookieList(value, browserCookies);
        if (ok) anyApplied = true;
      }
    }
    return anyApplied;
  }

  return false;
};

export const AuthContext = createContext<AuthContextType | undefined>(undefined);


export function AuthProvider({ children }: { children: ReactNode }) {
  const services = useApplicationServices();
  const {
    appStorage, authClient, personaClient, socialAccountResourceReader,
    browserCookies, browserTabs, extensionCommands, extensionStorage,
    localStorageService, api,
  } = services;
  const [user, setUser] = useState<User | null>(null);
  const [loading, setLoading] = useState(true);
  const [facebookAccounts, setFacebookAccounts] = useState<SocialAccount[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [extensionId, setExtensionId] = useState<string | null>(null);
  const [extensionProxy, setExtensionProxy] = useState<any>(null);
  // True when the current session was established via apikey (not username/password).
  // Used to hide the logout button for apikey-managed sessions.
  const [isApikeySession, setIsApikeySession] = useState(false);
  // Keep the complete local restore/setup workflow single-flight across
  // mount, storage notifications and polling (including StrictMode effects).
  const [authWorkflow] = useState(() => new AuthWorkflow(authClient));
  const navigate = useNavigate();

  const { t } = useTranslation();

  const setActiveProxy = async (proxy: any) => {
    setExtensionProxy(proxy);
    await appStorage.setItem("local:activeProxy", proxy);
  };

  const readHasExtensionConfig = async (): Promise<boolean> => {
    const storedUser = await appStorage.getItem<User>("local:user");
    return hasExtensionConfigId(
      storedUser?.extension_session?.extension_config_id,
    );
  };

  const applyEffectiveProxy = async (opts?: {
    personaAccountProxy?: unknown;
    extensionAccountProxy?: unknown;
    platform?: string;
  }) => {
    await applyProxySources({
      readHasExtensionConfig: readHasExtensionConfig,
      readExtensionProxy: () => appStorage.getItem("local:extensionProxy"),
      readPersonaProxy: () => appStorage.getItem("local:personaProxy"),
      readLoginMode: () => appStorage.getItem("local:fbLoginMode"),
      getSelectedPlatform: () => getSelectedPlatformId(localStorageService) as PlatformId | null,
      readAccounts: () => readSessionAccounts(false, false),
      accountsForPlatform,
      findPersonaAccountProxy: findPersonaSocialAccountProxy,
      findExtensionAccountProxy: findExtensionAccountProxyByPlatform,
      persistActiveProxy: setActiveProxy,
      setProxy: (proxy, requireAcknowledgment) => extensionCommands.setProxy(proxy, requireAcknowledgment),
      requireAcknowledgment: () => authWorkflow.isPersonaSwitchInFlight,
    }, opts);
  };

  // R3.2: Background owns both source resolution and catalog persistence.
  const readSessionAccounts = async (refresh = false, updateState = true): Promise<SocialAccount[]> => {
    try {
      const accounts = await socialAccountResourceReader.read(refresh);
      if (updateState) setFacebookAccounts(accountsForPlatform(accounts, "facebook"));
      return accounts;
    } catch (error) {
      if (updateState) setFacebookAccounts([]);
      throw error;
    }
  };

  const reapplyPlatformLoginAfterPersonaSwitch = async (accounts: SocialAccount[]) => {
    if (localStorageService.getItem("fbLoginModeSelected") !== "1") return;
    const platformId = (getSelectedPlatformId(localStorageService) as PlatformId | null) ?? "facebook";
    const loginMode = await readPlatformLoginMode(platformId, appStorage, extensionStorage);
    const platformAccounts = accountsForPlatform(accounts, platformId);

    if (loginMode.mode === "auto") {
      const useExtensionConfig = await readHasExtensionConfig();
      const autoAccount =
        platformAccounts.find((a) => a.account_id === loginMode.account_id) ??
        platformAccounts[0];

      if (!autoAccount?.cookies) {
        throw new Error("No assigned account cookies for selected platform");
      }

      let personaAccountProxy: unknown;
      if (useExtensionConfig) {
        const allSocialAccounts = accounts;
        personaAccountProxy = findExtensionAccountProxyByPlatform(
          allSocialAccounts,
          platformId,
          autoAccount.account_id,
        );
        await applyEffectiveProxy({
          extensionAccountProxy: personaAccountProxy,
        });
      } else {
        personaAccountProxy = findPersonaSocialAccountProxy(
          platformAccounts,
          autoAccount.account_id,
        );
        await applyEffectiveProxy({ personaAccountProxy });
      }

      await writeLoginMode({ appStorage, extensionStorage }, platformId, {
        appValue: { mode: "auto" as const, account_id: autoAccount.account_id },
        extensionValue: "auto",
        order: "app-first",
        bestEffort: true,
      });

      await clearPlatformBrowserCookies(platformId, browserCookies);
      if (!(await applyCookieList(autoAccount.cookies, browserCookies))) throw new Error("Persona cookie application failed");
      return;
    }

    await clearPlatformBrowserCookies(platformId, browserCookies);
    try {
      await appStorage.removeItem(MANUAL_PLATFORM_COOKIES_KEY);
      await appStorage.removeItem(LEGACY_MANUAL_FB_COOKIES_KEY);
    } catch (err) {
      console.warn("[AuthContext] Failed to clear manual cookie backup:", err);
    }

    await writeLoginMode({ appStorage, extensionStorage }, platformId, {
      appValue: { mode: "manual" },
      extensionValue: "manual",
      order: "app-first",
      bestEffort: true,
    });
  };

  const getPersonaId = (persona: unknown): string | undefined => {
    if (!persona || typeof persona !== "object") return undefined;
    const id = (persona as { id?: unknown }).id;
    if (id === null || id === undefined) return undefined;
    const s = String(id).trim();
    return s.length > 0 ? s : undefined;
  };

  // Document-local mirrors remain until route/platform callers migrate.
  const mirrorPersonaSelection = (persona: unknown, personaId: string) => {
    localStorageService.setItem("selectedPersonaId", personaId);
    localStorageService.setItem("selectedPersona", JSON.stringify(persona));
    window.dispatchEvent(new Event("localStorageSync"));
  };

  const clearPersonaMirror = () => {
    localStorageService.removeItem("selectedPersonaId");
    localStorageService.removeItem("selectedPersona");
    window.dispatchEvent(new Event("localStorageSync"));
  };

  // Transitional raw detail fetch for existing resource setup (R2.3/R3/R4).
  const loadSelectedPersona = async (personaId: string) => {
    const persona = parsePersonaRecord(await api.persona.getPersonaById(personaId));
    if (!persona || getPersonaId(persona) !== personaId) throw new Error("Invalid persona details");
    return persona;
  };

  const resolvePersonaProxy = async (
    persona: unknown,
    personaId: string,
    { skipIfCached = false }: { skipIfCached?: boolean } = {},
  ): Promise<Record<string, unknown>> => {
    // First try extracting proxy embedded in the persona object
    const embedded = extractPersonaProxy(persona);
    if (isActiveProxy(embedded)) return embedded;

    if (skipIfCached) {
      const cached =
        await appStorage.getItem<Record<string, unknown>>("local:personaProxy");
      if (
        cached &&
        typeof cached === "object" &&
        Object.keys(cached).length > 0
      ) {
        console.log(
          "[AuthContext] resolvePersonaProxy: using cached proxy, skipping API",
        );
        return cached;
      }
    }

    // Persona has no proxy — fetch from API
    try {
      const list = await api.proxy.getProxiesByPersona(personaId);
      if (Array.isArray(list)) {
        const active = list.find((p: any) => p.active && p.status === "live");
        const first = active ?? list[0];
        if (first && typeof first === "object") {
          return {
            ...first,
            username: first.username || undefined,
            password: first.password || undefined,
          };
        }
      }
    } catch (err) {
      console.warn(
        "[AuthContext] getProxies failed for persona",
        personaId,
        err,
      );
    }
    return {};
  };

  const ensureDefaultPersonaForExtensionConfig = async (): Promise<void> => {
    try {
      const selected = await personaClient.ensureDefault();
      const id = selected.selectedPersonaId;
      if (!id) throw new Error("Default persona activation not acknowledged");
      mirrorPersonaSelection(await loadSelectedPersona(id), id);
    } catch {
      clearPersonaMirror();
      console.warn("[AuthContext] Default persona activation failed");
    }
  };

  const applyPersonaSession = async (
    persona: unknown,
    options?: {
      applyAutoCookies?: boolean;
      reapplyPlatformLogin?: boolean;
    },
  ) => {
    await applyPersonaResourceSession({
      hasExtensionConfig: readHasExtensionConfig,
      getPersonaId,
      extractPersonaProxy,
      resolvePersonaProxy,
      persistPersonaProxy: (proxy) => appStorage.setItem("local:personaProxy", proxy),
      readAccounts: (refresh) => readSessionAccounts(refresh),
      getSelectedPlatform: () => (getSelectedPlatformId(localStorageService) as PlatformId | null) ?? "facebook",
      readLoginMode: (platformId) => readPlatformLoginMode(platformId, appStorage, extensionStorage),
      isLoginModeSelected: () => localStorageService.getItem("fbLoginModeSelected") === "1",
      accountsForPlatform,
      findAccountProxy: findPersonaSocialAccountProxy,
      applyEffectiveProxy: (proxyOptions) => applyEffectiveProxy(proxyOptions),
      reapplyPlatformLogin: reapplyPlatformLoginAfterPersonaSwitch,
      applyAutoCookies: async (account) => {
        await writeLoginMode({ appStorage, extensionStorage }, "facebook", {
          appValue: { mode: "auto" as const, account_id: account.account_id },
        });
        await applyCookieList(account.cookies, browserCookies);
      },
    }, persona, options);
  };

  const persistAndApplyPersonaProxy = async (persona: unknown) => {
    await applyPersonaSession(persona, { applyAutoCookies: false });
  };

  const applyPersonaOnSelect = async (persona: unknown) => {
    const id = getPersonaId(persona);
    if (!id) throw new Error("Invalid persona ID");
    await personaClient.activate(id);
    const resolved = await loadSelectedPersona(id);
    if (!(await readHasExtensionConfig())) {
      await applyPersonaSession(resolved, { applyAutoCookies: false });
    }
    mirrorPersonaSelection(resolved, id);
  };

  const switchPersona = async (personaId: string): Promise<{ success: boolean; error?: string }> => {
    return authWorkflow.runPersonaSwitch<{ success: boolean; error?: string }>(async () => {
      await completePersonaSwitchResourceSetup({
        personaClient,
        initializeAfterLogin: (session, context, requireAcknowledgment) =>
          extensionCommands.initializeAfterLogin(session, context, requireAcknowledgment),
        normalizePersonaId: (id) => id.trim(),
        clearTransientState: () => {
          setFacebookAccounts([]);
          setExtensionProxy(null);
        },
        loadPersona: loadSelectedPersona,
        mirrorPersona: mirrorPersonaSelection,
        applyResources: (persona) => applyPersonaSession(persona, { reapplyPlatformLogin: true }),
        getSession: async () => (await appStorage.getItem<User>("local:user"))?.extension_session,
      }, personaId);
      return { success: true };
    }, { success: false, error: "Another session operation is running" }, err => ({
      success: false,
      error: err instanceof Error ? err.message : "Persona switch failed",
    }));
  };

  const hasExtensionConfig = hasExtensionConfigId(user?.extension_session?.extension_config_id);
  const canSwitchPersona = !hasExtensionConfig;

  const restoreSelectedPersonaResources = async (updateState = false) => {
    try {
      const selection = await personaClient.getState();
      const personaId = selection.selectedPersonaId;
      if (!personaId || selection.status !== "active") { clearPersonaMirror(); if (updateState && !(await readHasExtensionConfig())) setFacebookAccounts([]); return; }
      if (selection.resourceSetupPending) { setError("Persona resource setup is pending. Open Switch Persona to resume."); return; }
      const persona = await loadSelectedPersona(personaId);
      mirrorPersonaSelection(persona, personaId);
      const personaProxy = personaId
        ? await resolvePersonaProxy(persona, personaId, { skipIfCached: true })
        : extractPersonaProxy(persona);

      await appStorage.setItem("local:personaProxy", personaProxy);
      if (!(await readHasExtensionConfig())) await readSessionAccounts(false, updateState);
    } catch {
      if (updateState) setFacebookAccounts([]);
    }
  };

  const resolveAccountProxy = async (): Promise<{
    personaAccountProxy?: unknown;
    extensionAccountProxy?: unknown;
  }> => {
    const fbLoginMode = await appStorage.getItem<{
      mode?: string;
      account_id?: string;
      platform?: string;
    }>("local:fbLoginMode");

    if (fbLoginMode?.mode !== "auto") return {};

    const useExtensionConfig = await readHasExtensionConfig();
    const accounts = await readSessionAccounts(false, false).catch(() => []);

    if (!accounts.length) return {};

    const activePlatform =
      fbLoginMode?.platform ??
      (getSelectedPlatformId(localStorageService) as PlatformId | null) ??
      "facebook";

    if (useExtensionConfig) {
      return {
        extensionAccountProxy: findExtensionAccountProxyByPlatform(
          accounts,
          activePlatform,
          fbLoginMode.account_id,
        ),
      };
    }

    return {
      personaAccountProxy: findPersonaSocialAccountProxy(
        accountsForPlatform(accounts, activePlatform),
        fbLoginMode.account_id,
      ),
    };
  };

  const applyConfigProxyAndManualCookieSnapshot = async () => {
    await restoreSelectedPersonaResources(false);

    const accountProxyOpts = await resolveAccountProxy();
    await applyEffectiveProxy(accountProxyOpts);

    const manualNew = await appStorage.getItem<any>(MANUAL_PLATFORM_COOKIES_KEY);
    const manualLegacy = manualNew
      ? null
      : await appStorage.getItem<any>(LEGACY_MANUAL_FB_COOKIES_KEY);
    const manualCookies = manualNew ?? manualLegacy;
    if (!manualCookies) return;

    const applied = await applyStoredManualSocialCookies(manualCookies, browserCookies);
    if (applied) {
      try {
        await appStorage.removeItem(MANUAL_PLATFORM_COOKIES_KEY);
        await appStorage.removeItem(LEGACY_MANUAL_FB_COOKIES_KEY);
      } catch (err) {
        console.warn("[AuthContext] Failed to clear manual cookies:", err);
      }
    }
  };

  const resumeSocialPlatformAfterRelogin = async (platform: NonFacebookPlatform) => {
    await applyConfigProxyAndManualCookieSnapshot();
    await browserTabs.createTab(PLATFORM_URLS[platform], true);
  };

  useEffect(() => {
    const handleAuthExpiredEvent = () => {
      // A 401 from an in-progress sign-in is not an existing-session expiry.
      if (!authWorkflow.canHandleAuthExpired()) return;
      void handleSessionExpired();
    };

    // Listen for same-page dispatched event (from popup's own API calls)
    window.addEventListener("AUTH_EXPIRED", handleAuthExpiredEvent);
    // Listen for cross-context messages (from background/content scripts)
    const messageListener = (message: any) => {
      if (message.type === "AUTH_STATE_CHANGED" && message.reason === "recovery") {
        void reconcileRecoveredState(message.success === true);
      } else if (message.type === "AUTH_EXPIRED") {
        handleAuthExpiredEvent();
      }
    };
    const unsubscribeRuntime = extensionCommands.subscribe(messageListener);

    return () => {
      window.removeEventListener("AUTH_EXPIRED", handleAuthExpiredEvent);
      unsubscribeRuntime();
    };
  }, []);

  const loginWithMode = async (mode: "auto" | "manual", platform?: string): Promise<LoginResult> => {
    const selectedPlatform = platform ?? "facebook";
    const fbLoginModeData: {
      mode: "auto" | "manual";
      account_id?: string;
      platform?: string;
    } = { mode, platform: selectedPlatform };
    await writeLoginMode({ appStorage, extensionStorage }, "facebook", {
      appValue: fbLoginModeData,
    });

    const platformUrl = PLATFORM_URLS[selectedPlatform] ?? PLATFORM_URLS.facebook;
    const useExtensionConfig = await readHasExtensionConfig();

    if (mode === "auto") {
      let restoredAccounts: SocialAccount[];
      try {
        restoredAccounts = accountsForPlatform(await readSessionAccounts(true), selectedPlatform);
      } catch {
        return { success: false, reason: "unknown" };
      }
      if (!restoredAccounts.length) {
        return { success: false, reason: "no_accounts" };
      }

      const autoAccount = restoredAccounts.find((a) => a.account_id === fbLoginModeData.account_id) ?? restoredAccounts[0];

      if (useExtensionConfig) {
        const accountProxy = findExtensionAccountProxyByPlatform(
          restoredAccounts,
          selectedPlatform,
          autoAccount.account_id,
        );

        await applyEffectiveProxy({ extensionAccountProxy: accountProxy });
      } else {
        await applyEffectiveProxy({
          personaAccountProxy: findPersonaSocialAccountProxy(
            restoredAccounts,
            autoAccount.account_id,
          ),
        });
      }

      if (!autoAccount?.cookies) {
        return { success: false, reason: "no_cookies" };
      }

      fbLoginModeData.account_id = autoAccount.account_id;
      await writeLoginMode({ appStorage, extensionStorage }, "facebook", {
        appValue: fbLoginModeData,
      });

      const applied = await applyCookieList(autoAccount.cookies, browserCookies);
      if (!applied) {
        return { success: false, reason: "cookies_invalid" };
      }

      await browserTabs.createTab(platformUrl, true);
      return { success: true };
    }

    await applyConfigProxyAndManualCookieSnapshot();
    await browserTabs.createTab(platformUrl, true);
    return { success: true };
  };

  useEffect(() => {
    setExtensionId(extensionCommands.getExtensionId());
    void checkAuthAndRestore(true);
  }, []);

  useEffect(() => {
    let mounted = true;

    const onStorageChanged = (changes: StorageChangeMap, area: string) => {
      if (!mounted) return;
      if (area !== "local") return;
      if (!user) return;

      if (changes.activeProxy) {
        setExtensionProxy(changes.activeProxy.newValue ?? null);
        return;
      }

      if (changes.extensionProxy) {
        const next = changes.extensionProxy.newValue ?? null;
        setExtensionProxy((prev: any) => {
          if (
            prev &&
            typeof prev === "object" &&
            Object.keys(prev).length > 0
          ) {
            return prev;
          }
          return next;
        });
      }
    };

    const unsubscribeStorage = extensionStorage.subscribe(onStorageChanged);

    return () => {
      mounted = false;
      unsubscribeStorage();
    };
  }, [user]);

  // The UI only signals a possible authentication-state change. Background
  // reads the injected API key and decides whether sign-in is necessary.
  useEffect(() => {
    if (user) return;
    const requestAutoLogin = () => { void checkAuthAndRestore(); };
    const unsubscribe = extensionStorage.subscribe((changes, area) => {
      if (area === "local" && Object.prototype.hasOwnProperty.call(changes, "apikey")) {
        requestAutoLogin();
      }
    });
    const intervalId = setInterval(requestAutoLogin, 5000);
    return () => {
      unsubscribe();
      clearInterval(intervalId);
    };
  }, [user]);

  // Background authenticates, normalizes and persists the session.
  // Persona, platform and proxy orchestration remain here until their migration.
  const applyAuthenticatedSession = async (result: AuthLoginResult): Promise<boolean> => {
    const { user: newUser, isApikeySession: apiKeySession, extensionConfig: extensionConfigInfo, configurationUnavailable } = result;
    authWorkflow.markAuthenticated();
    setUser(newUser);
    setIsApikeySession(apiKeySession);
    const useExtensionConfig = hasExtensionConfigId(newUser.extension_session?.extension_config_id);

    try {
      if (useExtensionConfig) {
        if (configurationUnavailable) throw new Error("Extension configuration unavailable");
        await appStorage.setItem("local:extensionProxy", extensionConfigInfo?.proxy || {});

        const allSocialAccounts = await readSessionAccounts(true);

        await ensureDefaultPersonaForExtensionConfig();
        // Notify AppRoutes so it picks up the newly-set selectedPersonaId
        // (ensureDefaultPersonaForExtensionConfig persists the selected persona in
        // the same tab, which doesn't fire the 'storage' event).
        window.dispatchEvent(new Event("localStorageSync"));
        await extensionCommands.initializeAfterLogin(
          newUser.extension_session,
          {
            extension_config: extensionConfigInfo || {},
            extension_proxy: extensionConfigInfo?.proxy || {},
            all_social_accounts: allSocialAccounts,
          },
        );
      } else {
        await restoreSelectedPersonaResources(true);
        await extensionCommands.initializeAfterLogin(newUser.extension_session);
      }
      await extensionCommands.startPeriodicCheck();
    } catch (err) {
      console.error("[AuthContext] Failed to initialize extension:", err);
    }

    await restoreSelectedPersonaResources(true);
    const accountProxyOpts = await resolveAccountProxy();
    await applyEffectiveProxy(accountProxyOpts);
    return true;
  };

  const restoreExistingSession = async (storedUser: User, storedIsApikeySession: boolean) => {
    // Restore existing session (user previously logged in)
    authWorkflow.markAuthenticated();
    setUser(storedUser);
    // Restore the apikey-session flag so the logout button stays hidden.
    setIsApikeySession(storedIsApikeySession === true);

    if (hasExtensionConfigId(storedUser.extension_session?.extension_config_id)) {
      await ensureDefaultPersonaForExtensionConfig();
      // Sync React state in AppRoutes after persona ID may have been set
      window.dispatchEvent(new Event("localStorageSync"));
    }

    if (hasExtensionConfigId(storedUser.extension_session?.extension_config_id)) {
      await readSessionAccounts(false).catch(() => undefined);
    }

    await restoreSelectedPersonaResources(true);

    const storedActiveProxy = await appStorage.getItem<any>("local:activeProxy");
    if (storedActiveProxy) {
      setExtensionProxy(storedActiveProxy);
    } else {
      const storedProxy = await appStorage.getItem<any>("local:extensionProxy");
      if (storedProxy) setExtensionProxy(storedProxy);
    }

    const accountProxyOpts = await resolveAccountProxy();
    await applyEffectiveProxy(accountProxyOpts);

    if (storedUser.extension_session) {
      try {
        await extensionCommands.initializeAfterLogin(storedUser.extension_session);
      } catch (err) {
        console.error("[AuthContext] Failed to sync settings:", err);
      }
    }

  };

  const checkAuthAndRestore = (initial = false): Promise<void> => {
    return authWorkflow.checkAuthAndRestore(extensionCommands.getExtensionId(), initial, {
      applyAuthenticatedSession,
      restoreExistingSession,
      applyAnonymousState: () => {
        setFacebookAccounts([]);
        setExtensionProxy(null);
      },
      finishInitialRestore: () => setLoading(false),
      warnInitialRestoreFailure: () => console.warn("[AuthContext] Initial authentication check failed"),
    });
  };

  // Manual sign-in cannot overlap a Sidepanel auto-login/setup workflow.
  const login = async (username: string, password: string): Promise<boolean> => {
    return authWorkflow.login(username, password, extensionId || extensionCommands.getExtensionId(), {
      applyAuthenticatedSession,
      clearError: () => setError(null),
      setError,
    });
  };

  const resetSignedOutUi = () => {
    // These keys live in document-local storage, not extension storage.
    localStorageService.removeItem("fbLoginModeSelected");
    localStorageService.removeItem("selectedPersonaId");
    localStorageService.removeItem("selectedPersona");
    authWorkflow.markSignedOut();
    setUser(null);
    setIsApikeySession(false);
    setFacebookAccounts([]);
    setExtensionProxy(null);
  };

  const endAuthenticationSession = async (mode: "logout" | "restart"): Promise<void> => {
    return authWorkflow.endSession(mode, extensionCommands.getExtensionId(), {
      resetSignedOutUi,
      clearError: () => setError(null),
      setError,
      errorMessage: t(mode === "logout" ? "logoutFailed" : "restartFailed"),
      warnRemoteSignoutFailure: () => {
        console.warn("[AuthContext] Local logout completed; remote signout not confirmed");
      },
    });
  };

  const logout = () => endAuthenticationSession("logout");

  // Background has already performed recovery. Read its authoritative state;
  // never issue a second sign-in in response to a completion notification.
  const reconcileRecoveredState = async (success: boolean) => {
    return authWorkflow.reconcileRecoveredState(success, {
      readState: () => authClient.getState(),
      applyState: (nextUser, isApiKey) => {
        setUser(nextUser);
        setIsApikeySession(isApiKey);
      },
      resetSignedOutUi,
      navigateToLogin: () => navigate("/login"),
      setError,
    });
  };

  const handleSessionExpired = async () => {
    // Only the UI-owned selection flag crosses the boundary; credentials do not.
    const allowLegacyCredentials = Boolean(localStorageService.getItem("fbLoginModeSelected"));
    return authWorkflow.handleSessionExpired(
      extensionCommands.getExtensionId(), allowLegacyCredentials, {
        applyAuthenticatedSession,
        resetSignedOutUi,
        navigateToLogin: () => navigate("/login"),
        setError,
      },
    );
  };

  const restart = () => endAuthenticationSession("restart");

  const clearError = () => setError(null);

  return (
    <AuthContext.Provider
      value={{
        user,
        facebookAccounts,
        extensionProxy,
        loading,
        login,
        loginWithMode,
        resumeSocialPlatformAfterRelogin,
        logout,
        restart,
        applyEffectiveProxy,
        persistAndApplyPersonaProxy,
        applyPersonaOnSelect,
        hasExtensionConfig,
        canSwitchPersona,
        switchPersona,
        isAuthenticated: !!user,
        isApikeySession,
        error,
        clearError,
      }}
    >
      {children}
    </AuthContext.Provider>
  );
}

export function useAuth() {
  const context = useContext(AuthContext);
  if (context === undefined) {
    throw new Error("useAuth must be used within an AuthProvider");
  }
  return context;
}
