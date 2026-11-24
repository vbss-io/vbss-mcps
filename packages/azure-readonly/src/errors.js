export class InputError extends Error {
  constructor(message) {
    super(message);
    this.name = "InputError";
  }
}

export class AzureRestError extends Error {
  constructor(errorClass, statusCode = null, retryAfterMs = undefined) {
    super(errorClass);
    this.name = "AzureRestError";
    this.errorClass = errorClass;
    this.statusCode = statusCode;
    this.retryAfterMs = retryAfterMs;
  }
}

export const ROLES = {
  cost: "Cost Management Reader",
  metrics: "Monitoring Reader",
  keyvault: "Key Vault Reader",
  resourceGraph: "Reader",
  quotas: "Reader",
};

const NETWORK_PATTERN = /ENOTFOUND|ECONNRESET|ECONNREFUSED|ETIMEDOUT|EAI_AGAIN|fetch failed|network|socket/i;
const AUTH_PATTERN = /expired|AADSTS|az login|Please run|CredentialUnavailable|Azure CLI|AuthenticationRequired/i;

export function classifyStatus(status, resource) {
  if (status === 401) return "unauthorized";
  if (status === 403) return `permission denied (${resource})`;
  if (status === 404) return `not found (${resource})`;
  if (status === 429) return "throttled";
  if (status === 400) return "bad request";
  return `azure error ${status}`;
}

export function classifyError(error, { resource = "azure" } = {}) {
  if (error instanceof AzureRestError) return error.errorClass;
  if (error?.name === "TimeBudgetError") return "time budget exhausted";
  const status = error?.statusCode ?? error?.status;
  if (typeof status === "number") return classifyStatus(status, resource);
  const message = String(error?.message ?? error ?? "");
  if (NETWORK_PATTERN.test(message)) return "network error";
  if (AUTH_PATTERN.test(message)) return "cli auth failed";
  return "azure error";
}

export function isPermissionDenied(errorClass) {
  return errorClass.startsWith("permission denied");
}

export function describeFailure(error, feature, { resource = feature } = {}) {
  const errorClass = classifyError(error, { resource });
  return {
    errorClass,
    role: isPermissionDenied(errorClass) ? (ROLES[feature] ?? null) : null,
  };
}

export function failureNote(label, feature, failure) {
  const role = failure.role ? ` (missing role: ${failure.role})` : "";
  return `${label}: ${feature} unavailable: ${failure.errorClass}${role}`;
}

export function safeFailureMessage(error, feature, resource = feature) {
  if (error instanceof InputError) return error.message;
  const failure = describeFailure(error, feature, { resource });
  return failure.role ? `${failure.errorClass} (missing role: ${failure.role})` : failure.errorClass;
}
