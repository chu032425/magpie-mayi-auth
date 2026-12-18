import { MAX_RESPONSE_CHARS } from "./constants.mjs";
import { MaasPluginError } from "./errors.mjs";

export function defaultSleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export async function sleepWithSignal(sleep, ms, signal) {
  if (signal?.aborted) {
    throw new MaasPluginError("请求已取消", { code: "ABORTED" });
  }
  if (!signal) {
    await sleep(ms);
    return;
  }

  let onAbort;
  const aborted = new Promise((_, reject) => {
    onAbort = () => {
      reject(new MaasPluginError("请求已取消", { code: "ABORTED" }));
    };
    signal.addEventListener("abort", onAbort, { once: true });
  });

  try {
    await Promise.race([
      Promise.resolve().then(() => sleep(ms)),
      aborted,
    ]);
  } finally {
    signal.removeEventListener("abort", onAbort);
  }
}

export function parseJson(text) {
  if (typeof text !== "string" || text.trim() === "") return { ok: false };
  try {
    return { ok: true, value: JSON.parse(text) };
  } catch {
    return { ok: false };
  }
}

export async function fetchTextWithTimeout(
  fetchImpl,
  url,
  init = {},
  options = {},
) {
  const timeoutMs = Math.max(1, Number(options.timeoutMs) || 1);
  const signal = options.signal;
  const maxChars = options.maxChars ?? MAX_RESPONSE_CHARS;

  if (signal?.aborted) {
    throw new MaasPluginError("请求已取消", { code: "ABORTED" });
  }

  const controller = new AbortController();
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort();
  }, timeoutMs);

  const onAbort = () => controller.abort(signal?.reason);
  if (signal) signal.addEventListener("abort", onAbort, { once: true });

  try {
    const response = await fetchImpl(url, {
      ...init,
      redirect: init.redirect ?? "error",
      signal: controller.signal,
    });
    const text = await response.text();
    if (text.length > maxChars) {
      throw new MaasPluginError("上游响应体过大", {
        code: "RESPONSE_TOO_LARGE",
      });
    }
    return { response, text };
  } catch (error) {
    if (error instanceof MaasPluginError) throw error;
    if (signal?.aborted) {
      throw new MaasPluginError("请求已取消", {
        code: "ABORTED",
        cause: error,
      });
    }
    if (timedOut) {
      throw new MaasPluginError(`请求超时（${timeoutMs}ms）`, {
        code: "TIMEOUT",
        retryable: true,
        cause: error,
      });
    }
    throw new MaasPluginError("网络请求失败", {
      code: "NETWORK_ERROR",
      retryable: true,
      cause: error,
    });
  } finally {
    clearTimeout(timer);
    if (signal) signal.removeEventListener("abort", onAbort);
  }
}

export function parseRetryAfterMs(headerValue, nowMs = Date.now()) {
  if (!headerValue) return 0;
  const text = String(headerValue).trim();
  const seconds = Number(text);
  if (Number.isFinite(seconds)) return Math.max(0, Math.round(seconds * 1000));
  const dateMs = Date.parse(text);
  if (Number.isFinite(dateMs)) return Math.max(0, dateMs - nowMs);
  return 0;
}

export function computeRetryDelayMs(
  attempt,
  baseDelayMs,
  retryAfterHeader,
  nowMs = Date.now(),
) {
  const exponential = Math.max(0, baseDelayMs) * (2 ** attempt);
  return Math.max(exponential, parseRetryAfterMs(retryAfterHeader, nowMs));
}
