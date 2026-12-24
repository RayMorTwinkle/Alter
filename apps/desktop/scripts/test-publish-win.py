"""Run locally with python -B apps/desktop/scripts/test-publish-win.py."""
import hashlib
import io
from pathlib import Path
import runpy
import tempfile
import unittest
from unittest.mock import patch

publish = runpy.run_path(str(Path(__file__).with_name("publish-win.py")))["publish"]


def release(version, data=b"installer", signer="A"):
    return {"version": version, "signer": signer * 40, "files": {"x64": {"exe": {
        "url": f"/gateway/desktop/files/Alter-{version}-x64.exe",
        "size": len(data), "sha256": hashlib.sha256(data).hexdigest()}}}}


class Publishing(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.folder = Path(temp.name) / "desktop"
        self.folder.mkdir()
        self.latest = self.folder / "latest-win-x64.json"
        self.mac = self.folder / "latest.json"
        self.mac.write_bytes(b"mac")
        publish(self.folder, release("0.1.9"), io.BytesIO(b"installer"))
        self.before = self.latest.read_bytes()

    def tearDown(self):
        self.assertEqual(self.mac.read_bytes(), b"mac")

    def test_reject_invalid_updates(self):
        for manifest, data in [(release("0.1.10"), b"cut"), (release("0.1.10"), b"corrupted"),
                               (release("0.1.9"), b"installer"), (release("0.1.8"), b"installer"),
                               (release("0.1.10", signer="B"), b"installer")]:
            with self.assertRaises(ValueError):
                publish(self.folder, manifest, io.BytesIO(data))
            self.assertEqual(self.latest.read_bytes(), self.before)
            self.assertFalse((self.folder / "Alter-0.1.10-x64.exe").exists())

    def test_retry_after_interrupted_manifest_swap(self):
        with patch("os.replace", side_effect=OSError("interrupted")), self.assertRaises(OSError):
            publish(self.folder, release("0.1.10"), io.BytesIO(b"installer"))
        with self.assertRaises(ValueError):
            publish(self.folder, release("0.1.10", b"changed"), io.BytesIO(b"changed"))
        self.assertEqual(self.latest.read_bytes(), self.before)
        publish(self.folder, release("0.1.10"), io.BytesIO(b"installer"))
        self.assertIn(b"0.1.10", self.latest.read_bytes())
        self.assertEqual((self.folder / "Alter-0.1.10-x64.exe").read_bytes(), b"installer")


if __name__ == "__main__":
    unittest.main()
