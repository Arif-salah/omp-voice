"""Standalone CLI transcriber for Phonon-2.5 English (e.g. omp-telegram transcribeCommand).

Uses the warm phonon-stt worker over localhost IPC when available (~0.3s),
and falls back to loading Phonon-2.5 directly on CPU otherwise.
Reads .oga/.ogg Opus, .wav, .flac, etc. natively via soundfile (no ffmpeg needed).
"""

from __future__ import annotations

import json
import math
import os
from pathlib import Path
import sys
import urllib.request

CACHE_DIR = Path(
    os.environ.get("OMP_VOICE_CACHE_DIR", str(Path.home() / ".omp" / "agent" / "cache" / "omp-voice"))
)
os.environ["CUDA_VISIBLE_DEVICES"] = ""
os.environ.setdefault("HF_HOME", str(CACHE_DIR / "hf_cache"))
os.environ.setdefault("HF_HUB_DISABLE_SYMLINKS_WARNING", "1")

SAMPLE_RATE = 16_000


def _try_ipc(audio_path: str) -> str | None:
    ipc_file = CACHE_DIR / "stt-ipc.json"
    if not ipc_file.is_file():
        return None
    try:
        meta = json.loads(ipc_file.read_text(encoding="utf-8"))
        port = int(meta["port"])
        token = str(meta["token"])
        body = json.dumps({"path": audio_path}).encode("utf-8")
        req = urllib.request.Request(
            f"http://127.0.0.1:{port}/transcribe",
            data=body,
            headers={
                "Content-Type": "application/json",
                "X-Token": token,
            },
            method="POST",
        )
        with urllib.request.urlopen(req, timeout=90) as resp:
            if resp.status != 200:
                return None
            payload = json.loads(resp.read().decode("utf-8"))
            return " ".join(str(payload.get("text", "")).split()).strip()
    except Exception:
        return None


def _transcribe_direct(audio_path: str) -> str:
    import numpy as np
    from scipy.signal import resample_poly
    import soundfile as sf
    import fermion

    data, sr = sf.read(audio_path, dtype="float32", always_2d=True)
    mono = data.mean(axis=1).astype(np.float32, copy=False)
    if sr != SAMPLE_RATE and mono.size > 0:
        g = math.gcd(int(sr), SAMPLE_RATE)
        mono = resample_poly(mono, SAMPLE_RATE // g, int(sr) // g).astype(np.float32, copy=False)

    speech = fermion.load_speech("phonon-2.5-en", quiet=True)
    text, _decode_s, _audio_s = speech.transcribe_array(mono)
    return " ".join(str(text).split()).strip()


def main() -> int:
    if len(sys.argv) < 2 or not sys.argv[1].strip():
        sys.stderr.write("Usage: transcribe-cli.py <audio-file>\n")
        return 2

    target = Path(sys.argv[1]).resolve()
    if not target.is_file():
        sys.stderr.write(f"Audio file not found: {target}\n")
        return 1

    try:
        text = _try_ipc(str(target))
        if text is None:
            text = _transcribe_direct(str(target))
        sys.stdout.write(text + "\n")
        sys.stdout.flush()
        return 0
    except KeyboardInterrupt:
        return 130
    except BaseException as exc:
        sys.stderr.write(f"Transcription error: {type(exc).__name__}: {exc}\n")
        return 1


if __name__ == "__main__":
    raise SystemExit(main())
