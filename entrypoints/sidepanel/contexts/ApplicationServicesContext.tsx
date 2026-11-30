import { createContext, useContext, type ReactNode } from "react";
import type { ApplicationServices } from "../application-services";

const ApplicationServicesContext = createContext<ApplicationServices | null>(null);

export function ApplicationServicesProvider({
  services,
  children,
}: {
  services: ApplicationServices;
  children: ReactNode;
}) {
  return (
    <ApplicationServicesContext.Provider value={services}>
      {children}
    </ApplicationServicesContext.Provider>
  );
}

export function useApplicationServices(): ApplicationServices {
  const services = useContext(ApplicationServicesContext);
  if (!services) {
    throw new Error("useApplicationServices must be used within ApplicationServicesProvider.");
  }
  return services;
}
