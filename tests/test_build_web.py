"""Cross-process regression tests for the browser build's shared cache/staging."""
import base64
import importlib.util
import multiprocessing
import os
import sys
import tempfile
import time
import traceback
import unittest
from pathlib import Path
from unittest.mock import patch

SCRIPT = Path(__file__).resolve().parents[1] / "scripts" / "build-web.py"


def load_build():
    spec = importlib.util.spec_from_file_location("build_web", SCRIPT)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


def worker(cache, results, start):
    build = load_build()
    build.UI_WEB_CACHE = Path(cache)
    calls = []

    def download(args):
        calls.append(args[2])
        time.sleep(0.02)
        return base64.b64encode(b"verified fixture")

    with patch.object(build.subprocess, "check_output", side_effect=download):
        start.wait()
        try:
            root = build.ensure_ui_web()
            results.put((len(calls), build.ui_web_complete(root)))
        except Exception:
            results.put(traceback.format_exc())


class BuildIsolationTest(unittest.TestCase):
    def test_explicit_tool_skips_mise(self):
        build = load_build()
        with patch.dict(os.environ, {"BLOOD_WEB_COMPILER": sys.executable}):
            with patch.object(build, "find_mise_tool", side_effect=AssertionError("mise called")):
                resolved = build.find_tool("BLOOD_WEB_COMPILER", "unused", "unused.exe")
                self.assertTrue(Path(resolved).samefile(sys.executable))

    def test_missing_explicit_tool_fails_clearly(self):
        build = load_build()
        with tempfile.TemporaryDirectory() as temp:
            with patch.dict(os.environ, {"BLOOD_WEB_COMPILER": str(Path(temp) / "missing")}):
                with self.assertRaisesRegex(SystemExit, "BLOOD_WEB_COMPILER"):
                    build.find_tool("BLOOD_WEB_COMPILER", "unused", "unused.exe")

    def test_cache_rename_recovers_from_a_transient_windows_denial(self):
        build = load_build()
        denied = PermissionError("cache directory busy")
        denied.winerror = 5
        with tempfile.TemporaryDirectory() as temp:
            source, target = Path(temp) / "staging", Path(temp) / "cache"
            source.mkdir()
            rename = source.rename
            attempts = iter([denied, None])

            def busy_once(destination):
                error = next(attempts)
                if error:
                    raise error
                return rename(destination)

            with patch.object(Path, "rename", side_effect=busy_once):
                build.publish_cache(source, target)
            self.assertTrue(target.is_dir())
            with patch.object(Path, "rename", side_effect=denied), patch.object(build.time, "sleep"):
                with self.assertRaises(PermissionError):
                    build.publish_cache(target, source)

    # Good test: caught WinError 5 during publication on Windows.
    def test_concurrent_cache_publication(self):
        with tempfile.TemporaryDirectory() as temp:
            cache = Path(temp) / "pkg"
            cache.mkdir()
            (cache / "partial").write_text("interrupted old cache")
            ctx = multiprocessing.get_context("spawn")
            results, start = ctx.Queue(), ctx.Event()
            children = [ctx.Process(target=worker, args=(str(cache), results, start)) for _ in range(3)]
            try:
                for child in children:
                    child.start()
                start.set()
                values = [results.get(timeout=30) for _ in children]
                for value in values:
                    if isinstance(value, str):
                        self.fail(value)
                self.assertEqual(sorted(values), [(0, True), (0, True), (len(load_build().UI_WEB_FILES), True)])
                self.assertFalse((cache / "partial").exists())
            finally:
                for child in children:
                    child.join(timeout=5)
                    if child.is_alive():
                        child.terminate()
                        child.join()
            self.assertTrue(all(child.exitcode == 0 for child in children))

    def test_complete_cache_is_not_refetched_or_removed(self):
        build = load_build()
        with tempfile.TemporaryDirectory() as temp:
            build.UI_WEB_CACHE = Path(temp) / "pkg"
            for rel in build.UI_WEB_FILES:
                path = build.UI_WEB_CACHE / rel
                path.parent.mkdir(parents=True, exist_ok=True)
                path.write_bytes(b"old")
            with patch.object(build.subprocess, "check_output", side_effect=AssertionError("cache refetched")):
                self.assertEqual(build.ensure_ui_web(), build.UI_WEB_CACHE)
            self.assertTrue(all((build.UI_WEB_CACHE / rel).read_bytes() == b"old" for rel in build.UI_WEB_FILES))

    def test_build_uses_new_stage_and_cleans_up_on_error(self):
        build = load_build()
        seen = []

        def fake_build(stage, cache, *, run_tests):
            self.assertTrue(stage.is_dir())
            seen.append(stage)
            if len(seen) == 1:
                raise RuntimeError("fixture failure")

        with patch.object(build, "ensure_ui_web", return_value=Path("unused")), patch.object(build, "build", side_effect=fake_build):
            with self.assertRaises(RuntimeError):
                build.main()
            build.main()
        self.assertNotEqual(seen[0], seen[1])
        self.assertTrue(all(not stage.exists() for stage in seen))


if __name__ == "__main__":
    unittest.main()
