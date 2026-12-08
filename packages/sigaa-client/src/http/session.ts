/**
 * HTTP session helpers. Mirrors sigaa/http.py (the Session class follows).
 */
const VIEWSTATE_RE = /name="javax\.faces\.ViewState"[^>]*value="([^"]+)"/;

export function extractViewstate(html: string, fallback = "j_id1"): string {
  const match = VIEWSTATE_RE.exec(html);
  return match ? match[1] : fallback;
}

/** Placeholder until the stateful session lands. */
export declare class Session {}
