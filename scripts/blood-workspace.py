"""Prepares a folder in which Blood can build and test the app: `python scripts/blood-workspace.py OUT`.

Blood compiles a downloaded package's C files under stricter rules than those of a package
of the same workspace, and refuses the interface package's own files on Windows. So the packages
that app/package.lock names, downloaded and checked by `blood pkg update`, are laid beside the app
as members of one workspace. Their package descriptions are adapted, and app/patches/ui.patch
makes the interface package redraw only the part of the window that changed: it draws everything
again for each frame otherwise, which costs a lot of processor time without a graphics card. It also
copies pictures to the graphics card in groups and into memory made once, since a wait for each one
delays the window. It wakes on time for each frame of a 144 Hz screen (Windows' ordinary waits end on
steps of 15.6 ms), glides to where the mouse wheel scrolls instead of jumping there, shows a hand
over what can be clicked, passes on right clicks, and draws right-to-left text (such as Arabic) in
the right order. app/patches/pictures.patch lets the app notice that the graphics card was reset, to
load its pictures again.
"""

import json
import os
import re
import shutil
import subprocess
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
for name in re.findall(r'LockedDep \{\s*name: "([^"]+)"', (APP / "package.lock").read_text("utf-8")):
    info = subprocess.run(["blood", "pkg", "info", name, "--json"], cwd=APP, check=True, capture_output=True, encoding="utf-8")
    add(Path(json.loads(info.stdout)["cache_path"]), out / "pkg" / name)
    members.append(f"pkg/{name}")
# The ceiling keeps git from taking a repository around `out` for the one to patch.
for patch in ("ui.patch", "pictures.patch"):
    subprocess.run(
        ["git", "apply", "--whitespace=nowarn", str(APP / "patches" / patch)],
        cwd=out / "pkg" / "ui", check=True, env={**os.environ, "GIT_CEILING_DIRECTORIES": str(out.parent)},
    )
if "find_changes" not in (out / "pkg/ui/win/d3d12_win.c").read_text("utf-8"):
    sys.exit("app/patches/ui.patch was not applied")
(out / "workspace.blood").write_text(
    "Workspace { members: [" + ", ".join(f'"{m}"' for m in members) + "] }\n", "utf-8"
)
# The tests read the pages recorded for the Rust version's tests.
shutil.copytree(APP.parent / "tests" / "fixtures", out.parent / "tests" / "fixtures", dirs_exist_ok=True)
