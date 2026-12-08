type MemoryStorage = Storage & { readonly length: number };

function installMemoryStorage(): void {
  const values = new Map<string, string>();
  const storage: MemoryStorage = {
    get length() { return values.size; },
    clear() { values.clear(); },
    getItem(key) { return values.get(String(key)) ?? null; },
    key(index) { return [...values.keys()][index] ?? null; },
    removeItem(key) { values.delete(String(key)); },
    setItem(key, value) { values.set(String(key), String(value)); },
  };

  try {
    Object.defineProperty(window, "localStorage", {
      configurable: false,
      enumerable: true,
      get: () => storage,
    });
    if (window.localStorage !== storage) throw new Error("Memory Storage shim verification failed.");
  } catch (error) {
    throw new Error("Could not install the memory-only Storage shim; preview stopped.", { cause: error });
  }
}

async function start(): Promise<void> {
  const root = document.getElementById("root");
  if (!root) throw new Error("Preview root element is missing.");

  installMemoryStorage();

  const scenarioValue = new URLSearchParams(window.location.search).get("scenario") ?? "login";
  if (scenarioValue !== "login" && scenarioValue !== "settings" && scenarioValue !== "authenticated-shell") {
    throw new Error(`Unsupported preview scenario: ${scenarioValue}`);
  }
  const scenario = scenarioValue;
  const searchParams = new URLSearchParams(window.location.search);
  const datasetValues = searchParams.getAll("dataset");
  if (datasetValues.length > 1) throw new Error("Only one preview dataset may be selected.");
  const datasetValue = datasetValues[0];
  if (datasetValue !== undefined &&
      (scenario !== "authenticated-shell" || (datasetValue !== "populated" && datasetValue !== "empty"))) {
    throw new Error(`Unsupported preview dataset for scenario ${scenario}: ${datasetValue}`);
  }
  const dataset = datasetValue as "populated" | "empty" | undefined;

  const proxyValues = new URLSearchParams(window.location.search).getAll("proxy");
  if (proxyValues.length > 1) throw new Error("Only one proxy preview state may be selected.");
  const proxyValue = proxyValues[0];
  const supportedProxyValues = ["unknown", "system", "healthy", "degraded", "mismatch", "failed"] as const;
  if (proxyValue !== undefined &&
      (scenario !== "authenticated-shell" || !supportedProxyValues.includes(proxyValue as typeof supportedProxyValues[number]))) {
    throw new Error(`Unsupported proxy preview state for scenario ${scenario}: ${proxyValue}`);
  }
  const proxyState = proxyValue as typeof supportedProxyValues[number] | undefined;

  const React = await import("react");
  const { createRoot } = await import("react-dom/client");
  const { createApplicationServices } = await import("../../entrypoints/sidepanel/bootstrap");
  const { ApplicationServicesProvider } = await import("../../entrypoints/sidepanel/contexts/ApplicationServicesContext");
  const App = (await import("../../entrypoints/sidepanel/App")).default;
  const { initializeUiPreferences } = await import("../../entrypoints/sidepanel/pages/settings/SettingsPage");
  const { createSyntheticDependencies } = await import("./synthetic-services");
  await import("../../entrypoints/sidepanel/assets/css/main.css");

  const dependencies = createSyntheticDependencies(scenario, dataset, proxyState);
  const services = createApplicationServices({
    target: "unknown",
    mode: "development-preview",
    developmentBuild: true,
    previewRequested: false,
    browserFactories: { chrome: () => dependencies, web: () => dependencies },
  });
  initializeUiPreferences(services.localStorageService);

  createRoot(root).render(
    React.createElement(
      React.StrictMode,
      null,
      React.createElement(
        ApplicationServicesProvider,
        { services },
        React.createElement(App),
      ),
    ),
  );
}

void start().catch((error: unknown) => {
  console.error("Sidepanel preview startup failed.", error);
  const root = document.getElementById("root");
  if (root) root.textContent = "Sidepanel preview could not start. See the local developer console.";
});
