import test from "node:test";
import assert from "node:assert/strict";
import {
  aggregateModels,
  buildMagpieUsageWindows,
  describeAggregate,
  describeModelUsage,
  fetchUsageSummary,
  formatUsageError,
  normalizeMaxModelWindows,
} from "../src/usage.mjs";
import {
  jsonResponse,
  TEST_ACCESS_KEY_ID,
  TEST_ACCESS_KEY_SECRET,
  TEST_TOKEN_ID,
} from "./helpers.mjs";

const NOW_MS = Date.parse("2026-12-18T10:12:34+08:00");

function usageOptions(overrides = {}) {
  return {
    accessKeyId: TEST_ACCESS_KEY_ID,
    accessKeySecret: TEST_ACCESS_KEY_SECRET,
    tokenId: TEST_TOKEN_ID,
    requestedDays: 7,
    pageSize: 2,
    maxPages: 10,
    maxRetries: 0,
    timeoutMs: 5_000,
    ...overrides,
  };
}

function usageDependencies(fetchImpl, overrides = {}) {
  let requestNumber = 0;
  return {
    fetchImpl,
    sleep: async () => {},
    now: () => NOW_MS,
    reqMsgIdFactory: () => `request-${requestNumber += 1}`,
    ...overrides,
  };
}

function gatewayOk(usages, total = usages.length) {
  return jsonResponse({
    response: {
      req_msg_id: "gateway-request",
      result_code: "OK",
      result_msg: "Success",
      total,
      sort_by: "callCount",
      sort_order: "desc",
      usages,
    },
  });
}

test("fetchUsageSummary reads all pages, supports both field casings, and sorts by tokens", async () => {
  const requests = [];
  const fetchImpl = async (_url, init) => {
    const body = new URLSearchParams(init.body);
    requests.push({
      pageNum: body.get("page_num"),
      tokenId: body.get("token_id"),
      productInstanceId: body.get("product_instance_id"),
      startTime: body.get("start_time"),
      endTime: body.get("end_time"),
      sortBy: body.get("sort_by"),
      sortOrder: body.get("sort_order"),
    });

    if (body.get("page_num") === "1") {
      return gatewayOk([
        {
          model_id: "qwen3.8",
          call_count: 10,
          total_tokens: 1000,
          input_tokens: 600,
          output_tokens: 300,
          cache_tokens: 100,
        },
        {
          model_id: "glm5.2",
          call_count: 5,
          total_tokens: 500,
          input_tokens: 300,
          output_tokens: 150,
          cache_tokens: 50,
        },
      ], 3);
    }

    return gatewayOk([
      {
        modelId: "deepseek-v3",
        callCount: 2,
        totalTokens: 200,
        inputTokens: 120,
        outputTokens: 80,
        cacheTokens: 0,
      },
    ], 3);
  };

  const snapshot = await fetchUsageSummary(
    usageOptions(),
    usageDependencies(fetchImpl),
  );

  assert.equal(requests.length, 2);
  assert.deepEqual(
    requests.map((request) => request.pageNum),
    ["1", "2"],
  );
  assert.equal(requests[0].startTime, "2026-12-11T10:05:00+08:00");
  assert.equal(requests[0].endTime, "2026-12-18T10:05:00+08:00");
  assert.equal(requests[1].startTime, requests[0].startTime);
  assert.equal(requests[1].endTime, requests[0].endTime);
  assert.equal(requests[0].tokenId, TEST_TOKEN_ID);
  assert.equal(requests[0].productInstanceId, "dtmaas-prod");
  assert.equal(requests[0].sortBy, "callCount");
  assert.equal(requests[0].sortOrder, "desc");

  assert.equal(snapshot.partial, false);
  assert.equal(snapshot.partialError, null);
  assert.equal(snapshot.fetchedCount, 3);
  assert.equal(snapshot.totalRecords, 3);
  assert.equal(snapshot.window.effectiveDays, 7);
  assert.deepEqual(
    snapshot.models.map((model) => model.modelId),
    ["qwen3.8", "glm5.2", "deepseek-v3"],
  );
  assert.deepEqual(snapshot.models[0], {
    modelId: "qwen3.8",
    callCount: 10,
    totalTokens: 1000,
    inputTokens: 600,
    outputTokens: 300,
    cacheTokens: 100,
  });
  assert.deepEqual(snapshot.models[2], {
    modelId: "deepseek-v3",
    callCount: 2,
    totalTokens: 200,
    inputTokens: 120,
    outputTokens: 80,
    cacheTokens: 0,
  });
});

test("fetchUsageSummary deduplicates model ids across pages", async () => {
  const fetchImpl = async (_url, init) => {
    const pageNum = new URLSearchParams(init.body).get("page_num");
    if (pageNum === "1") {
      return gatewayOk([
        {
          model_id: "duplicate-model",
          call_count: 1,
          total_tokens: 10,
          input_tokens: 6,
          output_tokens: 4,
          cache_tokens: 0,
        },
      ], 2);
    }
    return gatewayOk([
      {
        model_id: "duplicate-model",
        call_count: 2,
        total_tokens: 20,
        input_tokens: 12,
        output_tokens: 8,
        cache_tokens: 0,
      },
    ], 2);
  };

  const snapshot = await fetchUsageSummary(
    usageOptions({ pageSize: 1 }),
    usageDependencies(fetchImpl),
  );

  assert.equal(snapshot.models.length, 1);
  assert.equal(snapshot.fetchedCount, 2);
  assert.equal(snapshot.totalRecords, 2);
  assert.equal(snapshot.partial, false);
  assert.equal(snapshot.models[0].callCount, 2);
  assert.equal(snapshot.models[0].totalTokens, 20);
});

test("fetchUsageSummary handles empty and non-token results without turning null into zero", async () => {
  const emptyFetch = async () => gatewayOk([], 0);
  const empty = await fetchUsageSummary(
    usageOptions(),
    usageDependencies(emptyFetch),
  );
  assert.deepEqual(empty.models, []);
  assert.equal(empty.aggregate.modelCount, 0);
  assert.equal(empty.partial, false);

  const mixedFetch = async () => gatewayOk([
    {
      model_id: "non-token-model",
      call_count: 4,
      total_tokens: null,
      input_tokens: null,
      output_tokens: null,
      cache_tokens: null,
    },
    {
      model_id: "zero-token-model",
      call_count: 1,
      total_tokens: 0,
      input_tokens: 0,
      output_tokens: 0,
      cache_tokens: 0,
    },
  ], 2);
  const mixed = await fetchUsageSummary(
    usageOptions(),
    usageDependencies(mixedFetch),
  );

  assert.deepEqual(
    mixed.models.map((model) => model.modelId),
    ["zero-token-model", "non-token-model"],
  );
  assert.equal(mixed.models[0].totalTokens, 0);
  assert.equal(mixed.models[0].cacheTokens, 0);
  assert.equal(mixed.models[1].totalTokens, null);
  assert.equal(mixed.models[1].callCount, 4);
});

test("fetchUsageSummary returns partial data after a later page fails", async () => {
  const fetchImpl = async (_url, init) => {
    const pageNum = new URLSearchParams(init.body).get("page_num");
    if (pageNum === "1") {
      return gatewayOk([
        { model_id: "m1", call_count: 1, total_tokens: 100 },
        { model_id: "m2", call_count: 2, total_tokens: 200 },
      ], 4);
    }
    return jsonResponse(
      { response: { result_msg: "service unavailable" } },
      { status: 503 },
    );
  };

  const snapshot = await fetchUsageSummary(
    usageOptions(),
    usageDependencies(fetchImpl),
  );

  assert.equal(snapshot.partial, true);
  assert.equal(snapshot.partialError.code, "OPENAPI_HTTP_ERROR");
  assert.equal(snapshot.partialError.status, 503);
  assert.equal(snapshot.models.length, 2);
  assert.equal(snapshot.fetchedCount, 2);
  assert.equal(snapshot.totalRecords, 4);

  const windows = buildMagpieUsageWindows(snapshot);
  assert.match(windows[0].display, /未完整加载/);
});

test("fetchUsageSummary throws when the first page fails", async () => {
  const fetchImpl = async () => jsonResponse(
    { response: { result_msg: "service unavailable" } },
    { status: 503 },
  );

  await assert.rejects(
    fetchUsageSummary(usageOptions(), usageDependencies(fetchImpl)),
    (error) => {
      assert.equal(error.status, 503);
      assert.equal(error.code, "OPENAPI_HTTP_ERROR");
      return true;
    },
  );
});

test("fetchUsageSummary marks truncated pagination as partial", async () => {
  let calls = 0;
  const fetchImpl = async (_url, init) => {
    calls += 1;
    const pageNum = Number(new URLSearchParams(init.body).get("page_num"));
    return gatewayOk([
      {
        model_id: `model-${pageNum}-a`,
        call_count: 1,
        total_tokens: 10,
      },
      {
        model_id: `model-${pageNum}-b`,
        call_count: 1,
        total_tokens: 20,
      },
    ], 10);
  };

  const snapshot = await fetchUsageSummary(
    usageOptions({ maxPages: 2 }),
    usageDependencies(fetchImpl),
  );

  assert.equal(calls, 2);
  assert.equal(snapshot.models.length, 4);
  assert.equal(snapshot.totalRecords, 10);
  assert.equal(snapshot.partial, true);
});

test("fetchUsageSummary propagates cancellation instead of returning partial data", async () => {
  const controller = new AbortController();
  const fetchImpl = async (_url, init) => {
    const pageNum = new URLSearchParams(init.body).get("page_num");
    if (pageNum === "2") {
      return new Promise((_resolve, reject) => {
        init.signal.addEventListener(
          "abort",
          () => reject(new Error("aborted")),
          { once: true },
        );
        controller.abort();
      });
    }
    return gatewayOk([
      { model_id: "m1", call_count: 1, total_tokens: 10 },
      { model_id: "m2", call_count: 1, total_tokens: 20 },
    ], 4);
  };

  await assert.rejects(
    fetchUsageSummary(
      usageOptions({ signal: controller.signal }),
      usageDependencies(fetchImpl),
    ),
    (error) => error.code === "ABORTED",
  );
});

test("aggregateModels and describeAggregate handle unknown values honestly", () => {
  const zeroModel = {
    modelId: "zero-token",
    callCount: 1,
    totalTokens: 0,
    inputTokens: 0,
    outputTokens: 0,
    cacheTokens: 0,
  };
  const nonTokenModel = {
    modelId: "non-token",
    callCount: 3,
    totalTokens: null,
    inputTokens: null,
    outputTokens: null,
    cacheTokens: null,
  };
  const partialModel = {
    modelId: "partial-token",
    callCount: 2,
    totalTokens: null,
    inputTokens: 100,
    outputTokens: null,
    cacheTokens: 0,
  };

  const mixed = aggregateModels([zeroModel, nonTokenModel, partialModel]);
  assert.equal(mixed.modelCount, 3);
  assert.equal(mixed.callCount.sum, 6);
  assert.equal(mixed.callCount.known, 3);
  assert.equal(mixed.callCount.allKnown, true);
  assert.equal(mixed.totalTokens.known, 1);
  assert.equal(mixed.totalTokens.unknown, 2);
  assert.equal(mixed.totalTokens.allKnown, false);
  assert.equal(mixed.inputTokens.sum, 100);
  assert.equal(mixed.cacheTokens.unknown, 1);

  assert.equal(
    describeAggregate([zeroModel, nonTokenModel, partialModel], mixed),
    "调用 6 次 · 已知 0 tokens（输入 100（部分） / 输出 0（部分） / 缓存 0（部分）），1 个模型 Token 不适用，1 个模型未提供总 Token",
  );

  const unknownCalls = aggregateModels([
    {
      modelId: "unknown-calls",
      callCount: null,
      totalTokens: null,
      inputTokens: null,
      outputTokens: null,
      cacheTokens: null,
    },
  ]);
  assert.equal(
    describeAggregate([{
      modelId: "unknown-calls",
      callCount: null,
      totalTokens: null,
      inputTokens: null,
      outputTokens: null,
      cacheTokens: null,
    }], unknownCalls),
    "调用次数未知 · Token 不适用",
  );

  const partialOnly = aggregateModels([partialModel]);
  assert.equal(
    describeAggregate([partialModel], partialOnly),
    "调用 2 次 · Token 部分已知（输入 100 / 缓存 0），1 个模型未提供总 Token",
  );

  const partialCalls = aggregateModels([
    { ...zeroModel, callCount: 10 },
    { ...nonTokenModel, callCount: null },
  ]);
  assert.match(
    describeAggregate(
      [{ ...zeroModel, callCount: 10 }, { ...nonTokenModel, callCount: null }],
      partialCalls,
    ),
    /^调用 10 次（部分未知） · 已知 0 tokens/,
  );
});

test("describeModelUsage formats full, partial, zero, and unknown models", () => {
  assert.equal(
    describeModelUsage({
      modelId: "m",
      callCount: null,
      totalTokens: null,
      inputTokens: null,
      outputTokens: null,
      cacheTokens: null,
    }),
    "调用次数未知 · Token 不适用",
  );
  assert.equal(
    describeModelUsage({
      modelId: "m",
      callCount: 3,
      totalTokens: null,
      inputTokens: null,
      outputTokens: null,
      cacheTokens: null,
    }),
    "调用 3 次 · Token 不适用",
  );
  assert.equal(
    describeModelUsage({
      modelId: "m",
      callCount: 2,
      totalTokens: null,
      inputTokens: 100,
      outputTokens: null,
      cacheTokens: 0,
    }),
    "调用 2 次 · Token 部分已知（输入 100 / 缓存 0）",
  );
  assert.equal(
    describeModelUsage({
      modelId: "m",
      callCount: 1,
      totalTokens: 0,
      inputTokens: 0,
      outputTokens: 0,
      cacheTokens: 0,
    }),
    "调用 1 次 · 0 tokens（输入 0 / 输出 0 / 缓存 0）",
  );
});

test("buildMagpieUsageWindows returns aside-only display windows and aggregates overflow models", () => {
  const models = [
    {
      modelId: "zero-token",
      callCount: 1,
      totalTokens: 0,
      inputTokens: 0,
      outputTokens: 0,
      cacheTokens: 0,
    },
    {
      modelId: "non-token",
      callCount: 3,
      totalTokens: null,
      inputTokens: null,
      outputTokens: null,
      cacheTokens: null,
    },
    {
      modelId: "partial-token",
      callCount: 2,
      totalTokens: null,
      inputTokens: 100,
      outputTokens: null,
      cacheTokens: 0,
    },
  ];
  const snapshot = {
    window: {
      effectiveDays: 7,
      clamped: false,
      endDisplay: "12-18 10:05",
    },
    models,
    aggregate: aggregateModels(models),
    partial: false,
  };

  const windows = buildMagpieUsageWindows(snapshot, { maxModelWindows: 1 });
  assert.equal(windows.length, 4);
  assert.equal(windows[0].name, "模型用量（近 7 天）");
  assert.match(windows[0].display, /截至 12-18 10:05/);
  assert.match(windows[0].display, /北京时间/);
  assert.match(windows[0].display, /不含结束时刻/);
  assert.match(windows[0].display, /可能有汇总延迟/);
  assert.equal(windows[1].name, "Credit 额度");
  assert.match(windows[1].display, /Token Plan for Agent（预付费）/);
  assert.match(windows[1].display, /计费单位 Credit/);
  assert.match(windows[1].display, /公开接口不返回总额度/);
  assert.match(windows[1].display, /请在控制台查看/);
  assert.equal(windows[2].name, "zero-token");
  assert.equal(windows[3].name, "其他模型（2 个）");

  for (const item of windows) {
    assert.equal(item.aside, true);
    assert.deepEqual(Object.keys(item).sort(), ["aside", "display", "name"]);
    for (const forbidden of ["used", "amount", "limit", "balance", "unit"]) {
      assert.equal(forbidden in item, false);
    }
  }

  const unlimited = buildMagpieUsageWindows(snapshot, { maxModelWindows: 0 });
  assert.equal(unlimited.length, 5);
  assert.equal(
    unlimited.some((item) => item.name.startsWith("其他模型")),
    false,
  );
});

test("buildMagpieUsageWindows explains empty and clipped results", () => {
  const emptyWindow = {
    effectiveDays: 7,
    clamped: false,
    endDisplay: "12-18 10:05",
  };
  const completeEmpty = buildMagpieUsageWindows({
    window: emptyWindow,
    models: [],
    aggregate: aggregateModels([]),
    partial: false,
  });
  assert.match(completeEmpty[0].display, /当前范围无用量记录/);
  assert.equal(completeEmpty[0].aside, true);
  assert.equal(completeEmpty[1].name, "Credit 额度");

  const partialEmpty = buildMagpieUsageWindows({
    window: emptyWindow,
    models: [],
    aggregate: aggregateModels([]),
    partial: true,
  });
  assert.match(partialEmpty[0].display, /未获取到模型用量记录/);

  const clipped = buildMagpieUsageWindows({
    window: {
      effectiveDays: 89,
      clamped: true,
      endDisplay: "05-10 09:55",
    },
    models: [],
    aggregate: aggregateModels([]),
    partial: false,
  });
  assert.equal(clipped[0].name, "模型用量（近 89 天）");
  assert.match(clipped[0].display, /受最近 3 个月限制已自动缩短/);
});

test("normalizeMaxModelWindows clamps safely", () => {
  assert.equal(normalizeMaxModelWindows(undefined), 10);
  assert.equal(normalizeMaxModelWindows(null), 10);
  assert.equal(normalizeMaxModelWindows("not-a-number"), 10);
  assert.equal(normalizeMaxModelWindows(0), 0);
  assert.equal(normalizeMaxModelWindows("0"), 0);
  assert.equal(normalizeMaxModelWindows(-2), 1);
  assert.equal(normalizeMaxModelWindows(2.9), 2);
  assert.equal(normalizeMaxModelWindows(500), 100);
});

test("formatUsageError maps and redacts errors", () => {
  assert.match(
    formatUsageError(new Error("API key does not exist")),
    /API Key ID 不存在或已删除/,
  );
  const redacted = formatUsageError(
    new Error(`failed ${TEST_ACCESS_KEY_SECRET}`),
    [TEST_ACCESS_KEY_SECRET],
  );
  assert.equal(redacted, "failed [REDACTED]");
});

