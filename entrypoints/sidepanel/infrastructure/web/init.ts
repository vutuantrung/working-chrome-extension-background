import type { SidepanelBrowserDependencies } from "../browser-initialization";
import { BrowserExtensionStorageAdapter } from "./BrowserExtensionStorageAdapter";
import { BrowserAppStorageAdapter } from "./BrowserAppStorageAdapter";
import { BrowserLocalStorageAdapter } from "./BrowserLocalStorageAdapter";
import { BrowserRuntimeAdapter } from "./BrowserRuntimeAdapter";
import { BrowserTabsAdapter } from "./BrowserTabsAdapter";
import { BrowserCookiesAdapter } from "./BrowserCookiesAdapter";
import { BrowserProxyAdapter } from "./BrowserProxyAdapter";
import { BrowserScriptingAdapter } from "./BrowserScriptingAdapter";

export function createWebSidepanelDependencies(): SidepanelBrowserDependencies {
  return {
    extensionStorage: new BrowserExtensionStorageAdapter(),
    appStorage: new BrowserAppStorageAdapter(),
    localStorageService: new BrowserLocalStorageAdapter(),
    extensionRuntime: new BrowserRuntimeAdapter(),
    browserTabs: new BrowserTabsAdapter(),
    browserCookies: new BrowserCookiesAdapter(),
    browserProxy: new BrowserProxyAdapter(),
    browserScripting: new BrowserScriptingAdapter(),
  };
}
