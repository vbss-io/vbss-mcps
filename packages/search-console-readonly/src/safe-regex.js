export const MAX_REGEX_LENGTH = 4096;

const FORBIDDEN = [
  { pattern: /\(\?<?[=!]/, reason: "lookahead and lookbehind are not RE2 syntax" },
  { pattern: /\\[1-9]/, reason: "backreferences are not RE2 syntax" },
  { pattern: /\\k</, reason: "named backreferences are not RE2 syntax" },
  { pattern: /[+*}]\)[+*{]/, reason: "nested quantifiers can backtrack catastrophically" },
  { pattern: /\)\{\d+,?\d*\}[+*{]/, reason: "nested quantifiers can backtrack catastrophically" },
];

export function assertSafeRegex(source, label) {
  const text = String(source ?? "");
  if (text.length === 0) throw new Error(`${label} is empty`);
  if (text.length > MAX_REGEX_LENGTH) throw new Error(`${label} is longer than ${MAX_REGEX_LENGTH} characters`);
  for (const { pattern, reason } of FORBIDDEN) {
    if (pattern.test(text)) throw new Error(`${label} is not RE2-safe: ${reason}`);
  }
  try {
    return new RegExp(text);
  } catch (error) {
    throw new Error(`${label} is not a valid regular expression: ${error.message}`);
  }
}
