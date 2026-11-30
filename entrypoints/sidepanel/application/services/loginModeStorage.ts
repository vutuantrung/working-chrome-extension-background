import type { AppStoragePort, ExtensionStoragePort } from "../../types/BrowserPorts";

export type LoginMode = "auto" | "manual";

export function getLoginModeKey(platformId: string): string {
  return platformId === "facebook" ? "fbLoginMode" : `${platformId}LoginMode`;
}

export function getAppLoginModeKey(): string {
  // Existing app-side record is a shared Facebook-named selection envelope,
  // even when the extension compatibility key is platform-specific.
  return "local:fbLoginMode";
}

export function getAppLoginModeRemoveKey(platformId: string): string {
  return platformId === "facebook" ? "local:fbLoginMode" : `local:${platformId}LoginMode`;
}

export type LoginModeStorage = {
  appStorage: Pick<AppStoragePort, "getItem" | "setItem" | "removeItem">;
  extensionStorage: Pick<ExtensionStoragePort, "set" | "remove">;
};

export type LoginModeWrite = {
  appValue?: unknown;
  extensionValue?: LoginMode;
  order?: "app-first" | "extension-first";
  /** Existing call sites either require the app write or treat each mirror as best-effort. */
  bestEffort?: boolean;
};

/**
 * One logical login-mode mutation path. App and extension operations are kept
 * distinct because Chrome aliases them to one key while Web preview stores
 * them in separate compatibility namespaces.
 */
export async function writeLoginMode(
  storage: LoginModeStorage,
  platformId: string,
  write: LoginModeWrite,
): Promise<void> {
  const appOperation = write.appValue === undefined
    ? undefined
    : () => storage.appStorage.setItem(getAppLoginModeKey(), write.appValue);
  const extensionOperation = write.extensionValue === undefined
    ? undefined
    : () => storage.extensionStorage.set({ [getLoginModeKey(platformId)]: write.extensionValue });
  const operations = write.order === "extension-first"
    ? [extensionOperation, appOperation]
    : [appOperation, extensionOperation];

  for (const operation of operations) {
    if (!operation) continue;
    if (!write.bestEffort) {
      await operation();
      continue;
    }
    try {
      await operation();
    } catch {
      // Preserve the existing independent best-effort compatibility writes.
    }
  }
}

/** Keep the existing extension-then-app cleanup order and failure behavior. */
export async function removeLoginMode(
  storage: LoginModeStorage,
  platformId: string,
): Promise<void> {
  await storage.extensionStorage.remove(getLoginModeKey(platformId));
  await storage.appStorage.removeItem(getAppLoginModeRemoveKey(platformId));

  if (platformId === "facebook") return;
  const shared = await storage.appStorage.getItem<{ platform?: unknown }>(getAppLoginModeKey());
  if (shared?.platform === platformId) {
    await storage.appStorage.removeItem(getAppLoginModeKey());
  }
}
