"""Build a minimal Agensi skill ZIP; validate the skill with skills-ref first."""

from pathlib import Path
import sys
from zipfile import ZIP_DEFLATED, ZipFile

root = Path(__file__).resolve().parent.parent
skill = root / "marketplace" / "playwright-agent-observability" / "SKILL.md"
license_file = root / "LICENSE"
destination = Path(sys.argv[1])
destination.parent.mkdir(parents=True, exist_ok=True)
with ZipFile(destination, "w", compression=ZIP_DEFLATED) as archive:
    archive.write(skill, "playwright-agent-observability/SKILL.md")
    archive.write(license_file, "playwright-agent-observability/LICENSE")
with ZipFile(destination) as archive:
    expected = {"playwright-agent-observability/SKILL.md", "playwright-agent-observability/LICENSE"}
    if set(archive.namelist()) != expected or archive.testzip() is not None:
        raise SystemExit("Skill archive contents or integrity check failed")
if destination.stat().st_size > 5_000_000:
    raise SystemExit("Skill archive exceeds the 5 MB agent upload limit")
print(f"Built {destination}")
