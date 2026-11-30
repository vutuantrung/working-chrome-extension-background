import type { ExtensionRuntimePort } from "../../types/BrowserPorts";
import type { ExternalServiceName, ExternalServiceRequest, ExternalServiceResponse } from "../../../shared/runtime-contracts";
export type { ExternalServiceName } from "../../../shared/runtime-contracts";

/** Legacy Background gateway. Keep transport and API execution out of React. */
export class ExternalServiceClient {
  constructor(
    private readonly runtime: ExtensionRuntimePort,
    private readonly timeoutMs = 65_000,
  ) { }

  async request<T = ExternalServiceResponse>(
    serviceName: ExternalServiceName,
    body: Record<string, unknown> = {},
  ): Promise<T> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const timeout = new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error("Background request timed out")), this.timeoutMs);
      });
      const result = await Promise.race([
        this.runtime.sendMessage<T>({
          type: "CALL_EXTERNAL_SERVICE",
          inputs: { serviceName, body },
        } satisfies ExternalServiceRequest),
        timeout,
      ]);
      if (serviceName === "postCaseImages") {
        const hasCurrentAcknowledgement =
          typeof result === "object" &&
          result !== null &&
          "success" in result &&
          result.success === true &&
          "data" in result &&
          result.data === null;
        if (result !== true && !hasCurrentAcknowledgement) {
          throw new Error("Background did not acknowledge image upload");
        }
      }
      if (result && typeof result === "object" && "success" in result && result.success === false) {
        throw new Error("Background service request failed");
      }
      if (result == null) {
        throw new Error("Background returned no service response");
      }
      return result;
    } finally {
      if (timer !== undefined) clearTimeout(timer);
    }
  }
}
