# omp-voice

Local CPU **Speech-to-Text** (`Phonon-2.5 English`) and **Text-to-Speech** (`Pokka 1.0 Full / Mini` with zero-shot voice cloning) plugin for [`omp`](https://github.com/can1357/oh-my-pi).

- **100% local CPU** — zero GPU usage, zero API keys, zero cloud calls.
- **Zero-config first run with live progress bar** — run `/voice setup` inside `omp` (or `bun run setup` in a terminal) to create an isolated Python 3.12+ virtualenv in `~/.omp/agent/cache/omp-voice/venv` and download models with a live animated progress bar.
- **Resource-friendly** — lazy-loads models only on first use and auto-unloads after 3 minutes idle.
- **Single-line contextual status bar** — shows keycaps inline (`🎙 LCtrl+LAlt  ·  🔈 Alt+K` by default, swapping to `🔴🎙 release` / `🔊 Alt+X stop` while active). Switch between `hints`, `icons`, and `detail` styles via `/tts bar` or `/stt bar`.

## Install

```bash
omp plugin install github:Arif-salah/omp-voice
```

To update an existing installation:

```bash
omp plugin install --force github:Arif-salah/omp-voice
```

Or link a local clone for development:

```bash
omp plugin link /path/to/omp-voice
```

### Prerequisites

Either:
- **[`uv`](https://docs.astral.sh/uv/)** *(recommended — auto-downloads Python 3.12 if missing)*, or
- **Python 3.12+** installed on your system.
- *(Linux local mic/speakers only)* `libportaudio2` — **not** required on headless servers or containers using Telegram voice-to-voice only.

### First-Time Setup

Open `omp` and run:

```text
/voice setup
```

It asks which TTS model you want (**Pokka Mini · 162 MB**, **Full Pokka · 497 MB**, or **skip**), installs the isolated Python environment, and downloads the models while showing a live animated progress bar in the status line:

```text
⠋ Setup [2/4] [██████░░░░░░] 48% · Downloading torch (64/132 MB) · 0:38
```

*(Prefer running setup directly in your terminal before opening `omp`? Run `node ./scripts/setup.mjs --model mini` or `node ./scripts/setup.mjs --model full` from the plugin folder.)*

## Hotkeys

| Shortcut | Action |
| :--- | :--- |
| **`LCtrl + LAlt`** *(Windows)* | Hold to speak, release to transcribe & paste into prompt box (cancel automatically if you press a third key). Toggle mode available via `/stt mode toggle`. |
| **`Alt + V`** *(macOS/Linux fallback)* | Tap to toggle STT recording on/off. |
| **`Alt + K`** | Read the last assistant message (verbatim or smart summary, set by `/tts keymode`). |
| **`Alt + X`** | Stop TTS playback immediately (also stops automatically when you send a new prompt). |

## Commands

### Setup (`/voice`)

| Command | Description |
| :--- | :--- |
| `/voice setup [mini \| full \| none]` | Guided first-time setup with live animated progress bar |
| `/voice telegram [link \| status \| voice \| always \| off]` | Link/configure `omp-telegram` voice-to-voice |
| `/voice status` | Combined STT/TTS status and shortcuts |

### STT (`/stt`)

| Command | Description |
| :--- | :--- |
| `/stt status` | Show model, runtime, mic, hook state, and focus tracking |
| `/stt mode hold \| toggle` | Switch between hold-to-talk and tap-to-toggle |
| `/stt bar [hints \| icons \| detail]` | Switch the single-line status bar style (`hints` default, `icons`, or `detail`) |
| `/stt mic [id \| default]` | List microphones or select an input device |
| `/stt hotwords <w1, w2> \| clear` | Boost up to 25 custom terms/names |
| `/stt focus on \| off` | Only trigger `LCtrl+LAlt` when the terminal is focused (default: `on`) |
| `/stt idle <seconds \| 0>` | Auto-unload timeout in seconds (default: `180`, `0` = never) |
| `/stt unload` | Free the STT model from RAM immediately (keeps hook active) |
| `/stt restart` | Restart the STT background worker |

### TTS (`/tts`)

| Command | Description |
| :--- | :--- |
| `/tts` | Open interactive controls menu |
| `/tts on \| off \| stop` | Toggle auto-speak or stop current playback |
| `/tts model [full \| mini]` | Switch between **Full Pokka** (497 MB, 40 voices, 25 langs) and **Pokka Mini** (162 MB, 30 voices, 15 langs) |
| `/tts lang [code]` | Pick language / accent (`en`, `ja`, `fr`, `de`, ... or `auto`) |
| `/tts voice [id \| path.wav]` | Pick a built-in/cloned voice, or clone a `.wav`/`.mp3`/`.flac`/`.ogg` file |
| `/tts variety [code]` | Pick dialect (`en-US`, `en-GB`, `en-AU`, `pt-BR`/`pt-PT`, `ar-*`) |
| `/tts last` / `/tts full` | Speak the last reply (smart summary or verbatim) |
| `/tts say <text>` | Speak arbitrary text |
| `/tts keymode [full \| summary]` | Set what `Alt+K` does |
| `/tts bar [hints \| icons \| detail]` | Switch the single-line status bar style (`hints` default, `icons`, or `detail`) |
| `/tts telegram [voice \| always \| off \| mute \| link \| status]` | Configure `omp-telegram` voice replies & local speaker mute |
| `/tts summary [on \| off]` | Toggle smart voice summarization for long/table/code replies |
| `/tts sumstyle [prefix \| standalone]` | `prefix` reuses your hot KV cache slot; `standalone` uses a tiny separate call |
| `/tts threshold <chars>` | Character length trigger for smart summary (default: `900`) |
| `/tts prenorm [on \| off]` | English number/unit pre-normalizer for foreign-accent modes (e.g. `lang=ja` on English text) |
| `/tts split [on \| off]` | Toggle sentence chunking (`on`, default) vs continuous paragraph streaming (`off`) |
| `/tts mid [on \| off]` | Speak pre-tool assistant messages immediately |
| `/tts code [on \| off]` / `/tts urls [on \| off]` | Skip fenced code blocks / URLs |
| `/tts temp <0.05-1.0>` / `/tts pause <0.0-2.0>` / `/tts maxchars <N \| 0>` | Tune synthesis & pauses |
| `/tts idle <seconds \| 0>` / `/tts unload` / `/tts status` / `/tts restart` | Lifecycle controls |

## Telegram Voice Compatibility (`omp-telegram`)

If [`omp-telegram`](https://github.com/can1357/oh-my-pi) is installed, `omp-voice` automatically supports full **voice-to-voice** conversations with zero `ffmpeg` required:

1. Run **`/voice telegram link`** once (also runs automatically during `/voice setup` if `omp-telegram` is detected). This safely writes `transcribeCommand` into `~/.omp/agent/telegram/access.json` without touching your pairing or allowlist.
2. Send a voice note in Telegram → **Phonon-2.5 STT** transcribes `.oga` Opus locally (using the warm worker over localhost IPC when running, ~0.3s) → the agent thinks and replies with **both text and a Pokka TTS OGG/Opus voice bubble**.
3. By default, PC speakers are **muted** on Telegram turns (`telegramMuteLocal: true`) and voice replies trigger only when you send a voice note (`telegramMode: "voice"`). Change anytime with `/tts telegram always | voice | off | mute`.

*Other Telegram extensions can reuse `extensions/phonon-stt/transcribe-cli.py {file}` directly if they support a custom transcribe command.*

## Models & Storage

All runtime files and user data live in `~/.omp/agent/cache/omp-voice/` (override with `OMP_VOICE_CACHE_DIR`):

- `venv/` — isolated Python 3.12+ environment
- `models/pokka-q8/` & `models/pokka-mini-q8/` — optional local offline bundles
- `hf_cache/` — Hugging Face download cache (auto-populated on first use)
- `voices/` — saved zero-shot cloned voice presets (`.safetensors`, ~8–13 KB each)
- `stt-config.json` / `tts-config.json` / `ui-config.json` — persisted settings

Phonon-2.5 English (~158 MB) is cached by `fermion-research` in `~/.cache/fermion/speech/`.

## License

Code is MIT licensed. Model weights follow their respective licenses:
- Phonon-2.5 English (`fermionresearch/phonon`)
- Pokka 1.0 Full & Mini (`bgub/pokka`, Apache-2.0)
