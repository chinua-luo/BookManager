import json
import os
import sys

kind = sys.argv[1]
if kind not in ('file', 'directory'):
    raise SystemExit('invalid kind')
identity = os.fstat(3)
if kind == 'directory':
    fd = os.open('marker.txt', os.O_RDONLY | os.O_NOFOLLOW, dir_fd=3)
else:
    fd = os.dup(3)
try:
    marker = os.read(fd, 32).decode('ascii')
finally:
    os.close(fd)
print(json.dumps({'dev': identity.st_dev, 'ino': identity.st_ino, 'marker': marker}))
