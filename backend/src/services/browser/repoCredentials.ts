// Helpers shared by repository sync: the credential shape and URL hygiene.

/** HTTP basic credential for a Git host. `username` is host specific (e.g. `x-access-token`, `oauth2`). */
export interface RepoCredential {
  token: string;
  username: string;
}

/** Lower-case hostname of an http(s) URL; null when unparseable or scp-style (`git@host:path`). */
export function repoHost(url: string): string | null {
  try {
    const parsed = new URL(url);
    return parsed.hostname ? parsed.hostname.toLowerCase() : null;
  } catch {
    return null;
  }
}

/** The URL without userinfo, query and fragment. Unparseable input has its userinfo, query and fragment stripped by pattern. */
export function redactRepoUrl(url: string): string {
  try {
    const parsed = new URL(url);
    parsed.username = '';
    parsed.password = '';
    parsed.search = '';
    parsed.hash = '';
    return parsed.toString();
  } catch {
    return url.replace(/\/\/[^/@]*@/, '//').replace(/[?#].*$/, '');
  }
}

/** Identity of a repository + branch: equal for URLs that differ only in case of host, userinfo, `.git` or a trailing slash. */
export function normalizeRepo(url: string, branch: string): string {
  let base = redactRepoUrl(url).trim();
  try {
    const parsed = new URL(base);
    parsed.hostname = parsed.hostname.toLowerCase();
    base = parsed.toString();
  } catch {
    // keep as is
  }
  base = base.replace(/\/+$/, '').replace(/\.git$/i, '').replace(/\/+$/, '');
  return `${base}#${branch}`;
}
