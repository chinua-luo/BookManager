"""Loopback-only, fixed-asset preview; never serves arbitrary filesystem paths."""
import os
from pathlib import Path
import stat
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

ROOT = Path(__file__).resolve().parents[2]
ASSETS = {
    '/': ('tools/stage3-review-preview/index.html', 'text/html; charset=utf-8'),
    '/preview.css': ('tools/stage3-review-preview/preview.css', 'text/css; charset=utf-8'),
    '/preview.js': ('tools/stage3-review-preview/preview.js', 'text/javascript; charset=utf-8'),
    '/electron/src/stage3-review.js': ('electron/src/stage3-review.js', 'text/javascript; charset=utf-8'),
    '/electron/src/folder-targets.js': ('electron/src/folder-targets.js', 'text/javascript; charset=utf-8'),
}
MAX_ASSET_BYTES = 1024 * 1024


def load_assets(root=ROOT):
    """Read only fixed files, without following symlinks in any path component."""
    if not hasattr(os, 'O_NOFOLLOW') or not hasattr(os, 'O_DIRECTORY') or os.open not in os.supports_dir_fd:
        raise RuntimeError('Secure preview requires openat, O_NOFOLLOW and O_DIRECTORY')
    flags = os.O_RDONLY | os.O_NOFOLLOW
    root_fd = os.open(root, flags | os.O_DIRECTORY)
    assets = {}
    try:
        for url, (relative, mime) in ASSETS.items():
            current = os.dup(root_fd)
            try:
                parts = relative.split('/')
                for part in parts[:-1]:
                    next_fd = os.open(part, flags | os.O_DIRECTORY, dir_fd=current)
                    os.close(current)
                    current = next_fd
                fd = os.open(parts[-1], flags | getattr(os, 'O_NONBLOCK', 0), dir_fd=current)
                with os.fdopen(fd, 'rb') as source:
                    if not stat.S_ISREG(os.fstat(source.fileno()).st_mode):
                        raise ValueError('Preview asset must be a regular file')
                    content = source.read(MAX_ASSET_BYTES + 1)
                    if len(content) > MAX_ASSET_BYTES:
                        raise ValueError('Preview asset exceeds size limit')
                assets[url] = (content, mime)
            finally:
                os.close(current)
    finally:
        os.close(root_fd)
    return assets


def make_handler(assets):
    class Handler(BaseHTTPRequestHandler):
        def do_GET(self):
            asset = assets.get(self.path)
            if asset is None:
                self.send_error(404)
                return
            content, mime = asset
            self.send_response(200)
            self.send_header('Content-Type', mime)
            self.send_header('Content-Length', str(len(content)))
            self.send_header('X-Content-Type-Options', 'nosniff')
            self.send_header('Content-Security-Policy', "default-src 'none'; script-src 'self'; style-src 'self'; base-uri 'none'; form-action 'none'")
            self.end_headers()
            self.wfile.write(content)

    return Handler


def main():
    assets = load_assets()
    with ThreadingHTTPServer(('127.0.0.1', 8765), make_handler(assets)) as server:
        print('Preview: http://127.0.0.1:8765/ (Ctrl-C to stop)', flush=True)
        try:
            server.serve_forever()
        except KeyboardInterrupt:
            pass


if __name__ == '__main__':
    main()
