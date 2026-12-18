import hashlib
import io
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

import curl_vendor as vendor


class VendorTests(unittest.TestCase):
    def setUp(self):
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        self.root = Path(folder.name)
        self.archive = self.root / vendor.ARCHIVE
        self.data = b"fixture"
        self.archive.write_bytes(self.data)
        self.enterContext(patch.object(vendor, "SHA256", hashlib.sha256(self.data).hexdigest()))

    @staticmethod
    def fake_build(data, work, prefix):
        for name in ("COPYING", "include/curl/curl.h", "lib/" + vendor.LIB):
            path = prefix / name
            path.parent.mkdir(parents=True, exist_ok=True)
            path.write_bytes(data)

    def test_bad_local_archive_stops_before_extraction(self):
        self.archive.write_bytes(b"fixturf")
        with patch.object(vendor, "build") as build, self.assertRaisesRegex(ValueError, "SHA-256"):
            vendor.ensure(self.root)
        build.assert_not_called()

    def test_bad_download_never_cached(self):
        with tempfile.TemporaryDirectory() as empty:
            with patch("urllib.request.urlopen", return_value=io.BytesIO(b"bad")):
                with self.assertRaisesRegex(ValueError, "SHA-256"):
                    vendor.source(Path(empty))
            self.assertEqual(list(Path(empty).iterdir()), [])

    def test_stale_pic_stamp_and_cached_header_damage(self):
        old = self.root / "curl"
        self.fake_build(b"old", None, old)
        (old / ".built_pic").write_text("curl-8.11.1-pic")
        with patch.object(vendor, "build", side_effect=self.fake_build) as build:
            prefix = vendor.ensure(self.root)
            self.assertNotEqual(prefix, old)
            self.assertEqual(prefix, vendor.ensure(self.root))
            build.assert_called_once()
            (prefix / "include/curl/curl.h").write_bytes(b"changed")
            with self.assertRaisesRegex(ValueError, "Invalid curl cache"):
                vendor.ensure(self.root)

    def test_partial_build_does_not_poison_retry(self):
        with patch.object(vendor, "build", side_effect=RuntimeError):
            with self.assertRaises(RuntimeError):
                vendor.ensure(self.root)
        self.assertEqual(list(self.root.iterdir()), [self.archive])
        with patch.object(vendor, "build", side_effect=self.fake_build):
            prefix = vendor.ensure(self.root)
            (prefix / "lib" / vendor.LIB).write_bytes(b"damaged")
            with self.assertRaisesRegex(ValueError, "Invalid curl cache"):
                vendor.ensure(self.root)
