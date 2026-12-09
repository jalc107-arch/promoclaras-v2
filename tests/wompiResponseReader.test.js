import test from "node:test";
import assert from "node:assert/strict";
import { readWompiTransactionResponse, WompiResponseError } from "../services/wompiResponseReader.js";

function upstream({ status = 200, type = "application/json; charset=utf-8", payload = { data: { id: "test-123", status: "APPROVED" } }, broken = false } = {}) {
  let reads = 0;
  return {
    response: {
      status,
      ok: status >= 200 && status < 300,
      headers: { get: key => key.toLowerCase() === "content-type" ? type : null },
      async json() {
        reads++;
        if (broken) throw new SyntaxError("Unexpected token '<' in <!DOCTYPE html>");
        return payload;
      }
    },
    reads: () => reads
  };
}

test("reads a valid Wompi JSON transaction response", async () => {
  const { response, reads } = upstream();
  assert.equal((await readWompiTransactionResponse(response)).data.status, "APPROVED");
  assert.equal(reads(), 1);
});

test("accepts JSON vendor media types, but does not require APPROVED", async () => {
  const { response } = upstream({ type: "application/problem+json", payload: { data: { status: "PENDING" } } });
  assert.equal((await readWompiTransactionResponse(response)).data.status, "PENDING");
});

test("rejects 2xx HTML without attempting to parse its body", async () => {
  const { response, reads } = upstream({ type: "text/html", broken: true });
  await assert.rejects(readWompiTransactionResponse(response),
    err => err instanceof WompiResponseError && err.code === "unexpected_content_type");
  assert.equal(reads(), 0);
});

test("rejects provider 5xx without reading or logging provider content", async () => {
  const { response, reads } = upstream({ status: 502, type: "text/html", broken: true });
  await assert.rejects(readWompiTransactionResponse(response),
    err => err instanceof WompiResponseError && err.code === "upstream_http_error" && err.upstreamStatus === 502);
  assert.equal(reads(), 0);
});

test("rejects malformed JSON with a sanitized message", async () => {
  const { response } = upstream({ broken: true });
  await assert.rejects(readWompiTransactionResponse(response), err =>
    err.code === "invalid_json" && !err.message.includes("DOCTYPE"));
});

test("rejects successful HTTP responses without a transaction object", async () => {
  for (const payload of [null, "", { errors: [] }, { data: null }, { data: [] }]) {
    const { response } = upstream({ payload });
    await assert.rejects(readWompiTransactionResponse(response),
      err => err.code === "invalid_payload");
  }
});

test("rejects missing response without leaking an unexpected error", async () => {
  await assert.rejects(readWompiTransactionResponse(undefined),
    err => err instanceof WompiResponseError && err.code === "upstream_http_error");
});
