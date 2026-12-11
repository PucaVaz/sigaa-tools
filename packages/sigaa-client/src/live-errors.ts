import {
  HTTPError,
  LoginRejectedError,
  NetworkError,
  ParseError,
  UnsafeUrlError,
  UnsupportedFeatureError,
} from "../../core/src/domain/errors.js";
import { ValueError } from "../../core/src/domain/python.js";
import { UnicodeDecodeError, UnicodeEncodeError } from "./http/charset.js";
import { AuthError } from "./http/session.js";

/**
 * What a live SIGAA read can raise once credentials resolved: auth, a page or
 * menu item that is not recognized (ParseError), a rejected value, the network.
 *
 * The reference catches `(AuthError, ParseError, ValueError, httpx.HTTPError)`.
 * Its LoginRejectedError, UnsupportedFeatureError, UnsafeUrlError and the
 * Unicode codec errors derive from ValueError there; TypeScript classes have
 * one base, so they are listed here by name.
 */
export function isLiveError(error: unknown): boolean {
  return error instanceof AuthError
    || error instanceof ParseError
    || error instanceof ValueError
    || error instanceof LoginRejectedError
    || error instanceof UnsupportedFeatureError
    || error instanceof UnsafeUrlError
    || error instanceof UnicodeEncodeError
    || error instanceof UnicodeDecodeError
    || error instanceof HTTPError
    || error instanceof NetworkError;
}
