"""A writable python-keyring backend for tests, selected through PYTHON_KEYRING_BACKEND.

``PYTHON_KEYRING_BACKEND=tests.support.file_keyring.Keyring`` makes the Python
reference read and write ``SIGAA_TEST_KEYRING_FILE`` (a JSON list of
``[service, account, secret]``) instead of the OS keyring; the TypeScript CLI
uses the same file through tests/support/file-keyring.ts.
"""
import json
import os
from pathlib import Path

from keyring.backend import KeyringBackend
from keyring.compat import properties

FILE_ENV = "SIGAA_TEST_KEYRING_FILE"


def _path():
    return Path(os.environ[FILE_ENV])


def _read():
    path = _path()
    return json.loads(path.read_text(encoding="utf-8")) if path.exists() else []


class Keyring(KeyringBackend):
    @properties.classproperty
    def priority(cls) -> float:
        return 1

    def get_password(self, service, username):
        for entry_service, account, secret in _read():
            if (entry_service, account) == (service, username):
                return secret
        return None

    def set_password(self, service, username, password):
        entries = _read()
        for entry in entries:
            if (entry[0], entry[1]) == (service, username):
                entry[2] = password
                break
        else:
            entries.append([service, username, password])
        _path().write_text(json.dumps(entries), encoding="utf-8")

    def delete_password(self, service, username):
        entries = [entry for entry in _read() if (entry[0], entry[1]) != (service, username)]
        _path().write_text(json.dumps(entries), encoding="utf-8")
