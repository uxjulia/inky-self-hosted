"""Child-process entry point for dictionary preparation."""

from __future__ import annotations

import json
import sys
from pathlib import Path

from .dictionary_prep import prepare_dictionary_zip


def main() -> int:
    if len(sys.argv) != 4:
        raise ValueError("expected source path, output directory, and result path")
    source_path = Path(sys.argv[1])
    output_dir = Path(sys.argv[2])
    result_path = Path(sys.argv[3])
    result_path.write_text(json.dumps(prepare_dictionary_zip(source_path, output_dir)))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
