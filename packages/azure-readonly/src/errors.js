export class AzureRestError extends Error {
  constructor(errorClass, statusCode = null) {
    super(errorClass);
    this.name = "AzureRestError";
    this.errorClass = errorClass;
    this.statusCode = statusCode;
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
const AUTH_PATTERN = /expired|AADSTS|az login|Please run|CredentialUnavailable|Azure CLI/i;

export function classifyStatus(status, resource, service) {
  if (status === 401 || status === 403) return `permission denied (${resource})`;
  if (status === 404) return `not found (${resource})`;
  if (status === 429) return "rate limited";
  return `${service} error ${status}`;
}

export function classifyError(error, { resource, service }) {
  if (error instanceof AzureRestError) return error.errorClass;
  const status = error?.statusCode ?? error?.status;
  if (typeof status === "number") return classifyStatus(status, resource, service);
  const message = String(error?.message ?? error ?? "");
  if (NETWORK_PATTERN.test(message)) return "network error";
  if (AUTH_PATTERN.test(message)) return "authentication error";
  return `${service} error`;
}

export function isPermissionDenied(errorClass) {
  return errorClass.startsWith("permission denied");
}

export function describeFailure(error, feature, { resource = feature, service = feature } = {}) {
  const errorClass = classifyError(error, { resource, service });
  return {
    errorClass,
    role: isPermissionDenied(errorClass) ? (ROLES[feature] ?? null) : null,
  };
}

export function failureNote(label, feature, failure) {
  const role = failure.role ? ` (missing role: ${failure.role})` : "";
  return `${label}: ${feature} unavailable: ${failure.errorClass}${role}`;
}
