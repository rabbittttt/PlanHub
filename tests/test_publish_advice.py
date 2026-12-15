"""Exercise A's offline publisher with miniature, non-executable deliveries."""
import hashlib
import json
import platform
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest

SCRIPT = Path(__file__).resolve().parents[1] / "scripts" / "publish-advice.py"


def put(file, value):
    file.parent.mkdir(parents=True, exist_ok=True)
    data = (value if isinstance(value, str) else json.dumps(value)).encode()
    file.write_bytes(data)
    return hashlib.sha256(data).hexdigest()


class PublishAdviceTest(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name) / "打包 测试"
        self.cache = self.root / "config.local/publish-reference.json"
        self.sequence = 0

    def build(self, mode, requirements="table>=1", contract="original", app="forecast"):
        self.sequence += 1
        folder = self.root / f"release/planhub-20261215-110000-{self.sequence:03d}"
        files = {}
        if mode == 0:
            for name, content in {
                "runtime/python/python.exe": "not executable",
                "runtime/python/runtime.json": {
                    "schemaVersion": 1, "platform": "win32-x64",
                    "applicationRootEnvironment": "PLANHUB_PYTHON_APP_ROOT",
                    "pythonVersion": platform.python_version(), "distributions": {"table": "1.5"},
                },
                "runtime/python/Lib/site-packages/table-1.5.dist-info/METADATA": (
                    "Name: Table\nVersion: 1.5\nProvides-Extra: excel\n"
                    "Requires-Dist: reader ; extra == 'excel'\n"),
            }.items():
                files[name] = put(folder / name, content)
        put(folder / "delivery.json", {
            "schemaVersion": 2, "platform": "windows/amd64+linux/amd64",
            "runtimeMode": "included" if mode == 0 else "reuse", "complete": mode != 2,
            "applications": [app], "files": files, "contractHash": contract,
        })
        release = folder / "releases" / app
        put(release / "app-release.json", {"type": "static" if requirements is None else "service"})
        if requirements is not None:
            put(release / "payload/requirements.txt", requirements)
        return folder

    def advise(self, folder):
        return subprocess.run([sys.executable, "-I", "-B", "-X", "utf8", SCRIPT, folder, self.cache],
                              check=True, capture_output=True, encoding="utf-8").stdout

    def test_missing_dependency_after_cleaning_release(self):
        full = self.build(0)
        self.assertIn("已记录", self.advise(full))
        full.rename(self.root / "已移出")
        for mode in (1, 2):
            advice = self.advise(self.build(mode, "playwright>=1.50,<2"))
            self.assertIn(full.name, advice)
            self.assertIn("forecast", advice)
            self.assertIn("playwright", advice)
            self.assertIn("选 0", advice)

    def test_upgrade_finds_existing_inventory_and_preserves_latest_program(self):
        full = self.build(0)
        newer = self.build(1, contract="new")
        advice = self.advise(self.build(2, contract="new"))
        self.assertIn(full.name, advice)
        self.assertIn(newer.name, advice)
        self.assertIn("可沿用", advice)
        self.assertIn("选 1", self.advise(self.build(2, None, "other", "planhub")))
        self.assertIn("可沿用", self.advise(self.build(1, contract="other")))
        self.assertIn("可沿用", self.advise(self.build(2, contract="other")))

    def test_matches_versions_markers_and_transitive_extras(self):
        self.build(0)
        self.assertIn("可沿用", self.advise(self.build(2, 'table<2\nmissing; python_version < "2"')))
        self.assertIn("选 0", self.advise(self.build(2, "table>=2")))
        advice = self.advise(self.build(2, "table[excel]", contract="new"))
        self.assertIn("reader", advice)
        self.assertIn("选 0", advice)
        self.assertNotIn("选 1", advice)

    def test_unknown_or_damaged_reference_never_claims_compatibility(self):
        self.assertIn("无法判断", self.advise(self.build(2)))
        full = self.build(0)
        put(full / "runtime/python/runtime.json", {})
        result = self.advise(self.build(2))
        self.assertIn("校验失败", result)
        self.assertNotIn("可沿用", result)
        self.assertFalse(self.cache.exists())
