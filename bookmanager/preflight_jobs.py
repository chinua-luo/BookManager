"""Bounded in-memory, read-only preview jobs; no store access or persistence."""
from __future__ import annotations

import json
import threading
import time
from collections import OrderedDict
from typing import Callable

from .import_preflight import PreflightCancelled, PreflightIncomplete, scan


class PreflightJobs:
    def __init__(self, scanner: Callable = scan, limit: int = 8):
        self.scanner = scanner
        self.limit = limit
        self.lock = threading.RLock()
        self.jobs: dict[str, dict] = {}
        self.retired: OrderedDict[str, None] = OrderedDict()

    def register(self, job_id: str, sources: list[str]) -> None:
        with self.lock:
            if job_id in self.jobs or job_id in self.retired or len(self.jobs) >= self.limit:
                raise ValueError('job_unavailable')
            if not sources or len(sources) > 100:
                raise ValueError('invalid_sources')
            self.jobs[job_id] = {'state': 'registered', 'sources': tuple(sources), 'cancel': False, 'releaseRequested': False, 'examined': 0, 'folderCount': 0, 'result': None, 'reason': None}

    def start(self, job_id: str) -> None:
        with self.lock:
            job = self.jobs[job_id]
            if job['state'] == 'cancelled': return
            if job['state'] != 'registered': raise ValueError('invalid_state')
            if job['cancel']:
                job.update(state='cancelled', sources=())
                return
            job['state'] = 'running'
            threading.Thread(target=self._run, args=(job_id,), daemon=True).start()

    def _run(self, job_id: str) -> None:
        with self.lock:
            sources = self.jobs[job_id]['sources']
        results = []; files = folders = 0
        deadline = time.monotonic() + 120
        def cancelled():
            if time.monotonic() > deadline: raise PreflightIncomplete('time_limit')
            with self.lock: return self.jobs[job_id]['cancel']
        try:
            for source in sources:
                if cancelled(): raise PreflightCancelled()
                def update(count, dirs):
                    if files + count > 10_000: raise PreflightIncomplete('file_limit')
                    if folders + dirs > 5_000: raise PreflightIncomplete('folder_limit')
                    if time.monotonic() > deadline: raise PreflightIncomplete('time_limit')
                    with self.lock:
                        self.jobs[job_id].update(examined=files + count, folderCount=folders + dirs)
                result = self.scanner(source, cancelled=cancelled, progress=update)
                files += result['examined']; folders += result['folderCount']; results.append(result)
                if files > 10_000: raise PreflightIncomplete('file_limit')
                if folders > 5_000: raise PreflightIncomplete('folder_limit')
                if len(json.dumps(results, ensure_ascii=True)) > 4 * 1024 * 1024: raise PreflightIncomplete('result_limit')
            with self.lock:
                job = self.jobs[job_id]
                if job['cancel']: raise PreflightCancelled()
                job.update(state='done', result=results, sources=())
        except PreflightCancelled:
            with self.lock: self.jobs[job_id].update(state='cancelled')
        except PreflightIncomplete as exc:
            reason = str(exc) if str(exc) in {'file_limit', 'folder_limit', 'result_limit', 'archive_limit', 'byte_limit', 'member_limit', 'time_limit', 'unsupported_platform', 'read_error'} else 'read_error'
            with self.lock: self.jobs[job_id].update(state='failed', reason=reason)
        except Exception:
            with self.lock: self.jobs[job_id].update(state='failed', reason='read_error')
        finally:
            with self.lock:
                job = self.jobs.get(job_id)
                if job is not None:
                    job['sources'] = ()
                    if job['releaseRequested']:
                        self._retire(job_id)

    def cancel(self, job_id: str) -> None:
        with self.lock:
            job = self.jobs[job_id]
            job['cancel'] = True
            if job['state'] == 'registered': job.update(state='cancelled', sources=())

    def snapshot(self, job_id: str) -> dict:
        with self.lock:
            job = self.jobs[job_id]
            return {'jobId': job_id, 'state': job['state'], 'examined': job['examined'], 'folderCount': job['folderCount'], 'totalFiles': None, 'result': job['result'], 'reason': job['reason']}

    def _retire(self, job_id: str) -> None:
        del self.jobs[job_id]
        self.retired[job_id] = None
        while len(self.retired) > 256: self.retired.popitem(last=False)

    def release(self, job_id: str) -> bool:
        with self.lock:
            job = self.jobs[job_id]
            if job['state'] == 'running':
                job['cancel'] = True
                job['releaseRequested'] = True
                return False
            self._retire(job_id)
            return True
