import "./assets/css/main.css";
import React from "react";
import ReactDOM from "react-dom/client";
import { createApplicationServices } from "./bootstrap";
import { ApplicationServicesProvider } from "./contexts/ApplicationServicesContext";

async function startSidepanel() {
  const root = document.getElementById("root");
  if (!root) throw new Error("Side Panel root element was not found.");

  const services = createApplicationServices();
  // SettingsPage and its transitive UI imports may use the provider once rendered.
  const { initializeUiPreferences } = await import("./pages/settings/SettingsPage");
  initializeUiPreferences(services.localStorageService);

  const isGalleryMode = new URLSearchParams(window.location.search).get("gallery") === "1";
  const Consumer = isGalleryMode
    ? (await import("./gallery/StyleGallery")).default
    : (await import("./App")).default;

  ReactDOM.createRoot(root).render(
    <React.StrictMode>
      <ApplicationServicesProvider services={services}>
        <Consumer />
      </ApplicationServicesProvider>
    </React.StrictMode>,
  );
}

void startSidepanel().catch((error: unknown) => {
  console.error("Side Panel startup failed.", error);
  const root = document.getElementById("root");
  if (root) {
    root.textContent = "Side Panel could not start. Reload the extension and try again.";
  }
});
