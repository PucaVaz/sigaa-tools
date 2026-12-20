"""Call Python reference functions and print their results as JSON.

Test-only bridge for parser parity: reads one JSON array of calls on stdin and
prints one JSON array of outcomes. Arguments may carry markers:

- ``{"$fixture": "news.html"}``: the text of ``tests/fixtures/news.html``
- ``{"$model": "Turma", "fields": {...}}``: a ``sigaa.models`` dataclass
- ``{"$date": "2026-03-01"}``: a ``datetime.date``

Results are normalized the way the TypeScript side models them: dataclasses
become dicts, ``Decimal`` its ``str``, dates their ISO text, tuples and sets
lists, bytes ``{"$bytes": base64}``. A raised exception becomes
``{"error": {...}}`` with its class, message and stage.
"""
import base64
import dataclasses
import datetime
import decimal
import enum
import importlib
import json
import sys
from pathlib import Path

FIXTURES = Path(__file__).resolve().parents[1] / "fixtures"


def decode(value):
    if isinstance(value, list):
        return [decode(item) for item in value]
    if not isinstance(value, dict):
        return value
    if "$fixture" in value:
        return (FIXTURES / value["$fixture"]).read_text(encoding="utf-8")
    if "$model" in value:
        models = importlib.import_module("sigaa.models")
        return getattr(models, value["$model"])(**decode(value.get("fields", {})))
    if "$date" in value:
        return datetime.date.fromisoformat(value["$date"])
    return {key: decode(item) for key, item in value.items()}


def encode(value):
    if dataclasses.is_dataclass(value) and not isinstance(value, type):
        return {f.name: encode(getattr(value, f.name)) for f in dataclasses.fields(value)}
    if isinstance(value, decimal.Decimal):
        return str(value)
    if isinstance(value, enum.Enum):
        return encode(value.value)
    if isinstance(value, (datetime.date, datetime.datetime)):
        return value.isoformat()
    if isinstance(value, (bytes, bytearray)):
        return {"$bytes": base64.b64encode(bytes(value)).decode()}
    if isinstance(value, dict):
        return {str(key): encode(item) for key, item in value.items()}
    if isinstance(value, (set, frozenset)):
        return sorted(encode(item) for item in value)
    if isinstance(value, (list, tuple)):
        return [encode(item) for item in value]
    return value


def resolve(target):
    module_name, _, attribute = target.partition(":")
    value = importlib.import_module(module_name)
    for part in attribute.split("."):
        value = getattr(value, part)
    return value


def run(call):
    function = resolve(call["call"])
    try:
        result = function(*decode(call.get("args", [])), **decode(call.get("kwargs", {})))
    except Exception as exc:  # the outcome under test, reported not raised
        error = {"type": type(exc).__name__, "message": str(exc), "stage": getattr(exc, "stage", None)}
        if hasattr(exc, "feature"):
            error["feature"] = exc.feature
        if hasattr(exc, "fingerprint"):
            error["fingerprint"] = encode(exc.fingerprint)
        return {"error": error}
    return {"ok": encode(result)}


def main():
    calls = json.load(sys.stdin)
    json.dump([run(call) for call in calls], sys.stdout, ensure_ascii=False)


if __name__ == "__main__":
    main()
