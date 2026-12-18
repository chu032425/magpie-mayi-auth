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

const MODALITY_KEYS = ["text", "image", "audio", "video", "pdf"];
const MODEL_TRAIT_KEYS = [
  "type",
  "model_type",
  "task",
  "category",
  "capabilities",
  "modalities",
  "input_modalities",
  "output_modalities",
  "tags",
];

function modelTraits(item) {
  const traits = {};
  for (const key of MODEL_TRAIT_KEYS) {
    const value = item?.[key];
    if (value !== undefined && value !== null && value !== "") traits[key] = value;
  }
  return Object.keys(traits).length > 0 ? traits : undefined;
}

function mergeTraits(primary, enriched) {
  if (!primary && !enriched) return undefined;
  return { ...(primary ?? {}), ...(enriched ?? {}) };
}

function emptyModalities() {
  return Object.fromEntries(MODALITY_KEYS.map((key) => [key, false]));
}

function modalitiesOf(value) {
  if (value === null || value === undefined) return undefined;
  if (Array.isArray(value)) {
    const out = emptyModalities();
    let said = false;
    for (const entry of value) {
      if (typeof entry !== "string") continue;
      const key = entry.trim().toLowerCase();
      if (MODALITY_KEYS.includes(key)) {
        out[key] = true;
        said = true;
      }
    }
    return said ? out : undefined;
  }
  if (typeof value === "string") {
    const out = emptyModalities();
    let said = false;
    for (const entry of value.split(/[,/|;\s]+/)) {
      const key = entry.trim().toLowerCase();
      if (MODALITY_KEYS.includes(key)) {
        out[key] = true;
        said = true;
      }
    }
    return said ? out : undefined;
  }
  if (typeof value === "object") {
    const out = emptyModalities();
    let said = false;
    for (const key of MODALITY_KEYS) {
      if (typeof value[key] === "boolean") {
        out[key] = value[key];
        said = true;
      }
    }
    return said ? out : undefined;
  }
  return undefined;
}

function explicitModalities(traits) {
  if (!traits || typeof traits !== "object") return undefined;
  const caps = traits.capabilities && typeof traits.capabilities === "object"
    ? traits.capabilities
    : undefined;
  const modalities = traits.modalities && typeof traits.modalities === "object" &&
      !Array.isArray(traits.modalities)
    ? traits.modalities
    : undefined;
  const input = modalitiesOf(caps?.input) ??
    modalitiesOf(modalities?.input) ??
    modalitiesOf(traits.input_modalities);
  const output = modalitiesOf(caps?.output) ??
    modalitiesOf(modalities?.output) ??
    modalitiesOf(traits.output_modalities);
  return input || output ? { input, output } : undefined;
}

function hintWords(id, name, traits) {
  const parts = [id, name];
  for (const key of ["type", "model_type", "task", "category"]) {
    if (typeof traits?.[key] === "string") parts.push(traits[key]);
  }
  if (Array.isArray(traits?.tags)) {
    for (const tag of traits.tags) {
      if (typeof tag === "string") parts.push(tag);
    }
  }
  return parts.filter(Boolean).join(" ").toLowerCase();
}

const RERANK_WORDS = /re-?rank|重排序|重排/;
const EMBEDDING_WORDS = /embed|bge[-_. ]|voyage[-_. ]|m3e[-_. ]|gte[-_. ]|嵌入|向量/;
const TRANSCRIPTION_WORDS =
  /asr|whisper|transcri|paraformer|sensevoice|speech[-_. ]?to[-_. ]?text|语音识别|语音转文字/;
const SPEECH_WORDS =
  /tts|text[-_. ]?to[-_. ]?speech|cosyvoice|sambert|speech[-_. ]?synth|voice[-_. ]?(clone|synth)|语音合成|文字转语音/;
const VIDEO_WORDS =
  /t2v|i2v|r2v|v2v|video|sora|seedance|kling|happyhorse|happywan|veo|magi[-_. ]?2|viggle|cogvideo|mochi|hailuo|视频生成|文生视频|图生视频/;
const IMAGE_WORDS =
  /t2i|image|imagen|flux|dall[-_. ]?e|seedream|kolors|stable[-_. ]?diffusion|midjourney|ideogram|recraft|z[-_. ]image|图像生成|图像编辑|文生图|图生图/;
const VISION_WORDS = /(^|[^a-z0-9])(vl|vision|ocr|multimodal|omni)([^a-z0-9]|$)/i;

function kindFromWords(words) {
  if (RERANK_WORDS.test(words)) return "rerank";
  if (EMBEDDING_WORDS.test(words)) return "embedding";
  if (TRANSCRIPTION_WORDS.test(words)) return "transcription";
  if (SPEECH_WORDS.test(words)) return "speech";
  if (VIDEO_WORDS.test(words)) return "video";
  if (IMAGE_WORDS.test(words)) return "image";
  return "chat";
}

function kindFromExplicit(explicit, words) {
  const input = explicit.input;
  const output = explicit.output;
  const said = output
    ? MODALITY_KEYS.some((key) => output[key] === true)
    : false;
  const byWords = kindFromWords(words);
  if (output && !said) {
    return byWords === "chat" ? "embedding" : byWords;
  }
  if (output?.video === true && output.text !== true) return "video";
  if (output?.image === true && output.text !== true) return "image";
  if (output?.audio === true && output.text !== true) return "speech";
  if (input?.audio === true && output?.text === true) return "transcription";
  return "chat";
}

function classifyModel(item) {
  const id = item.id.trim();
  const name = typeof item.name === "string" ? item.name.trim() : "";
  const words = hintWords(id, name, item.traits);
  const explicit = explicitModalities(item.traits);
  const kind = explicit ? kindFromExplicit(explicit, words) : kindFromWords(words);
  if (kind !== "transcription" || /transcri|whisper/i.test(id)) {
    return { kind, listedId: id, apiId: id };
  }
  return { kind, listedId: `${id}-transcribe`, apiId: id };
}

function modelCapabilities(kind, words, base) {
  const input = emptyModalities();
  const output = emptyModalities();
  switch (kind) {
    case "image":
      input.text = true;
      output.image = true;
      break;
    case "video":
      input.text = true;
      output.video = true;
      break;
    case "speech":
      input.text = true;
      output.audio = true;
      break;
    case "transcription":
      input.audio = true;
      break;
    case "embedding":
    case "rerank":
      input.text = true;
      output.text = true;
      break;
    default:
      input.text = true;
      output.text = true;
      if (VISION_WORDS.test(words)) input.image = true;
      break;
  }
  const chat = kind === "chat";
  return {
    temperature: chat ? (base?.temperature ?? true) : false,
    reasoning: chat ? base?.reasoning === true : false,
    attachment: chat
      ? (input.image || base?.attachment === true)
      : false,
    toolcall: chat ? (base?.toolcall ?? true) : false,
    input,
    output,
  };
}

function normalizePrimaryModels(payload) {
  const models = [];
  const seen = new Set();

  for (const item of payload.data) {
    if (!item || typeof item.id !== "string") continue;
    const id = item.id.trim();
    if (!id || seen.has(id)) continue;
    seen.add(id);
    const traits = modelTraits(item);
    models.push({
      id,
      name: id,
      releaseDate: releaseDateFromUnixSeconds(item.created),
      priceInfo: item.priceInfo,
      ...(traits ? { traits } : {}),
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
      const traits = modelTraits(item);
      metadata.set(id, {
        name: displayName || id,
        maxInputTokens: positiveNumberOrUndefined(item.max_input_tokens),
        maxOutputTokens: positiveNumberOrUndefined(item.max_tokens),
        releaseDate: releaseDateFromIso(item.created_at),
        priceInfo: item.priceInfo,
        ...(traits ? { traits } : {}),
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
    const traits = mergeTraits(model.traits, extra?.traits);
    return {
      id: model.id,
      name: extra?.name || model.id,
      maxInputTokens: extra?.maxInputTokens,
      maxOutputTokens: extra?.maxOutputTokens,
      releaseDate: extra?.releaseDate ?? model.releaseDate,
      priceInfo: extra?.priceInfo ?? model.priceInfo,
      ...(traits ? { traits } : {}),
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
  const baseCapabilities = base?.capabilities &&
      typeof base.capabilities === "object"
    ? base.capabilities
    : undefined;
  const result = {};

  for (const item of catalog) {
    if (!item || typeof item.id !== "string") continue;
    const originalId = item.id.trim();
    if (!originalId) continue;
    const classification = classifyModel({ ...item, id: originalId });
    const id = classification.listedId;
    const words = hintWords(
      originalId,
      typeof item.name === "string" ? item.name : "",
      item.traits,
    );

    const model = {
      ...base,
      id,
      name: item.name || originalId,
      api: {
        ...baseApi,
        id: classification.apiId,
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
      capabilities: modelCapabilities(
        classification.kind,
        words,
        baseCapabilities,
      ),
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
