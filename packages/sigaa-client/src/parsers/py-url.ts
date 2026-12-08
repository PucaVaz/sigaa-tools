/**
 * Python's `urllib.parse` split/join, for code whose safety checks compare the
 * raw joined text (`urljoin` then `urlparse(...).netloc`). WHATWG `URL`
 * normalizes host case, ports and percent-encoding, so it would accept and
 * return different strings than the reference.
 *
 * Not ported: the IPv6 literal validation of bracketed netlocs.
 */
import { ValueError } from "../../../core/src/domain/python.js";

const C0_CONTROL_OR_SPACE_RE = /^[\x00-\x20]+/;
const UNSAFE_URL_CHARACTERS_RE = /[\t\r\n]/g;
const SCHEME_RE = /^[A-Za-z][A-Za-z0-9+.-]*$/;
const USES_RELATIVE = new Set([
  "", "ftp", "http", "gopher", "nntp", "imap", "wais", "file", "https", "shttp", "mms", "prospero", "rtsp",
  "rtsps", "rtspu", "sftp", "svn", "svn+ssh", "ws", "wss",
]);
const USES_NETLOC = new Set([
  "", "ftp", "http", "gopher", "nntp", "telnet", "imap", "wais", "file", "mms", "https", "shttp", "snews",
  "prospero", "rtsp", "rtsps", "rtspu", "rsync", "svn", "svn+ssh", "sftp", "nfs", "git", "git+ssh", "ws", "wss",
  "itms-services",
]);
const USES_PARAMS = new Set([
  "", "ftp", "hdl", "prospero", "http", "imap", "https", "shttp", "rtsp", "rtsps", "rtspu", "sip", "sips", "mms",
  "sftp", "tel",
]);
const NETLOC_DELIMITERS = ["/", "?", "#"];

export interface SplitResult {
  scheme: string;
  netloc: string;
  path: string;
  query: string;
  fragment: string;
}

export interface ParseResult extends SplitResult {
  params: string;
}

function splitOnce(value: string, separator: string): [string, string] {
  const index = value.indexOf(separator);
  return [value.slice(0, index), value.slice(index + 1)];
}

function checkNetloc(netloc: string): void {
  if (!netloc || /^[\x00-\x7f]*$/.test(netloc)) return;
  // Looking for characters like U+2100 that expand to 'a/c': IDNA uses NFKC.
  const stripped = netloc.replace(/[@:#?]/g, "");
  const normalized = stripped.normalize("NFKC");
  if (stripped === normalized) return;
  if ([..."/?#@:"].some(character => normalized.includes(character))) {
    throw new ValueError(`netloc '${netloc}' contains invalid characters under NFKC normalization`);
  }
}

export function urlsplit(rawUrl: string, defaultScheme = ""): SplitResult {
  let url = rawUrl.replace(C0_CONTROL_OR_SPACE_RE, "").replace(UNSAFE_URL_CHARACTERS_RE, "");
  let scheme = defaultScheme.replace(UNSAFE_URL_CHARACTERS_RE, "");
  let netloc = "";
  let query = "";
  let fragment = "";
  const colon = url.indexOf(":");
  if (colon > 0 && SCHEME_RE.test(url.slice(0, colon))) {
    scheme = url.slice(0, colon).toLowerCase();
    url = url.slice(colon + 1);
  }
  if (url.startsWith("//")) {
    const end = Math.min(...NETLOC_DELIMITERS.map(c => url.indexOf(c, 2)).filter(i => i >= 0), url.length);
    netloc = url.slice(2, end);
    url = url.slice(end);
    if (netloc.includes("[") !== netloc.includes("]")) throw new ValueError("Invalid IPv6 URL");
  }
  if (url.includes("#")) [url, fragment] = splitOnce(url, "#");
  if (url.includes("?")) [url, query] = splitOnce(url, "?");
  checkNetloc(netloc);
  return { scheme, netloc, path: url, query, fragment };
}

export function urlparse(url: string, defaultScheme = ""): ParseResult {
  const split = urlsplit(url, defaultScheme);
  let path = split.path;
  let params = "";
  if (USES_PARAMS.has(split.scheme) && path.includes(";")) {
    const index = path.includes("/") ? path.indexOf(";", path.lastIndexOf("/")) : path.indexOf(";");
    if (index >= 0) {
      params = path.slice(index + 1);
      path = path.slice(0, index);
    }
  }
  return { ...split, path, params };
}

export function urlunsplit({ scheme, netloc, path, query, fragment }: SplitResult): string {
  let url = path;
  if (netloc) {
    if (url && !url.startsWith("/")) url = `/${url}`;
    url = `//${netloc}${url}`;
  } else if (url.startsWith("//")) {
    url = `//${url}`;
  } else if (scheme && USES_NETLOC.has(scheme) && (!url || url.startsWith("/"))) {
    url = `//${url}`;
  }
  if (scheme) url = `${scheme}:${url}`;
  if (query) url += `?${query}`;
  if (fragment) url += `#${fragment}`;
  return url;
}

export function urlunparse(parts: ParseResult): string {
  return urlunsplit({ ...parts, path: parts.params ? `${parts.path};${parts.params}` : parts.path });
}

function resolveSegments(basePath: string, path: string): string {
  const baseParts = basePath.split("/");
  // The last base item is not a directory, so it does not take part.
  if (baseParts[baseParts.length - 1] !== "") baseParts.pop();
  let segments: string[];
  if (path.startsWith("/")) {
    segments = path.split("/");
  } else {
    segments = [...baseParts, ...path.split("/")];
    // Filter out elements that would cause redundant slashes on re-joining.
    segments = [segments[0], ...segments.slice(1, -1).filter(Boolean), ...segments.slice(1).slice(-1)];
  }
  const resolved: string[] = [];
  for (const segment of segments) {
    if (segment === "..") resolved.pop();
    else if (segment !== ".") resolved.push(segment);
  }
  const last = segments[segments.length - 1];
  if (last === "." || last === "..") resolved.push("");
  return resolved.join("/") || "/";
}

/** Python's `urljoin(base, url)`. */
export function urljoin(base: string, url: string): string {
  if (!base) return url;
  if (!url) return base;
  const baseParts = urlparse(base);
  const parts = urlparse(url, baseParts.scheme);
  if (parts.scheme !== baseParts.scheme || !USES_RELATIVE.has(parts.scheme)) return url;
  let netloc = parts.netloc;
  if (USES_NETLOC.has(parts.scheme)) {
    if (netloc) return urlunparse(parts);
    netloc = baseParts.netloc;
  }
  if (!parts.path && !parts.params) {
    return urlunparse({
      ...parts,
      netloc,
      path: baseParts.path,
      params: baseParts.params,
      query: parts.query || baseParts.query,
    });
  }
  return urlunparse({ ...parts, netloc, path: resolveSegments(baseParts.path, parts.path) });
}
