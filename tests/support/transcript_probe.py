"""Test-only wrappers: python_probe.py passes JSON, so PDF bytes arrive as base64."""
import base64
from io import BytesIO

from pypdf import PdfReader

from sigaa.parsers.transcript import parse_cra_pdf as _parse_cra_pdf


def parse_cra_pdf(content_b64):
    return _parse_cra_pdf(base64.b64decode(content_b64))


def layout_text(content_b64):
    """Each page's text as parse_cra_pdf extracts it, before the CRA search."""
    reader = PdfReader(BytesIO(base64.b64decode(content_b64)), strict=False)
    return [page.extract_text(extraction_mode="layout") for page in reader.pages]
