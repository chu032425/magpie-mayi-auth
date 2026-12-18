import { createHmac, randomUUID } from "node:crypto";

export function rfc3986Encode(value) {
  return encodeURIComponent(String(value)).replace(
    /[!'()*]/g,
    (character) => `%${character.charCodeAt(0).toString(16).toUpperCase()}`,
  );
}

export function buildCanonicalString(params) {
  const entries = Object.entries(params)
    .filter(([, value]) => value !== undefined && value !== null && String(value) !== "")
    .sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0));

  return entries
    .map(([key, value]) => `${rfc3986Encode(key)}=${rfc3986Encode(value)}`)
    .join("&");
}

export function signParams(params, accessKeySecret) {
  const canonical = buildCanonicalString(params);
  return createHmac("sha1", Buffer.from(accessKeySecret, "utf8"))
    .update(canonical, "utf8")
    .digest("base64");
}

export function formatReqTime(dateOrTimestamp) {
  const date = dateOrTimestamp instanceof Date
    ? dateOrTimestamp
    : new Date(dateOrTimestamp);
  return date.toISOString().replace(/\.\d{3}Z$/, "Z");
}

export function createReqMsgId() {
  return randomUUID().replaceAll("-", "");
}
