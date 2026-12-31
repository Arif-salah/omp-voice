"""Local CPU Phonon-2.5 English STT worker with Windows LCtrl+LAlt hook.

Communicates with the omp TypeScript extension over newline-delimited JSON on
stdin/stdout. All diagnostics go to stderr so stdout remains valid JSONL.
On non-Windows platforms, runs cleanly without the Win32 keyboard hook.
"""

from __future__ import annotations

import argparse
import gc
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import json
import math
import os
from pathlib import Path
import queue
import secrets
import sys
import threading
import time
from typing import Any

CACHE_DIR = Path(
    os.environ.get("OMP_VOICE_CACHE_DIR", str(Path.home() / ".omp" / "agent" / "cache" / "omp-voice"))
)
os.environ["CUDA_VISIBLE_DEVICES"] = ""
os.environ.setdefault("HF_HOME", str(CACHE_DIR / "hf_cache"))
os.environ.setdefault("HF_HUB_DISABLE_SYMLINKS_WARNING", "1")

import numpy as np
from scipy.signal import resample_poly
try:
    import sounddevice as sd
except BaseException:
    sd = None  # Optional: unavailable on headless Linux without libportaudio2
import soundfile as sf

SAMPLE_RATE = 16_000
MIN_AUDIO_SECONDS = 0.25
MAX_AUDIO_SECONDS = 120.0
IS_WINDOWS = sys.platform == "win32"

if IS_WINDOWS:
    import ctypes
    from ctypes import wintypes

    WH_KEYBOARD_LL = 13
    WM_KEYDOWN = 0x0100
    WM_KEYUP = 0x0101
    WM_SYSKEYDOWN = 0x0104
    WM_SYSKEYUP = 0x0105
    WM_QUIT = 0x0012
    VK_LCONTROL = 0xA2
    VK_LMENU = 0xA4
    LLKHF_INJECTED = 0x10
    TH32CS_SNAPPROCESS = 0x00000002

    LRESULT = ctypes.c_ssize_t
    WPARAM = ctypes.c_size_t
    LPARAM = ctypes.c_ssize_t
    HHOOK = ctypes.c_void_p
    HOOKPROC = ctypes.WINFUNCTYPE(LRESULT, ctypes.c_int, WPARAM, LPARAM)

    class KBDLLHOOKSTRUCT(ctypes.Structure):
        _fields_ = [
            ("vkCode", wintypes.DWORD),
            ("scanCode", wintypes.DWORD),
            ("flags", wintypes.DWORD),
            ("time", wintypes.DWORD),
            ("dwExtraInfo", ctypes.c_size_t),
        ]

    class PROCESSENTRY32W(ctypes.Structure):
        _fields_ = [
            ("dwSize", wintypes.DWORD),
            ("cntUsage", wintypes.DWORD),
            ("th32ProcessID", wintypes.DWORD),
            ("th32DefaultHeapID", ctypes.c_size_t),
            ("th32ModuleID", wintypes.DWORD),
            ("cntThreads", wintypes.DWORD),
            ("th32ParentProcessID", wintypes.DWORD),
            ("pcPriClassBase", ctypes.c_long),
            ("dwFlags", wintypes.DWORD),
            ("szExeFile", wintypes.WCHAR * 260),
        ]

    user32 = ctypes.WinDLL("user32", use_last_error=True)
    kernel32 = ctypes.WinDLL("kernel32", use_last_error=True)

    user32.SetWindowsHookExW.argtypes = [ctypes.c_int, HOOKPROC, ctypes.c_void_p, wintypes.DWORD]
    user32.SetWindowsHookExW.restype = HHOOK
    user32.CallNextHookEx.argtypes = [HHOOK, ctypes.c_int, WPARAM, LPARAM]
    user32.CallNextHookEx.restype = LRESULT
    user32.UnhookWindowsHookEx.argtypes = [HHOOK]
    user32.UnhookWindowsHookEx.restype = wintypes.BOOL
    user32.GetMessageW.argtypes = [ctypes.POINTER(wintypes.MSG), wintypes.HWND, wintypes.UINT, wintypes.UINT]
    user32.GetMessageW.restype = wintypes.BOOL
    user32.PostThreadMessageW.argtypes = [wintypes.DWORD, wintypes.UINT, WPARAM, LPARAM]
    user32.PostThreadMessageW.restype = wintypes.BOOL
    user32.GetForegroundWindow.argtypes = []
    user32.GetForegroundWindow.restype = wintypes.HWND
    user32.IsWindow.argtypes = [wintypes.HWND]
    user32.IsWindow.restype = wintypes.BOOL
    user32.GetWindowThreadProcessId.argtypes = [wintypes.HWND, ctypes.POINTER(wintypes.DWORD)]
    user32.GetWindowThreadProcessId.restype = wintypes.DWORD

    kernel32.GetCurrentThreadId.argtypes = []
    kernel32.GetCurrentThreadId.restype = wintypes.DWORD
    kernel32.GetConsoleWindow.argtypes = []
    kernel32.GetConsoleWindow.restype = wintypes.HWND
    kernel32.CreateToolhelp32Snapshot.argtypes = [wintypes.DWORD, wintypes.DWORD]
    kernel32.CreateToolhelp32Snapshot.restype = wintypes.HANDLE
    kernel32.Process32FirstW.argtypes = [wintypes.HANDLE, ctypes.POINTER(PROCESSENTRY32W)]
    kernel32.Process32FirstW.restype = wintypes.BOOL
    kernel32.Process32NextW.argtypes = [wintypes.HANDLE, ctypes.POINTER(PROCESSENTRY32W)]
    kernel32.Process32NextW.restype = wintypes.BOOL
    kernel32.CloseHandle.argtypes = [wintypes.HANDLE]
    kernel32.CloseHandle.restype = wintypes.BOOL

_emit_lock = threading.Lock()


def emit(payload: dict[str, Any]) -> None:
    line = json.dumps(payload, ensure_ascii=False)
    with _emit_lock:
        try:
            sys.stdout.write(line + "\n")
            sys.stdout.flush()
        except OSError:
            pass


def snapshot_processes() -> dict[int, tuple[int, str]]:
    if not IS_WINDOWS:
        return {}
    result: dict[int, tuple[int, str]] = {}
    snap = kernel32.CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0)
    if not snap or snap == ctypes.c_void_p(-1).value:
        return result
    try:
        entry = PROCESSENTRY32W()
        entry.dwSize = ctypes.sizeof(PROCESSENTRY32W)
        if kernel32.Process32FirstW(snap, ctypes.byref(entry)):
            while True:
                result[int(entry.th32ProcessID)] = (
                    int(entry.th32ParentProcessID),
                    str(entry.szExeFile),
                )
                if not kernel32.Process32NextW(snap, ctypes.byref(entry)):
                    break
    finally:
        kernel32.CloseHandle(snap)
    return result


def collect_ancestor_pids(start_pids: list[int]) -> tuple[set[int], list[str]]:
    if not IS_WINDOWS:
        return set(), []
    procs = snapshot_processes()
    ancestors: set[int] = set()
    chain_desc: list[str] = []
    seen: set[int] = set()

    for start in start_pids:
        pid = int(start)
        depth = 0
        while pid > 0 and pid not in seen and depth < 16:
            seen.add(pid)
            info = procs.get(pid)
            if info is None:
                ancestors.add(pid)
                break
            ppid, name = info
            lower = name.lower()
            if lower in ("explorer.exe", "services.exe", "svchost.exe", "wininit.exe", "smss.exe"):
                break
            ancestors.add(pid)
            chain_desc.append(f"{name}({pid})")
            pid = ppid
            depth += 1

    console_hwnd = kernel32.GetConsoleWindow()
    if console_hwnd:
        cpid = wintypes.DWORD(0)
        user32.GetWindowThreadProcessId(console_hwnd, ctypes.byref(cpid))
        if cpid.value:
            ancestors.add(int(cpid.value))

    return ancestors, chain_desc


def get_foreground_window_info() -> tuple[int, int]:
    if not IS_WINDOWS:
        return 0, 0
    hwnd = user32.GetForegroundWindow()
    if not hwnd:
        return 0, 0
    pid = wintypes.DWORD(0)
    user32.GetWindowThreadProcessId(hwnd, ctypes.byref(pid))
    return int(hwnd), int(pid.value)


def get_foreground_pid() -> int:
    return get_foreground_window_info()[1]


def _is_pid_alive(pid: int) -> bool:
    if not IS_WINDOWS or pid <= 0:
        return False
    return pid in snapshot_processes()


def decode_audio_16k_mono(audio_path: str) -> np.ndarray:
    """Decode an audio file (.oga/.ogg Opus, .wav, .flac, ...) to 16 kHz mono float32."""
    data, sr = sf.read(audio_path, dtype="float32", always_2d=True)
    mono = data.mean(axis=1).astype(np.float32, copy=False)
    if sr != SAMPLE_RATE and mono.size > 0:
        g = math.gcd(int(sr), SAMPLE_RATE)
        mono = resample_poly(mono, SAMPLE_RATE // g, int(sr) // g).astype(np.float32, copy=False)
    return mono


def list_input_devices() -> list[dict[str, Any]]:
    if sd is None:
        return []
    devices = sd.query_devices()
    default_in = sd.default.device[0] if isinstance(sd.default.device, (list, tuple)) else sd.default.device
    out: list[dict[str, Any]] = []
    for idx, dev in enumerate(devices):
        if int(dev.get("max_input_channels", 0)) <= 0:
            continue
        hostapi_idx = int(dev.get("hostapi", 0))
        try:
            hostapi_name = sd.query_hostapis(hostapi_idx)["name"]
        except Exception:
            hostapi_name = ""
        out.append(
            {
                "id": idx,
                "name": str(dev.get("name", "")),
                "hostapi": hostapi_name,
                "samplerate": int(dev.get("default_samplerate", SAMPLE_RATE)),
                "isDefault": idx == default_in,
            }
        )
    return out


class AudioRecorder:
    def __init__(self) -> None:
        self._lock = threading.Lock()
        self._stream: Any = None
        self._chunks: list[np.ndarray] = []
        self._capture_sr: int = SAMPLE_RATE
        self._started_at: float = 0.0
        self.recording: bool = False

    def start(self, device: int | None = None) -> None:
        if sd is None:
            raise RuntimeError(
                "Local microphone unavailable (PortAudio not installed — run: sudo apt install libportaudio2). "
                "Telegram voice transcription still works."
            )
        with self._lock:
            if self.recording:
                return
            self._chunks = []
            self._capture_sr = SAMPLE_RATE

            def callback(indata: np.ndarray, frames: int, time_info: Any, status: Any) -> None:
                self._chunks.append(indata[:, 0].copy())

            try:
                stream = sd.InputStream(
                    device=device,
                    samplerate=SAMPLE_RATE,
                    channels=1,
                    dtype="float32",
                    callback=callback,
                )
            except Exception:
                info = sd.query_devices(device, kind="input")
                native_sr = int(round(float(info.get("default_samplerate", 44100))))
                self._capture_sr = native_sr
                stream = sd.InputStream(
                    device=device,
                    samplerate=native_sr,
                    channels=1,
                    dtype="float32",
                    callback=callback,
                )

            stream.start()
            self._stream = stream
            self._started_at = time.monotonic()
            self.recording = True

    def stop(self) -> tuple[np.ndarray | None, float]:
        with self._lock:
            if not self.recording:
                return None, 0.0
            self.recording = False
            stream = self._stream
            self._stream = None
            chunks = self._chunks
            self._chunks = []
            sr = self._capture_sr
            elapsed = time.monotonic() - self._started_at

        if stream is not None:
            try:
                stream.stop()
            except Exception:
                pass
            try:
                stream.close()
            except Exception:
                pass

        if not chunks:
            return None, elapsed

        audio = np.concatenate(chunks).astype(np.float32, copy=False)
        if sr != SAMPLE_RATE and audio.size > 0:
            g = math.gcd(sr, SAMPLE_RATE)
            audio = resample_poly(audio, SAMPLE_RATE // g, sr // g).astype(np.float32, copy=False)

        duration = float(audio.size) / float(SAMPLE_RATE)
        return audio, duration

    def cancel(self) -> None:
        self.stop()


class SttWorker:
    def __init__(
        self,
        *,
        model_name: str,
        mode: str,
        device: int | None,
        focus_only: bool,
        hotwords: list[str],
        parent_pid: int,
        no_hook: bool,
        idle_unload_seconds: float = 180.0,
    ) -> None:
        self.model_name = model_name
        self.mode = mode if mode in ("hold", "toggle") else "hold"
        self.device = device
        self.focus_only = focus_only
        self.hotwords = list(hotwords)
        self.no_hook = no_hook or (not IS_WINDOWS)
        self.idle_unload_seconds = max(0.0, float(idle_unload_seconds))

        start_pids = [os.getpid()]
        if parent_pid > 0:
            start_pids.insert(0, parent_pid)
        self.ancestor_pids, self.ancestor_chain = collect_ancestor_pids(start_pids)
        self._focus_claim_path: Path = CACHE_DIR / "focused-session.json"
        self.owner_hwnd: int = 0
        if IS_WINDOWS:
            fg_hwnd, fg_pid = get_foreground_window_info()
            if fg_hwnd and fg_pid in self.ancestor_pids:
                self.owner_hwnd = fg_hwnd
                self.tab_focused = True
                self._claim_focus(fg_hwnd)
            else:
                self.tab_focused = False
        else:
            self.tab_focused = True

        self.recorder = AudioRecorder()
        self.speech: Any = None
        self.model_info: dict[str, Any] = {}
        self.model_ready = threading.Event()
        self.model_error: str | None = None
        self._model_lock = threading.Lock()
        self._loading = False
        self._last_used_at: float = 0.0
        self.last_decode_s: float | None = None
        self.last_audio_s: float | None = None

        self._stop_event = threading.Event()
        self._event_queue: queue.Queue[tuple[str, Any]] = queue.Queue()
        self._transcribe_queue: queue.Queue[np.ndarray | None] = queue.Queue()
        self._hook_thread_id: int = 0
        self._hook_handle: Any = None
        self._hook_proc_ref: Any = None
        self._ipc_server: ThreadingHTTPServer | None = None
        self._ipc_token: str = ""
        self._ipc_path: Path = CACHE_DIR / "stt-ipc.json"

        self._hold_active = False
        self._combo_during_hold = False
        self._toggle_press_valid = False

    def _claim_focus(self, hwnd: int) -> None:
        if not IS_WINDOWS or hwnd <= 0:
            return
        tmp: Path | None = None
        try:
            self._focus_claim_path.parent.mkdir(parents=True, exist_ok=True)
            tmp = self._focus_claim_path.with_suffix(f".tmp.{os.getpid()}")
            tmp.write_text(
                json.dumps({"pid": os.getpid(), "hwnd": int(hwnd), "ts": time.time()}) + "\n",
                encoding="utf-8",
            )
            os.replace(tmp, self._focus_claim_path)
            tmp = None
        except Exception:
            if tmp is not None:
                try:
                    tmp.unlink(missing_ok=True)
                except Exception:
                    pass

    def _release_focus_claim(self) -> None:
        try:
            if self._focus_claim_path.is_file():
                meta = json.loads(self._focus_claim_path.read_text(encoding="utf-8"))
                if int(meta.get("pid", -1)) == os.getpid():
                    self._focus_claim_path.unlink(missing_ok=True)
        except Exception:
            pass

    def _other_worker_claims_hwnd(self, hwnd: int) -> bool:
        try:
            if not self._focus_claim_path.is_file():
                return False
            meta = json.loads(self._focus_claim_path.read_text(encoding="utf-8"))
            claim_pid = int(meta.get("pid", -1))
            claim_hwnd = int(meta.get("hwnd", 0))
            if claim_hwnd != hwnd or claim_pid == os.getpid():
                return False
            return _is_pid_alive(claim_pid)
        except Exception:
            return False

    def is_terminal_focused(self) -> bool:
        if not IS_WINDOWS or not self.focus_only:
            return True
        fg_hwnd, fg_pid = get_foreground_window_info()
        if not fg_hwnd or fg_pid not in self.ancestor_pids:
            return False
        # Per-window isolation: separate Windows Terminal windows share one PID,
        # so compare the exact top-level HWND we belong to.
        if self.owner_hwnd:
            if user32.IsWindow(self.owner_hwnd):
                if fg_hwnd != self.owner_hwnd:
                    return False
            else:
                self.owner_hwnd = 0
        # Per-tab isolation: separate tabs inside the same Windows Terminal window
        # share both PID and HWND, so gate on DECSET 1004 focus events + claim file.
        if not self.tab_focused:
            if self.owner_hwnd and fg_hwnd == self.owner_hwnd and not self._other_worker_claims_hwnd(fg_hwnd):
                self.tab_focused = True
            else:
                return False
        if self._other_worker_claims_hwnd(fg_hwnd):
            return False
        if not self.owner_hwnd:
            self.owner_hwnd = fg_hwnd
        return True

    def _ensure_model_loading(self) -> None:
        with self._model_lock:
            if self.speech is not None or self._loading:
                return
            self._loading = True
            self.model_error = None
            self.model_ready.clear()
        threading.Thread(target=self._load_model_thread, name="phonon-load", daemon=True).start()

    def _unload_model(self) -> None:
        with self._model_lock:
            if self.speech is None or self._loading or self.recorder.recording:
                return
            self.speech = None
            self.model_info = {}
            self.model_ready.clear()
        gc.collect()
        emit({"event": "unloaded"})

    def _load_model_thread(self) -> None:
        emit({"event": "loading", "model": self.model_name})
        try:
            shared_dir = str(Path(__file__).resolve().parent.parent / "shared")
            if shared_dir not in sys.path:
                sys.path.insert(0, shared_dir)
            try:
                from progress_hook import install_tqdm_progress_hook

                install_tqdm_progress_hook(emit)
            except Exception:
                pass

            import fermion

            speech = fermion.load_speech(self.model_name, quiet=True)
            if self.hotwords and hasattr(speech, "set_hotwords"):
                speech.set_hotwords(self.hotwords)
            with self._model_lock:
                self.speech = speech
                self.model_info = speech.describe()
                self._loading = False
                self._last_used_at = time.monotonic()
                self.model_ready.set()
            emit(
                {
                    "event": "ready",
                    "model": self.model_name,
                    "mode": self.mode,
                    "focusOnly": self.focus_only,
                    "device": self.device,
                    "hotwords": self.hotwords,
                    "runtime": self.model_info.get("runtime", "cpu"),
                    "loadSeconds": self.model_info.get("load_seconds"),
                    "ancestors": self.ancestor_chain,
                }
            )
        except KeyboardInterrupt:
            raise
        except BaseException as exc:
            with self._model_lock:
                self.model_error = f"{type(exc).__name__}: {exc}"
            emit({"event": "error", "message": f"Failed to load {self.model_name}: {self.model_error}"})
        finally:
            with self._model_lock:
                self._loading = False
                self.model_ready.set()

    def _transcribe_thread(self) -> None:
        while not self._stop_event.is_set():
            try:
                audio = self._transcribe_queue.get(timeout=0.2)
            except queue.Empty:
                continue
            if audio is None:
                break

            emit({"event": "transcribing"})
            self._ensure_model_loading()
            self.model_ready.wait()
            with self._model_lock:
                speech = self.speech
            if speech is None:
                if not self.model_error:
                    emit({"event": "error", "message": "STT model is not loaded"})
                emit({"event": "idle"})
                continue

            try:
                text, decode_s, audio_s = speech.transcribe_array(audio)
                self._last_used_at = time.monotonic()
                cleaned = " ".join(str(text).split()).strip()
                self.last_decode_s = round(float(decode_s), 3)
                self.last_audio_s = round(float(audio_s), 2)
                if cleaned:
                    emit(
                        {
                            "event": "transcript",
                            "text": cleaned,
                            "decodeSeconds": self.last_decode_s,
                            "audioSeconds": self.last_audio_s,
                        }
                    )
                else:
                    emit({"event": "empty", "audioSeconds": self.last_audio_s})
            except Exception as exc:
                emit({"event": "error", "message": f"Transcription error: {type(exc).__name__}: {exc}"})
            finally:
                if not self.recorder.recording:
                    emit({"event": "idle"})

    def _start_recording(self) -> None:
        if self.recorder.recording:
            return
        self._ensure_model_loading()
        try:
            self.recorder.start(device=self.device)
            emit({"event": "recording", "mode": self.mode})
        except Exception as exc:
            emit({"event": "error", "message": f"Microphone error: {type(exc).__name__}: {exc}"})
            emit({"event": "idle"})

    def _stop_and_transcribe(self) -> None:
        audio, duration = self.recorder.stop()
        if audio is None or duration < MIN_AUDIO_SECONDS:
            emit({"event": "cancelled", "reason": "too_short"})
            emit({"event": "idle"})
            return
        if duration > MAX_AUDIO_SECONDS:
            audio = audio[: int(MAX_AUDIO_SECONDS * SAMPLE_RATE)]
        self._transcribe_queue.put(audio)

    def _cancel_recording(self, reason: str) -> None:
        if self.recorder.recording:
            self.recorder.cancel()
            emit({"event": "cancelled", "reason": reason})
            emit({"event": "idle"})

    def _handle_key_event(self, kind: str, vk: int) -> None:
        if kind == "trigger_down":
            if not self.is_terminal_focused():
                return
            if self.mode == "hold":
                self._hold_active = True
                self._combo_during_hold = False
                self._start_recording()
            else:
                self._hold_active = True
                self._combo_during_hold = False
                self._toggle_press_valid = True
        elif kind == "other_key":
            if self._hold_active:
                self._combo_during_hold = True
                self._toggle_press_valid = False
                if self.mode == "hold" and self.recorder.recording:
                    self._cancel_recording("combo")
        elif kind == "trigger_up":
            if not self._hold_active:
                return
            was_combo = self._combo_during_hold
            toggle_ok = self._toggle_press_valid
            self._hold_active = False
            self._combo_during_hold = False
            self._toggle_press_valid = False
            if was_combo:
                return
            if self.mode == "hold":
                if self.recorder.recording:
                    self._stop_and_transcribe()
            elif toggle_ok:
                if self.recorder.recording:
                    self._stop_and_transcribe()
                else:
                    self._start_recording()

    def _handle_command(self, msg: dict[str, Any]) -> None:
        cmd = str(msg.get("cmd", ""))
        if cmd == "quit":
            self.shutdown()
        elif cmd == "start":
            self._start_recording()
        elif cmd == "stop":
            if self.recorder.recording:
                self._stop_and_transcribe()
        elif cmd == "toggle":
            if self.recorder.recording:
                self._stop_and_transcribe()
            else:
                self._start_recording()
        elif cmd == "cancel":
            self._cancel_recording("command")
        elif cmd == "set_mode":
            mode = str(msg.get("mode", "hold"))
            if mode in ("hold", "toggle"):
                self._cancel_recording("mode_change")
                self.mode = mode
                emit({"event": "config", "mode": self.mode, "focusOnly": self.focus_only, "device": self.device, "hotwords": self.hotwords})
        elif cmd == "set_focus_only":
            self.focus_only = bool(msg.get("focusOnly", True))
            emit({"event": "config", "mode": self.mode, "focusOnly": self.focus_only, "device": self.device, "hotwords": self.hotwords})
        elif cmd == "set_tab_focused":
            focused = bool(msg.get("focused", True))
            self.tab_focused = focused
            if focused and IS_WINDOWS:
                fg_hwnd, fg_pid = get_foreground_window_info()
                if fg_hwnd and fg_pid in self.ancestor_pids:
                    self.owner_hwnd = fg_hwnd
                    self._claim_focus(fg_hwnd)
            if not focused and self.focus_only and self.mode == "hold" and self.recorder.recording:
                self._cancel_recording("focus_lost")
        elif cmd == "touch_focus":
            self.tab_focused = True
            if IS_WINDOWS:
                fg_hwnd, fg_pid = get_foreground_window_info()
                if fg_hwnd and fg_pid in self.ancestor_pids:
                    self.owner_hwnd = fg_hwnd
                    self._claim_focus(fg_hwnd)
        elif cmd == "set_device":
            dev = msg.get("device", None)
            self.device = None if dev is None else int(dev)
            emit({"event": "config", "mode": self.mode, "focusOnly": self.focus_only, "device": self.device, "hotwords": self.hotwords})
        elif cmd == "set_hotwords":
            words = [str(w).strip() for w in (msg.get("hotwords") or []) if str(w).strip()][:25]
            self.hotwords = words
            if self.speech is not None and hasattr(self.speech, "set_hotwords"):
                try:
                    self.speech.set_hotwords(self.hotwords)
                except Exception as exc:
                    emit({"event": "error", "message": f"Hotwords error: {exc}"})
                    return
            emit({"event": "config", "mode": self.mode, "focusOnly": self.focus_only, "device": self.device, "hotwords": self.hotwords})
        elif cmd == "list_devices":
            emit({"event": "devices", "devices": list_input_devices(), "current": self.device})
        elif cmd == "set_idle_unload":
            self.idle_unload_seconds = max(0.0, float(msg.get("seconds", 180.0)))
        elif cmd == "unload":
            self._unload_model()
        elif cmd == "status":
            fg_pid = get_foreground_pid()
            procs = snapshot_processes()
            fg_name = procs.get(fg_pid, (0, "unknown"))[1] if fg_pid else "n/a"
            emit(
                {
                    "event": "status",
                    "ready": self.speech is not None,
                    "recording": self.recorder.recording,
                    "model": self.model_name,
                    "runtime": self.model_info.get("runtime", "standby (lazy)" if self.speech is None and not self.model_error else "error"),
                    "mode": self.mode,
                    "focusOnly": self.focus_only,
                    "tabFocused": self.tab_focused,
                    "device": self.device,
                    "hotwords": self.hotwords,
                    "idleUnloadSeconds": self.idle_unload_seconds,
                    "lastDecodeSeconds": self.last_decode_s,
                    "lastAudioSeconds": self.last_audio_s,
                    "ancestors": self.ancestor_chain,
                    "ownerHwnd": self.owner_hwnd,
                    "foreground": f"{fg_name}({fg_pid})",
                    "hookActive": self._hook_handle is not None,
                }
            )
        elif cmd == "transcribe_file":
            audio_path = str(msg.get("path", ""))
            try:
                text, decode_s, audio_s = self.transcribe_audio_file(audio_path)
                emit(
                    {
                        "event": "transcript",
                        "text": text,
                        "decodeSeconds": round(float(decode_s), 3),
                        "audioSeconds": round(float(audio_s), 2),
                    }
                )
            except Exception as exc:
                emit({"event": "error", "message": f"File transcription error: {type(exc).__name__}: {exc}"})

    def transcribe_audio_file(self, audio_path: str) -> tuple[str, float, float]:
        if not audio_path or not Path(audio_path).is_file():
            raise FileNotFoundError(f"Audio file not found: {audio_path}")
        self._ensure_model_loading()
        self.model_ready.wait()
        with self._model_lock:
            speech = self.speech
        if speech is None:
            raise RuntimeError(self.model_error or "STT model is not loaded")
        audio = decode_audio_16k_mono(audio_path)
        text, decode_s, audio_s = speech.transcribe_array(audio)
        self._last_used_at = time.monotonic()
        cleaned = " ".join(str(text).split()).strip()
        self.last_decode_s = round(float(decode_s), 3)
        self.last_audio_s = round(float(audio_s), 2)
        return cleaned, float(decode_s), float(audio_s)

    def _start_ipc_server(self) -> None:
        worker_ref = self
        token = secrets.token_hex(16)
        self._ipc_token = token

        class _Handler(BaseHTTPRequestHandler):
            def log_message(self, format: str, *args: Any) -> None:
                return

            def _send_json(self, code: int, payload: dict[str, Any]) -> None:
                body = json.dumps(payload, ensure_ascii=False).encode("utf-8")
                self.send_response(code)
                self.send_header("Content-Type", "application/json")
                self.send_header("Content-Length", str(len(body)))
                self.end_headers()
                self.wfile.write(body)

            def do_POST(self) -> None:
                if self.path != "/transcribe":
                    self._send_json(404, {"error": "not found"})
                    return
                req_token = self.headers.get("X-Token", "")
                if not secrets.compare_digest(req_token, token):
                    self._send_json(403, {"error": "forbidden"})
                    return
                try:
                    length = int(self.headers.get("Content-Length", "0"))
                    raw = self.rfile.read(min(length, 65536))
                    data = json.loads(raw.decode("utf-8"))
                    audio_path = str(data.get("path", "")).strip()
                    if not audio_path:
                        self._send_json(400, {"error": "missing path"})
                        return
                    text, decode_s, audio_s = worker_ref.transcribe_audio_file(audio_path)
                    self._send_json(
                        200,
                        {
                            "text": text,
                            "decodeSeconds": round(decode_s, 3),
                            "audioSeconds": round(audio_s, 2),
                        },
                    )
                except Exception as exc:
                    self._send_json(500, {"error": f"{type(exc).__name__}: {exc}"})

        try:
            server = ThreadingHTTPServer(("127.0.0.1", 0), _Handler)
            server.daemon_threads = True
            port = int(server.server_address[1])
            self._ipc_server = server
            self._ipc_path.parent.mkdir(parents=True, exist_ok=True)
            tmp = self._ipc_path.with_suffix(f".tmp.{os.getpid()}")
            tmp.write_text(
                json.dumps({"port": port, "token": token, "pid": os.getpid()}) + "\n",
                encoding="utf-8",
            )
            os.replace(tmp, self._ipc_path)
            threading.Thread(target=server.serve_forever, name="phonon-ipc", daemon=True).start()
        except Exception as exc:
            sys.stderr.write(f"[phonon-stt] IPC server unavailable: {exc}\n")

    def _stop_ipc_server(self) -> None:
        server = self._ipc_server
        self._ipc_server = None
        if server is not None:
            try:
                threading.Thread(target=server.shutdown, daemon=True).start()
                server.server_close()
            except Exception:
                pass
        try:
            if self._ipc_path.is_file():
                meta = json.loads(self._ipc_path.read_text(encoding="utf-8"))
                if int(meta.get("pid", -1)) == os.getpid():
                    self._ipc_path.unlink(missing_ok=True)
        except Exception:
            pass

    def _controller_thread(self) -> None:
        while not self._stop_event.is_set():
            try:
                kind, data = self._event_queue.get(timeout=0.1)
            except queue.Empty:
                if self.recorder.recording and (time.monotonic() - self.recorder._started_at) >= MAX_AUDIO_SECONDS:
                    self._stop_and_transcribe()
                if (
                    self.idle_unload_seconds > 0
                    and self.speech is not None
                    and not self.recorder.recording
                    and self._transcribe_queue.empty()
                    and (time.monotonic() - self._last_used_at) >= self.idle_unload_seconds
                ):
                    self._unload_model()
                continue

            if kind == "cmd":
                self._handle_command(data)
            elif kind in ("trigger_down", "trigger_up", "other_key"):
                self._handle_key_event(kind, int(data))

    def _stdin_thread(self) -> None:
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
                    self._event_queue.put(("cmd", msg))
        except Exception:
            pass
        finally:
            self.shutdown()

    def _hook_thread(self) -> None:
        if not IS_WINDOWS:
            return
        self._hook_thread_id = int(kernel32.GetCurrentThreadId())
        lctrl_down = False
        lalt_down = False
        chord_down = False

        @HOOKPROC
        def low_level_keyboard_proc(n_code: int, w_param: int, l_param: int) -> int:
            nonlocal lctrl_down, lalt_down, chord_down
            if n_code >= 0:
                kb = ctypes.cast(l_param, ctypes.POINTER(KBDLLHOOKSTRUCT)).contents
                if not (kb.flags & LLKHF_INJECTED):
                    vk = int(kb.vkCode)
                    if w_param in (WM_KEYDOWN, WM_SYSKEYDOWN):
                        if vk == VK_LCONTROL:
                            lctrl_down = True
                        elif vk == VK_LMENU:
                            lalt_down = True
                        elif chord_down:
                            self._event_queue.put(("other_key", vk))

                        if lctrl_down and lalt_down and not chord_down:
                            chord_down = True
                            self._event_queue.put(("trigger_down", vk))
                    elif w_param in (WM_KEYUP, WM_SYSKEYUP):
                        if vk == VK_LCONTROL:
                            lctrl_down = False
                        elif vk == VK_LMENU:
                            lalt_down = False

                        if chord_down and not (lctrl_down and lalt_down):
                            chord_down = False
                            self._event_queue.put(("trigger_up", vk))
            return int(user32.CallNextHookEx(self._hook_handle, n_code, w_param, l_param))

        self._hook_proc_ref = low_level_keyboard_proc
        hook = user32.SetWindowsHookExW(WH_KEYBOARD_LL, self._hook_proc_ref, None, 0)
        if not hook:
            err = ctypes.get_last_error()
            emit({"event": "error", "message": f"Failed to install LCtrl+LAlt keyboard hook (WinError {err})"})
            return
        self._hook_handle = hook

        msg = wintypes.MSG()
        try:
            while not self._stop_event.is_set():
                ret = user32.GetMessageW(ctypes.byref(msg), None, 0, 0)
                if ret <= 0:
                    break
        finally:
            if self._hook_handle:
                user32.UnhookWindowsHookEx(self._hook_handle)
                self._hook_handle = None

    def shutdown(self) -> None:
        if self._stop_event.is_set():
            return
        self._stop_event.set()
        self.recorder.cancel()
        self._transcribe_queue.put(None)
        self._stop_ipc_server()
        self._release_focus_claim()
        if IS_WINDOWS and self._hook_thread_id:
            user32.PostThreadMessageW(self._hook_thread_id, WM_QUIT, 0, 0)

    def run(self) -> None:
        self._start_ipc_server()
        emit({"event": "standby", "mode": self.mode, "idleUnloadSeconds": self.idle_unload_seconds})
        threads = [
            threading.Thread(target=self._transcribe_thread, name="phonon-transcribe", daemon=True),
            threading.Thread(target=self._controller_thread, name="phonon-ctrl", daemon=True),
            threading.Thread(target=self._stdin_thread, name="phonon-stdin", daemon=True),
        ]
        if not self.no_hook:
            threads.append(threading.Thread(target=self._hook_thread, name="phonon-hook", daemon=False))

        for t in threads:
            t.start()

        try:
            while not self._stop_event.is_set():
                time.sleep(0.1)
        except KeyboardInterrupt:
            self.shutdown()

        for t in threads:
            if not t.daemon:
                t.join(timeout=2.0)


def main() -> int:
    parser = argparse.ArgumentParser(description="Phonon-2.5 English STT worker for omp")
    parser.add_argument("--model", default="phonon-2.5-en")
    parser.add_argument("--mode", choices=("hold", "toggle"), default="hold")
    parser.add_argument("--device", type=int, default=None)
    parser.add_argument("--no-focus-only", action="store_true")
    parser.add_argument("--hotwords", default="")
    parser.add_argument("--parent-pid", type=int, default=0)
    parser.add_argument("--idle-unload", type=float, default=180.0)
    parser.add_argument("--no-hook", action="store_true")
    args = parser.parse_args()

    hotwords = [w.strip() for w in args.hotwords.split(",") if w.strip()]
    worker = SttWorker(
        model_name=args.model,
        mode=args.mode,
        device=args.device,
        focus_only=not args.no_focus_only,
        hotwords=hotwords,
        parent_pid=args.parent_pid,
        no_hook=args.no_hook,
        idle_unload_seconds=args.idle_unload,
    )
    worker.run()
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
