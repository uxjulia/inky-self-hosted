import os
import sys
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from fastapi.testclient import TestClient

from app.config import get_settings


class OptimizerApiTests(unittest.TestCase):
    def setUp(self):
        self.tmpdir = tempfile.TemporaryDirectory(prefix="inky_optimizer_api_")
        self.root = Path(self.tmpdir.name)
        self.env = patch.dict(
            os.environ,
            {
                "INKY_DATABASE_URL": f"sqlite:///{self.root / 'inky.db'}",
                "INKY_DATA_DIR": str(self.root / "data"),
                "INKY_AUTH_USERNAME": "",
                "INKY_AUTH_PASSWORD": "",
            },
            clear=False,
        )
        self.env.start()
        get_settings.cache_clear()

    def tearDown(self):
        import app.db as db_module

        db_module.engine.dispose()
        self.env.stop()
        get_settings.cache_clear()
        self.tmpdir.cleanup()

    def test_invalid_uploaded_epub_returns_a_clear_client_error(self):
        from app.main import app

        with TestClient(app) as client:
            response = client.post(
                "/api/optimizer/epub",
                files={"file": ("not-a-book.epub", b"This is not a ZIP archive.", "application/epub+zip")},
            )

        self.assertEqual(response.status_code, 400, response.text)
        self.assertEqual(response.json()["detail"], "invalid EPUB: the file is not a complete EPUB archive")


if __name__ == "__main__":
    unittest.main()
