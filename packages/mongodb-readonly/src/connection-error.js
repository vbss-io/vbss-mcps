const CONNECTION_NAMES = new Set([
  "MongoNetworkError",
  "MongoNetworkTimeoutError",
  "MongoServerSelectionError",
  "MongoTopologyClosedError",
  "MongoNotConnectedError",
  "MongoPoolClearedError",
  "MongoPoolClosedError",
  "MongoServerClosedError",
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
  "ENODATA",
  "EREFUSED",
  "EBADRESP",
  "ECANCELLED",
  "EFORMERR",
  "ENOTIMP",
  "EOF",
]);
const TLS_CODE = /^(ERR_SSL_[A-Z0-9_]{1,80}|ERR_TLS_[A-Z0-9_]{1,80}|CERT_[A-Z_]{1,60}|[A-Z_]{1,40}_CERT[A-Z_]{0,40})$/;
const MAX_DEPTH = 3;
const MAX_LABELS = 32;

function read(error, name) {
  try {
    return error[name];
  } catch {
    return undefined;
  }
}

function hasConnectionLabel(error) {
  const labels = read(error, "errorLabels");
  try {
    if (!Array.isArray(labels)) return false;
    const length = Math.min(labels.length, MAX_LABELS);
    for (let index = 0; index < length; index += 1) {
      if (CONNECTION_LABELS.has(labels[index])) return true;
    }
  } catch {
    return false;
  }
  return false;
}

function matches(error) {
  const name = read(error, "name");
  if (typeof name === "string" && CONNECTION_NAMES.has(name)) return true;
  const code = read(error, "code");
  if (typeof code === "string" && (CONNECTION_CODES.has(code) || TLS_CODE.test(code))) return true;
  return hasConnectionLabel(error);
}

function inspect(error, depth) {
  if (typeof error !== "object" || error === null) return false;
  if (matches(error)) return true;
  if (depth >= MAX_DEPTH) return false;
  return inspect(read(error, "cause"), depth + 1);
}

export function isConnectionError(error) {
  try {
    return inspect(error, 0);
  } catch {
    return false;
  }
}
