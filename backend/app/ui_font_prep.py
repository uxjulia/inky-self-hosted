"""Prepare standalone regular fonts for CrossInk's UI fallback picker."""

from __future__ import annotations

import json
import logging
import os
import shutil
import struct
import subprocess
import sys
import zipfile
from pathlib import Path

from .config import get_settings
from .heavy_work import HEAVY_WORK_LOCK
from .utils import safe_filename


MAX_UI_FONT_BYTES = 32 * 1024 * 1024


class UiFontPrepError(ValueError):
    pass


def _check_container(path: Path) -> str:
    """Apply the firmware's bounded SFNT preflight before decoding tables."""
    size = path.stat().st_size
    if not 0 < size <= MAX_UI_FONT_BYTES:
        raise UiFontPrepError("Choose a non-empty font file no larger than 32 MiB.")
    with path.open("rb") as source:
        header = source.read(12)
        if len(header) != 12 or header[:4] not in (b"OTTO", b"\x00\x01\x00\x00", b"true"):
            raise UiFontPrepError("Use a standalone static TTF or OTF font, not a collection or web font.")
        cff = header[:4] == b"OTTO"
        count = struct.unpack_from(">H", header, 4)[0]
        directory_end = 12 + count * 16
        if not count or directory_end > size:
            raise UiFontPrepError("The font's table directory is damaged.")
        tables: dict[bytes, int] = {}
        previous = b""
        for _ in range(count):
            tag, _, offset, length = struct.unpack(">4sIII", source.read(16))
            if tag <= previous or offset < directory_end or offset > size or length > size - offset:
                raise UiFontPrepError("The font contains invalid or duplicate tables.")
            previous = tag
            tables[tag] = length
        if any(tag in tables for tag in (b"fvar", b"gvar", b"CFF2")):
            raise UiFontPrepError("Variable fonts are not supported. Choose a static regular font.")
        required = {b"head": 54, b"maxp": 6 if cff else 32, b"cmap": 4, b"hhea": 36, b"hmtx": 4}
        required.update({b"CFF ": 1} if cff else {b"glyf": 1, b"loca": 4})
        if any(tables.get(tag, 0) < minimum for tag, minimum in required.items()):
            raise UiFontPrepError("This font does not contain supported static character outlines.")
    return "CFF" if cff else "TrueType"


def _coverage(font) -> tuple[set[int], set[tuple[int, int, str | None]]]:
    characters: set[int] = set()
    variations: set[tuple[int, int, str | None]] = set()
    for table in font["cmap"].tables:
        if table.isUnicode():
            characters.update(table.cmap)
        if table.format == 14:
            for selector, entries in table.uvsDict.items():
                variations.update((codepoint, selector, glyph) for codepoint, glyph in entries)
    return characters, variations


def _family_folder(name: str) -> str:
    # The firmware stores a family-folder name in a 64-byte C string.
    name = safe_filename(name, "UI Fallback Font").strip(" .")
    name = name.encode("utf-8")[:63].decode("utf-8", errors="ignore").rstrip(" .")
    reserved = {"CON", "PRN", "AUX", "NUL", *(f"COM{i}" for i in range(10)), *(f"LPT{i}" for i in range(10))}
    if not name or name.upper().split(".")[0] in reserved:
        return "UI Fallback Font"
    return name


def prepare_ui_font(source: Path, output_dir: Path) -> dict:
    from fontTools.ttLib import TTFont

    outline_format = _check_container(source)
    output_dir.mkdir(parents=True, exist_ok=True)
    original_bytes = source.stat().st_size
    output = output_dir / ("Regular.otf" if outline_format == "CFF" else "Regular.ttf")
    with TTFont(source, recalcTimestamp=False) as font:
        names = font["name"]
        family_name = names.getDebugName(1) or names.getBestFamilyName()
        if not family_name or len(family_name.encode("utf-8")) >= 64:
            raise UiFontPrepError("The font must have a family name shorter than 64 UTF-8 bytes.")
        weight = font["OS/2"].usWeightClass if "OS/2" in font else (700 if font["head"].macStyle & 1 else 400)
        italic = bool(font["OS/2"].fsSelection & 1) if "OS/2" in font else bool(font["head"].macStyle & 2)
        if weight >= 600 or italic:
            raise UiFontPrepError("Choose a regular font. A bold or italic file cannot be the required regular face.")
        before = _coverage(font)
        if not before[0]:
            raise UiFontPrepError("The font has no Unicode characters for the UI to display.")
        folder = _family_folder(family_name)
        notices = sorted({record.toUnicode() for record in names.names if record.nameID in (0, 13, 14)})
        if outline_format == "CFF":
            # Inline outline subroutines, keeping every glyph, hint, cmap, name,
            # and layout feature. The larger file can need less loader memory.
            font["CFF "].cff.desubroutinize()
            if "DSIG" in font:
                del font["DSIG"]  # A signature cannot remain valid after repacking.
            font.save(output)
        else:
            shutil.copyfile(source, output)

    if output.stat().st_size > MAX_UI_FONT_BYTES:
        raise UiFontPrepError("The prepared font exceeds CrossInk's 32 MiB UI fallback font limit. Try another static font.")
    _check_container(output)
    with TTFont(output) as prepared:
        if _coverage(prepared) != before:
            raise UiFontPrepError("Character coverage changed during preparation. No font was returned.")

    result = {
        "family": folder,
        "format": outline_format,
        "repacked": outline_format == "CFF",
        "original_bytes": original_bytes,
        "output_bytes": output.stat().st_size,
        "unicode_characters": len(before[0]),
        "variation_sequences": len(before[1]),
        "coverage_preserved": True,
        "device_verified": False,
        "filename": f"{folder}.ui-font.zip",
    }
    instructions = (
        f"Prepare UI Fallback Font: {folder}\n\n"
        "Copy the font's family folder into /.crosspoint/languages/fonts/ on the SD card.\n"
        "Font files directly in fonts are ignored. Keep one regular file per family folder;\n"
        "move any previous regular file out of that folder before installing this copy.\n"
        "Eject the SD card or exit USB Drive, then select the folder under\n"
        "Settings > System > Device > UI Fallback Font. Re-select it or restart after replacing a font.\n\n"
        "UI Fallback Font fills characters missing from the built-in font; it does not restyle\n"
        "ordinary supported text or change your reading font. Requires a supported\n"
        "PSRAM device, such as Picco, Sticky, X4 Classic, or X4 Pro.\n\n"
        "Character coverage was preserved. Device loading and appearance are not verified.\n"
        "CFF preparation can reduce loader memory use while making the file larger.\n"
        "It does not guarantee that every font fits the reader's available memory.\n\n"
        "The original upload was not modified. Original embedded names and notices\n"
        "are preserved; keep the font's original license and attribution files.\n"
    )
    with zipfile.ZipFile(output_dir / "prepared.zip", "w", zipfile.ZIP_DEFLATED) as archive:
        archive.write(output, f"{folder}/{output.name}")
        archive.writestr("INSTALL.txt", instructions)
        archive.writestr("font-info.json", json.dumps(result, ensure_ascii=False, indent=2))
        if notices:
            archive.writestr(f"{folder}/FONT-NOTICES.txt", "\n\n".join(notices) + "\n")
    output.unlink()
    return result


def prepare_ui_font_isolated(source: Path, output_dir: Path) -> dict:
    output_dir.mkdir(parents=True, exist_ok=True)
    result_path = output_dir / "result.json"
    command = (
        [sys.executable, "--prepare-ui-font-worker"]
        if getattr(sys, "frozen", False)
        else [sys.executable, "-m", "app.ui_font_prep"]
    )
    with HEAVY_WORK_LOCK:
        try:
            completed = subprocess.run(
                [*command, str(source), str(output_dir)],
                cwd=Path(__file__).resolve().parents[1],
                stdout=subprocess.DEVNULL,
                stderr=subprocess.DEVNULL,
                timeout=get_settings().ui_font_prepare_timeout_seconds,
                check=False,
                env=os.environ.copy(),
            )
        except subprocess.TimeoutExpired as exc:
            raise UiFontPrepError("Font preparation exceeded the time limit. Try a less complex static font.") from exc
    try:
        payload = json.loads(result_path.read_text())
    except (OSError, json.JSONDecodeError) as exc:
        raise UiFontPrepError("Font preparation could not finish. Try another static regular font.") from exc
    if not isinstance(payload, dict):
        raise UiFontPrepError("Font preparation returned an invalid result.")
    if completed.returncode or "error" in payload:
        raise UiFontPrepError(payload.get("error", "Font preparation could not finish."))
    if not (output_dir / "prepared.zip").is_file():
        raise UiFontPrepError("Font preparation did not produce a ZIP.")
    return payload


def worker_main(args: list[str]) -> int:
    if len(args) != 2:
        return 2
    source, output_dir = map(Path, args)
    logging.getLogger("fontTools").setLevel(logging.ERROR)
    try:
        payload = prepare_ui_font(source, output_dir)
    except UiFontPrepError as exc:
        payload = {"error": str(exc)}
    except Exception:
        payload = {"error": "Unable to read or prepare this font. It may be damaged or unsupported."}
    (output_dir / "result.json").write_text(json.dumps(payload))
    return 1 if "error" in payload else 0


if __name__ == "__main__":
    raise SystemExit(worker_main(sys.argv[1:]))
