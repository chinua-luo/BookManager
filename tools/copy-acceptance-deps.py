#!/usr/bin/env python3
"""Copy local Electron dependencies for isolated desktop acceptance."""
import argparse
import os
from pathlib import Path
import shutil


def copy_dependencies(source: Path, destination: Path) -> None:
    source = source.resolve(strict=True)
    destination = destination.resolve()
    if not source.is_dir() or source == destination or source in destination.parents or destination in source.parents:
        raise ValueError('source and destination must be separate directories')
    # Never merge with an existing tree, and do not hard-link to the source.
    shutil.copytree(source, destination, symlinks=True, copy_function=shutil.copy2)
    for directory, dirs, files in os.walk(destination, followlinks=False):
        for name in dirs + files:
            entry = Path(directory) / name
            if entry.is_symlink():
                target = entry.resolve(strict=False)
                if not target.is_relative_to(destination):
                    raise ValueError('dependency copy contains an external link; do not build it')


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('source', type=Path)
    parser.add_argument('destination', type=Path)
    args = parser.parse_args()
    copy_dependencies(args.source, args.destination)


if __name__ == '__main__':
    main()
