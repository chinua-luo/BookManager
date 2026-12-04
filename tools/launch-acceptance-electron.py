#!/usr/bin/env python3
"""Launch an already-present isolated macOS Electron; never install/download."""
from __future__ import annotations

import os
from pathlib import Path
import sys


class AcceptanceLaunchError(ValueError):
    pass


def _directory(value: str | None) -> Path:
    if not value or not Path(value).is_absolute():
        raise AcceptanceLaunchError('验收模式要求三个绝对目录路径。')
    try:
        directory = Path(value).resolve(strict=True)
    except OSError as error:
        raise AcceptanceLaunchError('验收目录不存在或无法读取。') from error
    if not directory.is_dir() or directory == Path(directory.anchor):
        raise AcceptanceLaunchError('验收目录必须存在且不能是文件系统根目录。')
    return directory


def resolve_offline_electron(project: Path, env: dict[str, str], *, platform: str = sys.platform) -> Path:
    """Return the copied dependency executable only after conservative checks.

    Checks avoid Electron's npm CLI because its require() may auto-download.
    They do not prove code signature, completeness, architecture or GUI behavior.
    """
    if platform != 'darwin':
        raise AcceptanceLaunchError('此验收启动器仅支持 macOS。')
    forbidden = ('ELECTRON_RUN_AS_NODE', 'NODE_OPTIONS', 'PYTHONPATH', 'PYTHONHOME',
                 'BOOK_MANAGER_HOME', 'BOOKMANAGER_PYTHON')
    if any(env.get(name) for name in forbidden):
        raise AcceptanceLaunchError('请清除外部 Electron、Python 和书库覆盖环境变量后重试。')
    project = _directory(str(project))
    project_env = _directory(env.get('BOOKMANAGER_PROJECT_DIR'))
    library = _directory(env.get('BOOKMANAGER_DATA_HOME'))
    profile = _directory(env.get('BOOKMANAGER_ACCEPTANCE_USER_DATA'))
    if project != project_env:
        raise AcceptanceLaunchError('验收项目路径不匹配。')
    dirs = (project, library, profile)
    if any(a == b or a in b.parents or b in a.parents for i, a in enumerate(dirs) for b in dirs[i + 1:]):
        raise AcceptanceLaunchError('项目、书库和 profile 必须互不重叠。')
    electron_dir = (project / 'electron').resolve(strict=True)
    deps = (electron_dir / 'node_modules').resolve(strict=True)
    if electron_dir != project / 'electron' or deps != electron_dir / 'node_modules':
        raise AcceptanceLaunchError('项目和依赖目录必须为独立的本地副本。')
    try:
        package = (deps / 'electron').resolve(strict=True)
        if not package.is_relative_to(deps) or not package.is_dir():
            raise AcceptanceLaunchError('Electron 包不在独立依赖目录中。')
        marker_path = (package / 'path.txt').resolve(strict=True)
        if not marker_path.is_relative_to(deps) or not marker_path.is_file():
            raise AcceptanceLaunchError('Electron 运行时标识不在独立依赖目录中。')
        marker = marker_path.read_text(encoding='utf-8').strip()
        if marker != 'Electron.app/Contents/MacOS/Electron':
            raise AcceptanceLaunchError('Electron 运行时标识无效。')
        dist = package / 'dist'
        app = dist / 'Electron.app' / 'Contents'
        executable = (app / 'MacOS' / 'Electron').resolve(strict=True)
        required = [app / 'Info.plist',
                    app / 'Frameworks' / 'Electron Framework.framework' / 'Versions' / 'A' / 'Electron Framework',
                    app / 'Frameworks' / 'Electron Framework.framework' / 'Versions' / 'A' / 'Resources' / 'icudtl.dat']
        for component in [executable, *required]:
            resolved = component.resolve(strict=True)
            if not resolved.is_relative_to(deps) or not resolved.is_file():
                raise AcceptanceLaunchError('Electron 运行时文件无效或指向依赖目录之外。')
        if not os.access(executable, os.X_OK):
            raise AcceptanceLaunchError('Electron 运行时不可执行。')
        return executable
    except (OSError, UnicodeError) as error:
        raise AcceptanceLaunchError('离线 Electron 运行时不完整；请停止并准备完整的本地依赖副本，不要自动下载。') from error


def main() -> None:
    if len(sys.argv) != 2:
        raise SystemExit('用法：launch-acceptance-electron.py 绝对项目路径')
    try:
        executable = resolve_offline_electron(Path(sys.argv[1]), dict(os.environ))
    except (AcceptanceLaunchError, OSError) as error:
        raise SystemExit(str(error)) from None
    child_env = dict(os.environ)
    # Never let the Node/Electron loader inherit external resolution or coverage paths.
    for name in ('NODE_PATH', 'NODE_OPTIONS', 'NODE_COMPILE_CACHE', 'NODE_V8_COVERAGE'):
        child_env.pop(name, None)
    child_env['HOME'] = str(Path(child_env['BOOKMANAGER_ACCEPTANCE_USER_DATA']).resolve(strict=True))
    os.execve(str(executable), [str(executable), str(Path(sys.argv[1]).resolve() / 'electron')], child_env)


if __name__ == '__main__':
    main()
