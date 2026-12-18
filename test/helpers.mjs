export function jsonResponse(payload, options = {}) {
  const {
    status = 200,
    headers = {},
  } = options;
  return new Response(JSON.stringify(payload), {
    status,
    headers: {
      "content-type": "application/json",
      ...headers,
    },
  });
}

export function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((resolvePromise, rejectPromise) => {
    resolve = resolvePromise;
    reject = rejectPromise;
  });
  return { promise, resolve, reject };
}

export function createClock(startMs) {
  let current = startMs;
  return {
    now: () => current,
    advance(ms) {
      current += ms;
    },
    set(ms) {
      current = ms;
    },
  };
}

export const TEST_API_KEY = ["unit", "api", "key", "0001"].join("-");
export const TEST_ACCESS_KEY_ID = ["unit", "access", "id", "0001"].join("-");
export const TEST_ACCESS_KEY_SECRET = [
  "unit",
  "access",
  "secret",
  "0002",
].join("-");
export const TEST_TOKEN_ID = ["token", "unit", "0003"].join("-");

