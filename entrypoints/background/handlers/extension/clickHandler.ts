import { ApplicationServices } from "../../application-services";
import { Tab } from "../../services/tab.api";

export function createActionOnClickedHandler(applicationServices: ApplicationServices) {
    return (tab: Tab) => actionOnClickedHandler(applicationServices, tab);
}

function actionOnClickedHandler(_applicationServices: ApplicationServices, _tab: Tab) {
    // Toolbar opening is owned by the browser through openPanelOnActionClick.
    // An explicit open here would duplicate that browser-managed request.
}
