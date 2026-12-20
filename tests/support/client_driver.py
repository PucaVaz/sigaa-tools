"""Drive the Python reference SigaaClient against the mock UFPB server (tests only).

Run with tests/support/python-mock-shim first on PYTHONPATH and
SIGAA_TEST_MOCK_ORIGIN, SIGAA_USER and SIGAA_PASS set. Reads one JSON array of
calls on stdin and prints one JSON array of outcomes, encoded like
python_probe.py. A call is ``{"method": "get_grades", "args": [...],
"kwargs": {...}, "save": "name"}``; arguments may carry the markers
``{"$turma": "369279"}`` (that turma from ``client.list_turmas()``, read once)
and ``{"$saved": "name"}`` (the raw result of an earlier call saved as name).
"""
import json
import os
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))

from python_probe import encode  # noqa: E402

from sigaa.client import SigaaClient  # noqa: E402
from sigaa.services import classmates  # noqa: E402


class Driver:
    def __init__(self, client):
        self.client = client
        self.saved = {}
        self._turmas = None

    def turma(self, id_turma):
        if self._turmas is None:
            self._turmas = self.client.list_turmas()
        return next(t for t in self._turmas if t.id_turma == id_turma)

    def decode(self, value):
        if isinstance(value, list):
            return [self.decode(item) for item in value]
        if not isinstance(value, dict):
            return value
        if "$turma" in value:
            return self.turma(value["$turma"])
        if "$saved" in value:
            return self.saved[value["$saved"]]
        return {key: self.decode(item) for key, item in value.items()}

    def target(self, name):
        if name == "find_classmates":
            return lambda *args: classmates.search_to_dict(classmates.find_classmates(self.client, *args))
        return getattr(self.client, name)

    def run(self, call):
        try:
            args = self.decode(call.get("args", []))
            kwargs = self.decode(call.get("kwargs", {}))
            result = self.target(call["method"])(*args, **kwargs)
        except Exception as exc:  # the outcome under test, reported not raised
            return {"error": {"type": type(exc).__name__, "message": str(exc), "stage": getattr(exc, "stage", None)}}
        if "save" in call:
            self.saved[call["save"]] = result
        return {"ok": encode(result)}


def main():
    calls = json.load(sys.stdin)
    with SigaaClient(os.environ["SIGAA_USER"], os.environ["SIGAA_PASS"], institution="ufpb") as client:
        driver = Driver(client)
        outcomes = [driver.run(call) for call in calls]
    json.dump(outcomes, sys.stdout, ensure_ascii=False)


if __name__ == "__main__":
    main()
