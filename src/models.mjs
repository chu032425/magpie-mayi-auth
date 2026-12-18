import {
  ANTHROPIC_MODEL_LIST_URL,
  DEFAULT_CONTEXT_LIMIT,
  DEFAULT_MAX_RETRIES,
  DEFAULT_OUTPUT_LIMIT,
  DEFAULT_RETRY_BASE_DELAY_MS,
  INFERENCE_BASE_URL,
  MODEL_ENRICH_MAX_PAGES,
  MODEL_LIST_URL,
  MODEL_NPM,
  MODEL_REQUEST_TIMEOUT_MS,
  PROVIDER_ID,
  SEED_MODEL_ID,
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

function buildModelHeaders(apiKey) {
  return {
    authorization: `Bearer ${apiKey}`,
    accept: "application/json",
    "user-agent": USER_AGENT,
  };
}

function extractModelError(payload, secrets) {
  const error = payload?.error;
  if (!error || typeof error !== "object") return "";
  const parts = [error.message, error.code, error.type]
    .filter((value) => typeof value === "string" && value.trim() !== "");
  return safeText([...new Set(parts)].join(" · "), secrets, 200);
}

function classifyModelHttpError(status, payload, secrets) {
  const detail = extractModelError(payload, secrets);
  if (status === 401) {
    return new MaasPluginError("MaaS API Key 无效，请检查后重试。", {
      code: "API_KEY_INVALID",
      status,
    });
  }
  if (status === 403) {
    return new MaasPluginError("MaaS API Key 已被禁用或无权访问，请检查后重试。", {
      code: "API_KEY_DISABLED",
      status,
    });
  }
  return new MaasPluginError(
    `模型列表请求失败：${detail || `HTTP ${status}`}`,
    {
      code: "MODELS_UNAVAILABLE",
      status,
      retryable: status === 429 || status >= 500,
    },
  );
}

async function requestModelJson(url, options) {
  const {
    apiKey,
    fetchImpl,
    sleep,
    now,
    signal,
    deadlineAt,
    maxRetries,
    retryBaseDelayMs,
  } = options;
  const secrets = [apiKey];
  let attempt = 0;

  while (true) {
    const remaining = deadlineAt - now();
    if (remaining <= 0) {
      throw new MaasPluginError("模型列表请求超时，请稍后重试。", {
        code: "MODELS_TIMEOUT",
        retryable: true,
      });
    }

    let response;
    let text;
    try {
      ({ response, text } = await fetchTextWithTimeout(
        fetchImpl,
        url,
        {
          method: "GET",
          headers: buildModelHeaders(apiKey),
          redirect: "error",
        },
        { timeoutMs: remaining, signal },
      ));
    } catch (error) {
      if (error?.code === "ABORTED") throw error;
      if (error?.retryable === true && attempt < maxRetries) {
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
      if (error?.code === "TIMEOUT") {
        throw new MaasPluginError("模型列表请求超时，请稍后重试。", {
          code: "MODELS_TIMEOUT",
          retryable: true,
          cause: error,
        });
      }
      throw new MaasPluginError("无法连接 MaaS 模型列表服务，请稍后重试。", {
        code: "MODELS_UNAVAILABLE",
        retryable: true,
        cause: error,
      });
    }

    const parsed = parseJson(text);
    const payload = parsed.ok ? parsed.value : null;

    if (!response.ok) {
      const failure = classifyModelHttpError(response.status, payload, secrets);
      if (failure.retryable && attempt < maxRetries) {
        const delay = computeRetryDelayMs(
          attempt,
          retryBaseDelayMs,
          response.headers?.get?.("retry-after"),
          now(),
        );
        if (delay < deadlineAt - now() - 50) {
          await sleep(delay);
          attempt += 1;
          continue;
        }
      }
      throw failure;
    }

    if (
      !payload ||
      typeof payload !== "object" ||
      !Array.isArray(payload.data)
    ) {
      throw new MaasPluginError("模型列表返回了无法解析的响应。", {
        code: "MODEL_LIST_INVALID",
        status: response.status,
      });
    }

    return payload;
  }
}

function positiveNumberOrUndefined(value) {
  if (value === null || value === undefined || value === "") return undefined;
  const numeric = Number(value);
  return Number.isFinite(numeric) && numeric > 0 ? numeric : undefined;
}

function releaseDateFromUnixSeconds(value) {
  const numeric = Number(value);
  if (!Number.isFinite(numeric) || numeric <= 0) return undefined;
  const date = new Date(numeric * 1000);
  return Number.isNaN(date.getTime()) ? undefined : date.toISOString().slice(0, 10);
}

function releaseDateFromIso(value) {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  if (!/^\d{4}-\d{2}-\d{2}/.test(trimmed)) return undefined;
  const date = trimmed.slice(0, 10);
  return date === "1970-01-01" ? undefined : date;
}

function normalizePrimaryModels(payload) {
  const models = [];
  const seen = new Set();

  for (const item of payload.data) {
    if (!item || typeof item.id !== "string") continue;
    const id = item.id.trim();
    if (!id || seen.has(id)) continue;
    seen.add(id);
    models.push({
      id,
      name: id,
      releaseDate: releaseDateFromUnixSeconds(item.created),
      priceInfo: item.priceInfo,
    });
  }

  return models;
}

async function fetchEnrichmentMap(apiKey, options) {
  const metadata = new Map();
  const seenCursors = new Set();
  let afterId;

  for (let page = 0; page < MODEL_ENRICH_MAX_PAGES; page += 1) {
    if (options.deadlineAt - options.now() <= 100) break;

    const url = new URL(ANTHROPIC_MODEL_LIST_URL);
    url.searchParams.set("withPrice", "true");
    if (afterId) url.searchParams.set("after_id", afterId);

    let payload;
    try {
      payload = await requestModelJson(url.toString(), {
        ...options,
        maxRetries: 0,
      });
    } catch (error) {
      if (error?.code === "ABORTED") throw error;
      break;
    }

    for (const item of payload.data) {
      if (!item || typeof item.id !== "string") continue;
      const id = item.id.trim();
      if (!id) continue;

      const displayName = typeof item.display_name === "string"
        ? item.display_name.trim()
        : "";
      metadata.set(id, {
        name: displayName || id,
        maxInputTokens: positiveNumberOrUndefined(item.max_input_tokens),
        maxOutputTokens: positiveNumberOrUndefined(item.max_tokens),
        releaseDate: releaseDateFromIso(item.created_at),
        priceInfo: item.priceInfo,
      });
    }

    if (!payload.has_more || typeof payload.last_id !== "string") break;
    const cursor = payload.last_id.trim();
    if (!cursor || seenCursors.has(cursor)) break;
    seenCursors.add(cursor);
    afterId = cursor;
  }

  return metadata;
}

export async function fetchModelCatalog(options, dependencies = {}) {
  const {
    apiKey,
    signal,
    timeoutMs = MODEL_REQUEST_TIMEOUT_MS,
    maxRetries = DEFAULT_MAX_RETRIES,
    retryBaseDelayMs = DEFAULT_RETRY_BASE_DELAY_MS,
    enrich = true,
  } = options;

  const fetchImpl = dependencies.fetchImpl ?? ((url, init) => globalThis.fetch(url, init));
  const sleep = dependencies.sleep ?? defaultSleep;
  const now = dependencies.now ?? (() => Date.now());
  const deadlineAt = dependencies.deadlineAt ?? (now() + timeoutMs);

  const primaryUrl = new URL(MODEL_LIST_URL);
  primaryUrl.searchParams.set("withPrice", "true");

  const primaryPayload = await requestModelJson(primaryUrl.toString(), {
    apiKey,
    fetchImpl,
    sleep,
    now,
    signal,
    deadlineAt,
    maxRetries,
    retryBaseDelayMs,
  });

  const primaryModels = normalizePrimaryModels(primaryPayload);
  if (primaryModels.length === 0 || !enrich) return primaryModels;

  const enrichmentDeadline = Math.min(deadlineAt, now() + 3_000);
  const enrichment = await fetchEnrichmentMap(apiKey, {
    apiKey,
    fetchImpl,
    sleep,
    now,
    signal,
    deadlineAt: enrichmentDeadline,
    maxRetries: 0,
    retryBaseDelayMs,
  });

  return primaryModels.map((model) => {
    const extra = enrichment.get(model.id);
    return {
      id: model.id,
      name: extra?.name || model.id,
      maxInputTokens: extra?.maxInputTokens,
      maxOutputTokens: extra?.maxOutputTokens,
      releaseDate: extra?.releaseDate ?? model.releaseDate,
      priceInfo: extra?.priceInfo ?? model.priceInfo,
    };
  });
}

function fallbackBaseModel() {
  return {
    id: SEED_MODEL_ID,
    providerID: PROVIDER_ID,
    name: "Qwen 3.6 Plus",
    api: {
      id: SEED_MODEL_ID,
      url: INFERENCE_BASE_URL,
      npm: MODEL_NPM,
    },
    limit: {
      context: DEFAULT_CONTEXT_LIMIT,
      output: DEFAULT_OUTPUT_LIMIT,
    },
    capabilities: {
      temperature: true,
      reasoning: false,
      attachment: false,
      toolcall: true,
      input: {
        text: true,
        audio: false,
        image: false,
        video: false,
        pdf: false,
      },
      output: {
        text: true,
        audio: false,
        image: false,
        video: false,
        pdf: false,
      },
    },
    options: {},
    headers: {},
    status: "active",
  };
}

export function selectBaseModel(provider) {
  const models = provider?.models;
  if (models && typeof models === "object") {
    if (models[SEED_MODEL_ID]) return models[SEED_MODEL_ID];
    const first = Object.values(models)[0];
    if (first && typeof first === "object") return first;
  }
  return fallbackBaseModel();
}

export function mapCatalogToProviderModels(catalog, provider) {
  const base = selectBaseModel(provider);
  const baseApi = base?.api && typeof base.api === "object" ? base.api : {};
  const baseLimit = base?.limit && typeof base.limit === "object" ? base.limit : {};
  const result = {};

  for (const item of catalog) {
    if (!item || typeof item.id !== "string") continue;
    const id = item.id.trim();
    if (!id) continue;

    const model = {
      ...base,
      id,
      name: item.name || id,
      api: {
        ...baseApi,
        id,
        url: baseApi.url ?? INFERENCE_BASE_URL,
        npm: baseApi.npm ?? MODEL_NPM,
      },
      limit: {
        ...baseLimit,
        context:
          item.maxInputTokens ?? baseLimit.context ?? DEFAULT_CONTEXT_LIMIT,
        output:
          item.maxOutputTokens ?? baseLimit.output ?? DEFAULT_OUTPUT_LIMIT,
      },
    };

    if (item.releaseDate) model.release_date = item.releaseDate;
    result[id] = model;
  }

  return result;
}

export function formatModelError(error, secrets = []) {
  if (error?.code === "API_KEY_INVALID") {
    return "MaaS API Key 无效，请检查后重试。";
  }
  if (error?.code === "API_KEY_DISABLED") {
    return "MaaS API Key 已被禁用或无权访问，请检查后重试。";
  }
  if (error?.code === "MODELS_TIMEOUT") {
    return "模型列表请求超时，请稍后重试。";
  }
  return safeText(
    error?.message ?? "模型列表获取失败，请稍后重试。",
    secrets,
    240,
  );
}
