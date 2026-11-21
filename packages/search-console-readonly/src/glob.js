export const MAX_GLOB_LENGTH = 200;
export const MAX_GLOBS_PER_GROUP = 20;

const GLOBSTAR = "**";
const UNSUPPORTED = /[\s?[\]{}\\;,|]/;

export function compileGlob(glob, label) {
  const text = String(glob ?? "").trim();
  if (!text) throw new Error(`${label} has an empty glob`);
  if (text.length > MAX_GLOB_LENGTH) throw new Error(`${label} has a glob longer than ${MAX_GLOB_LENGTH} characters`);
  if (!text.startsWith("/")) throw new Error(`${label} glob must start with / (it is matched against the URL path)`);
  if (UNSUPPORTED.test(text)) throw new Error(`${label} glob has an unsupported character (only literals, * and ** are allowed)`);
  const segments = [];
  for (const segment of text.split("/").filter(Boolean)) {
    if (segment.includes(GLOBSTAR) && segment !== GLOBSTAR) {
      throw new Error(`${label} glob uses ** inside a segment, ** must be a whole path segment`);
    }
    if (segment === GLOBSTAR && segments[segments.length - 1] === GLOBSTAR) continue;
    segments.push(segment);
  }
  return segments;
}

function matchSegment(pattern, text) {
  let p = 0;
  let t = 0;
  let star = -1;
  let mark = 0;
  while (t < text.length) {
    if (p < pattern.length && pattern[p] === "*") {
      star = p;
      p += 1;
      mark = t;
    } else if (p < pattern.length && pattern[p] === text[t]) {
      p += 1;
      t += 1;
    } else if (star !== -1) {
      p = star + 1;
      mark += 1;
      t = mark;
    } else {
      return false;
    }
  }
  while (p < pattern.length && pattern[p] === "*") p += 1;
  return p === pattern.length;
}

export function matchSegments(pattern, segments) {
  let p = 0;
  let t = 0;
  let star = -1;
  let mark = 0;
  while (t < segments.length) {
    if (p < pattern.length && pattern[p] === GLOBSTAR) {
      star = p;
      p += 1;
      mark = t;
    } else if (p < pattern.length && matchSegment(pattern[p], segments[t])) {
      p += 1;
      t += 1;
    } else if (star !== -1) {
      p = star + 1;
      mark += 1;
      t = mark;
    } else {
      return false;
    }
  }
  while (p < pattern.length && pattern[p] === GLOBSTAR) p += 1;
  return p === pattern.length;
}

export function createGlobMatcher(globs, label) {
  if (globs.length === 0) throw new Error(`${label} needs at least one glob`);
  if (globs.length > MAX_GLOBS_PER_GROUP) throw new Error(`${label} has more than ${MAX_GLOBS_PER_GROUP} globs`);
  const compiled = globs.map((glob) => compileGlob(glob, label));
  return (path) => {
    const segments = String(path ?? "").split("/").filter(Boolean);
    return compiled.some((pattern) => matchSegments(pattern, segments));
  };
}
