"""Prepares a folder in which Blood can build and test the app: `python scripts/blood-workspace.py OUT`.

Blood 0.0.22 compiles a downloaded package's C files under stricter rules than those of a package
of the same workspace, and refuses the interface package's own files on Windows. So the packages
that app/package.lock names, downloaded and checked by `blood pkg fetch`, are laid beside the app
as members of one workspace. Their code is not changed, only their package descriptions.
"""

import re
import shutil
import sys
from pathlib import Path

APP = Path(__file__).resolve().parent.parent / "app"
out = Path(sys.argv[1]).resolve()


def as_member(text: str) -> str:
    """A package description whose dependencies are members of the same workspace."""
    text = re.sub(r"\n\s*test_deps: \[.*?\]\n(?=\s*[a-z}])", "\n", text, flags=re.S)
    text = re.sub(r"\n\s*batches: \[.*?\n?\s*\]\n(?=\s*[a-z}])", "\n", text, flags=re.S)
    text = re.sub(r", source: \.\w+( \{[^}]*\})?", "", text)
    return re.sub(r", allow_callbacks: \[[^]]*\]", "", text)


def add(source: Path, target: Path) -> None:
    shutil.copytree(source, target, ignore=shutil.ignore_patterns("*_tests.blood", ".blood"))
    description = target / "package.blood"
    description.write_text(as_member(description.read_text("utf-8")), "utf-8")


members = ["la"]
out.mkdir(parents=True)
(out / "la").mkdir()
shutil.copytree(APP / "src", out / "la" / "src")
shutil.copytree(APP / "assets", out / "la" / "assets")
(out / "la" / "package.blood").write_text(as_member((APP / "package.blood").read_text("utf-8")), "utf-8")
for package in sorted((APP / ".blood" / "pkgs").iterdir()):
    if not (package / "package.blood").is_file():
        continue
    name = re.search(r'name: "([^"]+)"', (package / "package.blood").read_text("utf-8")).group(1)
    add(package, out / "pkg" / name)
    members.append(f"pkg/{name}")
(out / "workspace.blood").write_text(
    "Workspace { members: [" + ", ".join(f'"{m}"' for m in members) + "] }\n", "utf-8"
)
# The tests read the pages recorded for the Rust version's tests.
shutil.copytree(APP.parent / "tests" / "fixtures", out.parent / "tests" / "fixtures", dirs_exist_ok=True)
