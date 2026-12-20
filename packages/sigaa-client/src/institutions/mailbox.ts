/**
 * Where each institution keeps the Caixa Postal (SIGAA's internal mailbox).
 *
 * TS-only: the Python reference has no mailbox, so this lives outside the
 * profile and the capability table that are compared with it field by field.
 */
import { UnsupportedFeatureError } from "../../../core/src/domain/errors.js";
import type { InstitutionProfile } from "./base.js";

export const MESSAGES_FEATURE = "messages";

export interface Mailbox {
  /** Path on the SIGAA host that redirects, with a one-time key, into the mailbox system. */
  readonly entryPath: string;
  /** Host of the mailbox system the redirect lands on. */
  readonly host: string;
}

const MAILBOXES: ReadonlyMap<string, Mailbox> = new Map([
  // At UFPB the inbox is served by SIGAdmin, a separate host of the same institution.
  ["ufpb", { entryPath: "/sigaa/abrirCaixaPostal.jsf?sistema=2", host: "sigadmin.ufpb.br" }],
]);

export function mailboxFor(key: string): Mailbox | null {
  return MAILBOXES.get(key) ?? null;
}

export function requireMailbox(key: string): Mailbox {
  const mailbox = mailboxFor(key);
  if (mailbox === null) throw new UnsupportedFeatureError(`${key}: unsupported feature ${MESSAGES_FEATURE}`);
  return mailbox;
}

/**
 * The profile a session runs under: the institution's, plus its mailbox host
 * as one more allowed host. That host still passes the HTTPS, port and
 * credential checks of the URL guard; every other host stays refused.
 */
export function withMailboxHost(profile: InstitutionProfile): InstitutionProfile {
  const mailbox = mailboxFor(profile.key);
  if (mailbox === null) return profile;
  return profile.replace({ fileHosts: new Set([...profile.fileHosts, mailbox.host]) });
}
