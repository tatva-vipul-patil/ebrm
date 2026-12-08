"""Loaded models for non-production setups (chosen on the test page), least recently used first out.

Each entry is used by one request at a time (Paddle predictors are not thread-safe). A setup is loaded on its
first use; when more than `max_loaded` are loaded, the least recently used idle one is dropped and GPU memory is
given back. Production requests do not come here: they use the preloaded pool in main.py.
"""
from __future__ import annotations

import gc
import logging
import threading
import time
from collections import OrderedDict
from contextlib import contextmanager
from typing import Any, Callable, Hashable, Iterator

log = logging.getLogger("ocr.cache")


class _Entry:
    __slots__ = ("lock", "value")

    def __init__(self) -> None:
        self.lock = threading.Lock()
        self.value: Any = None


class ModelCache:
    def __init__(self, max_loaded: int = 2):
        self.max_loaded = max(1, max_loaded)
        self._entries: "OrderedDict[Hashable, _Entry]" = OrderedDict()
        self._guard = threading.Lock()

    @contextmanager
    def use(self, key: Hashable, loader: Callable[[], Any]) -> Iterator[tuple[Any, float]]:
        """Yields (loaded value, seconds spent loading it now; 0 when it was already loaded)."""
        with self._guard:
            entry = self._entries.get(key)
            if entry is None:
                entry = self._entries[key] = _Entry()
            self._entries.move_to_end(key)
        with entry.lock:
            load_s = 0.0
            if entry.value is None:
                t0 = time.perf_counter()
                entry.value = loader()
                load_s = time.perf_counter() - t0
                log.info("loaded %s in %.1fs", key, load_s)
                self._evict(keep=key)
            yield entry.value, load_s

    def _evict(self, keep: Hashable) -> None:
        freed = False
        with self._guard:
            loaded = [k for k, e in self._entries.items() if e.value is not None]
            for k in loaded[: max(0, len(loaded) - self.max_loaded)]:
                e = self._entries[k]
                if k == keep or not e.lock.acquire(blocking=False):
                    continue  # in use right now: try again on the next load
                try:
                    e.value = None
                    freed = True
                    log.info("unloaded %s", k)
                finally:
                    e.lock.release()
        if freed:
            free_gpu_memory()


def free_gpu_memory() -> None:
    gc.collect()
    try:
        import paddle

        if paddle.device.is_compiled_with_cuda():
            paddle.device.cuda.empty_cache()
    except Exception as e:  # noqa: BLE001
        log.debug("empty_cache failed: %s", e)
