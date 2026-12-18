import {
  DEFAULT_CONTEXT_LIMIT,
  DEFAULT_OUTPUT_LIMIT,
  INFERENCE_BASE_URL,
  MODEL_NPM,
  PROVIDER_ID,
  PROVIDER_NAME,
  SEED_MODEL_ID,
} from "./constants.mjs";
import { createAuthHooks } from "./auth.mjs";
import { defaultSleep } from "./http.mjs";
import {
  fetchModelCatalog,
  formatModelError,
  mapCatalogToProviderModels,
} from "./models.mjs";
import { normalizeUsageWindowDays } from "./time.mjs";
import { normalizeMaxModelWindows } from "./usage.mjs";

export function normalizeOptions(rawOptions) {
  const source = rawOptions && typeof rawOptions === "object" ? rawOptions : {};
  return {
    usageWindowDays: normalizeUsageWindowDays(source.usageWindowDays),
    maxModelWindows: normalizeMaxModelWindows(source.maxModelWindows),
    includeConsoleActions: source.includeConsoleActions !== false,
  };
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

export function createPlugin(input = {}, rawOptions, dependencies = {}) {
  const hasRawOptions =
    rawOptions &&
    typeof rawOptions === "object" &&
    Object.keys(rawOptions).length > 0;
  const optionSource =
    hasRawOptions
      ? rawOptions
      : input?.magpie?.options && typeof input.magpie.options === "object"
        ? input.magpie.options
        : rawOptions;
  const options = normalizeOptions(optionSource);
  const deps = resolveDependencies(dependencies);

  return {
    config: async (cfg) => {
      cfg.provider ??= {};
      cfg.provider[PROVIDER_ID] ??= {
        name: PROVIDER_NAME,
        npm: MODEL_NPM,
        api: INFERENCE_BASE_URL,
        models: {
          [SEED_MODEL_ID]: {
            name: "Qwen 3.6 Plus",
            limit: {
              context: DEFAULT_CONTEXT_LIMIT,
              output: DEFAULT_OUTPUT_LIMIT,
            },
            tool_call: true,
          },
        },
      };
    },

    auth: createAuthHooks({
      magpie: input?.magpie,
      options,
      dependencies: deps,
    }),

    provider: {
      id: PROVIDER_ID,
      async models(provider, context = {}) {
        const baseModels = provider?.models && typeof provider.models === "object"
          ? provider.models
          : {};
        const auth = context.auth;
        if (auth?.type !== "api" || typeof auth.key !== "string" || !auth.key) {
          return baseModels;
        }

        try {
          const catalog = await fetchModelCatalog(
            {
              apiKey: auth.key,
              enrich: true,
              signal: context.signal,
            },
            {
              fetchImpl: deps.fetchImpl,
              sleep: deps.sleep,
              now: deps.now,
            },
          );
          return mapCatalogToProviderModels(catalog, provider);
        } catch (error) {
          if (error?.code === "ABORTED") return baseModels;
          const message = formatModelError(error, [auth.key]);
          if (
            error?.status === 401 ||
            error?.status === 403 ||
            error?.code === "API_KEY_INVALID" ||
            error?.code === "API_KEY_DISABLED"
          ) {
            throw Object.assign(new Error(message), { signIn: "expired" });
          }
          throw new Error(message);
        }
      },
    },
  };
}
