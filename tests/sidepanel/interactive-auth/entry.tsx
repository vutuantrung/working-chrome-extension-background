import { installGuard, type StartupModule, type StartupReason, type StartupStage } from "./guard";

const controller = installGuard();
const panel = document.getElementById("fixture-controller");

function show(message: string) {
  const output = panel?.querySelector<HTMLElement>("[data-fixture-status]");
  if (output) output.textContent = message;
}

function startupExceptionCategory(error: unknown): StartupReason {
  try {
    if (error instanceof TypeError) return "TypeError";
    if (error instanceof ReferenceError) return "ReferenceError";
    if (error instanceof SyntaxError) return "SyntaxError";
    if (typeof DOMException !== "undefined" && error instanceof DOMException && error.name === "SecurityError") return "SecurityError";
  } catch { /* hostile or unusual thrown values are reduced to the fixed fallback */ }
  return "unknown";
}

function trackImport<T>(stage: StartupStage, module: StartupModule, pending: Promise<T>): Promise<T> {
  return pending.catch((error: unknown) => {
    try {
      controller.recordStartupDiagnostic(stage, module, controller.fatal ? "guard-denial" : startupExceptionCategory(error));
    } catch { /* diagnostic output must not affect the original rejection */ }
    throw error;
  });
}

function reportStartupFailure(stage: StartupStage, module: StartupModule, reason: StartupReason) {
  try { controller.recordStartupDiagnostic(stage, module, reason); } catch { /* diagnostic output must not affect closure */ }
  if (!controller.closed) {
    try { controller.fail("composition-startup", stage); } catch { /* closure is established before reporting */ }
  }
  try {
    const diagnostic = controller.startupDiagnostic;
    if (diagnostic) show(`Fixture closed during guarded startup. stage=${diagnostic.stage}; module=${diagnostic.module}; reason=${diagnostic.reason}.`);
  } catch { /* diagnostic output must not affect closure */ }
}

function installManualController(): () => void {
  if (!panel) controller.fail("fixture-document", "controller-root");
  panel.replaceChildren();
  panel.setAttribute("aria-label", "Interactive authentication fixture controller");
  const status = document.createElement("p");
  status.dataset.fixtureStatus = "true";
  status.setAttribute("role", "status");
  status.textContent = `Static fixture ${controller.scenario}; session ends within 180 seconds.`;
  const note = document.createElement("p");
  note.textContent = "M03 navigation, login submission, reset and reload are disabled. Runtime has not been approved.";
  const reset = document.createElement("button");
  reset.type = "button"; reset.disabled = true; reset.textContent = "Reset disabled";
  const reload = document.createElement("button");
  reload.type = "button"; reload.disabled = true; reload.textContent = "Reload disabled";
  panel.append(status, note, reset, reload);
  const onSubmit = (event: Event) => {
    event.preventDefault(); event.stopImmediatePropagation();
    try { controller.fail("disabled-operation", "login-submit"); }
    catch { show("Login submission is disabled; the fixture has closed."); }
  };
  document.addEventListener("submit", onSubmit, true);
  return () => document.removeEventListener("submit", onSubmit, true);
}

async function start() {
  let stage: StartupStage = "controller-setup";
  try {
    controller.assertOpen("entry.start");
    if (!document.getElementById("root")) controller.fail("fixture-document", "application-root");
    stage = "manual-controller";
    const removeManualControllerListener = installManualController();
    controller.registerCleanup("manual-controller-listener", removeManualControllerListener);
    stage = "global-css";
    await trackImport("global-css", "global-css", import("../../../entrypoints/sidepanel/assets/css/main.css"));
    controller.assertOpen("entry.global-css-imported");
    stage = "history-normalization";
    const targetHash = controller.scenario === "M01" ? "#/login" : "#/settings";
    if (location.hash !== targetHash) history.replaceState(null, "", `${location.pathname}${location.search}${targetHash}`);

    stage = "fixture-import";
    const fixtureModule = await trackImport("fixture-import", "fixture", import("./fixture"));
    controller.assertOpen("entry.fixture-imported");
    stage = "fixture-construction";
    const fixture = fixtureModule.createFixture(controller);
    controller.registerCleanup("fixture-dispose", fixture.dispose);
    controller.assertOpen("entry.before-application-import");
    stage = "application-imports";
    const [React, ReactDOM, bootstrap, settings, context, app] = await Promise.all([
      trackImport("application-imports", "react", import("react")),
      trackImport("application-imports", "react-dom-client", import("react-dom/client")),
      trackImport("application-imports", "bootstrap", import("../../../entrypoints/sidepanel/bootstrap")),
      trackImport("application-imports", "settings-page", import("../../../entrypoints/sidepanel/pages/settings/SettingsPage")),
      trackImport("application-imports", "services-context", import("../../../entrypoints/sidepanel/contexts/ApplicationServicesContext")),
      trackImport("application-imports", "app", import("../../../entrypoints/sidepanel/App")),
    ]);
    controller.assertOpen("entry.after-application-import");
    stage = "service-composition";
    const services = bootstrap.createApplicationServices({
      target: "chrome", mode: "extension", chromeCapabilitiesAvailable: true,
      developmentBuild: true, previewRequested: false,
      browserFactories: {
        chrome: () => fixture.dependencies,
        web: () => controller.fail("unused-factory", "web-factory"),
      },
    });
    controller.assertOpen("entry.before-settings-initialization");
    stage = "preference-initialization";
    settings.initializeUiPreferences(services.localStorageService);
    controller.assertOpen("entry.before-root-creation");
    stage = "root-creation";
    const createElement = React.createElement;
    const tree = createElement(React.StrictMode, null,
      createElement(context.ApplicationServicesProvider, { services }, createElement(app.default)));
    const root = ReactDOM.createRoot(document.getElementById("root")!);
    controller.registerCleanup("react-root-unmount", () => root.unmount());
    controller.assertOpen("entry.before-render");
    stage = "render";
    root.render(tree);
    controller.ledger.push({ actor: "entry", operation: "composition", key: "actual-App", ordinal: 1,
      valueShape: "StrictMode+ApplicationServicesProvider", disposition: "admitted" });
    stage = "startup-complete";
  } catch (error: unknown) {
    reportStartupFailure(stage, "entry", controller.fatal ? "guard-denial" : startupExceptionCategory(error));
  }
}

void start();
