"""Run sigaa.config functions under a given environment and keyring, as JSON.

Test-only bridge for the credentials/settings parity tests. Reads a JSON array
of scenarios on stdin and prints one JSON array of outcomes. Each scenario has:

- ``env``: the whole SIGAA-relevant environment (everything else is cleared)
- ``keyring``: ``[[service, account, secret], ...]``, or ``null`` for a keyring
  whose every read raises ``NoKeyringError``
- ``call``: a ``sigaa.config`` function name, or ``Settings.<method>`` /
  ``Settings.fields`` to build ``Settings(**kwargs)`` first
- ``kwargs``: keyword arguments for the function or for ``Settings``

The outcome carries the result (or the error class and message) and the
warnings ``sigaa.config`` logged.
"""
import json
import logging
import os
import sys

import keyring
from keyring.errors import NoKeyringError

from sigaa import config

CLEARED_PREFIXES = ("SIGAA_", "XDG_", "DBUS_")


class Capture(logging.Handler):
    def __init__(self):
        super().__init__(logging.WARNING)
        self.messages = []

    def emit(self, record):
        self.messages.append(record.getMessage())


def install_keyring(entries):
    if entries is None:
        def get_password(service, account):
            raise NoKeyringError("no keyring")
    else:
        store = {(service, account): secret for service, account, secret in entries}

        def get_password(service, account):
            return store.get((service, account))
    keyring.get_password = get_password


def call(scenario):
    name = scenario["call"]
    kwargs = scenario.get("kwargs", {})
    if not name.startswith("Settings."):
        return getattr(config, name)(**kwargs)
    settings = config.Settings(**kwargs)
    method = name.partition(".")[2]
    if method == "fields":
        return {
            "institution": settings.institution,
            "db_path": str(settings.db_path),
            "username": settings.username,
            "sync_sessions": settings.sync_sessions,
        }
    result = getattr(settings, method)()
    return list(result) if isinstance(result, tuple) else result


def run(scenario):
    for key in list(os.environ):
        if key.startswith(CLEARED_PREFIXES):
            del os.environ[key]
    os.environ.update(scenario.get("env", {}))
    install_keyring(scenario.get("keyring", []))
    capture = Capture()
    logger = logging.getLogger(config.__name__)
    logger.addHandler(capture)
    logger.propagate = False
    try:
        result = call(scenario)
        outcome = {"ok": str(result) if hasattr(result, "__fspath__") else result}
    except Exception as exc:  # the outcome under test, reported not raised
        outcome = {"error": {"type": type(exc).__name__, "message": str(exc)}}
    finally:
        logger.removeHandler(capture)
    outcome["warnings"] = capture.messages
    return outcome


def main():
    scenarios = json.load(sys.stdin)
    json.dump([run(scenario) for scenario in scenarios], sys.stdout, ensure_ascii=False)


if __name__ == "__main__":
    main()
