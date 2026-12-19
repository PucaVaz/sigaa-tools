/**
 * Value-free metadata from SIGAA pages.
 * Mirrors sigaa/parsers/onboarding.py.
 */
import { parseHtml, PY_WHITESPACE } from "../html/soup.js";

const VERSION_RE = new RegExp(`(?:v|vers[aã]o[${PY_WHITESPACE}]*)([0-9]+(?:\\.[0-9]+)+(?:[-.][a-zA-Z0-9]+)*)`, "iu");
const JSF_LOGIN_FIELDS = ["form:login", "form:senha"];

export interface LoginForm {
  action: string;
  fields: string[];
  strategy: "jsf-logon" | "classic-struts" | null;
}

export function sigaaVersion(text: string): string | null {
  const footer = parseHtml(text).selectOne("#rodape, #footer, footer");
  return VERSION_RE.exec(footer ? footer.getText(" ", true) : "")?.[1] ?? null;
}

export function loginForms(html: string): LoginForm[] {
  return parseHtml(html).select("form").map(form => {
    const fields = form.select("input[name]").map(node => node.attr("name"));
    const action = form.attr("action");
    let strategy: LoginForm["strategy"] = null;
    if (JSF_LOGIN_FIELDS.every(field => fields.includes(field))) strategy = "jsf-logon";
    else if (form.selectOne('input[type="password"]') && action.includes("logar.do")) strategy = "classic-struts";
    return { action, fields, strategy };
  });
}

/** Extract sensitive form values for the private-data scanner. */
export function formSecretValues(html: string): string[] {
  const selector = 'input[name="javax.faces.ViewState"], input[type="password"]';
  return parseHtml(html).select(selector).map(node => node.attr("value"));
}
