import test from "node:test";
import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { buildSignedUsageRequest } from "../src/openapi-client.mjs";
import {
  buildCanonicalString,
  createReqMsgId,
  formatReqTime,
  rfc3986Encode,
  signParams,
} from "../src/sign.mjs";

test("rfc3986Encode encodes special characters per RFC 3986", () => {
  assert.equal(
    rfc3986Encode("a b+c:d*e~f-_.g"),
    "a%20b%2Bc%3Ad%2Ae~f-_.g",
  );
  assert.equal(rfc3986Encode("!'()"), "%21%27%28%29");
  assert.equal(rfc3986Encode("蚂蚁"), "%E8%9A%82%E8%9A%81");
});

test("buildCanonicalString sorts keys, encodes values, and skips empty values", () => {
  const canonical = buildCanonicalString({
    z: "last",
    a: "x y+z",
    empty: "",
    nil: null,
    none: undefined,
    sign_type: "HmacSHA1",
  });

  assert.equal(
    canonical,
    "a=x%20y%2Bz&sign_type=HmacSHA1&z=last",
  );
});

test("signParams produces a deterministic HMAC-SHA1 Base64 signature", () => {
  const params = {
    z: "last",
    a: "x y+z",
    sign_type: "HmacSHA1",
  };
  const canonical = buildCanonicalString(params);
  const expected = createHmac("sha1", "unit-test-signing-key")
    .update(canonical, "utf8")
    .digest("base64");

  assert.equal(signParams(params, "unit-test-signing-key"), expected);
});

test("formatReqTime returns UTC seconds without milliseconds", () => {
  const timestamp = Date.UTC(2026, 8, 15, 1, 2, 3, 456);
  assert.equal(formatReqTime(timestamp), "2026-09-15T01:02:03Z");
  assert.equal(formatReqTime(new Date(timestamp)), "2026-09-15T01:02:03Z");
});

test("createReqMsgId returns a 32-character hex UUID", () => {
  assert.match(createReqMsgId(), /^[0-9a-f]{32}$/);
});

test("buildSignedUsageRequest matches a cross-language golden signature", () => {
  const accessKeyId = ["demo", "access", "id", "123"].join("-");
  const accessKeySecret = ["demo", "secret", "key", "456"].join("-");
  const tokenId = ["demo", "target", "42"].join("-");
  const request = buildSignedUsageRequest({
    accessKeyId,
    accessKeySecret,
    tokenId,
    startTime: "2026-09-15T00:00:00+08:00",
    endTime: "2026-09-16T00:00:00+08:00",
    pageNum: 1,
    pageSize: 20,
    sortBy: "callCount",
    sortOrder: "desc",
    nowMs: Date.UTC(2026, 8, 15, 1, 2, 3, 456),
    reqMsgId: "0123456789abcdef0123456789abcdef",
  });

  const url = new URL(request.url);
  assert.equal(url.origin, "https://openapi.antdigital.com");
  assert.equal(url.pathname, "/gateway.do");
  assert.equal(url.searchParams.get("method"), "antdigital.dtmaas.apikey.usage.query");
  assert.equal(url.searchParams.get("version"), "1.0");
  assert.equal(url.searchParams.get("sign_type"), "HmacSHA1");
  assert.equal(url.searchParams.get("req_time"), "2026-09-15T01:02:03Z");
  assert.equal(url.searchParams.get("req_msg_id"), "0123456789abcdef0123456789abcdef");
  assert.equal(url.searchParams.get("access_key"), accessKeyId);
  assert.equal(url.searchParams.get("base_sdk_version"), "TeaSDK-2.0");
  assert.equal(url.searchParams.get("sdk_version"), "1.0.0");
  assert.equal(url.searchParams.get("_prod_code"), "DTMAAS");
  assert.equal(url.searchParams.get("_prod_channel"), "default");
  assert.equal(
    url.searchParams.get("sign"),
    "JtljGHBtpzP/BaLREVGs4wbP8dg=",
  );
  assert.equal(url.searchParams.has("start_time"), false);
  assert.equal(url.searchParams.has("token_id"), false);

  const body = new URLSearchParams(request.body);
  assert.equal(body.get("product_instance_id"), "dtmaas-prod");
  assert.equal(body.get("token_id"), tokenId);
  assert.equal(body.get("start_time"), "2026-09-15T00:00:00+08:00");
  assert.equal(body.get("end_time"), "2026-09-16T00:00:00+08:00");
  assert.equal(body.get("page_num"), "1");
  assert.equal(body.get("page_size"), "20");
  assert.equal(body.get("sort_by"), "callCount");
  assert.equal(body.get("sort_order"), "desc");
  assert.equal(body.has("sign"), false);

  assert.equal(request.method, "POST");
  assert.equal(
    request.headers["content-type"],
    "application/x-www-form-urlencoded; charset=utf-8",
  );
  assert.equal(request.headers.accept, "application/json");
  assert.match(request.headers["user-agent"], /^magpie-mayi-auth\//);
});

