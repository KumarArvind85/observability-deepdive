"""Build an Agensi skill ZIP with the runtime source."""

from pathlib import Path
import sys
from zipfile import ZIP_DEFLATED, ZipFile

root = Path(__file__).resolve().parent.parent
prefix = Path("playwright-agent-observability")
files = {
    prefix / "SKILL.md": root / "marketplace" / "playwright-agent-observability" / "SKILL.md",
    prefix / "LICENSE": root / "LICENSE",
}
runtime_files = [
    root / name
    for name in (
        "LICENSE",
        "README.md",
        "package.json",
        "package-lock.json",
        "tsconfig.json",
        "tsconfig.build.json",
        "python/pyproject.toml",
    )
]
node_sources = sorted((root / "src").rglob("*.ts"))
python_sources = sorted((root / "python" / "src" / "playwright_agent_observability").rglob("*.py"))
if not node_sources or not python_sources:
    raise SystemExit("Node or Python runtime source is missing")
for source in runtime_files + node_sources + python_sources:
    if source.is_symlink() or not source.is_file():
        raise SystemExit(f"Invalid runtime source file: {source}")
    files[prefix / "runtime" / source.relative_to(root)] = source

destination = Path(sys.argv[1])
destination.parent.mkdir(parents=True, exist_ok=True)
with ZipFile(destination, "w", compression=ZIP_DEFLATED) as archive:
    for target, source in files.items():
        archive.write(source, target.as_posix())
with ZipFile(destination) as archive:
    expected = {target.as_posix() for target in files}
    if set(archive.namelist()) != expected or archive.testzip() is not None:
        raise SystemExit("Skill archive contents or integrity check failed")
if destination.stat().st_size > 5_000_000:
    raise SystemExit("Skill archive exceeds the 5 MB agent upload limit")
print(f"Built {destination}")
