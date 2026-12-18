import test from "node:test";
import assert from "node:assert/strict";
import * as entry from "../index.mjs";
import {
  authorizeLogin,
  buildConsoleActions,
  normalizeLoginInputs,
} from "../src/auth.mjs";
import { normalizeOptions } from "../src/plugin.mjs";
import {
  createClock,
  deferred,
  jsonResponse,
  TEST_ACCESS_KEY_ID,
  TEST_ACCESS_KEY_SECRET,
  TEST_API_KEY,
  TEST_TOKEN_ID,
} from "./helpers.mjs";

const { createPlugin } = entry._internal;
const NOW_MS = Date.parse("2026-12-18T10:12:34+08:00");

function validLoginInputs(overrides = {}) {
  return {
    apiKey: TEST_API_KEY,
    accessKeyId: TEST_ACCESS_KEY_ID,
    accessKeySecret: TEST_ACCESS_KEY_SECRET,
    tokenId: TEST_TOKEN_ID,
    ...overrides,
  };
}

function savedAuth(overrides = {}) {
  return {
    type: "api",
    key: TEST_API_KEY,
    metadata: {
      accessKeyId: TEST_ACCESS_KEY_ID,
      accessKeySecret: TEST_ACCESS_KEY_SECRET,
      tokenId: TEST_TOKEN_ID,
    },
    ...overrides,
  };
}

function pluginDependencies(fetchImpl, overrides = {}) {
  let requestNumber = 0;
  return {
    fetchImpl,
    sleep: async () => {},
    now: () => NOW_MS,
    reqMsgIdFactory: () => `request-${requestNumber += 1}`,
    ...overrides,
  };
}

function gatewayUsageResponse(usages = [], total = usages.length) {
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

test("entry exports only the plugin function and internal test helper", () => {
  assert.deepEqual(Object.keys(entry).sort(), ["AntdigitalMaasPlugin", "_internal"]);
  assert.equal(typeof entry.AntdigitalMaasPlugin, "function");
  assert.equal(typeof entry._internal.createPlugin, "function");
});

test("normalizeOptions applies defaults and safe bounds", () => {
  assert.deepEqual(normalizeOptions(undefined), {
    usageWindowDays: 7,
    maxModelWindows: 10,
    includeConsoleActions: true,
  });
  assert.deepEqual(
    normalizeOptions({
      usageWindowDays: "14",
      maxModelWindows: 0,
      includeConsoleActions: false,
    }),
    {
      usageWindowDays: 14,
      maxModelWindows: 0,
      includeConsoleActions: false,
    },
  );
  assert.deepEqual(
    normalizeOptions({
      usageWindowDays: 1_000,
      maxModelWindows: -5,
    }),
    {
      usageWindowDays: 90,
      maxModelWindows: 1,
      includeConsoleActions: true,
    },
  );
});

test("config registers the provider without overwriting existing configuration", async () => {
  const plugin = createPlugin({}, {}, pluginDependencies(async () => {
    throw new Error("fetch should not be called");
  }));
  const cfg = {
    provider: {
      existing: { name: "Existing Provider" },
    },
  };

  await plugin.config(cfg);

  assert.deepEqual(cfg.provider.existing, { name: "Existing Provider" });
  const provider = cfg.provider["antdigital-maas"];
  assert.equal(provider.name, "蚂蚁数科 MaaS");
  assert.equal(provider.npm, "@ai-sdk/openai-compatible");
  assert.equal(provider.api, "https://maas-api.antdigital.com/v1");
  assert.deepEqual(provider.models["qwen3.6-plus"], {
    name: "Qwen 3.6 Plus",
    limit: { context: 128000, output: 8192 },
    tool_call: true,
  });

  const customCfg = {
    provider: {
      "antdigital-maas": { name: "User Customized", models: {} },
    },
  };
  await plugin.config(customCfg);
  assert.equal(customCfg.provider["antdigital-maas"].name, "User Customized");
});

test("auth method declares four prompts with validation", () => {
  const plugin = createPlugin({}, {}, pluginDependencies(async () => {
    throw new Error("fetch should not be called");
  }));

  assert.equal(plugin.auth.provider, "antdigital-maas");
  assert.equal(plugin.auth.methods.length, 1);
  const method = plugin.auth.methods[0];
  assert.equal(method.type, "api");
  assert.deepEqual(
    method.prompts.map((prompt) => prompt.key),
    ["apiKey", "accessKeyId", "accessKeySecret", "tokenId"],
  );
  assert.deepEqual(
    method.prompts.map((prompt) => prompt.type),
    ["password", "password", "password", "text"],
  );
  assert.equal(method.prompts[0].validate("   "), "不能为空");
  assert.match(method.prompts[3].validate("not-a-token"), /token-xxx/);
  assert.equal(method.prompts[3].validate(TEST_TOKEN_ID), undefined);
});

test("normalizeLoginInputs trims values and validates required fields", () => {
  const normalized = normalizeLoginInputs({
    apiKey: ` ${TEST_API_KEY} `,
    accessKeyId: ` ${TEST_ACCESS_KEY_ID} `,
    accessKeySecret: ` ${TEST_ACCESS_KEY_SECRET} `,
    tokenId: ` ${TEST_TOKEN_ID} `,
  });
  assert.equal(normalized.ok, true);
  assert.deepEqual(normalized.credentials, {
    apiKey: TEST_API_KEY,
    accessKeyId: TEST_ACCESS_KEY_ID,
    accessKeySecret: TEST_ACCESS_KEY_SECRET,
    tokenId: TEST_TOKEN_ID,
  });

  for (const field of ["apiKey", "accessKeyId", "accessKeySecret", "tokenId"]) {
    const inputs = validLoginInputs({ [field]: "" });
    const result = normalizeLoginInputs(inputs);
    assert.equal(result.ok, false);
    assert.match(result.error, /请填写/);
  }

  const badToken = normalizeLoginInputs(validLoginInputs({ tokenId: "sk-not-token" }));
  assert.equal(badToken.ok, false);
  assert.match(badToken.error, /token-xxx/);
});

test("authorizeLogin verifies both API Key and OpenAPI usage with isolated credentials", async () => {
  const calls = [];
  const fetchImpl = async (url, init) => {
    const parsed = new URL(url);
    calls.push({ url: parsed, init });

    if (parsed.hostname === "maas-api.antdigital.com") {
      assert.equal(parsed.pathname, "/compatible-mode/v1/models");
      assert.equal(init.method, "GET");
      assert.equal(init.headers.authorization, `Bearer ${TEST_API_KEY}`);
      assert.equal(parsed.searchParams.get("withPrice"), "true");
      assert.equal(parsed.toString().includes(TEST_ACCESS_KEY_ID), false);
      assert.equal(parsed.toString().includes(TEST_ACCESS_KEY_SECRET), false);
      return jsonResponse({ data: [{ id: "qwen3.8" }] });
    }

    assert.equal(parsed.hostname, "openapi.antdigital.com");
    assert.equal(parsed.pathname, "/gateway.do");
    assert.equal(parsed.searchParams.get("access_key"), TEST_ACCESS_KEY_ID);
    assert.equal(parsed.searchParams.get("sign_type"), "HmacSHA1");
    assert.match(parsed.searchParams.get("sign"), /^[A-Za-z0-9+/]+={0,2}$/);
    assert.equal(parsed.toString().includes(TEST_API_KEY), false);
    assert.equal(init.body.includes(TEST_API_KEY), false);
    assert.equal(init.body.includes(TEST_ACCESS_KEY_SECRET), false);

    const body = new URLSearchParams(init.body);
    assert.equal(body.get("product_instance_id"), "dtmaas-prod");
    assert.equal(body.get("token_id"), TEST_TOKEN_ID);
    assert.equal(body.get("start_time"), "2026-12-18T10:00:00+08:00");
    assert.equal(body.get("end_time"), "2026-12-18T10:05:00+08:00");
    return gatewayUsageResponse();
  };

  const result = await authorizeLogin(
    validLoginInputs(),
    pluginDependencies(fetchImpl),
  );

  assert.equal(calls.length, 2);
  assert.equal(result.type, "success");
  assert.equal(result.key, TEST_API_KEY);
  assert.equal(result.accountId, TEST_TOKEN_ID);
  assert.deepEqual(result.metadata, {
    accessKeyId: TEST_ACCESS_KEY_ID,
    accessKeySecret: TEST_ACCESS_KEY_SECRET,
    tokenId: TEST_TOKEN_ID,
  });
  assert.equal("apiKey" in result.metadata, false);
});

test("authorizeLogin returns failed for invalid input, rejected API keys, and usage errors", async () => {
  let fetchCalls = 0;
  const invalidToken = await authorizeLogin(
    validLoginInputs({ tokenId: "sk-not-token" }),
    pluginDependencies(async () => {
      fetchCalls += 1;
      throw new Error("should not fetch");
    }),
  );
  assert.equal(invalidToken.type, "failed");
  assert.match(invalidToken.error, /token-xxx/);
  assert.equal(fetchCalls, 0);

  const invalidApiKey = await authorizeLogin(
    validLoginInputs(),
    pluginDependencies(async () => {
      fetchCalls += 1;
      return jsonResponse(
        { error: { message: "invalid key", code: "invalid_api_key" } },
        { status: 401 },
      );
    }),
  );
  assert.equal(invalidApiKey.type, "failed");
  assert.match(invalidApiKey.error, /API Key 无效/);
  assert.equal(fetchCalls, 1);

  let usageCalls = 0;
  const missingToken = await authorizeLogin(
    validLoginInputs(),
    pluginDependencies(async (url) => {
      usageCalls += 1;
      if (new URL(url).hostname === "maas-api.antdigital.com") {
        return jsonResponse({ data: [{ id: "qwen3.8" }] });
      }
      return jsonResponse({
        response: {
          result_code: "API_KEY_NOT_FOUND",
          result_msg: `API key does not exist ${TEST_ACCESS_KEY_SECRET}`,
        },
      });
    }),
  );
  assert.equal(missingToken.type, "failed");
  assert.match(missingToken.error, /API Key ID 不存在或已删除/);
  assert.equal(missingToken.error.includes(TEST_ACCESS_KEY_SECRET), false);
  assert.equal(usageCalls, 2);
});

test("authorizeLogin respects an already-aborted signal", async () => {
  const controller = new AbortController();
  controller.abort();
  let fetchCalls = 0;
  const result = await authorizeLogin(
    validLoginInputs(),
    pluginDependencies(
      async () => {
        fetchCalls += 1;
        return gatewayUsageResponse();
      },
      { signal: controller.signal },
    ),
  );

  assert.equal(result.type, "failed");
  assert.match(result.error, /取消/);
  assert.equal(fetchCalls, 0);
});

test("loader returns the inference base URL and trims the API key", async () => {
  const plugin = createPlugin({}, {}, pluginDependencies(async () => {
    throw new Error("fetch should not be called");
  }));

  const loaded = await plugin.auth.loader(async () => ({
    type: "api",
    key: ` ${TEST_API_KEY} `,
  }));
  assert.deepEqual(loaded, {
    baseURL: "https://maas-api.antdigital.com/v1",
    apiKey: TEST_API_KEY,
  });
  assert.deepEqual(
    await plugin.auth.loader(async () => ({ type: "oauth", access: "token" })),
    {},
  );
  assert.deepEqual(await plugin.auth.loader(async () => null), {});
});

test("provider.models fetches and maps dynamic models, and preserves base list without auth", async () => {
  const calls = [];
  const fetchImpl = async (url, init) => {
    const parsed = new URL(url);
    calls.push(parsed);
    assert.equal(init.headers.authorization, `Bearer ${TEST_API_KEY}`);
    if (parsed.pathname === "/compatible-mode/v1/models") {
      return jsonResponse({ data: [{ id: "qwen3.8", created: 1785542400 }] });
    }
    assert.equal(parsed.pathname, "/v1/models");
    return jsonResponse({
      data: [
        {
          id: "qwen3.8",
          display_name: "Qwen 3.8",
          max_input_tokens: 256000,
          max_tokens: 16384,
          created_at: "2026-08-01T00:00:00Z",
        },
      ],
      has_more: false,
      last_id: "qwen3.8",
    });
  };
  const plugin = createPlugin({}, {}, pluginDependencies(fetchImpl));
  const cfg = {};
  await plugin.config(cfg);
  const provider = cfg.provider["antdigital-maas"];

  const models = await plugin.provider.models(provider, {
    auth: { type: "api", key: TEST_API_KEY },
  });

  assert.equal(calls.length, 2);
  assert.deepEqual(Object.keys(models), ["qwen3.8"]);
  assert.equal(models["qwen3.8"].name, "Qwen 3.8");
  assert.equal(models["qwen3.8"].limit.context, 256000);
  assert.equal(models["qwen3.8"].limit.output, 16384);
  assert.equal(models["qwen3.8"].release_date, "2026-08-01");
  assert.deepEqual(models["qwen3.8"].api, {
    id: "qwen3.8",
    url: "https://maas-api.antdigital.com/v1",
    npm: "@ai-sdk/openai-compatible",
  });
  assert.equal("free" in models["qwen3.8"], false);
  assert.equal("cost" in models["qwen3.8"], false);

  const beforeCalls = calls.length;
  const fallback = await plugin.provider.models(provider, {});
  assert.equal(fallback, provider.models);
  assert.equal(calls.length, beforeCalls);
});

test("provider.models marks 401/403 as expired sign-in and keeps other failures non-fatal", async () => {
  let calls = 0;
  const unauthorizedPlugin = createPlugin({}, {}, pluginDependencies(async () => {
    calls += 1;
    return jsonResponse(
      { error: { message: "invalid key" } },
      { status: 401 },
    );
  }));
  await assert.rejects(
    unauthorizedPlugin.provider.models(
      { models: {} },
      { auth: { type: "api", key: TEST_API_KEY } },
    ),
    (error) => {
      assert.equal(error.signIn, "expired");
      assert.match(error.message, /API Key 无效/);
      return true;
    },
  );
  assert.equal(calls, 1);

  let temporaryCalls = 0;
  const temporaryPlugin = createPlugin({}, {}, pluginDependencies(async () => {
    temporaryCalls += 1;
    return jsonResponse(
      { error: { message: "upstream unavailable" } },
      { status: 503 },
    );
  }));
  await assert.rejects(
    temporaryPlugin.provider.models(
      { models: {} },
      { auth: { type: "api", key: TEST_API_KEY } },
    ),
    (error) => {
      assert.equal(error.signIn, undefined);
      assert.match(error.message, /模型列表请求失败/);
      return true;
    },
  );
  assert.equal(temporaryCalls, 2);
});

test("provider.models returns the base model list when aborted", async () => {
  const controller = new AbortController();
  controller.abort();
  let calls = 0;
  const plugin = createPlugin({}, {}, pluginDependencies(async () => {
    calls += 1;
    return jsonResponse({});
  }));
  const provider = { models: { "qwen3.6-plus": { name: "Qwen 3.6 Plus" } } };

  const models = await plugin.provider.models(provider, {
    auth: { type: "api", key: TEST_API_KEY },
    signal: controller.signal,
  });

  assert.equal(models, provider.models);
  assert.equal(calls, 0);
});

test("auth.usage caches results and deduplicates concurrent refreshes", async () => {
  const clock = createClock(NOW_MS);
  let fetchCount = 0;
  let responseGate = null;
  const fetchImpl = async () => {
    fetchCount += 1;
    if (responseGate) await responseGate.promise;
    return gatewayUsageResponse([
      {
        model_id: "qwen3.8",
        call_count: 2,
        total_tokens: 2000,
        input_tokens: 1200,
        output_tokens: 700,
        cache_tokens: 100,
      },
    ]);
  };
  const plugin = createPlugin(
    { magpie: {} },
    { usageWindowDays: 7, maxModelWindows: 10 },
    {
      fetchImpl,
      sleep: async () => {},
      now: clock.now,
      reqMsgIdFactory: () => "request-1",
    },
  );
  const getAuth = async () => savedAuth();

  const first = await plugin.auth.usage(getAuth);
  assert.equal(fetchCount, 1);
  assert.equal(first.plan, "Token Plan for Agent · Credit");
  assert.equal(first.windows[0].name, "模型用量（近 7 天）");
  assert.match(first.windows[0].display, /调用 2 次 · 2,000 tokens/);
  assert.equal(first.windows[1].name, "Credit 额度");
  assert.match(first.windows[1].display, /Token Plan for Agent（预付费）/);
  assert.match(first.windows[1].display, /计费单位 Credit/);
  assert.match(first.windows[1].display, /请在控制台查看/);
  assert.equal(first.windows[2].name, "qwen3.8");
  assert.match(first.windows[2].display, /调用 2 次 · 2,000 tokens/);
  assert.equal("signIn" in first, false);
  assert.equal("actions" in first, false);
  for (const window of first.windows) {
    assert.equal(window.aside, true);
    for (const forbidden of ["used", "amount", "limit", "balance", "unit"]) {
      assert.equal(forbidden in window, false);
    }
  }

  const cached = await plugin.auth.usage(getAuth);
  assert.deepEqual(cached, first);
  assert.equal(fetchCount, 1);

  clock.advance(60_001);
  await plugin.auth.usage(getAuth);
  assert.equal(fetchCount, 2);

  clock.advance(60_001);
  const gate = deferred();
  responseGate = gate;
  const pendingOne = plugin.auth.usage(getAuth);
  const pendingTwo = plugin.auth.usage(getAuth);
  await new Promise((resolve) => setTimeout(resolve, 10));
  assert.equal(fetchCount, 3);

  gate.resolve();
  const [one, two] = await Promise.all([pendingOne, pendingTwo]);
  responseGate = null;
  assert.equal(fetchCount, 3);
  assert.deepEqual(one, two);
  assert.equal(one.windows[0].aside, true);
});

test("auth.usage returns safe errors with kept sign-in state and caches failures", async () => {
  const clock = createClock(NOW_MS);
  let fetchCount = 0;
  const fetchImpl = async () => {
    fetchCount += 1;
    return jsonResponse({
      response: {
        result_code: "INTERNAL_ERROR",
        result_msg: [
          "failed",
          TEST_API_KEY,
          TEST_ACCESS_KEY_ID,
          TEST_ACCESS_KEY_SECRET,
          TEST_TOKEN_ID,
        ].join(" "),
      },
    });
  };
  const plugin = createPlugin(
    { magpie: {} },
    {},
    {
      fetchImpl,
      sleep: async () => {},
      now: clock.now,
      reqMsgIdFactory: () => "request-1",
    },
  );
  const getAuth = async () => savedAuth();

  const first = await plugin.auth.usage(getAuth);
  assert.equal(first.plan, "Token Plan for Agent · Credit");
  assert.deepEqual(first.windows, []);
  assert.equal(first.signIn, "kept");
  assert.equal("actions" in first, false);
  assert.match(first.error, /failed/);
  assert.match(first.error, /\[REDACTED\]/);
  assert.equal(first.error.includes(TEST_API_KEY), false);
  assert.equal(first.error.includes(TEST_ACCESS_KEY_ID), false);
  assert.equal(first.error.includes(TEST_ACCESS_KEY_SECRET), false);
  assert.equal(first.error.includes(TEST_TOKEN_ID), false);
  assert.equal(fetchCount, 1);

  const cachedError = await plugin.auth.usage(getAuth);
  assert.deepEqual(cachedError, first);
  assert.equal(fetchCount, 1);

  clock.advance(15_001);
  await plugin.auth.usage(getAuth);
  assert.equal(fetchCount, 2);
});

test("auth.usage handles missing auth metadata without affecting inference", async () => {
  let fetchCount = 0;
  const plugin = createPlugin(
    {},
    {},
    pluginDependencies(async () => {
      fetchCount += 1;
      return gatewayUsageResponse();
    }),
  );

  const incomplete = await plugin.auth.usage(async () => ({
    type: "api",
    key: TEST_API_KEY,
    metadata: {},
  }));
  assert.deepEqual(incomplete.windows, []);
  assert.equal(incomplete.signIn, "kept");
  assert.match(incomplete.error, /登录信息不完整/);
  assert.doesNotMatch(incomplete.error, /重新登录/);
  assert.equal(fetchCount, 0);

  const readFailure = await plugin.auth.usage(async () => {
    throw new Error("storage unavailable");
  });
  assert.deepEqual(readFailure.windows, []);
  assert.equal(readFailure.signIn, "kept");
  assert.match(readFailure.error, /读取登录信息失败/);
  assert.doesNotMatch(readFailure.error, /重新登录/);
  assert.equal(fetchCount, 0);
});

test("auth.usage exposes console actions only when card actions are supported", async () => {
  const fetchImpl = async () => gatewayUsageResponse();
  const getAuth = async () => savedAuth();

  assert.equal(
    buildConsoleActions({ cardActions: false }, { includeConsoleActions: true }),
    undefined,
  );
  assert.equal(
    buildConsoleActions({ cardActions: true }, { includeConsoleActions: false }),
    undefined,
  );
  assert.deepEqual(
    buildConsoleActions(
      { cardActions: true },
      { includeConsoleActions: true },
    ).map((action) => action.id),
    ["open-usage", "open-token-plan", "open-api-keys"],
  );

  const plugin = createPlugin(
    { magpie: { cardActions: true } },
    {},
    pluginDependencies(fetchImpl),
  );
  const result = await plugin.auth.usage(getAuth);
  assert.equal(result.actions.length, 3);
  assert.equal(result.actions[0].id, "open-usage");
  assert.equal(result.actions[0].labels.zh, "打开用量页");
  assert.equal(result.actions[1].id, "open-token-plan");
  assert.equal(result.actions[1].labels.zh, "打开 Token Plan 页");
  assert.equal(result.actions[2].id, "open-api-keys");
  assert.deepEqual(
    await plugin.auth.action(getAuth, {}, { id: "open-usage" }),
    { url: "https://maas.antdigital.com/console/usage" },
  );
  assert.deepEqual(
    await plugin.auth.action(getAuth, {}, { id: "open-token-plan" }),
    { url: "https://maas.antdigital.com/console/token-plan-agent" },
  );
  assert.deepEqual(
    await plugin.auth.action(getAuth, {}, { id: "open-api-keys" }),
    { url: "https://maas.antdigital.com/console/apiKey" },
  );
  await assert.rejects(
    plugin.auth.action(getAuth, {}, { id: "unknown" }),
    /未知的卡片操作/,
  );

  const disabledPlugin = createPlugin(
    { magpie: { cardActions: true } },
    { includeConsoleActions: false },
    pluginDependencies(fetchImpl),
  );
  const disabled = await disabledPlugin.auth.usage(getAuth);
  assert.equal("actions" in disabled, false);

  const olderPlugin = createPlugin(
    { magpie: {} },
    {},
    pluginDependencies(fetchImpl),
  );
  const older = await olderPlugin.auth.usage(getAuth);
  assert.equal("actions" in older, false);
});

test("options in input.magpie.options are used when the second argument is omitted", async () => {
  const fetchImpl = async () => gatewayUsageResponse();
  const plugin = createPlugin(
    { magpie: { options: { usageWindowDays: 14 } } },
    undefined,
    pluginDependencies(fetchImpl),
  );
  const result = await plugin.auth.usage(async () => savedAuth());
  assert.equal(result.windows[0].name, "模型用量（近 14 天）");
});

