import test from "node:test";
import assert from "node:assert/strict";
import { MaasPluginError } from "../src/errors.mjs";
import {
  classifyUsageError,
  queryUsagePage,
} from "../src/openapi-client.mjs";
import {
  jsonResponse,
  TEST_ACCESS_KEY_ID,
  TEST_ACCESS_KEY_SECRET,
  TEST_TOKEN_ID,
} from "./helpers.mjs";

const NOW = Date.UTC(2026, 8, 15, 1, 2, 3);
const FIXED_REQ_ID = "fixed-request-id-000000000000000";

function queryOptions(overrides = {}) {
  return {
    accessKeyId: TEST_ACCESS_KEY_ID,
    accessKeySecret: TEST_ACCESS_KEY_SECRET,
    tokenId: TEST_TOKEN_ID,
    startTime: "2026-09-15T00:00:00+08:00",
    endTime: "2026-09-16T00:00:00+08:00",
    pageNum: 1,
    pageSize: 20,
    sortBy: "callCount",
    sortOrder: "desc",
    timeoutMs: 5_000,
    maxRetries: 0,
    ...overrides,
  };
}

function dependencies(fetchImpl, overrides = {}) {
  return {
    fetchImpl,
    sleep: async () => {},
    now: () => NOW,
    reqMsgIdFactory: () => FIXED_REQ_ID,
    ...overrides,
  };
}

test("queryUsagePage sends a signed POST and returns gateway response fields", async () => {
  const calls = [];
  const fetchImpl = async (url, init) => {
    calls.push({ url: new URL(url), init });
    return jsonResponse({
      response: {
        req_msg_id: "gateway-req-1",
        result_code: "OK",
        result_msg: "Success",
        total: 1,
        sort_by: "callCount",
        sort_order: "desc",
        usages: [
          {
            model_id: "qwen3.8",
            call_count: 3,
            total_tokens: 300,
          },
        ],
      },
    });
  };

  const result = await queryUsagePage(
    queryOptions(),
    dependencies(fetchImpl),
  );

  assert.equal(calls.length, 1);
  assert.equal(calls[0].init.method, "POST");
  assert.equal(calls[0].init.redirect, "error");
  assert.match(
    calls[0].init.headers["content-type"],
    /application\/x-www-form-urlencoded/,
  );
  assert.equal(calls[0].url.origin, "https://openapi.antdigital.com");
  assert.equal(calls[0].url.pathname, "/gateway.do");
  assert.equal(calls[0].url.searchParams.get("access_key"), TEST_ACCESS_KEY_ID);
  assert.equal(calls[0].url.searchParams.get("sign_type"), "HmacSHA1");
  assert.match(calls[0].url.searchParams.get("sign"), /^[A-Za-z0-9+/]+={0,2}$/);

  const body = new URLSearchParams(calls[0].init.body);
  assert.equal(body.get("product_instance_id"), "dtmaas-prod");
  assert.equal(body.get("token_id"), TEST_TOKEN_ID);
  assert.equal(body.get("page_num"), "1");
  assert.equal(body.get("page_size"), "20");
  assert.equal(body.get("sort_by"), "callCount");
  assert.equal(body.get("sort_order"), "desc");
  assert.equal(body.has("sign"), false);

  assert.equal(result.result_code, "OK");
  assert.equal(result.req_msg_id, "gateway-req-1");
  assert.equal(result.usages[0].model_id, "qwen3.8");
});

test("queryUsagePage falls back to the request id when gateway omits req_msg_id", async () => {
  const fetchImpl = async () => jsonResponse({
    response: {
      result_code: "OK",
      result_msg: "Success",
      total: 0,
      usages: [],
    },
  });

  const result = await queryUsagePage(
    queryOptions(),
    dependencies(fetchImpl),
  );

  assert.equal(result.req_msg_id, FIXED_REQ_ID);
});

test("queryUsagePage rejects HTTP 200 responses with non-OK result_code", async () => {
  let callCount = 0;
  const fetchImpl = async () => {
    callCount += 1;
    return jsonResponse({
      response: {
        req_msg_id: "gateway-business-error",
        result_code: "INVALID_ARGUMENT",
        result_msg: "bad time range",
      },
    });
  };

  await assert.rejects(
    queryUsagePage(queryOptions(), dependencies(fetchImpl)),
    (error) => {
      assert.ok(error instanceof MaasPluginError);
      assert.equal(error.code, "OPENAPI_BUSINESS_ERROR");
      assert.equal(error.businessCode, "INVALID_ARGUMENT");
      assert.equal(error.status, 200);
      assert.equal(error.reqMsgId, "gateway-business-error");
      assert.match(error.message, /bad time range/);
      return true;
    },
  );
  assert.equal(callCount, 1);
});

test("queryUsagePage rejects invalid JSON and missing response objects", async () => {
  const invalidJson = async () => new Response("not json", { status: 200 });
  await assert.rejects(
    queryUsagePage(queryOptions(), dependencies(invalidJson)),
    (error) => error.code === "INVALID_RESPONSE",
  );

  const missingResponse = async () => jsonResponse({ result_code: "OK" });
  await assert.rejects(
    queryUsagePage(queryOptions(), dependencies(missingResponse)),
    (error) => error.code === "INVALID_RESPONSE",
  );
});

test("queryUsagePage maps HTTP 401 to auth errors and redacts secrets", async () => {
  const upstreamMessage = [
    "denied",
    `access_key=${TEST_ACCESS_KEY_ID}`,
    `token_id=${TEST_TOKEN_ID}`,
    `secret=${TEST_ACCESS_KEY_SECRET}`,
  ].join(" ");
  const fetchImpl = async () => jsonResponse({
    response: {
      req_msg_id: "gateway-auth-error",
      result_msg: upstreamMessage,
    },
  }, { status: 401 });

  await assert.rejects(
    queryUsagePage(queryOptions(), dependencies(fetchImpl)),
    (error) => {
      assert.equal(error.code, "OPENAPI_AUTH_ERROR");
      assert.equal(error.status, 401);
      assert.equal(error.reqMsgId, "gateway-auth-error");
      assert.equal(error.message.includes(TEST_ACCESS_KEY_ID), false);
      assert.equal(error.message.includes(TEST_TOKEN_ID), false);
      assert.equal(error.message.includes(TEST_ACCESS_KEY_SECRET), false);
      assert.match(error.message, /\[REDACTED\]/);
      return true;
    },
  );
});

test("queryUsagePage retries HTTP 429 using Retry-After and then succeeds", async () => {
  let callCount = 0;
  const sleeps = [];
  const fetchImpl = async () => {
    callCount += 1;
    if (callCount === 1) {
      return jsonResponse({ response: { result_msg: "rate limited" } }, {
        status: 429,
        headers: { "retry-after": "0.01" },
      });
    }
    return jsonResponse({
      response: {
        result_code: "OK",
        result_msg: "Success",
        total: 0,
        usages: [],
      },
    });
  };

  const result = await queryUsagePage(
    queryOptions({ maxRetries: 1, retryBaseDelayMs: 5 }),
    dependencies(fetchImpl, {
      sleep: async (ms) => {
        sleeps.push(ms);
      },
    }),
  );

  assert.equal(result.result_code, "OK");
  assert.equal(callCount, 2);
  assert.deepEqual(sleeps, [10]);
});

test("queryUsagePage does not retry when Retry-After exceeds the deadline", async () => {
  let callCount = 0;
  let slept = false;
  const fetchImpl = async () => {
    callCount += 1;
    return jsonResponse({ response: { result_msg: "rate limited" } }, {
      status: 429,
      headers: { "retry-after": "5" },
    });
  };

  await assert.rejects(
    queryUsagePage(
      queryOptions({ maxRetries: 1, retryBaseDelayMs: 5, timeoutMs: 1_000 }),
      dependencies(fetchImpl, {
        sleep: async () => {
          slept = true;
        },
      }),
    ),
    (error) => {
      assert.equal(error.status, 429);
      assert.equal(error.code, "OPENAPI_HTTP_ERROR");
      return true;
    },
  );
  assert.equal(callCount, 1);
  assert.equal(slept, false);
});

test("queryUsagePage stops after exhausting retries for HTTP 503", async () => {
  let callCount = 0;
  const sleeps = [];
  const fetchImpl = async () => {
    callCount += 1;
    return jsonResponse({ response: { result_msg: "temporarily unavailable" } }, {
      status: 503,
    });
  };

  await assert.rejects(
    queryUsagePage(
      queryOptions({ maxRetries: 1 }),
      dependencies(fetchImpl, {
        sleep: async (ms) => {
          sleeps.push(ms);
        },
      }),
    ),
    (error) => {
      assert.equal(error.code, "OPENAPI_HTTP_ERROR");
      assert.equal(error.status, 503);
      assert.equal(error.retryable, true);
      return true;
    },
  );
  assert.equal(callCount, 2);
  assert.deepEqual(sleeps, [300]);
});

test("queryUsagePage retries network failures", async () => {
  let callCount = 0;
  const fetchImpl = async () => {
    callCount += 1;
    if (callCount === 1) throw new TypeError("socket closed");
    return jsonResponse({
      response: {
        result_code: "OK",
        result_msg: "Success",
        total: 0,
        usages: [],
      },
    });
  };

  const result = await queryUsagePage(
    queryOptions({ maxRetries: 1 }),
    dependencies(fetchImpl),
  );

  assert.equal(result.result_code, "OK");
  assert.equal(callCount, 2);
});

test("queryUsagePage times out a stalled request", async () => {
  const fetchImpl = async (_url, init) => new Promise((_, reject) => {
    init.signal.addEventListener(
      "abort",
      () => reject(new Error("aborted")),
      { once: true },
    );
  });

  await assert.rejects(
    queryUsagePage(
      queryOptions({ timeoutMs: 25 }),
      {
        fetchImpl,
        sleep: async () => {},
        now: () => Date.now(),
        reqMsgIdFactory: () => FIXED_REQ_ID,
      },
    ),
    (error) => {
      assert.equal(error.code, "TIMEOUT");
      assert.equal(error.retryable, true);
      return true;
    },
  );
});

test("queryUsagePage stops immediately when the external signal is already aborted", async () => {
  const controller = new AbortController();
  controller.abort();
  let fetchCalled = false;
  const fetchImpl = async () => {
    fetchCalled = true;
    return jsonResponse({});
  };

  await assert.rejects(
    queryUsagePage(
      queryOptions({ signal: controller.signal }),
      dependencies(fetchImpl),
    ),
    (error) => error.code === "ABORTED",
  );
  assert.equal(fetchCalled, false);
});

test("queryUsagePage aborts an in-progress retry backoff", async () => {
  const controller = new AbortController();
  const fetchImpl = async () => jsonResponse(
    { response: { result_msg: "rate limited" } },
    { status: 429, headers: { "retry-after": "5" } },
  );

  const pending = queryUsagePage(
    queryOptions({
      maxRetries: 1,
      timeoutMs: 20_000,
      signal: controller.signal,
    }),
    dependencies(fetchImpl, {
      sleep: () => new Promise(() => {}),
    }),
  );
  await new Promise((resolve) => setTimeout(resolve, 10));
  controller.abort();

  await assert.rejects(pending, (error) => error.code === "ABORTED");
});

test("classifyUsageError returns actionable messages without re-login hints", () => {
  assert.match(
    classifyUsageError(new Error("用量查询失败：API key does not exist")),
    /API Key ID 不存在或已删除/,
  );
  assert.doesNotMatch(
    classifyUsageError(new Error("用量查询失败：API key does not exist")),
    /重新登录/,
  );
  assert.match(
    classifyUsageError(new Error("token_id cannot be empty")),
    /不能为空/,
  );
  assert.match(
    classifyUsageError(new Error("API Key type is not supported")),
    /类型不支持/,
  );
  assert.match(
    classifyUsageError(new Error("SignatureDoesNotMatch")),
    /AK\/SK 验签失败/,
  );
  assert.match(
    classifyUsageError({ message: "forbidden", status: 403 }),
    /权限不足/,
  );
  assert.match(
    classifyUsageError({ message: "slow", code: "TIMEOUT" }),
    /超时/,
  );
  assert.match(
    classifyUsageError({ message: "cancelled", code: "ABORTED" }),
    /已取消/,
  );
  assert.match(
    classifyUsageError({ message: "HTTP 503", status: 503 }),
    /稍后重试/,
  );
  assert.equal(
    classifyUsageError(
      new Error(`echo ${TEST_ACCESS_KEY_SECRET}`),
      [TEST_ACCESS_KEY_SECRET],
    ),
    "echo [REDACTED]",
  );
});

