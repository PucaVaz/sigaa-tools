"""A read-only python-keyring backend for tests, selected through PYTHON_KEYRING_BACKEND.

``PYTHON_KEYRING_BACKEND=tests.support.fixed_keyring.Keyring`` makes the Python
reference read its entries from ``SIGAA_TEST_KEYRING`` (a JSON list of
``[service, account, secret]``) instead of the OS keyring.
"""
import json
import os

from keyring.backend import KeyringBackend
from keyring.compat import properties
from keyring.errors import PasswordDeleteError, PasswordSetError

ENTRIES_ENV = "SIGAA_TEST_KEYRING"


class Keyring(KeyringBackend):
    @properties.classproperty
    def priority(cls) -> float:
        return 1

    def get_password(self, service, username):
        entries = json.loads(os.environ.get(ENTRIES_ENV, "[]"))
        for entry_service, account, secret in entries:
            if (entry_service, account) == (service, username):
                return secret
        return None

    def set_password(self, service, username, password):
        raise PasswordSetError("read-only test keyring")

    def delete_password(self, service, username):
        raise PasswordDeleteError("read-only test keyring")
