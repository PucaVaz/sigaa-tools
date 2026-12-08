"""Test-only wrappers that take an institution key where the reference wants a
profile or navigator object, so python_probe.py can call them with JSON args."""
from sigaa.institutions import get
from sigaa.parsers.authentication import authenticated_portal as _authenticated_portal


def authenticated_portal(key, html, url):
    return _authenticated_portal(html, url, get(key).profile)


def looks_logged_out(key, text, url=""):
    return get(key).navigator.looks_logged_out(text, url)


def portal_reached(key, text, url=""):
    return get(key).navigator.portal_reached(text, url)


def profile_fields(key):
    return get(key).profile


def validate_url(key, url):
    return get(key).profile.validate_url(url)


def require(key, capability):
    from sigaa.institutions import Capability

    return get(key).profile.require(Capability(capability))


def registry_get(key):
    return get(key).profile.key
