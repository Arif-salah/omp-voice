"""Lightweight tqdm progress hook for streaming download progress as JSONL."""

from __future__ import annotations

import time
from typing import Any, Callable

_INSTALLED = False


def install_tqdm_progress_hook(emit_fn: Callable[[dict[str, Any]], None]) -> None:
    """Wrap tqdm.std.tqdm.update once per process so HF/fermion/pokka downloads
    emit throttled progress events without breaking native tqdm behavior."""
    global _INSTALLED
    if _INSTALLED:
        return
    try:
        from tqdm.std import tqdm as _tqdm
    except Exception:
        return

    _orig_update = _tqdm.update
    _last_emit: dict[int, float] = {}

    def _wrapped_update(self: Any, n: float = 1) -> Any:
        result = _orig_update(self, n)
        try:
            total = getattr(self, "total", None)
            if not total or total <= 0:
                return result
            cur = getattr(self, "n", 0) or 0
            unit = str(getattr(self, "unit", "") or "").lower()
            unit_scale = bool(getattr(self, "unit_scale", False))
            is_bytes = unit in ("b", "ib", "byte", "bytes") or unit_scale or total >= 1_048_576
            # Ignore tiny metadata file bars (< 256 KB).
            if is_bytes and total < 262_144:
                return result

            now = time.monotonic()
            key = id(self)
            prev = _last_emit.get(key, 0.0)
            done = cur >= total
            if not done and (now - prev) < 0.25:
                return result
            _last_emit[key] = now

            pct = max(0, min(100, int(round((cur / total) * 100))))
            desc = str(getattr(self, "desc", "") or "").strip().rstrip(":")
            if len(desc) > 28:
                desc = desc[:25] + "..."
            label = f"Downloading {desc}" if desc else "Downloading"

            if is_bytes and total >= 1_048_576:
                done_mb = cur / 1_048_576
                tot_mb = total / 1_048_576
                detail = f"{label} ({done_mb:.1f}/{tot_mb:.1f} MB)"
            elif is_bytes:
                done_kb = cur / 1024
                tot_kb = total / 1024
                detail = f"{label} ({done_kb:.0f}/{tot_kb:.0f} KB)"
            else:
                detail = f"{label} ({int(cur)}/{int(total)})"

            emit_fn({"event": "progress", "percent": pct, "detail": detail})
            if done:
                _last_emit.pop(key, None)
        except Exception:
            pass
        return result

    _tqdm.update = _wrapped_update  # type: ignore[method-assign]
    _INSTALLED = True
