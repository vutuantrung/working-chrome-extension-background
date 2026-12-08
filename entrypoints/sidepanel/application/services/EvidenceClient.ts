import type { ExtensionRuntimePort } from "../../types/BrowserPorts";
import type { EvidenceBeginCaptureRequest, EvidenceBeginCaptureResponse } from "../../../shared/runtime-contracts";

export class EvidenceClient {
  constructor(private readonly runtime: ExtensionRuntimePort) {}

  beginCapture(caseId: string, target: { tabId: number; windowId: number }): Promise<EvidenceBeginCaptureResponse> {
    const request: EvidenceBeginCaptureRequest = {
      type: "EVIDENCE_BEGIN_CAPTURE",
      inputs: { caseId, target },
    };
    return this.runtime.sendMessage<EvidenceBeginCaptureResponse>(request);
  }
}
