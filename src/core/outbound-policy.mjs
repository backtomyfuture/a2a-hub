import { sendStrictPublicHttpsRequest } from "./safe-https.mjs";

const NON_RETRYABLE_OUTBOUND_CODES = new Set([
  "outbound_disabled",
  "ssrf_blocked",
  "ssrf_fake_ip_blocked",
  "invalid_callback_url",
  "invalid_check_url",
  "invalid_proxy_config",
  "redirect_blocked",
  "response_body_too_large",
  "CANCELLED_BY_CALLER",
]);

export function isNonRetryableOutboundError(err) {
  return NON_RETRYABLE_OUTBOUND_CODES.has(String(err?.code || ""));
}

export function resolveOutboundPolicy(value) {
  const mode = String(value ?? "default").trim().toLowerCase() || "default";
  if (!["default", "off", "public-https"].includes(mode)) throw new Error("AH_OUTBOUND_POLICY 必须是 default、off 或 public-https");
  return mode;
}

export function createOutboundFetch(mode, env) {
  if (mode === "default") return globalThis.fetch;
  return async (url, options = {}) => {
    if (mode === "off") {
      const err = new Error("出站请求已被 AH_OUTBOUND_POLICY=off 禁用");
      err.code = "outbound_disabled";
      throw err;
    }
    const result = await sendStrictPublicHttpsRequest({ url: String(url), method: options.method, headers: options.headers, body: options.body, signal: options.signal, env: { ...env, AH_MCP_EVENTS_ALLOW_FAKE_IP_PROXY: "0" } });
    return new Response([204, 205, 304].includes(result.status) ? null : result.text, { status: result.status, headers: result.headers });
  };
}

export function createOutboundSender(mode) {
  if (mode === "default") return sendStrictPublicHttpsRequest;
  if (mode === "public-https") return (options) => sendStrictPublicHttpsRequest({ ...options, env: { ...options.env, AH_MCP_EVENTS_ALLOW_FAKE_IP_PROXY: "0" } });
  return async () => {
    const err = new Error("出站请求已被 AH_OUTBOUND_POLICY=off 禁用");
    err.code = "outbound_disabled";
    throw err;
  };
}
