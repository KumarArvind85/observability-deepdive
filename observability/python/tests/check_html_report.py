"""Verify the pytest-html attachment from the offline MCP integration run."""

import base64
import html
import json
from pathlib import Path
import re
import sys

report = html.unescape(Path(sys.argv[1]).read_text(encoding="utf-8"))
payloads = re.findall(r"data:text/plain;charset=utf-8;base64,([A-Za-z0-9+/=]+)", report)
attachments = [base64.b64decode(payload).decode("utf-8") for payload in payloads]
if any(secret in report or any(secret in attachment for attachment in attachments)
       for secret in ("private-task", "private-query", "local-result")):
    raise SystemExit("Synthetic private content leaked into the pytest-html report")

for attachment in attachments:
    if "tool.inspect_page" not in attachment:
        continue
    records = json.loads(attachment)
    if any(any(span.get("name") == "tool.inspect_page" and span.get("mcp") is True
               for span in record["spans"]) for record in records):
        print("Verified MCP observation and metadata-only pytest-html attachment")
        break
else:
    raise SystemExit("MCP observation missing from pytest-html attachment")
