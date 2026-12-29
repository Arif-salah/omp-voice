"""Preload Phonon STT and Pokka TTS models with live JSONL progress events."""

from __future__ import annotations

import argparse
import json
import os
from pathlib import Path
import sys
import threading
from typing import Any

_SHARED_DIR = Path(__file__).resolve().parent
if str(_SHARED_DIR) not in sys.path:
    sys.path.insert(0, str(_SHARED_DIR))

from progress_hook import install_tqdm_progress_hook

_emit_lock = threading.Lock()


def emit(payload: dict[str, Any]) -> None:
    line = json.dumps(payload, ensure_ascii=False)
    with _emit_lock:
        try:
            sys.stdout.write(line + "\n")
            sys.stdout.flush()
        except OSError:
            pass


def main() -> int:
    parser = argparse.ArgumentParser(description="Preload omp-voice models")
    parser.add_argument(
        "--cache-dir",
        default=os.environ.get("OMP_VOICE_CACHE_DIR", str(Path.home() / ".omp" / "agent" / "cache" / "omp-voice")),
    )
    parser.add_argument("--stt", action="store_true", help="Preload Phonon-2.5 English STT model")
    parser.add_argument("--tts", choices=("pokka", "mini", "none"), default="none", help="Preload Pokka TTS variant")
    args = parser.parse_args()

    cache_dir = Path(args.cache_dir)
    hf_cache = cache_dir / "hf_cache"
    models_dir = cache_dir / "models"
    hf_cache.mkdir(parents=True, exist_ok=True)
    models_dir.mkdir(parents=True, exist_ok=True)

    os.environ["CUDA_VISIBLE_DEVICES"] = ""
    os.environ["HF_HOME"] = str(hf_cache)
    os.environ["HF_HUB_DISABLE_SYMLINKS_WARNING"] = "1"

    install_tqdm_progress_hook(emit)

    try:
        if args.stt:
            emit({"event": "stage", "stage": "stt", "detail": "Preparing Phonon-2.5 English (158 MB)..."})
            import fermion

            fermion.load_speech("phonon-2.5-en", quiet=True)
            emit({"event": "stage_done", "stage": "stt", "detail": "Phonon-2.5 English ready"})

        if args.tts in ("pokka", "mini"):
            label = "Pokka Mini (162 MB)" if args.tts == "mini" else "Full Pokka (497 MB)"
            local_name = "pokka-mini-q8" if args.tts == "mini" else "pokka-q8"
            local_dir = models_dir / local_name
            emit({"event": "stage", "stage": "tts", "detail": f"Preparing {label}..."})
            from pokka import PokkaTTS

            if local_dir.is_dir():
                os.environ["HF_HUB_OFFLINE"] = "1"
                PokkaTTS.from_pretrained(str(local_dir), backend="cpu")
            else:
                os.environ.pop("HF_HUB_OFFLINE", None)
                PokkaTTS.from_pretrained("bgub/pokka", variant=args.tts, backend="cpu")
            emit({"event": "stage_done", "stage": "tts", "detail": f"{label} ready"})

        emit({"event": "done"})
        return 0
    except KeyboardInterrupt:
        raise
    except BaseException as exc:
        emit({"event": "error", "message": f"{type(exc).__name__}: {exc}"})
        return 1


if __name__ == "__main__":
    raise SystemExit(main())
