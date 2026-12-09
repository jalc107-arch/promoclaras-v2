// Fail closed if Wompi (or a proxy) returns HTML, a non-2xx response,
// malformed JSON or an unexpected payload. Never log the provider response
// body, headers or credentials: they may contain sensitive information.
export class WompiResponseError extends Error {
  constructor(reason, upstreamStatus = null) {
    super("No fue posible confirmar la transacción con Wompi. Inténtalo nuevamente o contacta soporte.");
    this.name = "WompiResponseError";
    this.code = reason;
    this.upstreamStatus = Number.isInteger(upstreamStatus) ? upstreamStatus : null;
  }
}

export async function readWompiTransactionResponse(response) {
  const status = Number.isInteger(response?.status) ? response.status : null;
  if (!response || response.ok !== true) {
    throw new WompiResponseError("upstream_http_error", status);
  }

  const type = String(response.headers?.get?.("content-type") || "")
    .split(";", 1)[0].trim().toLowerCase();
  if (type !== "application/json" && !/^application\/[a-z0-9.+-]+\+json$/.test(type)) {
    throw new WompiResponseError("unexpected_content_type", status);
  }

  let payload;
  try {
    payload = await response.json();
  } catch {
    throw new WompiResponseError("invalid_json", status);
  }

  if (!payload || typeof payload !== "object" ||
      !payload.data || typeof payload.data !== "object" ||
      Array.isArray(payload.data)) {
    throw new WompiResponseError("invalid_payload", status);
  }

  return payload;
}
