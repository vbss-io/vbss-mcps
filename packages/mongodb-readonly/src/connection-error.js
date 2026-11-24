const CONNECTION_NAMES = new Set([
  "MongoNetworkError",
  "MongoNetworkTimeoutError",
  "MongoServerSelectionError",
  "MongoTopologyClosedError",
]);
const CONNECTION_LABELS = new Set(["HandshakeError", "ResetPool"]);
const CONNECTION_CODES = new Set([
  "ECONNREFUSED",
  "ECONNRESET",
  "ECONNABORTED",
  "ETIMEDOUT",
  "ETIMEOUT",
  "ENOTFOUND",
  "EAI_AGAIN",
  "ESERVFAIL",
  "EHOSTUNREACH",
  "ENETUNREACH",
  "EPIPE",
]);
const TLS_CODE = /^(ERR_SSL_[A-Z0-9_]{1,80}|ERR_TLS_[A-Z0-9_]{1,80}|CERT_[A-Z_]{1,60}|[A-Z_]{1,40}_CERT[A-Z_]{0,40})$/;
const MAX_DEPTH = 3;

function read(error, name) {
  try {
    return error[name];
  } catch {
    return undefined;
  }
}

function hasConnectionLabel(error) {
  const labels = read(error, "errorLabels");
  if (!Array.isArray(labels)) return false;
  return labels.some((label) => CONNECTION_LABELS.has(label));
}

function matches(error) {
  const name = read(error, "name");
  if (typeof name === "string" && CONNECTION_NAMES.has(name)) return true;
  const code = read(error, "code");
  if (typeof code === "string" && (CONNECTION_CODES.has(code) || TLS_CODE.test(code))) return true;
  return hasConnectionLabel(error);
}

export function isConnectionError(error, depth = 0) {
  if (typeof error !== "object" || error === null) return false;
  if (matches(error)) return true;
  if (depth >= MAX_DEPTH) return false;
  return isConnectionError(read(error, "cause"), depth + 1);
}
