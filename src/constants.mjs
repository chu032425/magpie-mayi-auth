export const PACKAGE_NAME = "magpie-mayi-auth";
export const PACKAGE_VERSION = "0.1.2";
export const USER_AGENT = `${PACKAGE_NAME}/${PACKAGE_VERSION}`;

export const PROVIDER_ID = "antdigital-maas";
export const PROVIDER_NAME = "蚂蚁数科 MaaS";
export const INFERENCE_BASE_URL = "https://maas-api.antdigital.com/v1";
export const MODEL_LIST_URL =
  "https://maas-api.antdigital.com/compatible-mode/v1/models";
export const ANTHROPIC_MODEL_LIST_URL =
  "https://maas-api.antdigital.com/v1/models";

export const OPENAPI_ENDPOINT =
  "https://openapi.antdigital.com/gateway.do";
export const USAGE_ACTION = "antdigital.dtmaas.apikey.usage.query";
export const USAGE_API_VERSION = "1.0";
export const USAGE_PRODUCT_INSTANCE_ID = "dtmaas-prod";

export const CONSOLE_USAGE_URL =
  "https://maas.antdigital.com/console/usage";
export const CONSOLE_TOKEN_PLAN_URL =
  "https://maas.antdigital.com/console/token-plan-agent";
export const CONSOLE_API_KEY_URL =
  "https://maas.antdigital.com/console/apiKey";

export const TOKEN_PLAN_NAME = "Token Plan for Agent";
export const TOKEN_PLAN_UNIT = "Credit";
export const TOKEN_PLAN_LABEL = `${TOKEN_PLAN_NAME} · ${TOKEN_PLAN_UNIT}`;

export const FIVE_MINUTES_MS = 5 * 60 * 1000;
export const DAY_MS = 24 * 60 * 60 * 1000;
export const SHANGHAI_OFFSET_MINUTES = 8 * 60;
export const SHANGHAI_OFFSET_MS = SHANGHAI_OFFSET_MINUTES * 60 * 1000;

export const DEFAULT_USAGE_WINDOW_DAYS = 7;
export const MAX_USAGE_WINDOW_DAYS = 90;
export const DEFAULT_MAX_MODEL_WINDOWS = 10;
export const USAGE_PAGE_SIZE = 20;
export const USAGE_MAX_PAGES = 100;
export const MODEL_ENRICH_MAX_PAGES = 20;

export const MODEL_REQUEST_TIMEOUT_MS = 10_000;
export const USAGE_REQUEST_TIMEOUT_MS = 15_000;
export const LOGIN_REQUEST_TIMEOUT_MS = 10_000;
export const DEFAULT_MAX_RETRIES = 1;
export const DEFAULT_RETRY_BASE_DELAY_MS = 300;
export const MAX_RESPONSE_CHARS = 5_000_000;

export const DEFAULT_CONTEXT_LIMIT = 128_000;
export const DEFAULT_OUTPUT_LIMIT = 8_192;
export const SEED_MODEL_ID = "qwen3.6-plus";

export const MODEL_NPM = "@ai-sdk/openai-compatible";
