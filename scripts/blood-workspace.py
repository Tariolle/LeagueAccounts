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
load its pictures again. motion.patch adds timed transitions and a blur behind modal overlays.
cleartype.patch draws text with ClearType where Windows does. scroll.patch scrolls by whole pixels, so
that text and thin lines keep their look and brightness while they move.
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


def compile_shaders(target: Path) -> None:
    """Compile the blur and the patched text shaders with the Windows SDK installed by the C++ Build Tools."""
    import winreg

    kits = r"SOFTWARE\Microsoft\Windows Kits\Installed Roots"
    try:
        with winreg.OpenKey(winreg.HKEY_LOCAL_MACHINE, kits, 0, winreg.KEY_READ | winreg.KEY_WOW64_32KEY) as key:
            root = Path(winreg.QueryValueEx(key, "KitsRoot10")[0])
        compiler = max((root / "bin").glob("10.*/x64/fxc.exe"), key=lambda p: tuple(map(int, p.parents[1].name.split("."))))
    except (FileNotFoundError, ValueError):
        sys.exit("Install the Windows SDK with fxc.exe in Visual Studio Build Tools to build the shaders.")
    blur, text = APP / "patches/blur.hlsl", target / "shaders.hlsl"
    for name, entry, model, source in (
        ("blur_vs", "vs", "vs_5_0", blur), ("blur_ps", "ps", "ps_5_0", blur),
        ("glyph_vs", "glyph_vs", "vs_5_0", text), ("glyph_fs", "glyph_fs", "ps_5_0", text),
    ):
        subprocess.run(
            [compiler, "/nologo", "/O3", "/T", model, "/E", entry, "/Vn", name,
             "/Fh", target / f"{name}.h", source], check=True,
        )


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
for patch in ("ui.patch", "pictures.patch", "motion.patch", "cleartype.patch", "scroll.patch"):
    subprocess.run(
        ["git", "apply", "--whitespace=nowarn", str(APP / "patches" / patch)],
        cwd=out / "pkg" / "ui", check=True, env={**os.environ, "GIT_CEILING_DIRECTORIES": str(out.parent)},
    )
if os.name == "nt":
    compile_shaders(out / "pkg/ui/win")
if "find_changes" not in (out / "pkg/ui/win/d3d12_win.c").read_text("utf-8"):
    sys.exit("app/patches/ui.patch was not applied")
(out / "workspace.blood").write_text(
    "Workspace { members: [" + ", ".join(f'"{m}"' for m in members) + "] }\n", "utf-8"
)
# The tests read the pages recorded for the Rust version's tests.
shutil.copytree(APP.parent / "tests" / "fixtures", out.parent / "tests" / "fixtures", dirs_exist_ok=True)
