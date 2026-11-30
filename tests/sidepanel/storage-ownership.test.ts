import { afterEach, describe, expect, it, vi } from "vitest";
import { ChromeAppStorageAdapter } from "../../entrypoints/sidepanel/infrastructure/chrome/ChromeAppStorageAdapter";
import { ChromeExtensionStorageAdapter } from "../../entrypoints/sidepanel/infrastructure/chrome/ChromeExtensionStorageAdapter";
import { BrowserAppStorageAdapter } from "../../entrypoints/sidepanel/infrastructure/web/BrowserAppStorageAdapter";
import { BrowserExtensionStorageAdapter } from "../../entrypoints/sidepanel/infrastructure/web/BrowserExtensionStorageAdapter";
import {
  getAppLoginModeKey,
  getAppLoginModeRemoveKey,
  getLoginModeKey,
  removeLoginMode,
  writeLoginMode,
  type LoginModeStorage,
} from "../../entrypoints/sidepanel/application/services/loginModeStorage";

class MemoryStorage implements Storage {
  private values = new Map<string, string>();
  get length() { return this.values.size; }
  clear() { this.values.clear(); }
  getItem(key: string) { return this.values.get(key) ?? null; }
  key(index: number) { return [...this.values.keys()][index] ?? null; }
  removeItem(key: string) { this.values.delete(key); }
  setItem(key: string, value: string) { this.values.set(key, String(value)); }
}

function installChromeStorage() {
  const values: Record<string, unknown> = {};
  const listeners = new Set<(changes: Record<string, any>, area: string) => void>();
  const onChanged = {
    addListener: vi.fn((listener: (changes: Record<string, any>, area: string) => void) => listeners.add(listener)),
    removeListener: vi.fn((listener: (changes: Record<string, any>, area: string) => void) => listeners.delete(listener)),
  };
  const storageLocal = {
    get: vi.fn(async (keys?: string | string[] | null) => {
      const names = keys == null ? Object.keys(values) : typeof keys === "string" ? [keys] : keys;
      return Object.fromEntries(names.filter(key => key in values).map(key => [key, values[key]]));
    }),
    set: vi.fn(async (items: Record<string, unknown>) => {
      const changes: Record<string, unknown> = {};
      for (const [key, newValue] of Object.entries(items)) {
        changes[key] = { oldValue: values[key], newValue };
        values[key] = newValue;
      }
      for (const listener of listeners) listener(changes as any, "local");
    }),
    remove: vi.fn(async (keys: string | string[]) => {
      for (const key of typeof keys === "string" ? [keys] : keys) delete values[key];
    }),
    clear: vi.fn(async () => { for (const key of Object.keys(values)) delete values[key]; }),
  };
  Object.defineProperty(globalThis, "chrome", {
    configurable: true,
    value: { storage: { local: storageLocal, onChanged } },
  });
  return { values, storageLocal, onChanged, listeners };
}

afterEach(() => {
  Reflect.deleteProperty(globalThis, "chrome");
  Reflect.deleteProperty(globalThis, "localStorage");
});

describe("login-mode storage ownership", () => {
  it("keeps the existing platform key mapping without assuming an exhaustive platform set", () => {
    expect(getLoginModeKey("facebook")).toBe("fbLoginMode");
    expect(getAppLoginModeKey()).toBe("local:fbLoginMode");
    expect(getLoginModeKey("tiktok")).toBe("tiktokLoginMode");
    expect(getAppLoginModeKey()).toBe("local:fbLoginMode");
    expect(getAppLoginModeRemoveKey("tiktok")).toBe("local:tiktokLoginMode");
  });

  it("uses one Chrome local key for the fbLoginMode aliases and preserves value shape", async () => {
    const chrome = installChromeStorage();
    const appStorage = new ChromeAppStorageAdapter();
    const extensionStorage = new ChromeExtensionStorageAdapter();
    const setEvent = vi.fn();
    const unsubscribe = extensionStorage.subscribeKey("fbLoginMode", (newValue, oldValue) => setEvent(newValue, oldValue));
    const storage: LoginModeStorage = { appStorage, extensionStorage };

    await writeLoginMode(storage, "facebook", {
      extensionValue: "auto",
      appValue: { mode: "auto", platform: "facebook" },
      order: "extension-first",
      bestEffort: true,
    });

    for (const listener of chrome.listeners) {
      listener({ fbLoginMode: { newValue: "ignored-sync" } }, "sync");
    }
    expect(setEvent).toHaveBeenCalledTimes(2);

    expect(chrome.storageLocal.set.mock.calls).toEqual([
      [{ fbLoginMode: "auto" }],
      [{ fbLoginMode: { mode: "auto", platform: "facebook" } }],
    ]);
    expect(chrome.values.fbLoginMode).toEqual({ mode: "auto", platform: "facebook" });
    expect(setEvent).toHaveBeenLastCalledWith({ mode: "auto", platform: "facebook" }, "auto");
    unsubscribe();
    expect(chrome.onChanged.removeListener).toHaveBeenCalledTimes(1);
  });

  it("keeps Web preview compatibility writes in distinct existing namespaces", async () => {
    const localStorage = new MemoryStorage();
    Object.defineProperty(globalThis, "localStorage", { configurable: true, value: localStorage });
    const appStorage = new BrowserAppStorageAdapter();
    const extensionStorage = new BrowserExtensionStorageAdapter();
    await writeLoginMode({ appStorage, extensionStorage }, "tiktok", {
      extensionValue: "manual",
      appValue: { mode: "manual", platform: "tiktok" },
      order: "extension-first",
      bestEffort: true,
    });

    expect(localStorage.getItem("sidepanel:extension:tiktokLoginMode")).toBe('"manual"');
    expect(localStorage.getItem("sidepanel:app:fbLoginMode")).toBe('{"mode":"manual","platform":"tiktok"}');
    expect(await appStorage.getItem("local:fbLoginMode")).toEqual({ mode: "manual", platform: "tiktok" });
    expect(await extensionStorage.getValue("tiktokLoginMode")).toBe("manual");
  });

  it("preserves app-only writes and propagates their failure", async () => {
    const appStorage = { getItem: vi.fn(), setItem: vi.fn().mockRejectedValue(new Error("storage unavailable")), removeItem: vi.fn() };
    const extensionStorage = { set: vi.fn(), remove: vi.fn() };
    await expect(writeLoginMode({ appStorage, extensionStorage }, "facebook", {
      appValue: { mode: "manual" },
    })).rejects.toThrow("storage unavailable");
    expect(appStorage.setItem).toHaveBeenCalledWith("local:fbLoginMode", { mode: "manual" });
    expect(extensionStorage.set).not.toHaveBeenCalled();
  });

  it("keeps independent best-effort write failures and existing remove order", async () => {
    const order: string[] = [];
    const storage: LoginModeStorage = {
      appStorage: {
        setItem: vi.fn(async () => { order.push("app"); throw new Error("app unavailable"); }),
        getItem: vi.fn(async () => { order.push("read-shared"); return null; }),
        removeItem: vi.fn(async (key) => { order.push(`remove-app:${key}`); }),
      },
      extensionStorage: {
        set: vi.fn(async () => { order.push("extension"); }),
        remove: vi.fn(async (key) => { order.push(`remove-extension:${key}`); }),
      },
    };
    await writeLoginMode(storage, "threads", {
      appValue: { mode: "manual", platform: "threads" },
      extensionValue: "manual",
      order: "extension-first",
      bestEffort: true,
    });
    await removeLoginMode(storage, "threads");

    expect(order).toEqual([
      "extension", "app", "remove-extension:threadsLoginMode", "remove-app:local:threadsLoginMode",
      "read-shared",
    ]);
  });

  it("preserves cleanup failure ordering when extension removal fails", async () => {
    const appStorage = { getItem: vi.fn(), setItem: vi.fn(), removeItem: vi.fn() };
    const extensionStorage = {
      set: vi.fn(),
      remove: vi.fn().mockRejectedValue(new Error("extension remove failed")),
    };
    await expect(removeLoginMode({ appStorage, extensionStorage }, "facebook"))
      .rejects.toThrow("extension remove failed");
    expect(appStorage.removeItem).not.toHaveBeenCalled();
  });

  it("preserves the existing paired write order for persona reapplication", async () => {
    const order: string[] = [];
    const storage: LoginModeStorage = {
      appStorage: { getItem: vi.fn(async () => null), setItem: vi.fn(async () => { order.push("app"); }), removeItem: vi.fn() },
      extensionStorage: { set: vi.fn(async () => { order.push("extension"); }), remove: vi.fn() },
    };
    await writeLoginMode(storage, "facebook", {
      appValue: { mode: "auto", account_id: "sample-account" },
      extensionValue: "auto",
      order: "app-first",
      bestEffort: true,
    });
    expect(order).toEqual(["app", "extension"]);
  });

  it("removes only a matching non-Facebook shared record after existing cleanup", async () => {
    const chrome = installChromeStorage();
    const appStorage = new ChromeAppStorageAdapter();
    const extensionStorage = new ChromeExtensionStorageAdapter();
    const storage = { appStorage, extensionStorage };
    await writeLoginMode(storage, "tiktok", {
      extensionValue: "auto", appValue: { mode: "auto", platform: "tiktok" },
      order: "extension-first",
    });
    await removeLoginMode(storage, "tiktok");
    expect(chrome.values).not.toHaveProperty("tiktokLoginMode");
    expect(chrome.values).not.toHaveProperty("fbLoginMode");
    expect(chrome.storageLocal.remove.mock.calls).toEqual([["tiktokLoginMode"], ["tiktokLoginMode"], ["fbLoginMode"]]);

    await writeLoginMode(storage, "threads", {
      extensionValue: "manual", appValue: { mode: "manual", platform: "threads" },
      order: "extension-first",
    });
    await removeLoginMode(storage, "tiktok");
    expect(chrome.values.fbLoginMode).toEqual({ mode: "manual", platform: "threads" });
  });

  it("preserves untagged and missing shared records and keeps Facebook cleanup unchanged", async () => {
    const appStorage = { getItem: vi.fn().mockResolvedValue({ mode: "auto" }), setItem: vi.fn(), removeItem: vi.fn() };
    const extensionStorage = { set: vi.fn(), remove: vi.fn().mockResolvedValue(undefined) };
    await removeLoginMode({ appStorage, extensionStorage }, "x");
    expect(appStorage.getItem).toHaveBeenCalledTimes(1);
    expect(appStorage.removeItem).toHaveBeenCalledTimes(1);
    expect(appStorage.removeItem).toHaveBeenCalledWith("local:xLoginMode");

    appStorage.getItem.mockResolvedValueOnce(null);
    appStorage.removeItem.mockClear();
    await removeLoginMode({ appStorage, extensionStorage }, "threads");
    expect(appStorage.removeItem).toHaveBeenCalledTimes(1);

    appStorage.getItem.mockClear();
    appStorage.removeItem.mockClear();
    await removeLoginMode({ appStorage, extensionStorage }, "facebook");
    expect(appStorage.getItem).not.toHaveBeenCalled();
    expect(appStorage.removeItem).toHaveBeenCalledExactlyOnceWith("local:fbLoginMode");
  });

  it("keeps Web preview app and extension namespaces separate during conditional cleanup", async () => {
    const localStorage = new MemoryStorage();
    Object.defineProperty(globalThis, "localStorage", { configurable: true, value: localStorage });
    const appStorage = new BrowserAppStorageAdapter();
    const extensionStorage = new BrowserExtensionStorageAdapter();
    const storage = { appStorage, extensionStorage };
    await writeLoginMode(storage, "threads", {
      extensionValue: "manual", appValue: { mode: "manual", platform: "threads" },
      order: "extension-first",
    });
    await removeLoginMode(storage, "threads");
    expect(localStorage.getItem("sidepanel:extension:threadsLoginMode")).toBeNull();
    expect(localStorage.getItem("sidepanel:app:fbLoginMode")).toBeNull();
    expect(localStorage.getItem("sidepanel:app:threadsLoginMode")).toBeNull();
  });

  it("propagates shared-record read/remove failures and does not inspect after prerequisite failure", async () => {
    const appStorage = {
      getItem: vi.fn().mockResolvedValue({ platform: "threads" }),
      setItem: vi.fn(),
      removeItem: vi.fn().mockResolvedValue(undefined),
    };
    const extensionStorage = { set: vi.fn(), remove: vi.fn().mockResolvedValue(undefined) };
    await expect(removeLoginMode({ appStorage, extensionStorage }, "threads")).resolves.toBeUndefined();

    appStorage.getItem.mockRejectedValueOnce(new Error("read failed"));
    await expect(removeLoginMode({ appStorage, extensionStorage }, "threads")).rejects.toThrow("read failed");
    appStorage.removeItem
      .mockResolvedValueOnce(undefined)
      .mockRejectedValueOnce(new Error("shared remove failed"));
    await expect(removeLoginMode({ appStorage, extensionStorage }, "threads")).rejects.toThrow("shared remove failed");

    extensionStorage.remove.mockRejectedValueOnce(new Error("prerequisite remove failed"));
    appStorage.getItem.mockClear();
    await expect(removeLoginMode({ appStorage, extensionStorage }, "threads")).rejects.toThrow("prerequisite remove failed");
    expect(appStorage.getItem).not.toHaveBeenCalled();

    appStorage.removeItem.mockRejectedValueOnce(new Error("derived remove failed"));
    appStorage.getItem.mockClear();
    await expect(removeLoginMode({ appStorage, extensionStorage }, "threads")).rejects.toThrow("derived remove failed");
    expect(appStorage.getItem).not.toHaveBeenCalled();
  });
});
