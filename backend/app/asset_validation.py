"""Read-only validation of CrossInk source assets. Never writes to device storage."""
from __future__ import annotations

import struct
import zlib

MAX_ASSET_BYTES = 256 * 1024
HYPHENATION_CODES = frozenset(("fr", "de", "ru", "es", "it", "pl", "pt", "sv", "uk"))
_HEADER = struct.Struct("<4sB2sBBBHIII")


class AssetValidationError(ValueError):
    pass


def validate_hyphenation(data: bytes, code: str) -> None:
    """Validate CPHY v1, including every reachable serialized trie node.

    Header layout follows CrossInk's package_hyphenation.py; node decoding
    follows LiangHyphenation.cpp (level offsets include the removed four-byte
    root prefix). Memory and work are bounded by the 256 KiB source limit.
    """
    if code not in HYPHENATION_CODES:
        raise AssetValidationError("Unsupported hyphenation language.")
    if not _HEADER.size < len(data) <= MAX_ASSET_BYTES:
        raise AssetValidationError("Hyphenation pack size is invalid.")
    magic, version, identity, prefix, suffix, flags, reserved, root, size, crc = _HEADER.unpack_from(data)
    if (magic, version, identity, prefix, suffix, flags, reserved) != (
        b"CPHY", 1, code.encode("ascii"), 2, 2, 0, 0
    ):
        raise AssetValidationError("Hyphenation header does not match CPHY v1 and its catalog identity.")
    payload = data[_HEADER.size:]
    if size != len(payload) or root >= size:
        raise AssetValidationError("Hyphenation length or root offset is invalid.")
    if zlib.crc32(payload) != crc:
        raise AssetValidationError("Hyphenation CRC32 does not match.")
    _validate_trie(payload, root)


def _validate_trie(data: bytes, root: int) -> None:
    # Iterative DFS bounds traversal and detects cycles without Python recursion.
    state = bytearray(len(data))
    occupied = bytearray(len(data))
    levels: list[tuple[int, int]] = []
    stack = [(root, False, 1)]
    first_node = root
    heights: dict[int, int] = {}
    costs: dict[int, int] = {}
    children: dict[int, list[int]] = {}
    while stack:
        address, leaving, depth = stack.pop()
        if leaving:
            heights[address] = 1 + max((heights[t] for t in children[address]), default=0)
            costs[address] = 1 + sum(1 + costs[t] for t in children[address])
            if heights[address] > 160 or costs[address] > len(data) * 4:
                raise AssetValidationError("Hyphenation trie exceeds supported traversal limits.")
            state[address] = 2
            continue
        if not 0 <= address < len(data) or state[address] == 1:
            raise AssetValidationError("Hyphenation trie has an invalid or cyclic transition.")
        if state[address] == 2:
            continue
        state[address] = 1
        if depth > 160:
            raise AssetValidationError("Hyphenation trie exceeds the supported word depth.")
        first_node = min(first_node, address)
        pos = address

        def read_byte() -> int:
            nonlocal pos
            if pos >= len(data):
                raise AssetValidationError("Hyphenation trie node is truncated.")
            value = data[pos]
            pos += 1
            return value

        header = read_byte()
        stride = ((header >> 5) & 3) or 1
        count = header & 31
        if count == 31:
            count = read_byte()
        if header & 128:
            high, low = read_byte(), read_byte()
            offset = (high << 4 | low >> 4) - 4
            length = low & 15
            if offset < 0 or offset + length > address:
                raise AssetValidationError("Hyphenation trie level offset is invalid.")
            levels.append((offset, offset + length))
        end = pos + count * (1 + stride)
        if end > len(data) or any(occupied[address:end]):
            raise AssetValidationError("Hyphenation trie nodes overlap or are truncated.")
        if address == root and end != len(data):
            raise AssetValidationError("Hyphenation root must end at the payload boundary.")
        occupied[address:end] = b"\1" * (end - address)
        labels = data[pos:pos + count]
        if len(set(labels)) != count:
            raise AssetValidationError("Hyphenation trie contains duplicate transitions.")
        pos += count
        # Hypher uses an excess-2^23 encoding for three-byte deltas.
        targets = [address + (int.from_bytes(data[p:p + stride], "big") - (1 << 23)
                              if stride == 3 else int.from_bytes(data[p:p + stride], "big", signed=True))
                   for p in range(pos, end, stride)]
        if any(target < 0 or target >= address for target in targets):
            raise AssetValidationError("Hyphenation trie children must precede their parent.")
        children[address] = targets
        stack.append((address, True, depth))
        stack.extend((target, False, depth + 1) for target in targets)
    if not all(occupied[first_node:]):
        raise AssetValidationError("Hyphenation trie contains unreachable or unpartitioned node bytes.")
    if max((end for _, end in levels), default=0) != first_node:
        raise AssetValidationError("Hyphenation level tape does not end at the first node.")
    if any(any(occupied[start:end]) for start, end in levels):
        raise AssetValidationError("Hyphenation trie levels overlap node records.")
