/** As the backend's normalizeCortexApiUrl() accepts it, with or without `api-`. */
const CORTEX_HOST = /^[a-z0-9-]+(\.[a-z0-9-]+)*\.paloaltonetworks\.com$/;

/**
 * Turn an address copied from the Cortex XDR console into the API URL, and
 * say what was changed. Anything that is not an https address of a Palo Alto
 * Networks host stays as typed: the backend refuses it and says why.
 */
export function correctCortexApiUrl(raw: string): { url: string; note: string | null } {
  const typed = raw.trim();
  const unchanged = { url: raw, note: null };
  const withScheme = typed.includes('://') ? typed : `https://${typed}`;
  let parsed: URL;
  try {
    parsed = new URL(withScheme);
  } catch {
    return unchanged;
  }
  // `hostname` is lower-cased by URL.
  const { hostname } = parsed;
  if (parsed.protocol !== 'https:' || parsed.username || parsed.password || parsed.port || !CORTEX_HOST.test(hostname)) return unchanged;

  const url = `https://${hostname.startsWith('api-') ? '' : 'api-'}${hostname}`;
  if (url === typed) return { url, note: null };
  const changes: string[] = [];
  if (withScheme !== typed) changes.push('added “https://”');
  if (!hostname.startsWith('api-')) changes.push('added “api-” (the API has its own host)');
  if (withScheme.slice('https://'.length).toLowerCase() !== hostname) changes.push('removed what followed the host');
  if (changes.length === 0) changes.push('wrote it in lower case');
  return { url, note: `Corrected: ${changes.join(', ')}.` };
}
