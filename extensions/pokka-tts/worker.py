"""Local CPU Pokka 1.0 (Full / Mini) streaming TTS worker for omp.

Communicates over newline-delimited JSON on stdin/stdout.
Loads from local cache/models/pokka-q8 (or pokka-mini-q8) offline when present,
and automatically downloads from Hugging Face on first use otherwise.
"""

from __future__ import annotations

import argparse
import json
import os
from pathlib import Path
import queue
import re
import secrets
import sys
import threading
import time
from typing import Any

DEFAULT_CACHE_DIR = Path(
    os.environ.get("OMP_VOICE_CACHE_DIR", str(Path.home() / ".omp" / "agent" / "cache" / "omp-voice"))
)

os.environ["CUDA_VISIBLE_DEVICES"] = ""
os.environ.setdefault("HF_HOME", str(DEFAULT_CACHE_DIR / "hf_cache"))
os.environ.setdefault("HF_HUB_DISABLE_SYMLINKS_WARNING", "1")

import numpy as np
try:
    import sounddevice as sd
except BaseException:
    sd = None  # Optional: unavailable on headless Linux without libportaudio2
import soundfile as sf
from safetensors.numpy import save_file
from pokka import PokkaTTS
from pokka.frontend import normalize_text as pokka_normalize_text

_emit_lock = threading.Lock()


def emit(payload: dict[str, Any]) -> None:
    line = json.dumps(payload, ensure_ascii=False)
    with _emit_lock:
        try:
            sys.stdout.write(line + "\n")
            sys.stdout.flush()
        except OSError:
            pass


def safe_preset_name(raw: str) -> str:
    cleaned = re.sub(r"[^a-zA-Z0-9._-]+", "_", raw.strip()).strip("._-")
    return cleaned[:64] or f"voice_{secrets.token_hex(3)}"


def prenormalize_english_for_accent(text: str) -> str:
    """Convert English numbers, dates, currencies, versions, units, and embedded digits
    (e.g. Win32_Processor, x64, UTF8, 3.5x) into English words so foreign-accent modes
    (e.g. lang='ja') never see raw 0-9 digits."""
    out = re.sub(r"\s*[—–]\s*", ", ", text)
    out = re.sub(r"(?<![.!?:\n])\n(?!\n)", " ", out)
    out = re.sub(r"\b(\d+(?:\.\d+)?)x\b", r"\1 times", out, flags=re.IGNORECASE)
    out = pokka_normalize_text(out, "en")
    if re.search(r"\d", out):
        try:
            from num2words import num2words

            def _repl_digits(m: re.Match[str]) -> str:
                raw = m.group(0)
                try:
                    words = num2words(int(raw), lang="en")
                except Exception:
                    words = " ".join(num2words(int(ch), lang="en") for ch in raw)
                return f" {words} "

            out = re.sub(r"\d+", _repl_digits, out)
        except Exception:
            pass
    out = out.replace("_", " ").replace("|", ", ")
    out = re.sub(r"[ \t]{2,}", " ", out)
    return out.strip()


def collect_custom_presets(voices_dir: Path) -> list[dict[str, Any]]:
    found: list[dict[str, Any]] = []
    if not voices_dir.is_dir():
        return found
    for p in sorted(voices_dir.iterdir()):
        if p.suffix.lower() not in (".safetensors", ".npy") or not p.is_file():
            continue
        found.append(
            {
                "id": f"custom:{p.resolve()}",
                "name": p.stem,
                "filename": p.name,
                "source": "saved",
            }
        )
    return found


class PokkaTtsWorker:
    def __init__(self, *, variant: str = "pokka", cache_dir: Path | None = None, model_dir: str | None = None) -> None:
        self.variant = variant if variant in ("pokka", "mini") else "pokka"
        self.cache_dir = cache_dir or DEFAULT_CACHE_DIR
        self.models_dir = self.cache_dir / "models"
        self.voices_dir = self.cache_dir / "voices"
        self.voices_dir.mkdir(parents=True, exist_ok=True)
        self.hf_cache_dir = self.cache_dir / "hf_cache"
        self.hf_cache_dir.mkdir(parents=True, exist_ok=True)
        os.environ["HF_HOME"] = str(self.hf_cache_dir)

        default_local = self.models_dir / ("pokka-mini-q8" if self.variant == "mini" else "pokka-q8")
        self.model_dir = Path(model_dir) if model_dir else default_local
        self.tts: PokkaTTS | None = None
        self.load_seconds: float = 0.0
        self.model_ready = threading.Event()
        self.model_error: str | None = None

        self._stop_all = threading.Event()
        self._cancel_speech = threading.Event()
        self._speak_queue: queue.Queue[dict[str, Any] | None] = queue.Queue()
        self._stream_lock = threading.Lock()
        self._active_stream: Any = None
        self._speaking = False
        self._last_stats: dict[str, Any] | None = None

    def _load_thread(self) -> None:
        emit({"event": "loading", "variant": self.variant, "modelDir": str(self.model_dir)})
        try:
            shared_dir = str(Path(__file__).resolve().parent.parent / "shared")
            if shared_dir not in sys.path:
                sys.path.insert(0, shared_dir)
            try:
                from progress_hook import install_tqdm_progress_hook

                install_tqdm_progress_hook(emit)
            except Exception:
                pass

            t0 = time.perf_counter()
            if self.model_dir.is_dir():
                os.environ["HF_HUB_OFFLINE"] = "1"
                tts = PokkaTTS.from_pretrained(str(self.model_dir), backend="cpu")
            else:
                os.environ.pop("HF_HUB_OFFLINE", None)
                tts = PokkaTTS.from_pretrained("bgub/pokka", variant=self.variant, backend="cpu")
            self.load_seconds = round(time.perf_counter() - t0, 2)
            self.tts = tts
            emit(
                {
                    "event": "ready",
                    "variant": self.variant,
                    "backend": str(tts.backend),
                    "sampleRate": int(tts.SAMPLE_RATE),
                    "loadSeconds": self.load_seconds,
                    "voices": self._list_voices_payload(),
                    "customPresets": collect_custom_presets(self.voices_dir),
                }
            )
        except KeyboardInterrupt:
            raise
        except BaseException as exc:
            self.model_error = f"{type(exc).__name__}: {exc}"
            emit({"event": "error", "message": f"Failed to load Pokka ({self.variant}): {self.model_error}"})
        finally:
            self.model_ready.set()

    def _list_voices_payload(self) -> list[dict[str, Any]]:
        if self.tts is None:
            return []
        out: list[dict[str, Any]] = []
        for vid in self.tts.list_voices():
            try:
                info = dict(self.tts.voice_info(vid))
            except Exception:
                info = {"id": vid, "name": vid, "lang": "", "variety": "", "gender": ""}
            out.append(
                {
                    "id": str(info.get("id", vid)),
                    "name": str(info.get("name", vid)),
                    "lang": str(info.get("lang", "")),
                    "variety": str(info.get("variety", "")),
                    "gender": str(info.get("gender", "")),
                }
            )
        return out

    def stop_current_speech(self) -> None:
        self._cancel_speech.set()
        while True:
            try:
                item = self._speak_queue.get_nowait()
                if item is None:
                    self._speak_queue.put(None)
                    break
            except queue.Empty:
                break
        with self._stream_lock:
            stream = self._active_stream
            if stream is not None:
                try:
                    stream.abort()
                except Exception:
                    pass

    def _speak_thread(self) -> None:
        while not self._stop_all.is_set():
            try:
                job = self._speak_queue.get(timeout=0.15)
            except queue.Empty:
                continue
            if job is None:
                break

            if job.get("cmd") == "synthesize_file":
                self._synthesize_to_file(job)
                continue

            self._cancel_speech.clear()
            self.model_ready.wait()
            if self.tts is None:
                emit({"event": "error", "message": self.model_error or "Pokka model is not loaded"})
                continue

            raw_text = str(job.get("text", "")).strip()
            if not raw_text:
                continue

            lang = str(job.get("lang", "en") or "en").strip()
            variety_raw = str(job.get("variety", "") or "").strip()
            variety: str | None = variety_raw if variety_raw else None
            voice_spec = str(job.get("voice", "") or "").strip()
            temp = max(0.05, min(float(job.get("temp", 0.25)), 1.0))
            seed = int(job.get("seed", 470))
            pause_seconds = max(0.0, min(float(job.get("pauseSeconds", 0.22)), 2.0))
            split_by_sentence = bool(job.get("splitBySentence", True))
            en_prenorm = bool(job.get("enPrenorm", True))
            dry_run = bool(job.get("dryRun", False))
            if not dry_run and sd is None:
                emit(
                    {
                        "event": "error",
                        "message": "Local speaker playback unavailable (PortAudio not installed — run: sudo apt install libportaudio2). Telegram voice replies still work.",
                    }
                )
                emit({"event": "done", "cancelled": True})
                continue

            if en_prenorm and lang not in ("en", "auto"):
                synth_text = prenormalize_english_for_accent(raw_text)
            else:
                synth_text = re.sub(r"\s*[—–]\s*", ", ", raw_text)
                synth_text = re.sub(r"(?<![.!?:\n])\n(?!\n)", " ", synth_text)

            voice_arg: Any = None
            if voice_spec.startswith("custom:"):
                p = Path(voice_spec[len("custom:") :])
                if p.is_file():
                    voice_arg = str(p)
                else:
                    emit({"event": "error", "message": f"Cloned voice not found: {p}"})
                    continue
            elif voice_spec:
                voice_arg = voice_spec

            sr = int(self.tts.SAMPLE_RATE)
            self._speaking = True
            emit({"event": "speaking", "lang": lang, "voice": voice_spec or "(auto)", "variant": self.variant})

            t0 = time.perf_counter()
            ttfa_ms: float | None = None
            total_samples = 0
            pcm_q: queue.Queue[np.ndarray | None] = queue.Queue(maxsize=64)
            play_err: list[BaseException] = []

            def _playback_loop() -> None:
                stream: sd.OutputStream | None = None
                try:
                    stream = sd.OutputStream(samplerate=sr, channels=1, dtype="float32")
                    stream.start()
                    with self._stream_lock:
                        self._active_stream = stream
                    while not self._cancel_speech.is_set() and not self._stop_all.is_set():
                        try:
                            item = pcm_q.get(timeout=0.05)
                        except queue.Empty:
                            continue
                        if item is None:
                            break
                        block = 960
                        for offset in range(0, item.size, block):
                            if self._cancel_speech.is_set() or self._stop_all.is_set():
                                break
                            stream.write(item[offset : offset + block])
                except BaseException as exc:
                    if not self._cancel_speech.is_set():
                        play_err.append(exc)
                finally:
                    with self._stream_lock:
                        self._active_stream = None
                    if stream is not None:
                        try:
                            if self._cancel_speech.is_set():
                                stream.abort()
                            else:
                                stream.stop()
                        except Exception:
                            pass
                        try:
                            stream.close()
                        except Exception:
                            pass

            play_thread: threading.Thread | None = None
            if not dry_run:
                play_thread = threading.Thread(target=_playback_loop, name="pokka-play", daemon=True)
                play_thread.start()

            try:
                for chunk in self.tts.stream(
                    synth_text,
                    lang=lang,
                    voice=voice_arg,
                    variety=variety,
                    temp=temp,
                    seed=seed,
                    split_by_sentence=split_by_sentence,
                    pause_seconds=pause_seconds,
                    paragraph_pause_seconds=min(pause_seconds + 0.23, 0.65),
                ):
                    if self._cancel_speech.is_set() or self._stop_all.is_set():
                        break
                    arr = np.asarray(chunk, dtype=np.float32).reshape(-1)
                    if arr.size == 0:
                        continue
                    if ttfa_ms is None:
                        ttfa_ms = round((time.perf_counter() - t0) * 1000, 1)
                    total_samples += int(arr.size)
                    if play_thread is not None:
                        while not self._cancel_speech.is_set() and not self._stop_all.is_set():
                            try:
                                pcm_q.put(arr, timeout=0.05)
                                break
                            except queue.Full:
                                continue

                if play_thread is not None:
                    if not self._cancel_speech.is_set():
                        pcm_q.put(None)
                    play_thread.join()

                if play_err:
                    raise play_err[0]

                elapsed = time.perf_counter() - t0
                dur_s = round(total_samples / float(sr), 2) if sr > 0 else 0.0
                self._last_stats = {
                    "durationSeconds": dur_s,
                    "elapsedSeconds": round(elapsed, 2),
                    "ttfaMs": ttfa_ms,
                    "variant": self.variant,
                    "cancelled": self._cancel_speech.is_set(),
                }
                emit({"event": "done", **self._last_stats})
            except Exception as exc:
                if not self._cancel_speech.is_set():
                    emit({"event": "error", "message": f"TTS error: {type(exc).__name__}: {exc}"})
                emit({"event": "done", "cancelled": True})
            finally:
                if play_thread is not None and play_thread.is_alive():
                    self._cancel_speech.set()
                    play_thread.join(timeout=1.0)
                self._speaking = False

    def _synthesize_to_file(self, item: dict[str, Any]) -> None:
        req_id = str(item.get("id", ""))
        out_path = Path(str(item.get("outPath", "")))
        text = str(item.get("text", "")).strip()
        if not text or not out_path.name:
            emit({"event": "synthesize_error", "id": req_id, "message": "Missing text or output path"})
            return

        self.model_ready.wait()
        if self.tts is None:
            emit({"event": "synthesize_error", "id": req_id, "message": self.model_error or "Pokka model is not loaded"})
            return

        lang = str(item.get("lang", "en") or "en").strip()
        variety = str(item.get("variety", "") or "").strip() or None
        voice_spec = str(item.get("voice", "") or "").strip()
        en_prenorm = bool(item.get("enPrenorm", True))
        split_by_sentence = bool(item.get("splitBySentence", True))
        temp = max(0.05, min(float(item.get("temp", 0.25)), 1.0))
        seed = int(item.get("seed", 470))
        pause_seconds = max(0.0, min(float(item.get("pauseSeconds", 0.22)), 2.0))

        if en_prenorm and lang not in ("en", "auto"):
            try:
                synth_text = prenormalize_english_for_accent(text)
            except Exception:
                synth_text = text
        else:
            synth_text = re.sub(r"\s*[—–]\s*", ", ", text)
            synth_text = re.sub(r"(?<![.!?:\n])\n(?!\n)", " ", synth_text)
            synth_text = re.sub(r"[ \t]{2,}", " ", synth_text).strip()

        voice_arg: Any = None
        if voice_spec.startswith("custom:"):
            p = Path(voice_spec[len("custom:") :])
            if p.is_file():
                voice_arg = str(p)
            else:
                emit({"event": "synthesize_error", "id": req_id, "message": f"Cloned voice not found: {p}"})
                return
        elif voice_spec:
            voice_arg = voice_spec

        sr = int(self.tts.SAMPLE_RATE)
        t0 = time.perf_counter()
        chunks: list[np.ndarray] = []
        try:
            for chunk in self.tts.stream(
                synth_text,
                lang=lang,
                voice=voice_arg,
                variety=variety,
                temp=temp,
                seed=seed,
                split_by_sentence=split_by_sentence,
                pause_seconds=pause_seconds,
                paragraph_pause_seconds=min(pause_seconds + 0.23, 0.65),
            ):
                if self._stop_all.is_set():
                    emit({"event": "synthesize_error", "id": req_id, "message": "Worker stopped"})
                    return
                arr = np.asarray(chunk, dtype=np.float32).reshape(-1)
                if arr.size > 0:
                    chunks.append(arr)

            if not chunks:
                emit({"event": "synthesize_error", "id": req_id, "message": "No audio generated"})
                return

            audio = np.concatenate(chunks).astype(np.float32, copy=False)
            out_path.parent.mkdir(parents=True, exist_ok=True)
            sf.write(str(out_path), audio, sr, format="OGG", subtype="OPUS")
            dur_s = round(audio.size / float(sr), 2) if sr > 0 else 0.0
            elapsed = round(time.perf_counter() - t0, 2)
            emit(
                {
                    "event": "synthesized",
                    "id": req_id,
                    "path": str(out_path),
                    "durationSeconds": dur_s,
                    "elapsedSeconds": elapsed,
                }
            )
        except Exception as exc:
            emit({"event": "synthesize_error", "id": req_id, "message": f"{type(exc).__name__}: {exc}"})

    def _handle_cmd(self, msg: dict[str, Any]) -> None:
        cmd = str(msg.get("cmd", ""))
        if cmd == "quit":
            self.shutdown()
        elif cmd == "stop":
            self.stop_current_speech()
            emit({"event": "stopped"})
        elif cmd == "speak":
            if msg.get("interrupt", True):
                self.stop_current_speech()
            self._speak_queue.put(msg)
        elif cmd == "synthesize_file":
            self._speak_queue.put(msg)
        elif cmd == "list_voices":
            self.model_ready.wait()
            emit(
                {
                    "event": "voices",
                    "variant": self.variant,
                    "voices": self._list_voices_payload(),
                    "customPresets": collect_custom_presets(self.voices_dir),
                }
            )
        elif cmd == "clone":
            self.model_ready.wait()
            if self.tts is None:
                emit({"event": "error", "message": self.model_error or "Pokka model is not loaded"})
                return
            audio_path = Path(str(msg.get("path", "")).strip().strip('"'))
            if not audio_path.is_file():
                emit({"event": "error", "message": f"Audio file not found: {audio_path}"})
                return
            name = safe_preset_name(str(msg.get("name", "") or audio_path.stem))
            max_sec = max(1.0, min(float(msg.get("maxSeconds", 5.5)), 15.0))
            try:
                t0 = time.perf_counter()
                latent = self.tts.encode_voice(audio_path, max_seconds=max_sec)
                enc_ms = round((time.perf_counter() - t0) * 1000, 1)
                out_path = self.voices_dir / f"{name}.safetensors"
                save_file({"voice_latents": np.asarray(latent, dtype=np.float32)}, str(out_path))
                emit(
                    {
                        "event": "cloned",
                        "preset": {
                            "id": f"custom:{out_path.resolve()}",
                            "name": out_path.stem,
                            "filename": out_path.name,
                            "source": "saved",
                        },
                        "encodeMs": enc_ms,
                    }
                )
            except Exception as exc:
                emit({"event": "error", "message": f"Clone error: {type(exc).__name__}: {exc}"})
        elif cmd == "status":
            emit(
                {
                    "event": "status",
                    "ready": self.tts is not None,
                    "speaking": self._speaking,
                    "variant": self.variant,
                    "modelDir": str(self.model_dir),
                    "loadSeconds": self.load_seconds,
                    "lastStats": self._last_stats,
                }
            )

    def shutdown(self) -> None:
        if self._stop_all.is_set():
            return
        self._stop_all.set()
        self.stop_current_speech()
        self._speak_queue.put(None)

    def run(self) -> None:
        t_load = threading.Thread(target=self._load_thread, name="pokka-load", daemon=True)
        t_speak = threading.Thread(target=self._speak_thread, name="pokka-speak", daemon=True)
        t_load.start()
        t_speak.start()

        try:
            for raw in sys.stdin:
                line = raw.strip()
                if not line:
                    continue
                try:
                    msg = json.loads(line)
                except json.JSONDecodeError:
                    continue
                if isinstance(msg, dict):
                    self._handle_cmd(msg)
                if self._stop_all.is_set():
                    break
        except Exception:
            pass
        finally:
            self.shutdown()
            t_speak.join(timeout=2.0)


def main() -> int:
    parser = argparse.ArgumentParser(description="Local Pokka 1.0 (Full/Mini) streaming TTS worker for omp")
    parser.add_argument("--variant", choices=("pokka", "mini"), default="pokka")
    parser.add_argument("--cache-dir", default=str(DEFAULT_CACHE_DIR))
    parser.add_argument("--model-dir", default=None)
    args = parser.parse_args()
    worker = PokkaTtsWorker(
        variant=args.variant,
        cache_dir=Path(args.cache_dir),
        model_dir=args.model_dir,
    )
    worker.run()
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
