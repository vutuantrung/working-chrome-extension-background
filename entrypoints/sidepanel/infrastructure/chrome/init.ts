import type { SidepanelBrowserDependencies } from "../browser-initialization";
import { ChromeExtensionStorageAdapter } from "./ChromeExtensionStorageAdapter";
import { ChromeAppStorageAdapter } from "./ChromeAppStorageAdapter";
import { ChromeRuntimeAdapter } from "./ChromeRuntimeAdapter";
import { ChromeTabsAdapter } from "./ChromeTabsAdapter";
import { ChromeCookiesAdapter } from "./ChromeCookiesAdapter";
import { ChromeProxyAdapter } from "./ChromeProxyAdapter";
import { ChromeScriptingAdapter } from "./ChromeScriptingAdapter";
import { BrowserLocalStorageAdapter } from "../web/BrowserLocalStorageAdapter";

export function createChromeSidepanelDependencies(): SidepanelBrowserDependencies {
  return {
    extensionStorage: new ChromeExtensionStorageAdapter(),
    appStorage: new ChromeAppStorageAdapter(),
    localStorageService: new BrowserLocalStorageAdapter(),
    extensionRuntime: new ChromeRuntimeAdapter(),
    browserTabs: new ChromeTabsAdapter(),
    browserCookies: new ChromeCookiesAdapter(),
    browserProxy: new ChromeProxyAdapter(),
    browserScripting: new ChromeScriptingAdapter(),
  };
}
