import { createHash } from "node:crypto";
import {
  CONSOLE_API_KEY_URL,
  CONSOLE_TOKEN_PLAN_URL,
  CONSOLE_USAGE_URL,
  DEFAULT_MAX_RETRIES,
  DEFAULT_RETRY_BASE_DELAY_MS,
  INFERENCE_BASE_URL,
  LOGIN_REQUEST_TIMEOUT_MS,
  PROVIDER_ID,
  TOKEN_PLAN_LABEL,
} from "./constants.mjs";
import { fetchModelCatalog, formatModelError } from "./models.mjs";
import { queryUsagePage } from "./openapi-client.mjs";
import { defaultSleep } from "./http.mjs";
import { truncateText } from "./redact.mjs";
import { computeValidationWindow } from "./time.mjs";
import {
  buildMagpieUsageWindows,
  fetchUsageSummary,
  formatUsageError,
} from "./usage.mjs";

const TOKEN_ID_PATTERN = /^token-\S+$/;
const USAGE_CACHE_TTL_MS = 60_000;
const ERROR_CACHE_TTL_MS = 15_000;
const PARTIAL_CACHE_TTL_MS = 30_000;
const MAX_CACHE_ENTRIES = 32;

function trimString(value) {
  return typeof value === "string" ? value.trim() : "";
}

function validateRequired(value) {
  return trimString(value) ? undefined : "不能为空";
}

function validateTokenId(value) {
  const tokenId = trimString(value);
  if (!tokenId) return "不能为空";
  if (!TOKEN_ID_PATTERN.test(tokenId)) {
    return "请输入 token-xxx 格式的 API Key ID（不是 API Key 明文）";
  }
  return undefined;
}

export const AUTH_PROMPTS = Object.freeze([
  {
    type: "password",
    key: "apiKey",
    message: "MaaS API Key",
    placeholder: "控制台 API Key 页面复制的完整 Key",
    validate: validateRequired,
  },
  {
    type: "password",
    key: "accessKeyId",
    message: "AccessKey ID（AK）",
    placeholder: "服务账号的 AccessKey ID",
    validate: validateRequired,
  },
  {
    type: "password",
    key: "accessKeySecret",
    message: "AccessKey Secret（SK）",
    placeholder: "服务账号的 AccessKey Secret",
    validate: validateRequired,
  },
  {
    type: "text",
    key: "tokenId",
    message: "API Key ID（token-xxx）",
    placeholder: "token-...",
    validate: validateTokenId,
  },
]);

export function normalizeLoginInputs(inputs) {
  const credentials = {
    apiKey: trimString(inputs?.apiKey),
    accessKeyId: trimString(inputs?.accessKeyId),
    accessKeySecret: trimString(inputs?.accessKeySecret),
    tokenId: trimString(inputs?.tokenId),
  };

  if (!credentials.apiKey) {
    return { ok: false, error: "请填写 MaaS API Key。" };
  }
  if (!credentials.accessKeyId) {
    return { ok: false, error: "请填写 AccessKey ID（AK）。" };
  }
  if (!credentials.accessKeySecret) {
    return { ok: false, error: "请填写 AccessKey Secret（SK）。" };
  }
  if (!credentials.tokenId) {
    return { ok: false, error: "请填写 API Key ID（token-xxx）。" };
  }
  if (!TOKEN_ID_PATTERN.test(credentials.tokenId)) {
    return {
      ok: false,
      error: "API Key ID 必须为 token-xxx 格式，不是 API Key 明文。",
    };
  }

  return { ok: true, credentials };
}

function resolveDependencies(dependencies = {}) {
  return {
    fetchImpl:
      dependencies.fetchImpl ??
      ((url, init) => globalThis.fetch(url, init)),
    sleep: dependencies.sleep ?? defaultSleep,
    now: dependencies.now ?? (() => Date.now()),
    reqMsgIdFactory: dependencies.reqMsgIdFactory,
  };
}

export async function authorizeLogin(inputs, dependencies = {}) {
  const normalized = normalizeLoginInputs(inputs);
  if (!normalized.ok) {
    return { type: "failed", error: normalized.error };
  }

  const { apiKey, accessKeyId, accessKeySecret, tokenId } = normalized.credentials;
  const deps = resolveDependencies(dependencies);
  const secrets = [apiKey, accessKeyId, accessKeySecret, tokenId];
  const timeoutMs = dependencies.timeoutMs ?? LOGIN_REQUEST_TIMEOUT_MS;
  const deadlineAt = deps.now() + timeoutMs;

  try {
    await fetchModelCatalog(
      {
        apiKey,
        enrich: false,
        signal: dependencies.signal,
        maxRetries: DEFAULT_MAX_RETRIES,
        retryBaseDelayMs: DEFAULT_RETRY_BASE_DELAY_MS,
      },
      {
        fetchImpl: deps.fetchImpl,
        sleep: deps.sleep,
        now: deps.now,
        deadlineAt,
      },
    );
  } catch (error) {
    if (error?.code === "ABORTED") {
      return { type: "failed", error: "登录校验已取消。" };
    }
    return {
      type: "failed",
      error: truncateText(formatModelError(error, secrets), 500),
    };
  }

  try {
    const validationWindow = computeValidationWindow(deps.now());
    await queryUsagePage(
      {
        accessKeyId,
        accessKeySecret,
        tokenId,
        startTime: validationWindow.startTime,
        endTime: validationWindow.endTime,
        pageNum: 1,
        pageSize: 20,
        sortBy: "callCount",
        sortOrder: "desc",
        signal: dependencies.signal,
        maxRetries: DEFAULT_MAX_RETRIES,
        retryBaseDelayMs: DEFAULT_RETRY_BASE_DELAY_MS,
      },
      {
        fetchImpl: deps.fetchImpl,
        sleep: deps.sleep,
        now: deps.now,
        deadlineAt,
        reqMsgIdFactory: deps.reqMsgIdFactory,
      },
    );
  } catch (error) {
    if (error?.code === "ABORTED") {
      return { type: "failed", error: "登录校验已取消。" };
    }
    return {
      type: "failed",
      error: truncateText(formatUsageError(error, secrets), 500),
    };
  }

  return {
    type: "success",
    key: apiKey,
    accountId: tokenId,
    metadata: {
      accessKeyId,
      accessKeySecret,
      tokenId,
    },
  };
}

export function buildConsoleActions(magpie, options) {
  if (magpie?.cardActions !== true || options.includeConsoleActions === false) {
    return undefined;
  }
  return [
    {
      id: "open-usage",
      label: "Open usage",
      labels: { zh: "打开用量页" },
    },
    {
      id: "open-token-plan",
      label: "Open Token Plan",
      labels: { zh: "打开 Token Plan 页" },
    },
    {
      id: "open-api-keys",
      label: "Open API keys",
      labels: { zh: "打开 API Key 页" },
    },
  ];
}

function createCacheKey(credentials, options, actionsEnabled) {
  return createHash("sha256")
    .update(JSON.stringify([
      credentials.accessKeyId,
      credentials.accessKeySecret,
      credentials.tokenId,
      options.usageWindowDays,
      options.maxModelWindows,
      actionsEnabled,
    ]))
    .digest("hex");
}

function pruneCache(cache) {
  while (cache.size > MAX_CACHE_ENTRIES) {
    const oldestKey = cache.keys().next().value;
    if (oldestKey === undefined) break;
    cache.delete(oldestKey);
  }
}

export function createAuthHooks({ magpie, options, dependencies = {} }) {
  const deps = resolveDependencies(dependencies);
  const actions = buildConsoleActions(magpie, options);
  const cache = new Map();
  const inFlight = new Map();

  function usageError(message) {
    return {
      plan: TOKEN_PLAN_LABEL,
      error: message,
      windows: [],
      signIn: "kept",
      ...(actions ? { actions } : {}),
    };
  }

  async function loadUsageResult(getAuth) {
    let auth;
    try {
      auth = await getAuth();
    } catch {
      return usageError("读取登录信息失败，请检查本机插件登录配置。");
    }

    if (auth?.type !== "api" || !trimString(auth.key)) {
      return usageError("请先登录蚂蚁数科 MaaS。");
    }

    const metadata = auth.metadata && typeof auth.metadata === "object"
      ? auth.metadata
      : {};
    const normalized = normalizeLoginInputs({
      apiKey: auth.key,
      accessKeyId: metadata.accessKeyId,
      accessKeySecret: metadata.accessKeySecret,
      tokenId: metadata.tokenId,
    });
    if (!normalized.ok) {
      return usageError(
        `登录信息不完整，请补齐 API Key、AK、SK 与 API Key ID（token-xxx）：${normalized.error}`,
      );
    }

    const { accessKeyId, accessKeySecret, tokenId } = normalized.credentials;
    const secrets = [auth.key, accessKeyId, accessKeySecret, tokenId];
    const cacheKey = createCacheKey(
      { accessKeyId, accessKeySecret, tokenId },
      options,
      Boolean(actions),
    );
    const nowMs = deps.now();
    const cached = cache.get(cacheKey);
    if (cached && cached.expiresAt > nowMs) {
      return cached.result;
    }

    if (inFlight.has(cacheKey)) {
      return inFlight.get(cacheKey);
    }

    const pending = (async () => {
      try {
        const snapshot = await fetchUsageSummary(
          {
            accessKeyId,
            accessKeySecret,
            tokenId,
            requestedDays: options.usageWindowDays,
          },
          {
            fetchImpl: deps.fetchImpl,
            sleep: deps.sleep,
            now: deps.now,
            reqMsgIdFactory: deps.reqMsgIdFactory,
          },
        );
        const result = {
          plan: TOKEN_PLAN_LABEL,
          windows: buildMagpieUsageWindows(snapshot, options),
          ...(actions ? { actions } : {}),
        };
        cache.set(cacheKey, {
          expiresAt: deps.now() + (snapshot.partial
            ? PARTIAL_CACHE_TTL_MS
            : USAGE_CACHE_TTL_MS),
          result,
        });
        pruneCache(cache);
        return result;
      } catch (error) {
        const result = usageError(
          truncateText(formatUsageError(error, secrets), 500),
        );
        cache.set(cacheKey, {
          expiresAt: deps.now() + ERROR_CACHE_TTL_MS,
          result,
        });
        pruneCache(cache);
        return result;
      } finally {
        inFlight.delete(cacheKey);
      }
    })();

    inFlight.set(cacheKey, pending);
    return pending;
  }

  return {
    provider: PROVIDER_ID,
    methods: [
      {
        type: "api",
        label: "MaaS 凭证",
        placeholder: "MaaS API Key",
        prompts: AUTH_PROMPTS,
        authorize: (inputs, context = {}) =>
          authorizeLogin(inputs, {
            ...deps,
            signal: context.signal,
          }),
      },
    ],
    async loader(getAuth) {
      const auth = await getAuth();
      const apiKey = trimString(auth?.key);
      if (auth?.type !== "api" || !apiKey) return {};
      return {
        baseURL: INFERENCE_BASE_URL,
        apiKey,
      };
    },
    async usage(getAuth) {
      return loadUsageResult(getAuth);
    },
    async action(_getAuth, _provider, context = {}) {
      if (context.id === "open-usage") return { url: CONSOLE_USAGE_URL };
      if (context.id === "open-token-plan") {
        return { url: CONSOLE_TOKEN_PLAN_URL };
      }
      if (context.id === "open-api-keys") return { url: CONSOLE_API_KEY_URL };
      throw new Error("未知的卡片操作。");
    },
  };
}
