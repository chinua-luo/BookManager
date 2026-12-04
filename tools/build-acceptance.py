#!/usr/bin/env python3
"""Build the isolated acceptance copy without pnpm shims or Node injection."""
from __future__ import annotations

import os
from pathlib import Path
import shutil
import subprocess
import sys
import tempfile


def build(project: Path, *, node: str | None = None) -> None:
    if not project.is_absolute():
        raise ValueError('验收项目必须为绝对路径。')
    project = project.resolve(strict=True)
    if not project.is_dir() or project == Path(project.anchor):
        raise ValueError('验收项目不可为文件系统根目录。')
    electron = (project / 'electron').resolve(strict=True)
    dependencies = (electron / 'node_modules').resolve(strict=True)
    if electron != project / 'electron' or dependencies != electron / 'node_modules':
        raise ValueError('项目和依赖必须是隔离副本内的目录。')
    vite = (dependencies / 'vite' / 'bin' / 'vite.js').resolve(strict=True)
    if not vite.is_relative_to(dependencies) or not vite.is_file():
        raise ValueError('Vite 入口必须在隔离依赖目录内。')
    executable = node or shutil.which('node')
    if not executable:
        raise ValueError('找不到本机 Node；请停止并检查依赖。')
    executable = str(Path(executable).resolve(strict=True))
    if not Path(executable).is_file() or not os.access(executable, os.X_OK):
        raise ValueError('Node 不可执行。')
    # No inherited NODE_PATH, NODE_OPTIONS, NODE_COMPILE_CACHE, npm config,
    # or HOME module fallback. The temporary HOME and TMPDIR are in the copy.
    with tempfile.TemporaryDirectory(prefix='.acceptance-build-', dir=project) as temporary:
        env = {'PATH': os.defpath, 'HOME': temporary, 'TMPDIR': temporary}
        subprocess.run([executable, str(vite), 'build'], cwd=electron, env=env, check=True)


def main() -> None:
    if len(sys.argv) != 2:
        raise SystemExit('用法：build-acceptance.py 绝对项目路径')
    try:
        build(Path(sys.argv[1]))
    except (OSError, ValueError, subprocess.CalledProcessError) as error:
        raise SystemExit(f'隔离构建失败：{error}') from None


if __name__ == '__main__': main()
