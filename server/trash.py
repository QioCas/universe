"""Move files to the desktop trash and back (freedesktop.org Trash specification 1.0)."""

from __future__ import annotations

import datetime as dt
import os
import shutil
from pathlib import Path
from urllib.parse import quote


def move_to_trash(src: Path, trash_dir: Path, original: Path | None = None) -> str:
    """Move src into the trash without overwriting anything there; returns its name in the trash.

    `original`: where the desktop puts it back, if src is only a copy.
    """
    files, info = trash_dir / "files", trash_dir / "info"
    for folder in (trash_dir, files, info):
        folder.mkdir(parents=True, exist_ok=True, mode=0o700)
    record = (
        "[Trash Info]\n"
        f"Path={quote(str((original or src).resolve()))}\n"
        f"DeletionDate={dt.datetime.now().strftime('%Y-%m-%dT%H:%M:%S')}\n"
    )
    counter = 1
    while True:
        name = src.name if counter == 1 else f"{src.stem}.{counter}{src.suffix}"
        counter += 1
        info_path = info / f"{name}.trashinfo"
        try:
            # Creating the info file first reserves the name, as the specification asks.
            fd = os.open(info_path, os.O_CREAT | os.O_EXCL | os.O_WRONLY, 0o600)
        except FileExistsError:
            continue
        with os.fdopen(fd, "w", encoding="utf-8") as fh:
            fh.write(record)
        if os.path.lexists(files / name):
            info_path.unlink()
            continue
        try:
            shutil.move(src, files / name)
        except OSError:
            info_path.unlink(missing_ok=True)
            raise
        return name


def trashed_path(name: str, trash_dir: Path, original: Path) -> Path | None:
    """The file in the trash, if it is still the one that came from `original`."""
    path = trash_dir / "files" / name
    try:
        record = (trash_dir / "info" / f"{name}.trashinfo").read_text(encoding="utf-8")
    except (OSError, ValueError):
        return None
    return path if os.path.lexists(path) and f"Path={quote(str(original.resolve()))}" in record.splitlines() else None


def forget(name: str, trash_dir: Path) -> None:
    """Drop the info file after the trashed file has been moved back."""
    (trash_dir / "info" / f"{name}.trashinfo").unlink(missing_ok=True)
