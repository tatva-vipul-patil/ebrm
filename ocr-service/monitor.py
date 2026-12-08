"""CPU / RAM / GPU sampling around one OCR call, for the benchmark view.

    with ResourceMonitor() as mon:
        ...work...
    mon.summary()  # {"cpu_avg_pct": .., "ram_peak_mb": .., "gpu_util_peak_pct": .., ...}

psutil (CPU, RAM) and nvidia-ml-py (GPU) are optional: a missing one gives null values, never an error.
GPU numbers are for the whole card (Windows does not report per-process GPU memory reliably).
"""
from __future__ import annotations

import logging
import os
import threading
import time
from statistics import mean

log = logging.getLogger("ocr.monitor")

try:
    import psutil
except ImportError:  # pragma: no cover - optional
    psutil = None
    log.info("psutil not installed: CPU/RAM figures are off (pip install psutil)")

_nvml_lock = threading.Lock()
_nvml_handle = None
_nvml_tried = False


def _gpu_handle():
    """First NVIDIA GPU via NVML, or None. Initialised once per process."""
    global _nvml_handle, _nvml_tried
    with _nvml_lock:
        if not _nvml_tried:
            _nvml_tried = True
            try:
                import pynvml

                pynvml.nvmlInit()
                _nvml_handle = pynvml.nvmlDeviceGetHandleByIndex(0)
            except Exception as e:  # noqa: BLE001 - no GPU / no driver / package missing
                log.info("GPU figures off: %s (pip install nvidia-ml-py)", e)
        return _nvml_handle


def _mb(n: float) -> float:
    return round(n / 1024 / 1024, 1)


class ResourceMonitor:
    def __init__(self, interval_s: float = 0.1):
        self.interval_s = interval_s
        self._stop = threading.Event()
        self._thread: threading.Thread | None = None
        self._cpu: list[float] = []
        self._rss: list[int] = []
        self._gpu_util: list[int] = []
        self._gpu_mem: list[int] = []
        self._proc = psutil.Process() if psutil else None
        self._cores = os.cpu_count() or 1
        self._gpu = _gpu_handle()
        self._gpu_mem_before = 0
        self._t0 = 0.0
        self.seconds = 0.0

    def __enter__(self) -> "ResourceMonitor":
        if self._proc:
            self._proc.cpu_percent(None)  # first call primes the counter
        if self._gpu:
            self._gpu_mem_before = self._gpu_mem_used()
        self._t0 = time.perf_counter()
        self._thread = threading.Thread(target=self._run, name="resource-monitor", daemon=True)
        self._thread.start()
        return self

    def __exit__(self, *exc) -> None:
        self._stop.set()
        if self._thread:
            self._thread.join(timeout=2)
        self.seconds = time.perf_counter() - self._t0
        self._sample()  # at least one sample even for very short work

    def _gpu_mem_used(self) -> int:
        import pynvml

        return pynvml.nvmlDeviceGetMemoryInfo(self._gpu).used

    def _sample(self) -> None:
        try:
            if self._proc:
                # cpu_percent is per core (400 = four cores busy): scale to share of the whole machine.
                self._cpu.append(self._proc.cpu_percent(None) / self._cores)
                self._rss.append(self._proc.memory_info().rss)
            if self._gpu:
                import pynvml

                self._gpu_util.append(pynvml.nvmlDeviceGetUtilizationRates(self._gpu).gpu)
                self._gpu_mem.append(self._gpu_mem_used())
        except Exception as e:  # noqa: BLE001 - a failed sample must not fail the OCR request
            log.debug("sample failed: %s", e)

    def _run(self) -> None:
        while not self._stop.wait(self.interval_s):
            self._sample()

    def summary(self) -> dict:
        gpu_total = None
        if self._gpu:
            try:
                import pynvml

                gpu_total = _mb(pynvml.nvmlDeviceGetMemoryInfo(self._gpu).total)
            except Exception:  # noqa: BLE001
                pass
        return {
            "seconds": round(self.seconds, 3),
            "cpu_cores": self._cores,
            "cpu_avg_pct": round(mean(self._cpu), 1) if self._cpu else None,
            "cpu_peak_pct": round(max(self._cpu), 1) if self._cpu else None,
            "ram_peak_mb": _mb(max(self._rss)) if self._rss else None,
            "system_ram_total_mb": _mb(psutil.virtual_memory().total) if psutil else None,
            "gpu_util_avg_pct": round(mean(self._gpu_util), 1) if self._gpu_util else None,
            "gpu_util_peak_pct": max(self._gpu_util) if self._gpu_util else None,
            "gpu_mem_peak_mb": _mb(max(self._gpu_mem)) if self._gpu_mem else None,
            "gpu_mem_added_mb": _mb(max(self._gpu_mem) - self._gpu_mem_before) if self._gpu_mem else None,
            "gpu_mem_total_mb": gpu_total,
            "samples": len(self._cpu) or len(self._gpu_util),
        }
