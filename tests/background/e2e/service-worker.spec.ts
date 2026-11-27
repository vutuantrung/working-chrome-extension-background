import { test, expect, chromium, type BrowserContext, type Worker } from "@playwright/test";
import { fileURLToPath } from "node:url";
import path from "node:path";

const extensionPath = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "fixture",
);
let context: BrowserContext;
let worker: Worker;

test.beforeAll(async () => {
  context = await chromium.launchPersistentContext("", {
    channel: "chromium",
    headless: true,
    args: [
      `--disable-extensions-except=${extensionPath}`,
      `--load-extension=${extensionPath}`,
    ],
  });
  worker = context.serviceWorkers()[0] ?? await context.waitForEvent("serviceworker");
});

test.afterAll(async () => {
  await context?.close();
});

test("starts a genuine Manifest V3 background Service Worker", async () => {
  expect(worker.url()).toMatch(/^chrome-extension:\/\/[^/]+\/background\.js$/);
  const extensionId = new URL(worker.url()).hostname;
  expect(extensionId).toMatch(/^[a-p]{32}$/);
});

test("receives Chrome runtime messages from an extension page", async () => {
  // A message originating inside the Service Worker is not delivered back
  // to its own onMessage listener. Use a separate extension page as sender.
  const extensionId = new URL(worker.url()).hostname;
  const page = await context.newPage();
  try {
    await page.goto(`chrome-extension://${extensionId}/sender.html`);
    const response = await page.evaluate(async () =>
      chrome.runtime.sendMessage({ type: "TEST_PING" }),
    );
    expect(response).toEqual({ ok: true, source: "background-fixture" });
  } finally {
    await page.close();
  }
});

test("observes genuine chrome.storage change events", async () => {
  await worker.evaluate(async () => {
    await chrome.storage.local.clear();
    await chrome.storage.local.set({ "e2e:input": "hello" });
  });
  await expect.poll(async () =>
    worker.evaluate(async () =>
      (await chrome.storage.local.get("e2e:observed"))["e2e:observed"],
    ),
  ).toBe("hello");
});

test("creates and removes genuine Chrome alarms", async () => {
  const alarm = await worker.evaluate(async () => {
    await chrome.alarms.create("e2e:tick", { delayInMinutes: 1 });
    const created = await chrome.alarms.get("e2e:tick");
    await chrome.alarms.clear("e2e:tick");
    return { name: created?.name, removed: !(await chrome.alarms.get("e2e:tick")) };
  });
  expect(alarm).toEqual({ name: "e2e:tick", removed: true });
});

test("can interact with tabs without opening the Side Panel", async () => {
  const extensionUrl = `chrome-extension://${new URL(worker.url()).hostname}/sender.html`;
  const opened = await worker.evaluate(async () => {
    const expectedUrl = chrome.runtime.getURL("sender.html");
    let createdTabId: number | undefined;
    let removeUpdateListener = () => {};
    const loadedTab = new Promise<chrome.tabs.Tab>((resolve, reject) => {
      const timeout = setTimeout(() => {
        removeUpdateListener();
        reject(new Error("Chrome tab did not finish loading"));
      }, 5_000);
      const listener = (tabId: number, changeInfo: chrome.tabs.OnUpdatedInfo, tab: chrome.tabs.Tab) => {
        if (tabId === createdTabId && changeInfo.status === "complete" && tab.url === expectedUrl) {
          clearTimeout(timeout);
          removeUpdateListener();
          resolve(tab);
        }
      };
      chrome.tabs.onUpdated.addListener(listener);
      removeUpdateListener = () => chrome.tabs.onUpdated.removeListener(listener);
    });
    const tabId = await new Promise<number>((resolve, reject) => {
      chrome.tabs.create({ url: expectedUrl, active: false }, (tab) => {
        const error = chrome.runtime.lastError;
        if (error) {
          reject(new Error(error.message));
          return;
        }
        if (typeof tab?.id !== "number") {
          removeUpdateListener();
          reject(new Error("Chrome did not return a tab ID"));
          return;
        }
        resolve(tab.id);
      });
    });
    createdTabId = tabId;
    const loaded = await loadedTab;
    const found = await new Promise<chrome.tabs.Tab>((resolve, reject) => {
      chrome.tabs.get(tabId, (tab) => {
        const error = chrome.runtime.lastError;
        if (error) reject(new Error(error.message));
        else resolve(tab);
      });
    });
    await new Promise<void>((resolve, reject) => {
      chrome.tabs.remove(tabId, () => {
        const error = chrome.runtime.lastError;
        if (error) reject(new Error(error.message));
        else resolve();
      });
    });
    return { id: found.id, url: found.url, loadedUrl: loaded.url };
  });
  expect(opened.id).toEqual(expect.any(Number));
  expect(opened.url).toBe(extensionUrl);
  expect(opened.loadedUrl).toBe(extensionUrl);
});
