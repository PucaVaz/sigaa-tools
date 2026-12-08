"""Test-only wrapper: python_probe.py passes JSON, so document bytes arrive as base64."""
import base64

from sigaa.documents import validate_academic_document
from sigaa.institutions import get


def validate(kind, content_b64, content_type):
    content = base64.b64decode(content_b64)
    return validate_academic_document(kind, content, content_type, profile=get("ufpb").profile)
