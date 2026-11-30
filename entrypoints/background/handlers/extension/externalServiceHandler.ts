import { ApplicationServices } from "../../application-services";
import apiCall from "../../infrastructure/api";
import type { ExternalServiceRequest } from "../../../shared/runtime-contracts";

function relayExternalResponse(operation: Promise<unknown>, sendResponse: (response: unknown) => void): Promise<void> {
    return operation.then(
        response => sendResponse(response),
        () => sendResponse({ success: false, error: "External service request failed" }),
    );
}

export async function handleExternalApiCall(
    applicationServices: ApplicationServices,
    message: ExternalServiceRequest,
    sendResponse: (resp: unknown) => void
) {
    const { serviceName, body } = message.inputs;
    switch (serviceName) {
        // extension user
        case "login": {
            const { username, password, extensionId } = body;
            return relayExternalResponse(apiCall.extensionUser
                .login(applicationServices.http?.getHttpInstance(), username, password, extensionId), sendResponse);
        }
        case "loginByApiKey": {
            const { apiKey, extensionId } = body;
            return relayExternalResponse(apiCall.extensionUser
                .loginByApikey(applicationServices.http?.getHttpInstance(), apiKey, extensionId), sendResponse);
        }
        case "logout": {
            const { extensionId } = body;
            return relayExternalResponse(apiCall.extensionUser
                .logout(applicationServices.http?.getHttpInstance(), extensionId), sendResponse);
        }
        case "updateExtensionSession": {
            const { extensionId, payload } = body;
            return relayExternalResponse(apiCall.extensionUser
                .updateExtensionSession(applicationServices.http?.getHttpInstance(), extensionId, payload), sendResponse);
        }
        case "getExtensionConfigInfo": {
            const { extensionConfigId, filter } = body;
            return relayExternalResponse(apiCall.extensionUser
                .getExtensionConfigInfo(applicationServices.http?.getHttpInstance(), extensionConfigId, filter), sendResponse);
        }
        case "deactivatePersona": {
            const { personaId } = body;
            return relayExternalResponse(apiCall.extensionUser
                .deactivatePersona(applicationServices.http?.getHttpInstance(), personaId), sendResponse);
        }
        case "activatePersonaSession": {
            const { personaId } = body;
            return relayExternalResponse(apiCall.extensionUser
                .activatePersonaSession(applicationServices.http?.getHttpInstance(), personaId), sendResponse);
        }

        // persona
        case "getPersonas": {
            const { userId, filter } = body;
            return relayExternalResponse(apiCall.persona
                .getPersonas(applicationServices.http?.getHttpInstance(), userId, filter), sendResponse);
        }
        case "createPersona": {
            return relayExternalResponse(apiCall.persona
                .createPersona(applicationServices.http?.getHttpInstance()), sendResponse);
        }
        case "getPersonaById": {
            const { persona_id } = body;
            return relayExternalResponse(apiCall.persona
                .getPersonaById(applicationServices.http?.getHttpInstance(), persona_id), sendResponse);
        }
        case "getProxiesByPersona": {
            const { personaId, filter } = body;
            return relayExternalResponse(apiCall.proxy
                .getProxiesByPersona(applicationServices.http?.getHttpInstance(), personaId, filter), sendResponse);
        }
        case "getProxyInfo": {
            const { proxy_id } = body;
            return relayExternalResponse(apiCall.proxy
                .getProxyInfo(applicationServices.http?.getHttpInstance(), proxy_id), sendResponse);
        }
        case "getSocialAccountProxy": {
            const { id } = body;
            return relayExternalResponse(apiCall.socialAccount
                .getSocialAccountProxy(applicationServices.http?.getHttpInstance(), id), sendResponse);
        }
        case "getSocialAccountGroups": {
            const { id, offset, limit } = body;
            return relayExternalResponse(apiCall.socialAccount
                .getSocialAccountGroups(applicationServices.http?.getHttpInstance(), id, offset, limit), sendResponse);
        }
        case "getSocialAccountsByPersona": {
            const { personaId, filter } = body;
            return relayExternalResponse(apiCall.socialAccount
                .getSocialAccountsByPersona(applicationServices.http?.getHttpInstance(), personaId, filter), sendResponse);
        }

        // profile
        case "getProfileCases": {
            const { filter } = body;
            return relayExternalResponse(apiCall.profileCase
                .getProfileCases(applicationServices.http?.getHttpInstance(), filter), sendResponse);
        }
        case "createProfileCase": {
            const { profileCase, dataUrls, metadata } = body;
            return relayExternalResponse(apiCall.profileCase
                .createProfileCase(applicationServices.http?.getHttpInstance(), profileCase, dataUrls, metadata), sendResponse);
        }
        case "patchCaseInfo": {
            const { profileCaseId, info, updateImages, deleteIds } = body;
            return relayExternalResponse(apiCall.profileCase
                .patchCaseInfo(applicationServices.http?.getHttpInstance(), profileCaseId, info, updateImages, deleteIds), sendResponse);
        }
        case "postCaseImages": {
            const { profileCaseId, dataUrls, metadata } = body;
            return relayExternalResponse(apiCall.profileCase
                .postCaseImages(applicationServices.http?.getHttpInstance(), profileCaseId, dataUrls, metadata), sendResponse);
        }

        case "getMemberSourcesGroup": {
            const { accountId, status, search, offset, limit, platform, type } = body;
            return relayExternalResponse(apiCall.sourceMember
                .getMemberSourcesGroup(applicationServices.http?.getHttpInstance(), accountId, status, search, offset, limit, platform, type), sendResponse);
        }
        case "getMemberSourcesApi": {
            const { data, status, search, offset, limit, platform, type, assigneeId } = body;
            return relayExternalResponse(apiCall.sourceMember
                .getMemberSourcesApi(applicationServices.http?.getHttpInstance(), data, status, search, offset, limit, platform, type, assigneeId), sendResponse);
        }
        default: sendResponse(null);
    }
}
