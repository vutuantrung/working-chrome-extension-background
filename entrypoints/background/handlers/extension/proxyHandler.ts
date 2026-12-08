import { ApplicationServices } from "../../application-services";

export function createOnProxyErrorHandler(applicationServices: ApplicationServices) {
    return (details: any) => onProxyErrorHandlerInternal(applicationServices, details)
}

export function onProxyErrorHandlerInternal(
    applicationServices: ApplicationServices,
    details: any
) {
    try {
        const now = Date.now();
        // Throttle storage writes to avoid spam.
        const lastWriteAt = applicationServices.proxy?.getLastProxyErrorWriteAt() ?? 0;
        if (lastWriteAt > 0 && now - lastWriteAt < 3000) return;
        applicationServices.proxy?.setLastProxyErrorWriteAt(now);

        // Only mark error when proxy is actually in fixed_servers mode.
        const proxyApi: any = applicationServices?.proxy?.getProxySettings();
        if (!proxyApi?.get) {
            void applicationServices.proxy?.handleProxySettingsChanged();
            applicationServices.proxy?.storeProxyData({
                state: "error",
                updatedAt: now,
                lastErrorAt: now,
                consecutiveFailures: 2,
                error: details?.error,
                details,
                reason: "proxy_error",
            });
            return;
        }

        const generation = applicationServices.proxy?.getProxyHealthGeneration();
        const observationToken = applicationServices.proxy?.getProxyHealthObservationToken();
        proxyApi.get({ incognito: false }, (current: any) => {
            const value = current?.value;
            if (value?.mode !== "fixed_servers") return;
            void applicationServices.proxy?.recordProxyHealthErrorEvent(current, generation, observationToken);

            applicationServices.proxy?.storeProxyData({
                state: "error",
                updatedAt: now,
                lastErrorAt: now,
                consecutiveFailures: 2,
                error: details?.error,
                details,
                reason: "proxy_error",
            });
        });
    } catch { }
}
