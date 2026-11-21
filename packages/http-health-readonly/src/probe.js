import https from "node:https";

export const MAX_BODY_BYTES = 65536;
export const MAX_REDIRECTS = 3;

const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);
const DAY_MS = 86400000;
const TIMEOUT_CODE = "HEALTH_TIMEOUT";
const TIMEOUT_CODES = new Set([TIMEOUT_CODE, "ETIMEDOUT", "ESOCKETTIMEDOUT"]);
const DNS_CODES = new Set(["ENOTFOUND", "EAI_AGAIN", "EAI_FAIL", "EAI_NODATA", "EAI_NONAME"]);
const TLS_CODE_PATTERN = /^(CERT_|ERR_TLS|ERR_SSL|ERR_OSSL|DEPTH_ZERO|UNABLE_TO_|SELF_SIGNED|HOSTNAME_MISMATCH|EPROTO)/;
const REQUEST_HEADERS = { accept: "*/*", "accept-encoding": "identity", "user-agent": "vbss-http-health/1.0" };

export function classifyError(error) {
  const code = String(error?.code ?? "");
  if (TIMEOUT_CODES.has(code)) return "timeout";
  if (DNS_CODES.has(code)) return "dns";
  if (TLS_CODE_PATTERN.test(code)) return "tls";
  return "connect";
}

function certificateExpiry(socket) {
  try {
    const validTo = socket?.getPeerCertificate?.()?.valid_to;
    const time = Date.parse(validTo);
    return Number.isNaN(time) ? null : time;
  } catch {
    return null;
  }
}

function daysUntil(expiryMs, nowMs) {
  return expiryMs === null ? null : Math.floor((expiryMs - nowMs) / DAY_MS);
}

function requestOnce({ request, url, timeoutMs, wantBody, clock }) {
  return new Promise((resolve, reject) => {
    let settled = false;
    let timer = null;
    const finish = (settle, value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      settle(value);
    };
    const req = request(url, { method: "GET", headers: REQUEST_HEADERS, agent: false }, (res) => {
      const base = {
        status: res.statusCode,
        location: typeof res.headers?.location === "string" ? res.headers.location : null,
        validTo: certificateExpiry(res.socket),
        headersAt: clock(),
      };
      if (!wantBody) {
        finish(resolve, { ...base, body: "" });
        res.destroy();
        return;
      }
      const chunks = [];
      let size = 0;
      const done = () => finish(resolve, { ...base, body: Buffer.concat(chunks).subarray(0, MAX_BODY_BYTES).toString("utf8") });
      res.on("data", (chunk) => {
        chunks.push(chunk);
        size += chunk.length;
        if (size >= MAX_BODY_BYTES) {
          done();
          res.destroy();
        }
      });
      res.on("end", done);
      res.on("close", done);
      res.on("error", (error) => finish(reject, error));
    });
    req.on("error", (error) => finish(reject, error));
    timer = setTimeout(() => {
      finish(reject, Object.assign(new Error("timeout"), { code: TIMEOUT_CODE }));
      req.destroy();
    }, timeoutMs);
    req.end();
  });
}

function sameHostTarget(next, current) {
  return (
    next !== null &&
    next.protocol === "https:" &&
    next.hostname === current.hostname &&
    next.port === current.port &&
    next.username === "" &&
    next.password === ""
  );
}

function resolveLocation(location, current) {
  try {
    return new URL(location, current);
  } catch {
    return null;
  }
}

export function createProbe({ request = https.request, clock = () => Date.now() } = {}) {
  return async function probe(target, { timeoutMs }) {
    const started = clock();
    let url = new URL(target.url);
    let hops = 0;
    let expiry = null;
    const failed = (errorClass, status = null, latencyMs = null) => ({
      status,
      latencyMs,
      ok: false,
      errorClass,
      tlsExpiresAt: expiry === null ? null : new Date(expiry).toISOString(),
      tlsDaysToExpiry: daysUntil(expiry, clock()),
    });
    try {
      for (;;) {
        const remaining = timeoutMs - (clock() - started);
        if (remaining <= 0) return failed("timeout");
        const response = await requestOnce({ request, url, timeoutMs: remaining, wantBody: target.bodyRegex !== null, clock });
        if (response.validTo !== null) expiry = response.validTo;
        const latencyMs = Math.max(0, Math.round(response.headersAt - started));
        const { status } = response;
        if (REDIRECT_STATUSES.has(status) && status !== target.expectStatus && response.location !== null) {
          const next = resolveLocation(response.location, url);
          if (!sameHostTarget(next, url)) return failed("redirect_other_host", status, latencyMs);
          hops += 1;
          if (hops > MAX_REDIRECTS) return failed("redirect_loop", status, latencyMs);
          url = next;
          continue;
        }
        if (status !== target.expectStatus) return failed(`http_${status}`, status, latencyMs);
        if (target.bodyRegex !== null && !target.bodyRegex.test(response.body)) {
          return failed("body_mismatch", status, latencyMs);
        }
        return { ...failed(null, status, latencyMs), ok: true };
      }
    } catch (error) {
      return failed(classifyError(error));
    }
  };
}
