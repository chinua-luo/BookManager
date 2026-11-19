"""Prepare a source checkout without repeating unchanged installs or builds."""
from __future__ import annotations

import argparse
import hashlib
import json
import os
from pathlib import Path
import platform
import subprocess
import sys
import time
import venv

ROOT = Path(__file__).resolve().parent.parent
ELECTRON = ROOT / 'electron'
ENV = ROOT / '.venv'
STATE = ENV / 'bookmanager-bootstrap.json'
LOCK = ROOT / '.bookmanager-bootstrap.lock'
PNPM = 'pnpm@9.15.9'


def run(args, *, cwd=ROOT, capture=False):
    return subprocess.run(args, cwd=cwd, check=True, text=True,
                          stdout=subprocess.PIPE if capture else None).stdout


def digest(paths):
    h = hashlib.sha256()
    for root in paths:
        root = Path(root)
        if not root.exists():
            h.update(f'missing:{root.relative_to(ROOT)}\0'.encode())
            continue
        files = sorted(p for p in root.rglob('*') if p.is_file()) if root.is_dir() else [root]
        for p in files:
            h.update(str(p.relative_to(ROOT)).encode() + b'\0')
            with p.open('rb') as stream:
                for block in iter(lambda: stream.read(1024 * 1024), b''):
                    h.update(block)
            h.update(b'\0')
    return h.hexdigest()


def prepare(force=False):
    # mkdir is atomic; never remove another process's lock based on elapsed time.
    for _ in range(600):
        try:
            LOCK.mkdir()
            break
        except FileExistsError:
            time.sleep(.1)
    else:
        raise RuntimeError(f'等待初始化锁超时；请检查其他启动进程及 {LOCK}')
    try:
        if not ENV.exists():
            venv.create(ENV, with_pip=True)
        python = ENV / ('Scripts/python.exe' if os.name == 'nt' else 'bin/python')
        if not python.is_file():
            raise RuntimeError('现有虚拟环境不可用；请检查 .venv，程序不会自动覆盖。')
        try:
            state = json.loads(STATE.read_text(encoding='utf-8'))
        except (OSError, ValueError):
            state = {}
        req = digest([ROOT / 'requirements.txt'])
        version = run([str(python), '--version'], capture=True).strip()
        inventory = [str(python), '-c', "import importlib.metadata as m, importlib.util as u, json; print(json.dumps({'packages': sorted((d.metadata['Name'], d.version) for d in m.distributions()), 'pypdf': u.find_spec('pypdf') is not None}, ensure_ascii=True))"]
        installed_packages = run(inventory, capture=True)
        available = json.loads(installed_packages)['pypdf']
        pykey = hashlib.sha256((req + version + installed_packages).encode()).hexdigest()
        if state.get('python') != pykey or not available:
            print('安装 Python 依赖…', flush=True)
            install = [str(python), '-m', 'pip', 'install']
            if not available:
                install.append('--force-reinstall')
            run([*install, '-r', str(ROOT / 'requirements.txt')])
            run([str(python), '-m', 'pip', 'check'])
            installed_packages = run(inventory, capture=True)
            if not json.loads(installed_packages)['pypdf']:
                raise RuntimeError('Python 依赖安装后仍无法加载 pypdf。')
            pykey = hashlib.sha256((req + version + installed_packages).encode()).hexdigest()
        node = run(['node', '--version'], capture=True).strip()
        major, minor, *_ = (int(x) for x in node.lstrip('v').split('.'))
        if (major, minor) < (22, 12):
            raise RuntimeError('需要 Node.js 22.12 或更新版本。')
        depkey = digest([ELECTRON / 'package.json', ELECTRON / 'pnpm-lock.yaml',
                         ELECTRON / 'pnpm-workspace.yaml', ELECTRON / '.npmrc'])
        depkey += f'|{platform.system()}|{platform.machine()}|{node}|{PNPM}'
        binary = ELECTRON / 'node_modules' / '.bin' / ('electron.cmd' if os.name == 'nt' else 'electron')
        vite = ELECTRON / 'node_modules' / 'vite' / 'bin' / 'vite.js'
        npx = 'npx.cmd' if os.name == 'nt' else 'npx'
        installed = state.get('deps') != depkey or not binary.is_file() or not vite.is_file()
        if installed:
            print('安装前端依赖…', flush=True)
            run([npx, '--yes', PNPM, 'install', '--frozen-lockfile'], cwd=ELECTRON)
        if not binary.is_file() or not vite.is_file():
            raise RuntimeError('前端依赖不完整；请检查安装输出。')
        # Renderer imports shared modules from the Electron root as well as src.
        source = digest([ELECTRON / 'src', *sorted(ELECTRON.glob('*.mjs')),
                         ELECTRON / 'package.json', ELECTRON / 'pnpm-lock.yaml']) + depkey
        dist = ELECTRON / 'dist'
        if force or installed or state.get('source') != source or not (dist / 'index.html').is_file() or state.get('output') != digest([dist]):
            print('构建前端…', flush=True)
            run(['node', str(vite), 'build'], cwd=ELECTRON)
        if not (dist / 'index.html').is_file():
            raise RuntimeError('前端构建未生成入口文件。')
        result = {'python': pykey, 'deps': depkey, 'source': source, 'output': digest([dist])}
        temp = STATE.with_suffix('.tmp')
        temp.write_text(json.dumps(result), encoding='utf-8')
        os.replace(temp, STATE)
        return python, binary
    finally:
        LOCK.rmdir()


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument('--setup-only', action='store_true')
    parser.add_argument('--rebuild', action='store_true')
    args = parser.parse_args()
    try:
        python, electron = prepare(args.rebuild)
        if not args.setup_only:
            env = dict(os.environ, BOOKMANAGER_PYTHON=str(python), BOOKMANAGER_PROJECT_DIR=str(ROOT))
            return subprocess.run([str(electron), '.'], cwd=ELECTRON, env=env).returncode
        return 0
    except (OSError, ValueError, RuntimeError, subprocess.CalledProcessError) as exc:
        print(f'初始化失败：{exc}', file=sys.stderr)
        return 1


if __name__ == '__main__':
    sys.exit(main())
