"""Point the Python reference at the loopback mock UFPB server (tests only).

Imported automatically when this directory is on PYTHONPATH. With
``SIGAA_TEST_MOCK_ORIGIN=http://127.0.0.1:<port>`` set, the registered UFPB
provider is replaced by one whose URLs live on that origin and whose URL check
accepts exactly that origin, so the unmodified reference CLI and MCP server can
run a full login and sync against the same mock the TypeScript side uses.
Nothing else changes: navigation, parsing, retries and the store are the
reference's own.
"""
import dataclasses
import os

ORIGIN_ENV = "SIGAA_TEST_MOCK_ORIGIN"
PRODUCTION_HOST = "https://sigaa.ufpb.br"


def _install(origin):
    from urllib.parse import urlsplit

    from sigaa.errors import UnsafeUrlError
    from sigaa.institutions import registry, ufpb
    from sigaa.institutions.base import Institution, InstitutionProfile

    mock = urlsplit(origin)

    class LoopbackProfile(InstitutionProfile):
        def validate_url(self, url):
            target = urlsplit(str(url))
            if (target.scheme, target.hostname, target.port) != (mock.scheme, mock.hostname, mock.port):
                raise UnsafeUrlError(target.scheme, target.hostname, target.port, "is outside the mock origin")

    def relocate(value):
        if isinstance(value, str) and value.startswith(PRODUCTION_HOST):
            return origin + value[len(PRODUCTION_HOST):]
        return value

    fields = {f.name: relocate(getattr(ufpb.PROFILE, f.name)) for f in dataclasses.fields(ufpb.PROFILE)}
    profile = LoopbackProfile(**fields)
    registry._PROVIDERS["ufpb"] = Institution(profile, ufpb.UfpbNavigator(profile=profile))


if os.environ.get(ORIGIN_ENV):
    _install(os.environ[ORIGIN_ENV])


SIPAC_ORIGIN_ENV = "SIGAA_TEST_SIPAC_ORIGIN"


def _install_sipac(origin):
    """Send the reference SipacClient's requests to a loopback SIPAC.

    Only the transport moves: every URL the client builds, validates and
    reports stays on https://sipac.ufpb.br, since httpx binds each response to
    the original request.
    """
    from urllib.parse import urlsplit

    import httpx

    from sigaa import sipac

    mock = urlsplit(origin)

    class LoopbackTransport(httpx.HTTPTransport):
        def handle_request(self, request):
            moved = httpx.Request(
                request.method,
                request.url.copy_with(scheme=mock.scheme, host=mock.hostname, port=mock.port),
                headers=request.headers,
                content=request.read(),
            )
            return super().handle_request(moved)

    original_init = sipac.SipacClient.__init__

    def init(self, client=None, **kwargs):
        if client is None:
            client = httpx.Client(
                headers={"User-Agent": sipac.USER_AGENT},
                follow_redirects=False,
                timeout=30.0,
                transport=LoopbackTransport(),
            )
        original_init(self, client, **kwargs)

    sipac.SipacClient.__init__ = init


if os.environ.get(SIPAC_ORIGIN_ENV):
    _install_sipac(os.environ[SIPAC_ORIGIN_ENV])
