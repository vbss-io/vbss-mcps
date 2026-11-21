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
  const size = segments.length;
  let next = new Array(size + 1).fill(false);
  next[size] = true;
  for (let p = pattern.length - 1; p >= 0; p--) {
    const row = new Array(size + 1).fill(false);
    if (pattern[p] === GLOBSTAR) {
      row[size] = next[size];
      for (let t = size - 1; t >= 0; t--) row[t] = next[t] || row[t + 1];
    } else {
      for (let t = size - 1; t >= 0; t--) row[t] = next[t + 1] && matchSegment(pattern[p], segments[t]);
    }
    next = row;
  }
  return next[0];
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
