from __future__ import annotations

import os
import sys


def main() -> None:
    if sys.argv[1:2] == ["--prepare-ui-font-worker"]:
        from app.ui_font_prep import worker_main

        raise SystemExit(worker_main(sys.argv[2:]))

    import uvicorn
    from app.main import app

    port = int(os.environ.get("INKY_DESKTOP_API_PORT", "18131"))
    uvicorn.run(app, host="127.0.0.1", port=port, log_level="info", access_log=False)


if __name__ == "__main__":
    main()
