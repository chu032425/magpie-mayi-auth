import {
  DEFAULT_MAX_MODEL_WINDOWS,
  DEFAULT_MAX_RETRIES,
  DEFAULT_RETRY_BASE_DELAY_MS,
  TOKEN_PLAN_NAME,
  TOKEN_PLAN_UNIT,
  USAGE_MAX_PAGES,
  USAGE_PAGE_SIZE,
  USAGE_REQUEST_TIMEOUT_MS,
} from "./constants.mjs";
import { classifyUsageError, queryUsagePage } from "./openapi-client.mjs";
import { safeText, truncateText } from "./redact.mjs";
import { computeUsageWindow } from "./time.mjs";

const NUMBER_FORMATTER = new Intl.NumberFormat("en-US");

function formatNumber(value) {
  return NUMBER_FORMATTER.format(value);
}

function toFiniteNumberOrNull(value) {
  if (value === null || value === undefined || value === "") return null;
  const numeric = Number(value);
  return Number.isFinite(numeric) ? numeric : null;
}

function normalizeUsageItem(item) {
  const modelIdValue = item?.model_id ?? item?.modelId;
  const rawModelId = typeof modelIdValue === "string" ? modelIdValue.trim() : "";
  return {
    modelId: rawModelId || "(未知模型)",
    callCount: toFiniteNumberOrNull(item?.call_count ?? item?.callCount),
    totalTokens: toFiniteNumberOrNull(item?.total_tokens ?? item?.totalTokens),
    inputTokens: toFiniteNumberOrNull(item?.input_tokens ?? item?.inputTokens),
    outputTokens: toFiniteNumberOrNull(item?.output_tokens ?? item?.outputTokens),
    cacheTokens: toFiniteNumberOrNull(item?.cache_tokens ?? item?.cacheTokens),
  };
}

function compareModels(left, right) {
  if (left.totalTokens === null && right.totalTokens !== null) return 1;
  if (left.totalTokens !== null && right.totalTokens === null) return -1;
  if (
    left.totalTokens !== null &&
    right.totalTokens !== null &&
    left.totalTokens !== right.totalTokens
  ) {
    return right.totalTokens - left.totalTokens;
  }

  if (left.callCount === null && right.callCount !== null) return 1;
  if (left.callCount !== null && right.callCount === null) return -1;
  if (
    left.callCount !== null &&
    right.callCount !== null &&
    left.callCount !== right.callCount
  ) {
    return right.callCount - left.callCount;
  }

  return left.modelId < right.modelId
    ? -1
    : left.modelId > right.modelId
      ? 1
      : 0;
}

export function aggregateModels(models) {
  const fields = [
    "callCount",
    "totalTokens",
    "inputTokens",
    "outputTokens",
    "cacheTokens",
  ];
  const aggregate = { modelCount: models.length };

  for (const field of fields) {
    let sum = 0;
    let known = 0;
    let unknown = 0;
    for (const model of models) {
      if (model[field] === null) {
        unknown += 1;
      } else {
        sum += model[field];
        known += 1;
      }
    }
    aggregate[field] = {
      sum,
      known,
      unknown,
      allKnown: models.length > 0 && unknown === 0,
    };
  }

  return aggregate;
}

function buildBreakdownParts(aggregate) {
  const definitions = [
    ["inputTokens", "输入"],
    ["outputTokens", "输出"],
    ["cacheTokens", "缓存"],
  ];
  const parts = [];
  for (const [field, label] of definitions) {
    const stats = aggregate[field];
    if (stats.known > 0) {
      const suffix = stats.unknown > 0 ? "（部分）" : "";
      parts.push(`${label} ${formatNumber(stats.sum)}${suffix}`);
    }
  }
  return parts;
}

function isNonTokenModel(model) {
  return (
    model.totalTokens === null &&
    model.inputTokens === null &&
    model.outputTokens === null &&
    model.cacheTokens === null
  );
}

export function describeAggregate(models, aggregate) {
  const callStats = aggregate.callCount;
  const calls = callStats.unknown === 0
    ? `调用 ${formatNumber(callStats.sum)} 次`
    : callStats.known === 0
      ? "调用次数未知"
      : `调用 ${formatNumber(callStats.sum)} 次（部分未知）`;

  const parts = buildBreakdownParts(aggregate);
  const breakdown = parts.length > 0 ? `（${parts.join(" / ")}）` : "";
  const nonTokenCount = models.filter(isNonTokenModel).length;
  const partialTotalCount = models.filter(
    (model) => model.totalTokens === null && !isNonTokenModel(model),
  ).length;
  const missingNotes = [];
  if (nonTokenCount > 0) missingNotes.push(`${nonTokenCount} 个模型 Token 不适用`);
  if (partialTotalCount > 0) {
    missingNotes.push(`${partialTotalCount} 个模型未提供总 Token`);
  }
  const missingSuffix = missingNotes.length > 0
    ? `，${missingNotes.join("，")}`
    : "";

  let tokenText;
  if (aggregate.totalTokens.allKnown) {
    tokenText = `${formatNumber(aggregate.totalTokens.sum)} tokens${breakdown}`;
  } else if (aggregate.totalTokens.known > 0) {
    tokenText = `已知 ${formatNumber(aggregate.totalTokens.sum)} tokens${breakdown}${missingSuffix}`;
  } else if (parts.length > 0) {
    tokenText = `Token 部分已知${breakdown}${missingSuffix}`;
  } else {
    tokenText = "Token 不适用";
  }

  return `${calls} · ${tokenText}`;
}

export function describeModelUsage(model) {
  const calls = model.callCount === null
    ? "调用次数未知"
    : `调用 ${formatNumber(model.callCount)} 次`;

  const parts = [];
  if (model.inputTokens !== null) parts.push(`输入 ${formatNumber(model.inputTokens)}`);
  if (model.outputTokens !== null) parts.push(`输出 ${formatNumber(model.outputTokens)}`);
  if (model.cacheTokens !== null) parts.push(`缓存 ${formatNumber(model.cacheTokens)}`);
  const breakdown = parts.length > 0 ? `（${parts.join(" / ")}）` : "";

  if (model.totalTokens !== null) {
    return `${calls} · ${formatNumber(model.totalTokens)} tokens${breakdown}`;
  }
  if (parts.length > 0) {
    return `${calls} · Token 部分已知${breakdown}`;
  }
  return `${calls} · Token 不适用`;
}

export function normalizeMaxModelWindows(value) {
  if (value === undefined || value === null) return DEFAULT_MAX_MODEL_WINDOWS;
  const numeric = Number(value);
  if (!Number.isFinite(numeric)) return DEFAULT_MAX_MODEL_WINDOWS;
  if (numeric === 0) return 0;
  return Math.min(100, Math.max(1, Math.trunc(numeric)));
}

export function buildMagpieUsageWindows(snapshot, options = {}) {
  const { window, models, aggregate } = snapshot;
  const maxModelWindows = normalizeMaxModelWindows(options.maxModelWindows);
  const delaySuffix = snapshot.partial ? "；未完整加载" : "";
  const clampedNote = window.clamped
    ? "；受最近 3 个月限制已自动缩短"
    : "";
  let summary;

  if (models.length === 0) {
    summary = snapshot.partial
      ? `未获取到模型用量记录（截至 ${window.endDisplay}，北京时间，不含结束时刻${clampedNote}）`
      : `当前范围无用量记录 · 截至 ${window.endDisplay}（北京时间，不含结束时刻${clampedNote}）`;
  } else {
    summary = `${describeAggregate(models, aggregate)} · 截至 ${window.endDisplay}（北京时间，不含结束时刻${clampedNote}；可能有汇总延迟${delaySuffix}）`;
  }

  const windows = [
    {
      name: `模型用量（近 ${window.effectiveDays} 天）`,
      display: summary,
      aside: true,
    },
    {
      name: "Credit 额度",
      display: `${TOKEN_PLAN_NAME}（预付费）· 计费单位 ${TOKEN_PLAN_UNIT} · 公开接口不返回总额度、${TOKEN_PLAN_UNIT} 余额或扣减，请在控制台查看`,
      aside: true,
    },
  ];

  const visible = maxModelWindows > 0
    ? models.slice(0, maxModelWindows)
    : models;
  const rest = maxModelWindows > 0
    ? models.slice(maxModelWindows)
    : [];

  for (const model of visible) {
    windows.push({
      name: model.modelId,
      display: describeModelUsage(model),
      aside: true,
    });
  }

  if (rest.length > 0) {
    const restAggregate = aggregateModels(rest);
    windows.push({
      name: `其他模型（${rest.length} 个）`,
      display: describeAggregate(rest, restAggregate),
      aside: true,
    });
  }

  return windows;
}

export async function fetchUsageSummary(options, dependencies = {}) {
  const {
    accessKeyId,
    accessKeySecret,
    tokenId,
    requestedDays,
    signal,
    timeoutMs = USAGE_REQUEST_TIMEOUT_MS,
    maxRetries = DEFAULT_MAX_RETRIES,
    retryBaseDelayMs = DEFAULT_RETRY_BASE_DELAY_MS,
    pageSize = USAGE_PAGE_SIZE,
    maxPages = USAGE_MAX_PAGES,
  } = options;

  const fetchImpl = dependencies.fetchImpl ?? ((url, init) => globalThis.fetch(url, init));
  const sleep = dependencies.sleep ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
  const now = dependencies.now ?? (() => Date.now());
  const nowMs = options.nowMs ?? now();
  const deadlineAt = dependencies.deadlineAt ?? (now() + timeoutMs);
  const window = computeUsageWindow(nowMs, requestedDays);

  const byModel = new Map();
  let fetchedCount = 0;
  let totalRecords = null;
  let partial = false;
  let partialError = null;
  let stopReason = "";

  for (let pageNum = 1; pageNum <= maxPages; pageNum += 1) {
    let response;
    try {
      response = await queryUsagePage(
        {
          accessKeyId,
          accessKeySecret,
          tokenId,
          startTime: window.startTime,
          endTime: window.endTime,
          pageNum,
          pageSize,
          sortBy: "callCount",
          sortOrder: "desc",
          signal,
          timeoutMs,
          maxRetries,
          retryBaseDelayMs,
        },
        {
          fetchImpl,
          sleep,
          now,
          deadlineAt,
          reqMsgIdFactory: dependencies.reqMsgIdFactory,
        },
      );
    } catch (error) {
      if (error?.code === "ABORTED") throw error;
      if (pageNum === 1) throw error;
      partial = true;
      partialError = error;
      break;
    }

    const rawItems = Array.isArray(response.usages) ? response.usages : [];
    if (totalRecords === null) {
      const total = toFiniteNumberOrNull(response.total);
      totalRecords = total !== null && total >= 0 ? total : null;
    }

    for (const item of rawItems) {
      const normalized = normalizeUsageItem(item);
      byModel.set(normalized.modelId, normalized);
    }
    fetchedCount += rawItems.length;

    if (rawItems.length === 0) {
      stopReason = "empty";
      break;
    }
    if (totalRecords !== null && fetchedCount >= totalRecords) {
      stopReason = "total";
      break;
    }
    if (totalRecords === null && rawItems.length < pageSize) {
      stopReason = "short-page";
      break;
    }
  }

  if (!stopReason) {
    partial = true;
  }
  if (totalRecords !== null && fetchedCount < totalRecords) {
    partial = true;
  }

  const models = [...byModel.values()].sort(compareModels);
  const aggregate = aggregateModels(models);

  return {
    window,
    models,
    aggregate,
    fetchedCount,
    totalRecords,
    partial,
    partialError,
  };
}

export function formatUsageError(error, secrets = []) {
  return truncateText(classifyUsageError(error, secrets), 300);
}
