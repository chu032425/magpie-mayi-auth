import {
  DEFAULT_MAX_RETRIES,
  DEFAULT_RETRY_BASE_DELAY_MS,
  OPENAPI_ENDPOINT,
  USAGE_ACTION,
  USAGE_API_VERSION,
  USAGE_PRODUCT_INSTANCE_ID,
  USAGE_REQUEST_TIMEOUT_MS,
  USER_AGENT,
} from "./constants.mjs";
import { MaasPluginError } from "./errors.mjs";
import {
  computeRetryDelayMs,
  defaultSleep,
  fetchTextWithTimeout,
  parseJson,
  sleepWithSignal,
} from "./http.mjs";
import { safeText } from "./redact.mjs";
import {
  createReqMsgId,
  formatReqTime,
  signParams,
} from "./sign.mjs";

export function buildSignedUsageRequest(options) {
  const {
    accessKeyId,
    accessKeySecret,
    tokenId,
    startTime,
    endTime,
    pageNum = 1,
    pageSize = 20,
    sortBy = "callCount",
    sortOrder = "desc",
    nowMs = Date.now(),
    reqMsgId = createReqMsgId(),
  } = options;

  const queryParams = {
    method: USAGE_ACTION,
    version: USAGE_API_VERSION,
    sign_type: "HmacSHA1",
    req_time: formatReqTime(nowMs),
    req_msg_id: reqMsgId,
    access_key: accessKeyId,
    base_sdk_version: "TeaSDK-2.0",
    sdk_version: "1.0.0",
    _prod_code: "DTMAAS",
    _prod_channel: "default",
  };

  const bodyParams = {
    product_instance_id: USAGE_PRODUCT_INSTANCE_ID,
    token_id: tokenId,
    start_time: startTime,
    end_time: endTime,
    page_num: String(pageNum),
    page_size: String(pageSize),
    sort_by: sortBy,
    sort_order: sortOrder,
  };

  const sign = signParams(
    { ...queryParams, ...bodyParams },
    accessKeySecret,
  );
  const signedQuery = { ...queryParams, sign };

  const url = new URL(OPENAPI_ENDPOINT);
  for (const [key, value] of Object.entries(signedQuery)) {
    url.searchParams.set(key, value);
  }

  return {
    url: url.toString(),
    method: "POST",
    headers: {
      "content-type": "application/x-www-form-urlencoded; charset=utf-8",
      accept: "application/json",
      "user-agent": USER_AGENT,
    },
    body: new URLSearchParams(bodyParams).toString(),
    reqMsgId,
  };
}

function isRetryableStatus(status) {
  return status === 429 || status >= 500;
}

function sanitizeReqMsgId(value) {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  return /^[A-Za-z0-9._-]{1,80}$/.test(trimmed) ? trimmed : undefined;
}

function extractGatewayMessage(payload) {
  if (payload && typeof payload === "object") {
    const response = payload.response;
    if (response && typeof response === "object") {
      if (typeof response.result_msg === "string") return response.result_msg;
      if (typeof response.message === "string") return response.message;
    }
    if (typeof payload.message === "string") return payload.message;
  }
  return "";
}

export async function queryUsagePage(options, dependencies = {}) {
  const {
    accessKeyId,
    accessKeySecret,
    tokenId,
    pageNum = 1,
    pageSize = 20,
    sortBy = "callCount",
    sortOrder = "desc",
    signal,
    timeoutMs = USAGE_REQUEST_TIMEOUT_MS,
    maxRetries = DEFAULT_MAX_RETRIES,
    retryBaseDelayMs = DEFAULT_RETRY_BASE_DELAY_MS,
  } = options;

  const fetchImpl = dependencies.fetchImpl ?? ((url, init) => globalThis.fetch(url, init));
  const sleep = dependencies.sleep ?? defaultSleep;
  const now = dependencies.now ?? (() => Date.now());
  const reqMsgIdFactory = dependencies.reqMsgIdFactory ?? createReqMsgId;
  const deadlineAt = dependencies.deadlineAt ?? (now() + timeoutMs);
  const secrets = [accessKeyId, accessKeySecret, tokenId];

  let attempt = 0;
  while (true) {
    const remaining = deadlineAt - now();
    if (remaining <= 0) {
      throw new MaasPluginError("用量查询超时", {
        code: "TIMEOUT",
        retryable: true,
      });
    }

    const request = buildSignedUsageRequest({
      accessKeyId,
      accessKeySecret,
      tokenId,
      startTime: options.startTime,
      endTime: options.endTime,
      pageNum,
      pageSize,
      sortBy,
      sortOrder,
      nowMs: now(),
      reqMsgId: reqMsgIdFactory(),
    });

    let response;
    let text;
    try {
      ({ response, text } = await fetchTextWithTimeout(
        fetchImpl,
        request.url,
        {
          method: request.method,
          headers: request.headers,
          body: request.body,
          redirect: "error",
        },
        { timeoutMs: remaining, signal },
      ));
    } catch (error) {
      if (error?.code === "ABORTED") throw error;
      const retryable = error?.retryable === true;
      if (retryable && attempt < maxRetries) {
        const delay = computeRetryDelayMs(
          attempt,
          retryBaseDelayMs,
          undefined,
          now(),
        );
        if (delay < deadlineAt - now() - 50) {
          await sleepWithSignal(sleep, delay, signal);
          attempt += 1;
          continue;
        }
      }
      if (error?.code === "TIMEOUT") throw error;
      throw new MaasPluginError(
        `用量查询网络请求失败：${safeText(error?.message ?? "未知错误", secrets)}`,
        {
          code: error?.code ?? "NETWORK_ERROR",
          retryable,
          cause: error,
        },
      );
    }

    const parsed = parseJson(text);
    const payload = parsed.ok ? parsed.value : null;
    const responseMessage = safeText(extractGatewayMessage(payload), secrets);
    const responseReqMsgId = sanitizeReqMsgId(
      payload?.response?.req_msg_id ?? request.reqMsgId,
    );

    if (!response.ok) {
      const retryable = isRetryableStatus(response.status);
      if (retryable && attempt < maxRetries) {
        const delay = computeRetryDelayMs(
          attempt,
          retryBaseDelayMs,
          response.headers?.get?.("retry-after"),
          now(),
        );
        if (delay < deadlineAt - now() - 50) {
          await sleepWithSignal(sleep, delay, signal);
          attempt += 1;
          continue;
        }
      }

      const reason = responseMessage || `HTTP ${response.status}`;
      throw new MaasPluginError(
        `用量查询失败：${reason}`,
        {
          code: response.status === 401 || response.status === 403
            ? "OPENAPI_AUTH_ERROR"
            : "OPENAPI_HTTP_ERROR",
          status: response.status,
          reqMsgId: responseReqMsgId,
          retryable,
        },
      );
    }

    if (!payload || typeof payload !== "object" || !payload.response || typeof payload.response !== "object") {
      throw new MaasPluginError("用量查询返回了无法解析的响应", {
        code: "INVALID_RESPONSE",
        status: response.status,
        reqMsgId: responseReqMsgId,
      });
    }

    const result = payload.response;
    const resultCode = typeof result.result_code === "string"
      ? result.result_code
      : "";
    if (resultCode.toLowerCase() !== "ok") {
      const reason = responseMessage || `结果码 ${resultCode || "未知"}`;
      const businessCode = resultCode || undefined;
      throw new MaasPluginError(`用量查询失败：${reason}`, {
        code: "OPENAPI_BUSINESS_ERROR",
        status: response.status,
        businessCode,
        reqMsgId: responseReqMsgId,
      });
    }

    return {
      ...result,
      req_msg_id: result.req_msg_id ?? request.reqMsgId,
    };
  }
}

export function classifyUsageError(error, secrets = []) {
  const message = safeText(error?.message ?? "未知错误", secrets, 220);
  const lower = `${error?.businessCode ?? ""} ${message}`.toLowerCase();

  if (lower.includes("api key does not exist") || lower.includes("has been deleted")) {
    return "API Key ID 不存在或已删除，请检查 tokenId（token-xxx）是否正确。";
  }
  if (
    lower.includes("token_id cannot be empty") ||
    lower.includes("tokenid cannot be empty")
  ) {
    return "API Key ID 不能为空，请填写 token-xxx。";
  }
  if (
    (lower.includes("api key") && lower.includes("type") && lower.includes("support")) ||
    (lower.includes("api_key") && lower.includes("type") && lower.includes("support"))
  ) {
    return "当前 API Key 类型不支持用量查询，请确认使用的是按量付费或 Token Plan for Agent API Key。";
  }
  if (
    /(invalid.*access.*key|access.*key.*invalid|signature.*(?:invalid|mismatch|doesnotmatch|does not match)|invalid.*signature|验签)/i.test(lower)
  ) {
    return "AK/SK 验签失败，请检查 AccessKey ID 与 AccessKey Secret 是否配对且无多余空格。";
  }
  if (
    lower.includes("permission") ||
    lower.includes("forbidden") ||
    lower.includes("unauthorized") ||
    lower.includes("权限") ||
    error?.status === 401 ||
    error?.status === 403
  ) {
    return "用量查询权限不足，请检查服务账号是否已授予 DTMaaS OpenAPI 只读权限，以及租户与空间是否正确。";
  }
  if (error?.code === "TIMEOUT") {
    return "用量查询超时，请稍后重试。";
  }
  if (error?.code === "ABORTED") {
    return "用量查询已取消。";
  }
  if (error?.status === 429 || (Number(error?.status) >= 500)) {
    return "用量查询暂时不可用，请稍后重试。";
  }
  return message;
}
