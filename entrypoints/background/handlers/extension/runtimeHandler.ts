import { enqueueSessionOperation } from "./authHandlers";
import { Message } from "../../types/types";
import { handleExternalApiCall } from "./externalServiceHandler";
import { handleSocialAccountGetState, handleSocialAccountRefresh } from "./socialAccountHandlers";
import { handlePersonaGetState, handlePersonaPrepareSelection, handlePersonaSelect, handlePersonaActivate, handlePersonaEnsureDefault, handlePersonaSwitch, handlePersonaCompleteSwitchResources } from "./personaHandlers";
import { handleAuthLogin, handleAuthLoginByApiKey, handleAuthGetState, handleAuthAutoLogin, handleAuthLogout, handleAuthRestart, handleAuthRecoverSession } from "./authHandlers";

// Message handler imports
import {
  handleGetUserInfo,
  handleClearDataAfterLogout,
  handleStartPeriodicCheck,
  handleSetBadgeText,
  handleCancelTask,
  handleDownloadImage,
  handleScriptExecuteResult,
  handleChangeTabUrl,
  handleInitializeAfterLogin,
} from "./systemHandlers";
import {
  handleGetFacebookAccount,
  handleGetFacebookAccountCache,
  handleSendAddSourceRequest,
  handleFetchJoinGroupResponse,
  handleReportJoinGroupResponse,
  handleFetchJoinGroupPreparationData
} from "../facebook/external-message";
import * as helpers from "../../utils/helpers";
import { HandlerContext } from "../../types/handle";

import { bgState } from "../../state";
import { debounce } from "../../utils/tools";

import { parseData } from "../../utils/parsers/parser-data";
// Publisher
// import {
//   sendFacebookCachedData,
//   sendFacebookUserData,
//   saveFacebookUserData,
//   saveFacebookGroupData,
//   publishFacebookUserInfo,
// } from "../../dataPublishers/facebookPublisher";
// import { sendTiktokCachedData } from "../../dataPublishers/tiktokPublisher";
// import { sendXCachedData } from "../../dataPublishers/xPublisher";
// import { sendThreadsCachedData } from "../../dataPublishers/threadsPublisher";
// import { sendYoutubeCachedData } from "../../dataPublishers/youtubePublisher";

// Hanlders
import * as tiktokHandlers from "../tiktok";
import * as facebookHandlers from "../facebook";
import * as xHandlers from "../x";
import * as threadsHandlers from "../threads";
import * as youtubeHandlers from "../youtube";
import * as evidenCollectionHandlers from "../eviden-collection";

import { ApplicationServices } from "../../application-services";
import { createPublishFacebookUserData } from "../../dataPublishers/publishFacebookUserData";
import { createPublishFacebookCachedData } from "../../dataPublishers/publishFacebookCachedData";
import { createPublishTiktokCachedData } from "../../dataPublishers/publishTiktokCachedData";
import { createPublishXCachedData } from "../../dataPublishers/publishXCachedData";
import { createPublishYoutubeCachedData } from "../../dataPublishers/publishYoutubeCachedData";
import { createPublishThreadsCachedData } from "../../dataPublishers/publishThreadCachedData";
import { createSaveFacebookUserData } from "../../dataPublishers/saveFacebookUserData";
import { createSaveFacebookGroupData } from "../../dataPublishers/saveFacebookGroupData";
import { Constants, DefaultValues } from "../../utils/constants";
import type { ExternalServiceRequest, SocialAccountRequest } from "../../../shared/runtime-contracts";

async function handleBodyDataIntercepted(
  applicationServices: ApplicationServices,
  message: any,
  sender: chrome.runtime.MessageSender,
  sendResponse?: (resp: any) => void
): Promise<void> {
  try {
    console.debug("[App Interceptor] Received intercepted data from tab", sender.tab?.id);
    const senderTabId = sender.tab?.id;

    if (!senderTabId) {
      console.warn("[App Interceptor] No sender tab ID");
      if (sendResponse) {
        sendResponse({ ok: false, message: "No sender tab ID" });
      }
      return;
    }

    const allowedTabId = await applicationServices.tab?.getSupportedTabs(senderTabId);
    if (!allowedTabId || allowedTabId === -1) {
      const updatedSettings = { firstFacebookTabId: allowedTabId };
      await applicationServices.storage?.setStorageCached({ settings: updatedSettings });
      console.warn("[App Interceptor] No valid allowed tab for current mode - ignoring data");
      sendResponse?.({ ok: false, message: "No valid allowed tab" });
      return;
    }

    let tabUrl = "", isProfileTab = false;
    try {
      const tab = await applicationServices.tab?.getBrowserApi().get(senderTabId);
      isProfileTab = helpers.userInfo.isLikelyProfilePageUrl(tab?.url || "");
      tabUrl = tab?.url || "";
    } catch {
      isProfileTab = false;
    }

    const { responseText, url: requestUrl, postData } = message.data;
    if (!responseText) {
      console.debug("[App Interceptor] No response text found");
      return;
    }

    const parsedData = await parseData(
      responseText,
      {
        requestUrl: requestUrl,
        tabUrl: tabUrl,
        postData,
      },
      applicationServices);

    const context: HandlerContext = {
      senderTabId,
      isProfileTab,
      debounce,
      // facebook
      saveFacebookUserData: createSaveFacebookUserData(applicationServices),
      saveFacebookGroupData: createSaveFacebookGroupData(applicationServices),
      sendFacebookUserData: createPublishFacebookUserData(applicationServices),
      sendFacebookCachedData: createPublishFacebookCachedData(applicationServices),
      // publishFacebookUserInfo: publishFacebookUserInfo,

      // tiktok
      sendTiktokCachedData: createPublishTiktokCachedData(applicationServices),

      // threads
      sendThreadsCachedData: createPublishThreadsCachedData(applicationServices),

      // x
      sendXCachedData: createPublishXCachedData(applicationServices),

      // youtube
      sendYoutubeCachedData: createPublishYoutubeCachedData(applicationServices),

      MAXIMUM_TIME_WAIT_SECOND: Constants.MAXIMUM_TIME_WAIT_SECOND,
      MAXIMUM_RECORD_ARCHIVED: Constants.MAXIMUM_RECORD_ARCHIVED,
      MAX_PENDING_USERINFO: Constants.MAX_PENDING_USERINFO,
      USERINFO_PUBLISH_DEBOUNCE_MS: Constants.USERINFO_PUBLISH_DEBOUNCE_MS,

      SEND_X_DATA_ALARM: Constants.SEND_X_DATA_ALARM,
      SEND_TIKTOK_DATA_ALARM: Constants.SEND_TIKTOK_DATA_ALARM,
      SEND_THREADS_DATA_ALARM: Constants.SEND_THREADS_DATA_ALARM,
      SEND_FACEBOOK_DATA_ALARM: Constants.SEND_FACEBOOK_DATA_ALARM,
      SEND_YOUTUBE_DATA_ALARM: Constants.SEND_YOUTUBE_DATA_ALARM,

      facebookJoinedGroupsData: bgState.cachedFacebookJoinedGroupsData,

      cachedXData: bgState.cachedXData,
      cachedTiktokData: bgState.cachedTiktokData,
      cachedThreadsData: bgState.cachedThreadsData,
      cachedFacebookData: bgState.cachedFacebookData,
      cachedYoutubeData: bgState.cachedYoutubeData,

      applicationServices: applicationServices,
    };

    for (const dt of parsedData) {
      let handler = null;
      // Facebook
      if (dt.typeName === "FacebookPostData")
        handler = facebookHandlers.handleFbPostInfo;
      if (dt.typeName === "FacebookImageData")
        handler = facebookHandlers.handleFbImageInfo;
      if (dt.typeName === "FacebookGroupJoinedData")
        handler = facebookHandlers.handleFbGroupInfo;
      if (dt.typeName === "FacebookUserProfileData")
        handler = facebookHandlers.handleFbUserInfo;
      if (dt.typeName === "FacebookUserFollowerData")
        handler = facebookHandlers.handleFbFollowInfo;
      if (dt.typeName === "FacebookUserFriendData")
        handler = facebookHandlers.handleFbFriendInfo;
      if (dt.typeName === "FacebookCommentData")
        handler = facebookHandlers.handleFbCommentInfo;
      if (dt.typeName === "FacebookReactionData")
        handler = facebookHandlers.handleFbReactionInfo;
      if (dt.typeName === "FacebookProfileData")
        handler = facebookHandlers.handleFbProfileInfo;

      // Tiktok
      if (dt.typeName === "TiktokPostData")
        handler = tiktokHandlers.handleTiktokPostInfo;
      if (dt.typeName === "TiktokImageData")
        handler = tiktokHandlers.handleTiktokImageInfo;
      if (dt.typeName === "TiktokCommentData")
        handler = tiktokHandlers.handleTiktokCommentInfo;
      if (dt.typeName === "TiktokUserProfileData")
        handler = tiktokHandlers.handleTiktokUserInfo;
      if (dt.typeName === "TiktokUserFollowerData")
        handler = tiktokHandlers.handleTiktokFollowInfo;

      // X
      if (dt.typeName === "XPostData")
        handler = xHandlers.handleXPostInfo;
      if (dt.typeName === "XAttachmentData")
        handler = xHandlers.handleXImageInfo;
      if (dt.typeName === "XUserProfileData")
        handler = xHandlers.handleXUserInfo;
      if (dt.typeName === "XUserFollowerData")
        handler = xHandlers.handleXFollowInfo;

      // Threads
      if (dt.typeName === "ThreadsPostData")
        handler = threadsHandlers.handleThreadsPostInfo;
      if (dt.typeName === "ThreadsAttachmentData")
        handler = threadsHandlers.handleThreadsImageInfo;
      if (dt.typeName === "ThreadsUserProfileData")
        handler = threadsHandlers.handleThreadsUserInfo;
      if (dt.typeName === "ThreadsUserFollowerData")
        handler = threadsHandlers.handleThreadsFollowInfo;
      if (dt.typeName === "ThreadsCommentData")
        handler = threadsHandlers.handleThreadsCommentInfo;

      // Youtube
      if (dt.typeName === "YoutubePostData")
        handler = youtubeHandlers.handleYoutubePostInfo;
      if (dt.typeName === "YoutubeImageData")
        handler = youtubeHandlers.handleYoutubeImageInfo;
      if (dt.typeName === "YoutubeCommentData")
        handler = youtubeHandlers.handleYoutubeCommentInfo;
      if (dt.typeName === "YoutubeUserProfileData")
        handler = youtubeHandlers.handleYoutubeUserInfo;

      if (!handler) continue;

      await handler(dt, context);
    }

    if (sendResponse) {
      sendResponse({ success: true });
    }
  } catch (error) {
    console.log("[handleFbGraphDataIntercepted] Error:", error);
    if (sendResponse) {
      sendResponse({ success: false, error: error });
    }
  }
}

export function createRunTimeOnMessageHandler(
  applicationServices: ApplicationServices
) {
  return (
    message: Message,
    sender: chrome.runtime.MessageSender,
    sendResponse: (response?: any) => void
  ): boolean => runTimeOnMessageHandlerInternal(applicationServices, message, sender, sendResponse)
}

function runTimeOnMessageHandlerInternal(
  applicationServices: ApplicationServices,
  message: Message,
  sender: chrome.runtime.MessageSender,
  sendResponse: (response?: any) => void
): boolean {

  if (message.type === "ENSURE_FB_INTERCEPTOR") {
    const tabId = sender.tab?.id;
    if (!tabId) {
      sendResponse?.({ ok: false, error: "No sender tabId" });
      return false;
    }
    console.log("[ENSURE_FB_INTERCEPTOR] request from tab", tabId);
    applicationServices.script?.injectXHRNetworkCapture(tabId)
      .then((result) => sendResponse?.({ ok: true, ...result }))
      .catch((err) => {
        console.warn("[ENSURE_FB_INTERCEPTOR] failed for tab", tabId, err);
        sendResponse?.({ ok: false, error: String(err) });
      });
    return true;
  }

  if (message.type === "CONTENT_READY" && message.name === "getFbProfileId") {
    const tabId = sender.tab?.id;
    if (!tabId) {
      sendResponse?.({ ok: false, error: "No sender tabId" });
      return false;
    }

    applicationServices.storage?.getStorageCachedByKeys(["settings"])
      .then(({ settings }) => {
        if (settings?.openingDevtoolsTabId === tabId) {
          setTimeout(() => {
            applicationServices.tab?.getBrowserApi().sendMessage(
              tabId,
              {
                platform: "facebook",
                taskId: "getFbProfileId",
                tabId: tabId,
              },
              (response: any) => {
                void applicationServices.runtime?.getBrowserApi().getRuntimeLastError();
              },
            );
          }, 1000);
        }
      });
    return false;
  }

  if (message.type === "CONTENT_READY" && message.name === "clickAboutButton") {
    const tabId = sender.tab?.id;
    if (!tabId) {
      sendResponse?.({ ok: false, error: "No sender tabId" });
      return false;
    }

    applicationServices.tab?.getBrowserApi().sendMessage(
      tabId,
      {
        type: "CLICK_ABOUT_BUTTON",
        platform: "youtube",
        tabId: tabId,
      },
      (response: any) => {
        void applicationServices.runtime?.getBrowserApi().getRuntimeLastError();
      },
    );
    return false;
  }

  if (message.type === "CONTENT_READY" && message.name === "clickTranscriptButton") {
    const tabId = sender.tab?.id;
    if (!tabId) {
      sendResponse?.({ ok: false, error: "No sender tabId" });
      return false;
    }

    applicationServices.tab?.getBrowserApi().sendMessage(
      tabId,
      {
        type: "CLICK_TRANSCRIPT_BUTTON",
        platform: "youtube",
        tabId: tabId,
      },
      (response: any) => {
        void applicationServices.runtime?.getBrowserApi().getRuntimeLastError();
      },
    );
    return false;
  }


  // if (message.type === "CONTENT_READY") {
  //   console.log("[CONTENT_READY] Content script loaded:", message.name, "on tab", sender.tab?.id);
  //   if (message.name === "getFbProfileId" && sender.tab?.id) {
  //     applicationServices.storage?.getStorageCachedByKeys(["settings"])
  //       .then(({ settings }) => {
  //         if (settings?.openingDevtoolsTabId === sender.tab?.id) {
  //           setTimeout(() => {
  //             applicationServices.tab?.getBrowserApi().sendMessage(
  //               sender.tab?.id as any,
  //               {
  //                 platform: "facebook",
  //                 taskId: "getFbProfileId",
  //                 tabId: sender.tab?.id,
  //               },
  //               (response: any) => {
  //                 void applicationServices.runtime?.getBrowserApi().getRuntimeLastError();
  //               },
  //             );
  //           }, 1000);
  //         }
  //       });
  //   }

  //   if (message.name === "clickAboutButton" && sender.tab?.id) {
  //     applicationServices.tab?.getBrowserApi().sendMessage(
  //       sender?.tab!.id as any,
  //       {
  //         type: "CLICK_ABOUT_BUTTON",
  //         platform: "youtube",
  //         tabId: sender.tab?.id,
  //       },
  //       (response: any) => {
  //         void applicationServices.runtime?.getBrowserApi().getRuntimeLastError();
  //       },
  //     );
  //   }

  //   if (message.name === "clickTranscriptButton" && sender.tab?.id) {
  //     applicationServices.tab?.getBrowserApi().sendMessage(
  //       sender?.tab!.id as any,
  //       {
  //         type: "CLICK_TRANSCRIPT_BUTTON",
  //         platform: "youtube",
  //         tabId: sender.tab?.id,
  //       },
  //       (response: any) => {
  //         void applicationServices.runtime?.getBrowserApi().getRuntimeLastError();
  //       },
  //     );
  //   }

  //   return false;
  // }

  // ── Async dispatch — all handlers below keep the channel open ────────────
  const dispatch = async () => {
    switch (message.type) {
      // FACEBOOK REQUESTS
      case "FETCH_JG_RESPONSE":
        return handleFetchJoinGroupResponse(applicationServices, message, sendResponse);
      case "FETCH_JG_PREPARATION_DATA":
        return handleFetchJoinGroupPreparationData(applicationServices, message, sendResponse);
      case "REPORT_JG_RESPONSE":
        return handleReportJoinGroupResponse(applicationServices, message, sendResponse);
      case "SEND_ADD_SOURCE_REQUEST":
        return handleSendAddSourceRequest(applicationServices, message, sendResponse);
      case "GET_FB_ACCOUNT_CACHE":
        return handleGetFacebookAccountCache(applicationServices, message, sendResponse);
      case "GET_FB_ACCOUNT":
        return handleGetFacebookAccount(applicationServices, message, sendResponse);

      // DATA INTERCEPTED
      case "BODY_DATA_INTERCEPTED":
        return handleBodyDataIntercepted(applicationServices, message, sender, sendResponse);

      // AUTHENTICATION / SESSION (R1.1)
      case "AUTH_LOGIN":
        return handleAuthLogin(applicationServices, message, sendResponse);
      case "AUTH_LOGIN_BY_API_KEY":
        return handleAuthLoginByApiKey(applicationServices, message, sendResponse);
      case "AUTH_AUTO_LOGIN":
        return handleAuthAutoLogin(applicationServices, message, sendResponse);
      case "AUTH_LOGOUT":
        return handleAuthLogout(applicationServices, message, sendResponse);
      case "AUTH_RESTART":
        return handleAuthRestart(applicationServices, message, sendResponse);
      case "AUTH_RECOVER_SESSION":
        return handleAuthRecoverSession(applicationServices, message, sendResponse);
      case "SOCIAL_ACCOUNT_GET_STATE":
        return handleSocialAccountGetState(applicationServices, { type: "SOCIAL_ACCOUNT_GET_STATE", inputs: message.inputs } satisfies SocialAccountRequest, sendResponse);
      case "SOCIAL_ACCOUNT_REFRESH":
        return handleSocialAccountRefresh(applicationServices, { type: "SOCIAL_ACCOUNT_REFRESH" }, sendResponse);
      case "PERSONA_GET_STATE":
        return handlePersonaGetState(applicationServices, { type: "PERSONA_GET_STATE" }, sendResponse);
      case "PERSONA_PREPARE_SELECTION":
        return handlePersonaPrepareSelection(applicationServices, message, sendResponse);
      case "PERSONA_ACTIVATE":
        return handlePersonaActivate(applicationServices, message, sendResponse);
      case "PERSONA_ENSURE_DEFAULT":
        return handlePersonaEnsureDefault(applicationServices, message, sendResponse);
      case "PERSONA_SWITCH":
        return handlePersonaSwitch(applicationServices, message, sendResponse);
      case "PERSONA_COMPLETE_SWITCH_RESOURCES":
        return handlePersonaCompleteSwitchResources(applicationServices, message, sendResponse);
      case "PERSONA_SELECT":
        return handlePersonaSelect(applicationServices, message, sendResponse);
      case "AUTH_GET_STATE":
        return handleAuthGetState(applicationServices, { type: "AUTH_GET_STATE" }, sendResponse);

      // EXTERNAL CALL
      case "CALL_EXTERNAL_SERVICE":
        return handleExternalApiCall(applicationServices, { type: "CALL_EXTERNAL_SERVICE", inputs: message.inputs } satisfies ExternalServiceRequest, sendResponse);

      // SYSTEM REQUESTS
      case "GET_TAB_ID":
        return sendResponse?.({ success: true, tabId: sender.tab?.id });
      case "EVIDENCE_BEGIN_CAPTURE":
        return evidenCollectionHandlers.handleBeginCapture(applicationServices, message, sender, sendResponse);
      case "SET_SETTINGS":
        return applicationServices.storage?.handleSetSettings(message, sendResponse);
      case "GET_SETTINGS":
        return applicationServices.storage?.handleGetSettings(message, sendResponse);
      case "GET_USERINFO":
        return handleGetUserInfo(applicationServices, message, sendResponse);
      case "UPDATE_SETTINGS":
        return applicationServices.storage?.handleUpdateSettings(message, sendResponse);
      case "UPDATE_ARCHIVE":
        return applicationServices.storage?.handleUpdateArchive(message, sendResponse);
      case "INITIALIZE_AFTER_LOGIN":
        return enqueueSessionOperation(() => handleInitializeAfterLogin(applicationServices, message, sendResponse));
      case "CLEAR_DATA_AFTER_LOGOUT":
        return handleClearDataAfterLogout(applicationServices, message, sendResponse);
      case "SET_PROXY":
        if (!isTrustedProxyCommandSender(sender)) {
          sendResponse?.({ success: false, error: "Unauthorized proxy command", code: "NOT_AUTHORIZED", timestamp: new Date().toISOString() });
          return;
        }
        return applicationServices.proxy?.handleProxy(message, sendResponse);
      case "SET_AUTOMATION_ENABLED":
        if (!isTrustedProxyCommandSender(sender)) {
          sendResponse?.({ success: false, code: "NOT_AUTHORIZED" });
          return;
        }
        return handleSetAutomationEnabled(applicationServices, message, sendResponse);
      case "SET_BADGE_TEXT":
        return handleSetBadgeText(applicationServices, message, sendResponse);
      case "CANCEL_TASK":
        return handleCancelTask(applicationServices, message, sendResponse);
      case "SCRIPT_EXECUTE_RESULT":
        return handleScriptExecuteResult(applicationServices, message, sender, sendResponse);
      case "CHANGE_TAB_URL":
        return handleChangeTabUrl(applicationServices, message, sender, sendResponse);
      case "START_PERIODIC_CHECK":
        return handleStartPeriodicCheck(applicationServices, message, sendResponse);
      case "DOWNLOAD_IMAGE":
        return handleDownloadImage(applicationServices, message, sendResponse);
      case "CAPTURE_SCREENSHOT":
        return evidenCollectionHandlers.handleCaptureScreenshot(applicationServices, sender, sendResponse);
      case "SCREENSHOT_CROPPED":
        return evidenCollectionHandlers.handleScreenshotCropped(applicationServices, message, sender, sendResponse);
      default:
        console.warn("[runTimeOnMessageHandler] Unhandled message type:", message.type,
        );
    }
  };

  dispatch().catch((err) => {
    if (message.type === "CALL_EXTERNAL_SERVICE") {
      // External service errors may embed URLs, request data or upstream response details.
      console.error("[runTimeOnMessageHandler] External service dispatch failed");
      sendResponse?.({ success: false, error: "External service request failed" });
      return;
    }
    console.error("[runTimeOnMessageHandler] Unhandled error for", message.type, err);
    sendResponse?.({ success: false, error: String(err) });
  });

  return true;
}

async function handleSetAutomationEnabled(
  applicationServices: ApplicationServices,
  message: unknown,
  sendResponse?: (response: unknown) => void,
): Promise<void> {
  if (!message || typeof message !== "object" || Array.isArray(message) ||
      Object.keys(message).length !== 2 ||
      !Object.prototype.hasOwnProperty.call(message, "type") ||
      (message as { type?: unknown }).type !== "SET_AUTOMATION_ENABLED" ||
      !Object.prototype.hasOwnProperty.call(message, "inputs")) {
    sendResponse?.({ success: false, code: "INVALID_INPUT" });
    return;
  }
  const inputs = (message as { inputs?: unknown }).inputs;
  if (!inputs || typeof inputs !== "object" || Array.isArray(inputs) ||
      Object.keys(inputs).length !== 1 || !Object.prototype.hasOwnProperty.call(inputs, "enabled") ||
      typeof (inputs as { enabled?: unknown }).enabled !== "boolean") {
    sendResponse?.({ success: false, code: "INVALID_INPUT" });
    return;
  }
  if (!applicationServices.storage) {
    sendResponse?.({ success: false, code: "STORAGE_WRITE_FAILED" });
    return;
  }
  try {
    await applicationServices.storage.setAutomationEnabled((inputs as { enabled: boolean }).enabled);
    sendResponse?.({ success: true });
  } catch {
    sendResponse?.({ success: false, code: "STORAGE_WRITE_FAILED" });
  }
}

function isTrustedProxyCommandSender(sender: chrome.runtime.MessageSender): boolean {
  if (sender.id !== chrome.runtime.id || sender.tab || typeof sender.url !== "string") return false;
  try {
    const senderUrl = new URL(sender.url);
    const extensionUrl = new URL(chrome.runtime.getURL("/"));
    return senderUrl.origin === extensionUrl.origin && /\/sidepanel(?:\/|\.html|$)/i.test(senderUrl.pathname);
  } catch {
    return false;
  }
}

export function createRunTimeOnInstalledHandler(applicationServices: ApplicationServices) {
  return (
    details: chrome.runtime.InstalledDetails
  ) => runTimeOnInstalledHandlerInternal(applicationServices, details);
}

async function runTimeOnInstalledHandlerInternal(
  applicationServices: ApplicationServices,
  details: chrome.runtime.InstalledDetails
): Promise<void> {
  console.log("Extension installed/updated", details);
  bgState.manifests = applicationServices.runtime?.getBrowserApi().getManifest();

  if (details.reason === "install") {
  } else if (details.reason === "update") {
    const cachedStorage = await applicationServices.storage?.getStorageCachedByKeys(["settings"]);
    if (cachedStorage?.settings) {
      const mergedSettings = {
        ...DefaultValues.SETTINGS_DATA,
        ...cachedStorage.settings,
        archive: cachedStorage.settings.archive || {},
      };
      await applicationServices.storage?.setStorageCached({
        settings: mergedSettings,
      });
    }
  }

  applicationServices.action?.getBrowserApi().setBadgeText({ text: "0" });
  applicationServices.action?.getBrowserApi().setBadgeBackgroundColor({ color: "#0000FF" });

  try {
    await applicationServices.script?.injectDependenciesInSupportedPlatform();
  } catch (e) {
    console.warn("[SETUP] bootstrapExistingFacebookTabs failed:", e);
  }
}
