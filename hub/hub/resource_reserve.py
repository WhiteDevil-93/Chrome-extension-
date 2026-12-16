"""Fail-closed admission checks for machines with protected AI resources."""

from __future__ import annotations

import ctypes
import os
import subprocess


def free_ram_gb() -> float:
    if os.name == "nt":
        class MemoryStatus(ctypes.Structure):
            _fields_ = [
                ("length", ctypes.c_ulong),
                ("memory_load", ctypes.c_ulong),
                ("total_phys", ctypes.c_ulonglong),
                ("avail_phys", ctypes.c_ulonglong),
                ("total_pagefile", ctypes.c_ulonglong),
                ("avail_pagefile", ctypes.c_ulonglong),
                ("total_virtual", ctypes.c_ulonglong),
                ("avail_virtual", ctypes.c_ulonglong),
                ("avail_extended_virtual", ctypes.c_ulonglong),
            ]

        status = MemoryStatus()
        status.length = ctypes.sizeof(MemoryStatus)
        if not ctypes.windll.kernel32.GlobalMemoryStatusEx(ctypes.byref(status)):
            raise OSError("GlobalMemoryStatusEx failed")
        return float(status.avail_phys) / (1024 ** 3)
    available = {}
    with open("/proc/meminfo", encoding="ascii") as handle:
        for line in handle:
            key, value = line.split(":", 1)
            available[key] = value.strip()
    return float(available["MemAvailable"].split()[0]) / (1024 ** 2)


def free_vram_gb() -> float:
    proc = subprocess.run(
        ["nvidia-smi", "--query-gpu=memory.free", "--format=csv,noheader,nounits"],
        capture_output=True,
        text=True,
        timeout=5,
        creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0),
    )
    if proc.returncode != 0:
        raise RuntimeError((proc.stderr or "nvidia-smi failed").strip())
    values = [int(line.strip()) for line in proc.stdout.splitlines() if line.strip()]
    if not values:
        raise RuntimeError("nvidia-smi returned no GPUs")
    return min(values) / 1024


def evaluate(config, *, ram_reader=None, vram_reader=None) -> dict:
    ram_reader = ram_reader or free_ram_gb
    vram_reader = vram_reader or free_vram_gb
    cfg = config or {}
    ram_required = float(cfg.get("ramFreeGB") or 0)
    vram_required = float(cfg.get("vramFreeGB") or 0)
    verdict = {
        "enabled": bool(cfg.get("enabled")),
        "allowed": True,
        "ramRequiredGB": ram_required,
        "vramRequiredGB": vram_required,
        "ramFreeGB": None,
        "vramFreeGB": None,
        "reasons": [],
    }
    if not verdict["enabled"]:
        return verdict
    if ram_required:
        try:
            verdict["ramFreeGB"] = round(float(ram_reader()), 2)
            if verdict["ramFreeGB"] < ram_required:
                verdict["reasons"].append("ram-reserved")
        except Exception:
            verdict["reasons"].append("ram-unknown")
    if vram_required:
        try:
            verdict["vramFreeGB"] = round(float(vram_reader()), 2)
            if verdict["vramFreeGB"] < vram_required:
                verdict["reasons"].append("vram-reserved")
        except Exception:
            verdict["reasons"].append("vram-unknown")
    verdict["allowed"] = not verdict["reasons"]
    return verdict
