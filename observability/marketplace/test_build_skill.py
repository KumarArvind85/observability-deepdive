import subprocess
import sys
import tempfile
import unittest
from pathlib import Path
from zipfile import ZipFile


ROOT = Path(__file__).resolve().parent.parent
PREFIX = "playwright-agent-observability/"


class SkillArchiveTest(unittest.TestCase):
    def test_archive_contains_local_runtime_sources_only(self):
        with tempfile.TemporaryDirectory() as temp_dir:
            destination = Path(temp_dir) / "skill.zip"
            subprocess.run(
                [sys.executable, str(ROOT / "marketplace" / "build_skill.py"), str(destination)],
                check=True,
            )
            expected = {
                PREFIX + "SKILL.md": ROOT / "marketplace" / "playwright-agent-observability" / "SKILL.md",
                PREFIX + "LICENSE": ROOT / "LICENSE",
            }
            runtime_files = [
                ROOT / name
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
            runtime_files += sorted((ROOT / "src").rglob("*.ts"))
            runtime_files += sorted((ROOT / "python" / "src" / "playwright_agent_observability").rglob("*.py"))
            for source in runtime_files:
                expected[PREFIX + "runtime/" + source.relative_to(ROOT).as_posix()] = source

            with ZipFile(destination) as archive:
                self.assertEqual(set(archive.namelist()), set(expected))
                for name, source in expected.items():
                    self.assertEqual(archive.read(name), source.read_bytes(), name)
                self.assertNotIn(b"git clone", archive.read(PREFIX + "SKILL.md").lower())
                self.assertNotIn(b"git clone", archive.read(PREFIX + "runtime/README.md").lower())


if __name__ == "__main__":
    unittest.main()
