#!/usr/bin/env python3
"""Create or verify a deterministic, content-addressed legacy-137 capsule manifest."""

from __future__ import annotations

import argparse
import hashlib
import json
import os
import stat
import sys
from pathlib import Path


def fail(message: str) -> None:
    raise SystemExit(message)


def digest(path: Path) -> str:
    value = hashlib.sha256()
    with path.open("rb", buffering=1024 * 1024) as source:
        for chunk in iter(lambda: source.read(1024 * 1024), b""):
            value.update(chunk)
    return value.hexdigest()


def safe_relative(path: Path, root: Path) -> str:
    relative = path.relative_to(root).as_posix()
    if not relative or relative.startswith("/") or "\n" in relative or "\r" in relative or "\0" in relative:
        fail("capsule contains an unsafe path")
    if any(part in ("", ".", "..") for part in relative.split("/")):
        fail("capsule contains a non-canonical path")
    return relative


def inventory(root: Path) -> tuple[list[dict[str, object]], dict[str, int]]:
    root = root.resolve(strict=True)
    root_stat = root.lstat()
    if not stat.S_ISDIR(root_stat.st_mode) or stat.S_ISLNK(root_stat.st_mode):
        fail("capsule root must be a real directory")
    if stat.S_IMODE(root_stat.st_mode) & 0o022:
        fail("capsule root must not be writable by group or other users")

    records: list[dict[str, object]] = []
    counts = {"files": 0, "directories": 0, "symlinks": 0, "bytes": 0}
    for current_root, directories, files in os.walk(root, topdown=True, followlinks=False):
        directories.sort()
        files.sort()
        base = Path(current_root)
        for name in directories + files:
            path = base / name
            info = path.lstat()
            mode = stat.S_IMODE(info.st_mode)
            relative = safe_relative(path, root)
            if stat.S_ISREG(info.st_mode):
                if info.st_nlink != 1:
                    fail(f"capsule contains a hard-linked file: {relative}")
                records.append({"path": relative, "type": "file", "mode": f"{mode:04o}", "size": info.st_size, "sha256": digest(path)})
                counts["files"] += 1
                counts["bytes"] += info.st_size
            elif stat.S_ISDIR(info.st_mode):
                records.append({"path": relative, "type": "directory", "mode": f"{mode:04o}"})
                counts["directories"] += 1
            elif stat.S_ISLNK(info.st_mode):
                target = os.readlink(path)
                if "\n" in target or "\r" in target or "\0" in target:
                    fail(f"capsule contains an unsafe symlink target: {relative}")
                resolved = path.resolve(strict=True)
                try:
                    resolved.relative_to(root)
                except ValueError:
                    fail(f"capsule symlink escapes the root: {relative}")
                records.append({"path": relative, "type": "symlink", "mode": f"{mode:04o}", "target": target})
                counts["symlinks"] += 1
            else:
                fail(f"capsule contains an unsupported filesystem object: {relative}")
    records.sort(key=lambda value: str(value["path"]))
    return records, counts


def encoded(records: list[dict[str, object]]) -> bytes:
    return b"".join(
        (json.dumps(record, sort_keys=True, separators=(",", ":"), ensure_ascii=False) + "\n").encode("utf-8")
        for record in records
    )


def main() -> None:
    parser = argparse.ArgumentParser()
    parser.add_argument("mode", choices=("create", "verify"))
    parser.add_argument("root", type=Path)
    parser.add_argument("manifest", type=Path)
    args = parser.parse_args()

    records, counts = inventory(args.root)
    content = encoded(records)
    tree_sha256 = hashlib.sha256(content).hexdigest()
    if args.mode == "create":
        flags = os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW
        descriptor = os.open(args.manifest, flags, 0o600)
        with os.fdopen(descriptor, "wb") as output:
            output.write(content)
    else:
        info = args.manifest.lstat()
        if not stat.S_ISREG(info.st_mode) or stat.S_ISLNK(info.st_mode) or info.st_nlink != 1:
            fail("manifest must be a regular single-link file")
        if args.manifest.read_bytes() != content:
            fail("capsule differs from its immutable tree manifest")

    print(json.dumps({"tree_sha256": tree_sha256, **counts}, sort_keys=True, separators=(",", ":")))


if __name__ == "__main__":
    main()
