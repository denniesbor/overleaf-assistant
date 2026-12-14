// Which pages count as an Overleaf project.

export const OVERLEAF_ORIGIN = 'https://www.overleaf.com';

// Reads one web address per line. Returns their origins and any lines that
// are not web addresses.
export function parseOrigins(text) {
  const origins = [];
  const invalid = [];
  for (const raw of String(text || '').split('\n')) {
    const line = raw.trim();
    if (!line) continue;
    try {
      const url = new URL(/^[a-z][a-z0-9+.-]*:\/\//i.test(line) ? line : `https://${line}`);
      if (url.protocol !== 'https:' && url.protocol !== 'http:') throw new Error('not http');
      if (!origins.includes(url.origin) && url.origin !== OVERLEAF_ORIGIN) origins.push(url.origin);
    } catch {
      invalid.push(line);
    }
  }
  return { origins, invalid };
}

// Returns {origin, id, key} when the address is a project page on Overleaf
// or on one of the extra sites, otherwise null.
export function projectOf(url, extraOrigins = []) {
  let parsed;
  try {
    parsed = new URL(url);
  } catch {
    return null;
  }
  if (parsed.origin !== OVERLEAF_ORIGIN && !extraOrigins.includes(parsed.origin)) return null;
  const match = parsed.pathname.match(/^\/project\/([A-Za-z0-9]+)(?:\/|$)/);
  if (!match) return null;
  return { origin: parsed.origin, id: match[1], key: `${parsed.origin}/project/${match[1]}` };
}
