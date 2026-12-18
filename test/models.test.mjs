import test from "node:test";
import assert from "node:assert/strict";
import {
  fetchModelCatalog,
  formatModelError,
  mapCatalogToProviderModels,
} from "../src/models.mjs";
import {
  jsonResponse,
  TEST_API_KEY,
} from "./helpers.mjs";

const NOW = Date.UTC(2026, 8, 15, 0, 0, 0);

function dependencies(fetchImpl, overrides = {}) {
  return {
    fetchImpl,
    sleep: async () => {},
    now: () => NOW,
    ...overrides,
  };
}

test("fetchModelCatalog reads the OpenAI-compatible list and skips duplicates", async () => {
  const calls = [];
  const fetchImpl = async (url, init) => {
    calls.push({ url: new URL(url), init });
    return jsonResponse({
      object: "list",
      data: [
        {
          id: "qwen3.8",
          created: 1785542400,
          owned_by: "system",
          priceInfo: { prices: [{ stage: "0-32K" }] },
        },
        {
          id: "qwen3.8",
          created: 1785542400,
          owned_by: "system",
        },
        {
          id: "glm5.2",
          created: 0,
          owned_by: "system",
        },
        { id: "   " },
        null,
      ],
      first_id: "qwen3.8",
      last_id: "glm5.2",
      has_more: false,
    });
  };

  const catalog = await fetchModelCatalog(
    { apiKey: TEST_API_KEY, enrich: false },
    dependencies(fetchImpl),
  );

  assert.equal(calls.length, 1);
  assert.equal(calls[0].init.method, "GET");
  assert.equal(calls[0].init.redirect, "error");
  assert.equal(calls[0].url.origin, "https://maas-api.antdigital.com");
  assert.equal(calls[0].url.pathname, "/compatible-mode/v1/models");
  assert.equal(calls[0].url.searchParams.get("withPrice"), "true");
  assert.equal(
    calls[0].init.headers.authorization,
    `Bearer ${TEST_API_KEY}`,
  );

  assert.equal(catalog.length, 2);
  assert.deepEqual(
    catalog.map((model) => model.id),
    ["qwen3.8", "glm5.2"],
  );
  assert.equal(catalog[0].name, "qwen3.8");
  assert.equal(catalog[0].releaseDate, "2026-08-01");
  assert.deepEqual(catalog[0].priceInfo, { prices: [{ stage: "0-32K" }] });
  assert.equal(catalog[1].releaseDate, undefined);
});

test("fetchModelCatalog enriches metadata through paginated Anthropic list", async () => {
  const calls = [];
  const fetchImpl = async (url, init) => {
    const parsed = new URL(url);
    calls.push({ url: parsed, init });

    if (parsed.pathname === "/compatible-mode/v1/models") {
      return jsonResponse({
        data: [
          {
            id: "qwen3.8",
            created: 1785542400,
            priceInfo: { prices: [{ stage: "primary" }] },
          },
          {
            id: "glm5.2",
            created: 0,
          },
        ],
      });
    }

    if (parsed.pathname === "/v1/models") {
      if (!parsed.searchParams.has("after_id")) {
        return jsonResponse({
          data: [
            {
              id: "qwen3.8",
              display_name: "Qwen 3.8",
              max_input_tokens: 256000,
              max_tokens: 16384,
              created_at: "2026-08-01T00:00:00Z",
              priceInfo: { prices: [{ stage: "enriched" }] },
            },
            {
              id: "extra-model",
              display_name: "Extra Model",
              max_input_tokens: 64000,
              max_tokens: 4096,
              created_at: "2026-07-01T00:00:00Z",
            },
          ],
          has_more: true,
          last_id: "qwen3.8",
        });
      }
      return jsonResponse({
        data: [
          {
            id: "glm5.2",
            display_name: "GLM 5.2",
            max_input_tokens: 128000,
            max_tokens: 8192,
            created_at: "1970-01-01T00:00:00Z",
            priceInfo: { prices: [{ stage: "glm" }] },
          },
        ],
        has_more: false,
        last_id: "glm5.2",
      });
    }

    throw new Error(`unexpected URL: ${parsed}`);
  };

  const catalog = await fetchModelCatalog(
    { apiKey: TEST_API_KEY, enrich: true },
    dependencies(fetchImpl),
  );

  assert.equal(calls.length, 3);
  assert.equal(calls[1].url.pathname, "/v1/models");
  assert.equal(calls[1].url.searchParams.get("withPrice"), "true");
  assert.equal(calls[2].url.searchParams.get("after_id"), "qwen3.8");
  assert.equal(
    calls.every((call) => call.init.headers.authorization === `Bearer ${TEST_API_KEY}`),
    true,
  );

  assert.equal(catalog.length, 2);
  assert.deepEqual(catalog[0], {
    id: "qwen3.8",
    name: "Qwen 3.8",
    maxInputTokens: 256000,
    maxOutputTokens: 16384,
    releaseDate: "2026-08-01",
    priceInfo: { prices: [{ stage: "enriched" }] },
  });
  assert.deepEqual(catalog[1], {
    id: "glm5.2",
    name: "GLM 5.2",
    maxInputTokens: 128000,
    maxOutputTokens: 8192,
    releaseDate: undefined,
    priceInfo: { prices: [{ stage: "glm" }] },
  });
});

test("fetchModelCatalog stops enrichment when a pagination cursor repeats", async () => {
  let enrichmentCalls = 0;
  const fetchImpl = async (url) => {
    const parsed = new URL(url);
    if (parsed.pathname === "/compatible-mode/v1/models") {
      return jsonResponse({ data: [{ id: "qwen3.8" }] });
    }
    enrichmentCalls += 1;
    return jsonResponse({
      data: [{ id: "qwen3.8", display_name: "Qwen 3.8" }],
      has_more: true,
      last_id: "qwen3.8",
    });
  };

  const catalog = await fetchModelCatalog(
    { apiKey: TEST_API_KEY, enrich: true },
    dependencies(fetchImpl),
  );

  assert.equal(enrichmentCalls, 2);
  assert.equal(catalog[0].name, "Qwen 3.8");
});

test("fetchModelCatalog keeps primary models when enrichment fails", async () => {
  let calls = 0;
  const fetchImpl = async (url) => {
    calls += 1;
    const parsed = new URL(url);
    if (parsed.pathname === "/compatible-mode/v1/models") {
      return jsonResponse({
        data: [
          { id: "qwen3.8", created: 1785542400 },
          { id: "glm5.2", created: 0 },
        ],
      });
    }
    return jsonResponse(
      { error: { message: "enrichment unavailable" } },
      { status: 500 },
    );
  };

  const catalog = await fetchModelCatalog(
    { apiKey: TEST_API_KEY, enrich: true, maxRetries: 0 },
    dependencies(fetchImpl),
  );

  assert.equal(calls, 2);
  assert.equal(catalog.length, 2);
  assert.equal(catalog[0].name, "qwen3.8");
  assert.equal(catalog[0].maxInputTokens, undefined);
  assert.equal(catalog[1].releaseDate, undefined);
});

test("fetchModelCatalog maps HTTP 401 and 403 without retrying", async () => {
  for (const [status, expectedCode] of [
    [401, "API_KEY_INVALID"],
    [403, "API_KEY_DISABLED"],
  ]) {
    let calls = 0;
    const fetchImpl = async () => {
      calls += 1;
      return jsonResponse(
        { error: { message: "denied", code: "invalid_api_key" } },
        { status },
      );
    };

    await assert.rejects(
      fetchModelCatalog(
        { apiKey: TEST_API_KEY, enrich: false, maxRetries: 1 },
        dependencies(fetchImpl),
      ),
      (error) => {
        assert.equal(error.code, expectedCode);
        assert.equal(error.status, status);
        return true;
      },
    );
    assert.equal(calls, 1);
  }
});

test("fetchModelCatalog retries HTTP 429 and succeeds", async () => {
  let calls = 0;
  const sleeps = [];
  const fetchImpl = async () => {
    calls += 1;
    if (calls === 1) {
      return jsonResponse({ error: { message: "rate limited" } }, {
        status: 429,
        headers: { "retry-after": "0.01" },
      });
    }
    return jsonResponse({ data: [{ id: "qwen3.8" }] });
  };

  const catalog = await fetchModelCatalog(
    {
      apiKey: TEST_API_KEY,
      enrich: false,
      maxRetries: 1,
      retryBaseDelayMs: 5,
    },
    dependencies(fetchImpl, {
      sleep: async (ms) => {
        sleeps.push(ms);
      },
    }),
  );

  assert.equal(catalog.length, 1);
  assert.equal(calls, 2);
  assert.deepEqual(sleeps, [10]);
});

test("fetchModelCatalog redacts API keys from upstream errors", async () => {
  const fetchImpl = async () => jsonResponse({
    error: {
      message: `upstream rejected ${TEST_API_KEY}`,
      code: "overloaded",
    },
  }, { status: 503 });

  await assert.rejects(
    fetchModelCatalog(
      { apiKey: TEST_API_KEY, enrich: false, maxRetries: 1 },
      dependencies(fetchImpl),
    ),
    (error) => {
      assert.equal(error.code, "MODELS_UNAVAILABLE");
      assert.equal(error.retryable, true);
      assert.equal(error.message.includes(TEST_API_KEY), false);
      assert.match(error.message, /\[REDACTED\]/);
      return true;
    },
  );
});

test("fetchModelCatalog rejects payloads without a data array", async () => {
  const fetchImpl = async () => jsonResponse({ object: "list" });

  await assert.rejects(
    fetchModelCatalog(
      { apiKey: TEST_API_KEY, enrich: false },
      dependencies(fetchImpl),
    ),
    (error) => error.code === "MODEL_LIST_INVALID",
  );
});

test("mapCatalogToProviderModels maps metadata without inventing price or free flags", () => {
  const provider = {
    models: {
      "qwen3.6-plus": {
        name: "Qwen 3.6 Plus",
        limit: { context: 128000, output: 8192 },
        tool_call: true,
        capabilities: {
          reasoning: false,
          toolcall: true,
          attachment: false,
          input: { text: true },
          output: { text: true },
        },
      },
    },
  };
  const catalog = [
    {
      id: "qwen3.8",
      name: "Qwen 3.8",
      maxInputTokens: 256000,
      maxOutputTokens: 16384,
      releaseDate: "2026-08-01",
      priceInfo: {
        prices: [{ price: [{ priceValue: "0.00" }] }],
      },
    },
    {
      id: "glm5.2",
      name: "",
      priceInfo: {
        prices: [{ price: [{ priceValue: "4.00" }] }],
      },
    },
  ];

  const mapped = mapCatalogToProviderModels(catalog, provider);

  assert.deepEqual(Object.keys(mapped), ["qwen3.8", "glm5.2"]);
  assert.equal(mapped["qwen3.8"].id, "qwen3.8");
  assert.equal(mapped["qwen3.8"].name, "Qwen 3.8");
  assert.equal(mapped["qwen3.8"].release_date, "2026-08-01");
  assert.deepEqual(mapped["qwen3.8"].api, {
    id: "qwen3.8",
    url: "https://maas-api.antdigital.com/v1",
    npm: "@ai-sdk/openai-compatible",
  });
  assert.deepEqual(mapped["qwen3.8"].limit, {
    context: 256000,
    output: 16384,
  });
  assert.equal(mapped["qwen3.8"].tool_call, true);

  assert.equal(mapped["glm5.2"].name, "glm5.2");
  assert.deepEqual(mapped["glm5.2"].limit, {
    context: 128000,
    output: 8192,
  });
  assert.equal("release_date" in mapped["glm5.2"], false);

  for (const model of Object.values(mapped)) {
    assert.equal("priceInfo" in model, false);
    assert.equal("free" in model, false);
    assert.equal("cost" in model, false);
  }
  assert.equal(provider.models["qwen3.6-plus"].limit.context, 128000);
});

test("mapCatalogToProviderModels uses fallback limits without a zero cost", () => {
  const mapped = mapCatalogToProviderModels(
    [{ id: "qwen3.8", name: "Qwen 3.8" }],
    {},
  );

  assert.deepEqual(mapped["qwen3.8"].limit, {
    context: 128000,
    output: 8192,
  });
  assert.equal("cost" in mapped["qwen3.8"], false);
  assert.equal("free" in mapped["qwen3.8"], false);
});

test("mapCatalogToProviderModels classifies image and video models", () => {
  const mapped = mapCatalogToProviderModels(
    [
      { id: "qwen-image-3.0-pro", name: "Qwen-Image-3.0-Pro" },
      { id: "wan2.6-t2i", name: "Wan2.6-T2I" },
      { id: "wan2.7-t2v", name: "Wan2.7-T2V" },
      { id: "wan2.7-i2v", name: "Wan2.7-I2V" },
      { id: "kling-v3-video-generation", name: "Kling Video 3.0" },
    ],
    {},
  );

  for (const id of ["qwen-image-3.0-pro", "wan2.6-t2i"]) {
    assert.equal(mapped[id].capabilities.output.image, true);
    assert.equal(mapped[id].capabilities.output.text, false);
    assert.equal(mapped[id].capabilities.input.text, true);
    assert.equal(mapped[id].capabilities.toolcall, false);
  }
  for (const id of [
    "wan2.7-t2v",
    "wan2.7-i2v",
    "kling-v3-video-generation",
  ]) {
    assert.equal(mapped[id].capabilities.output.video, true);
    assert.equal(mapped[id].capabilities.output.text, false);
    assert.equal(mapped[id].capabilities.input.text, true);
    assert.equal(mapped[id].capabilities.toolcall, false);
  }
});

test("mapCatalogToProviderModels marks speech, embedding and rerank models", () => {
  const mapped = mapCatalogToProviderModels(
    [
      { id: "lingdt-tts-cc-2.0", name: "LingDT-TTS-CC-2.0" },
      { id: "fun-asr-realtime", name: "Fun-ASR 实时语音识别" },
      { id: "text-embedding-v3", name: "Text Embedding v3" },
      { id: "gte-rerank-v2", name: "深度文本重排序" },
    ],
    {},
  );

  assert.equal(mapped["lingdt-tts-cc-2.0"].capabilities.output.audio, true);
  assert.equal(mapped["lingdt-tts-cc-2.0"].capabilities.output.text, false);

  const asr = mapped["fun-asr-realtime-transcribe"];
  assert.ok(asr);
  assert.equal(asr.api.id, "fun-asr-realtime");
  assert.equal(asr.name, "Fun-ASR 实时语音识别");
  assert.equal(asr.capabilities.input.audio, true);
  assert.equal(asr.capabilities.output.text, false);

  for (const id of ["text-embedding-v3", "gte-rerank-v2"]) {
    assert.equal(mapped[id].capabilities.input.text, true);
    assert.equal(mapped[id].capabilities.output.text, true);
    assert.equal(mapped[id].capabilities.output.image, false);
    assert.equal(mapped[id].capabilities.output.audio, false);
    assert.equal(mapped[id].capabilities.toolcall, false);
  }
});

test("mapCatalogToProviderModels keeps chat models and marks vision input", () => {
  const mapped = mapCatalogToProviderModels(
    [
      { id: "qwen3.8", name: "Qwen 3.8" },
      { id: "ling-3.0-flash-vl", name: "Ling 3.0 Flash VL" },
      { id: "lingdt-ocr-1.1", name: "LingDT-OCR-1.1" },
    ],
    {},
  );

  assert.equal(mapped["qwen3.8"].capabilities.input.text, true);
  assert.equal(mapped["qwen3.8"].capabilities.output.text, true);
  assert.equal(mapped["qwen3.8"].capabilities.input.image, false);
  assert.equal(mapped["qwen3.8"].capabilities.toolcall, true);

  for (const id of ["ling-3.0-flash-vl", "lingdt-ocr-1.1"]) {
    assert.equal(mapped[id].capabilities.input.text, true);
    assert.equal(mapped[id].capabilities.input.image, true);
    assert.equal(mapped[id].capabilities.output.text, true);
    assert.equal(mapped[id].capabilities.attachment, true);
  }
});

test("mapCatalogToProviderModels honours explicit modality metadata", () => {
  const mapped = mapCatalogToProviderModels(
    [
      {
        id: "vendor-media-model",
        name: "Vendor Media Model",
        traits: {
          capabilities: {
            input: { text: true, image: false, audio: false, video: false, pdf: false },
            output: { text: false, image: false, audio: false, video: true, pdf: false },
          },
        },
      },
      {
        id: "vendor-retrieval-model",
        name: "Vendor Retrieval Model",
        traits: {
          capabilities: {
            input: { text: true },
            output: { text: false },
          },
        },
      },
    ],
    {},
  );

  assert.equal(mapped["vendor-media-model"].capabilities.output.video, true);
  assert.equal(mapped["vendor-media-model"].capabilities.output.text, false);
  assert.equal(mapped["vendor-retrieval-model"].capabilities.output.text, true);
  assert.equal(mapped["vendor-retrieval-model"].capabilities.input.text, true);
});

test("formatModelError maps known errors and redacts arbitrary text", () => {
  assert.equal(
    formatModelError({ code: "API_KEY_INVALID" }),
    "MaaS API Key 无效，请检查后重试。",
  );
  assert.equal(
    formatModelError({ code: "API_KEY_DISABLED" }),
    "MaaS API Key 已被禁用或无权访问，请检查后重试。",
  );
  assert.equal(
    formatModelError({ code: "MODELS_TIMEOUT" }),
    "模型列表请求超时，请稍后重试。",
  );
  assert.equal(
    formatModelError(new Error(`leaked ${TEST_API_KEY}`), [TEST_API_KEY]),
    "leaked [REDACTED]",
  );
});

