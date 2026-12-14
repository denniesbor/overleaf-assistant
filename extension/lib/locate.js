// Small helpers for applying an edit: is it still the same file, and how the
// replacement should sit in the text around it. Where the edit goes is worked
// out inside the page (see `follower` in page.js).

// Compares two file identities as returned by the page ({id, path}).
// Returns 'same', 'different', or 'unknown' when there is nothing to compare.
export function sameFile(a, b) {
  if (!a || !b) return 'unknown';
  if (a.id && b.id) return a.id === b.id ? 'same' : 'different';
  if (a.path && b.path) return a.path === b.path ? 'same' : 'different';
  return 'unknown';
}

// A model usually returns the rewritten text without the blank space that
// surrounded the selection. Put the selection's own leading and trailing
// whitespace back so that line breaks around the edit survive.
export function fitReplacement(original, replacement) {
  const lead = original.match(/^\s*/)[0];
  const trail = original.slice(lead.length).match(/\s*$/)[0];
  const core = String(replacement).replace(/^\s*\n/, '').replace(/\s+$/, '');
  // Keep indentation the model wrote on the first line when the selection
  // itself did not start with whitespace.
  const body = lead ? core.replace(/^\s+/, '') : core;
  return lead + body + trail;
}
