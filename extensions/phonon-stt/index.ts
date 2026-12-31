import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import readline from "node:readline";
import { fileURLToPath } from "node:url";
import {
	ensureCacheDirs,
	ensurePythonRuntime,
	getCacheDir,
	getHfCacheDir,
	getSttConfigPath,
	resolveExistingPython,
} from "../shared/runtime.ts";
import {
	clearSetupBar,
	getVoiceBarStyle,
	registerSetupCompleteHook,
	setNeedsSetup,
	setSetupBar,
	setSttBarState,
	setVoiceBarStyle,
	type SttPhase,
	type VoiceBarStyle,
} from "../shared/voice-bar.ts";

interface ExtensionUI {
	notify(message: string, level?: "info" | "warning" | "error"): void;
	setStatus(key: string, text: string | undefined): void;
	getEditorText(): string;
	setEditorText(text: string): void;
	onTerminalInput?: (handler: (data: string) => { consume?: boolean; data?: string } | void) => () => void;
}

interface ExtensionContext {
	hasUI: boolean;
	cwd: string;
	ui: ExtensionUI;
}

interface ExtensionAPI {
	on(event: string, handler: (event: unknown, ctx: ExtensionContext) => void | Promise<void>): void;
	registerCommand(
		name: string,
		options: {
			description: string;
			handler: (args: string, ctx: ExtensionContext) => void | Promise<void>;
		},
	): void;
	registerShortcut?: (
		shortcut: string,
		options: {
			description: string;
			handler: (ctx: ExtensionContext) => void | Promise<void>;
		},
	) => void;
}

interface SttConfig {
	pythonPath?: string;
	model: string;
	mode: "hold" | "toggle";
	device: number | null;
	focusOnly: boolean;
	hotwords: string[];
	idleUnloadSeconds: number;
}

const EXT_DIR = path.dirname(fileURLToPath(import.meta.url));
const WORKER_PATH = path.join(EXT_DIR, "worker.py");
const CONFIG_PATH = getSttConfigPath();

const DEFAULT_CONFIG: SttConfig = {
	model: "phonon-2.5-en",
	mode: "hold",
	device: null,
	focusOnly: true,
	hotwords: [],
	idleUnloadSeconds: 180,
};

function loadConfig(): SttConfig {
	try {
		if (!fs.existsSync(CONFIG_PATH)) return { ...DEFAULT_CONFIG };
		const parsed = JSON.parse(fs.readFileSync(CONFIG_PATH, "utf8")) as Partial<SttConfig>;
		return {
			pythonPath: typeof parsed.pythonPath === "string" && parsed.pythonPath ? parsed.pythonPath : undefined,
			model: typeof parsed.model === "string" && parsed.model ? parsed.model : DEFAULT_CONFIG.model,
			mode: parsed.mode === "toggle" ? "toggle" : "hold",
			device: typeof parsed.device === "number" ? parsed.device : null,
			focusOnly: typeof parsed.focusOnly === "boolean" ? parsed.focusOnly : true,
			hotwords: Array.isArray(parsed.hotwords)
				? parsed.hotwords.map((w) => String(w).trim()).filter(Boolean).slice(0, 25)
				: [],
			idleUnloadSeconds:
				typeof parsed.idleUnloadSeconds === "number" && parsed.idleUnloadSeconds >= 0
					? parsed.idleUnloadSeconds
					: DEFAULT_CONFIG.idleUnloadSeconds,
		};
	} catch {
		return { ...DEFAULT_CONFIG };
	}
}

function saveConfig(cfg: SttConfig): void {
	try {
		ensureCacheDirs();
		fs.writeFileSync(CONFIG_PATH, JSON.stringify(cfg, null, 2) + "\n", "utf8");
	} catch {
		// Non-fatal if config cannot be persisted.
	}
}

export default function phononSttExtension(pi: ExtensionAPI): void {
	let config = loadConfig();
	let activeCtx: ExtensionContext | null = null;
	let worker: ChildProcessWithoutNullStreams | null = null;
	let startingPromise: Promise<void> | null = null;
	let detachTerminalInput: (() => void) | null = null;
	let shuttingDown = false;
	const isWindows = process.platform === "win32";
	const triggerLabel = isWindows ? "LCtrl+LAlt" : "Alt+V";
	let phase: SttPhase = "idle";

	const setPhase = (next: SttPhase): void => {
		phase = next;
		setSttBarState(activeCtx, { phase, trigger: triggerLabel, mode: config.mode });
	};

	const notify = (message: string, level: "info" | "warning" | "error" = "info"): void => {
		if (!activeCtx?.hasUI) return;
		try {
			activeCtx.ui.notify(message, level);
		} catch {
			// Ignore notifications if TUI is unavailable.
		}
	};

	const sendCmd = (payload: Record<string, unknown>): boolean => {
		if (!worker || worker.killed || !worker.stdin.writable) return false;
		try {
			worker.stdin.write(JSON.stringify(payload) + "\n");
			return true;
		} catch {
			return false;
		}
	};

	const pasteIntoEditor = (text: string): void => {
		if (!activeCtx?.hasUI) return;
		const trimmed = text.trim();
		if (!trimmed) return;
		const current = activeCtx.ui.getEditorText() ?? "";
		let next: string;
		if (current.trim().length === 0) {
			next = trimmed;
		} else if (/\s$/.test(current)) {
			next = `${current}${trimmed}`;
		} else {
			next = `${current} ${trimmed}`;
		}
		activeCtx.ui.setEditorText(next);
	};

	const bindTerminalFocusListener = (ctx: ExtensionContext): void => {
		if (detachTerminalInput) {
			try {
				detachTerminalInput();
			} catch {
				// Ignore cleanup errors.
			}
			detachTerminalInput = null;
		}
		if (!ctx.hasUI || typeof ctx.ui.onTerminalInput !== "function") return;
		if (isWindows && process.stdout.isTTY) {
			try {
				// Ask Windows Terminal / ConPTY to emit DECSET 1004 focus in/out events (\x1b[I / \x1b[O).
				process.stdout.write("\x1b[?1004h");
			} catch {
				// Optional enhancement.
			}
		}
		let lastTouchAt = 0;
		try {
			detachTerminalInput = ctx.ui.onTerminalInput((data: string) => {
				if (data.includes("\x1b[I")) {
					sendCmd({ cmd: "set_tab_focused", focused: true });
				} else if (data.includes("\x1b[O")) {
					sendCmd({ cmd: "set_tab_focused", focused: false });
				} else if (data.length > 0) {
					const now = Date.now();
					if (now - lastTouchAt >= 1000) {
						lastTouchAt = now;
						sendCmd({ cmd: "touch_focus" });
					}
				}
			});
		} catch {
			// Optional enhancement; foreground PID check still works without it.
		}
	};

	const stopWorker = (): void => {
		const proc = worker;
		worker = null;
		if (!proc) return;
		try {
			if (proc.stdin.writable) {
				proc.stdin.write(JSON.stringify({ cmd: "quit" }) + "\n");
				proc.stdin.end();
			}
		} catch {
			// Ignore write failures during shutdown.
		}
		setTimeout(() => {
			try {
				if (!proc.killed) proc.kill();
			} catch {
				// Already exited.
			}
		}, 400);
	};

	const handleWorkerEvent = (msg: Record<string, unknown>): void => {
		const ev = String(msg.event ?? "");
		switch (ev) {
			case "standby":
			case "unloaded":
			case "ready":
				clearSetupBar(activeCtx);
				setPhase("idle");
				break;
			case "empty":
			case "cancelled":
			case "idle":
				setPhase("idle");
				break;
			case "progress":
				setSetupBar(activeCtx, {
					percent: typeof msg.percent === "number" ? msg.percent : undefined,
					detail: String(msg.detail ?? "Downloading Phonon-2.5..."),
				});
				break;
			case "loading":
				setPhase("loading");
				break;
			case "recording":
				setPhase("recording");
				break;
			case "transcribing":
				setPhase("transcribing");
				break;
			case "transcript": {
				const text = typeof msg.text === "string" ? msg.text : "";
				if (text) pasteIntoEditor(text);
				setPhase("idle");
				break;
			}
			case "config":
				if (msg.mode === "hold" || msg.mode === "toggle") config.mode = msg.mode;
				if (typeof msg.focusOnly === "boolean") config.focusOnly = msg.focusOnly;
				if (msg.device === null || typeof msg.device === "number") config.device = msg.device as number | null;
				if (Array.isArray(msg.hotwords)) config.hotwords = msg.hotwords.map(String);
				saveConfig(config);
				setPhase("idle");
				break;
			case "devices": {
				const devs = Array.isArray(msg.devices) ? (msg.devices as Array<Record<string, unknown>>) : [];
				const current = msg.current;
				if (devs.length === 0) {
					notify("No microphone input devices found.", "warning");
					break;
				}
				const lines = devs.map((d) => {
					const marker = current === d.id ? "* " : current === null && d.isDefault ? "* " : "  ";
					const defTag = d.isDefault ? " [default]" : "";
					return `${marker}${d.id}: ${d.name} (${d.hostapi}, ${d.samplerate} Hz)${defTag}`;
				});
				notify(`Input microphones (use /stt mic <id|default>):\n${lines.join("\n")}`, "info");
				break;
			}
			case "status": {
				const lines = [
					`Model: ${msg.model} (${msg.runtime})`,
					`Ready: ${msg.ready ? "yes" : "standby"} | Hook: ${msg.hookActive ? "active (LCtrl+LAlt)" : isWindows ? "inactive" : "n/a (use Alt+V)"}`,
					`Mode: ${msg.mode} | Focus-only: ${msg.focusOnly ? "on" : "off"} (tab focused: ${msg.tabFocused ? "yes" : "no"})`,
					`Mic: ${msg.device === null || msg.device === undefined ? "system default" : `device #${msg.device}`}`,
					`Hotwords: ${Array.isArray(msg.hotwords) && msg.hotwords.length > 0 ? msg.hotwords.join(", ") : "(none)"}`,
					`Idle unload: ${msg.idleUnloadSeconds}s`,
				];
				if (typeof msg.lastDecodeSeconds === "number") {
					lines.push(`Last decode: ${msg.lastDecodeSeconds}s for ${msg.lastAudioSeconds}s audio`);
				}
				notify(lines.join("\n"), "info");
				break;
			}
			case "error":
				clearSetupBar(activeCtx);
				notify(`Phonon STT: ${String(msg.message ?? "unknown error")}`, "error");
				setPhase("error");
				break;
		}
	};

	const startWorker = async (): Promise<void> => {
		if (shuttingDown) return;
		if (worker && !worker.killed) return;
		if (startingPromise) return startingPromise;

		startingPromise = (async () => {
			if (!fs.existsSync(WORKER_PATH)) {
				notify(`Phonon STT worker not found: ${WORKER_PATH}`, "error");
				setPhase("error");
				return;
			}

			let pythonPath = resolveExistingPython(config.pythonPath);
			if (!pythonPath) {
				setPhase("installing");
				try {
					pythonPath = await ensurePythonRuntime(config.pythonPath, (p) => setSetupBar(activeCtx, p), 2);
					setNeedsSetup(activeCtx, false);
				} catch (err) {
					clearSetupBar(activeCtx);
					setPhase("error");
					notify(`Phonon STT setup failed: ${err instanceof Error ? err.message : String(err)}`, "error");
					return;
				} finally {
					clearSetupBar(activeCtx);
				}
			}

			if (shuttingDown) return;
			const args = [
				"-u",
				WORKER_PATH,
				"--model",
				config.model,
				"--mode",
				config.mode,
				"--parent-pid",
				String(process.pid),
				"--idle-unload",
				String(config.idleUnloadSeconds),
			];
			if (config.device !== null) args.push("--device", String(config.device));
			if (!config.focusOnly) args.push("--no-focus-only");
			if (!isWindows) args.push("--no-hook");
			if (config.hotwords.length > 0) args.push("--hotwords", config.hotwords.join(","));

			setPhase("idle");
			const proc = spawn(pythonPath, args, {
				stdio: ["pipe", "pipe", "pipe"],
				windowsHide: true,
				env: {
					...process.env,
					CUDA_VISIBLE_DEVICES: "",
					OMP_VOICE_CACHE_DIR: getCacheDir(),
					HF_HOME: process.env.HF_HOME || getHfCacheDir(),
					HF_HUB_DISABLE_SYMLINKS_WARNING: "1",
					PYTHONUTF8: "1",
				},
			});
			worker = proc;

			const rl = readline.createInterface({ input: proc.stdout });
			rl.on("line", (line) => {
				const trimmed = line.trim();
				if (!trimmed) return;
				try {
					handleWorkerEvent(JSON.parse(trimmed) as Record<string, unknown>);
				} catch {
					// Ignore non-JSON stdout noise.
				}
			});

			let stderrTail = "";
			proc.stderr.on("data", (chunk: Buffer) => {
				stderrTail = (stderrTail + chunk.toString("utf8")).slice(-1000);
			});

			proc.on("exit", (code) => {
				if (worker === proc) {
					worker = null;
					if (!shuttingDown && code !== 0) {
						setPhase("error");
						const detail = stderrTail.trim() ? `\n${stderrTail.trim()}` : "";
						notify(`Phonon STT worker exited (code ${code}). Run /stt restart.${detail}`, "warning");
					}
				}
			});

			proc.on("error", (err) => {
				if (worker === proc) {
					worker = null;
					setPhase("error");
					notify(`Failed to start Phonon STT worker: ${err.message}`, "error");
				}
			});
		})().finally(() => {
			startingPromise = null;
		});

		return startingPromise;
	};

	const ensureWorkerAndSend = async (payload: Record<string, unknown>): Promise<void> => {
		if (!worker || worker.killed) {
			await startWorker();
		}
		sendCmd(payload);
	};

	pi.on("session_start", (_event, ctx) => {
		activeCtx = ctx;
		if (!ctx.hasUI) return;
		bindTerminalFocusListener(ctx);
		const hasPy = Boolean(resolveExistingPython(config.pythonPath));
		setNeedsSetup(ctx, !hasPy);
		setPhase("idle");
		registerSetupCompleteHook(() => {
			if (isWindows && !worker && !shuttingDown && resolveExistingPython(config.pythonPath)) {
				void startWorker();
			}
		});
		// On Windows, start the lightweight 0%-CPU LCtrl+LAlt hook only if the venv already exists;
		// on fresh machines, show "Setup needed · run /voice setup" so startup stays instant.
		if (isWindows && !worker && hasPy) {
			void startWorker();
		}
	});

	pi.on("session_switch", (_event, ctx) => {
		activeCtx = ctx;
		if (!ctx.hasUI) return;
		bindTerminalFocusListener(ctx);
		setPhase(phase);
	});

	pi.on("session_shutdown", () => {
		shuttingDown = true;
		clearSetupBar(activeCtx);
		if (detachTerminalInput) {
			try {
				detachTerminalInput();
			} catch {
				// Ignore cleanup errors.
			}
			detachTerminalInput = null;
		}
		stopWorker();
	});

	if (!isWindows && typeof pi.registerShortcut === "function") {
		pi.registerShortcut("alt+v", {
			description: "Toggle Phonon-2.5 STT recording",
			handler: async (ctx) => {
				activeCtx = ctx;
				await ensureWorkerAndSend({ cmd: "toggle" });
			},
		});
	}

	pi.registerCommand("stt", {
		description: "Control local Phonon-2.5 speech-to-text (/stt status|mode|bar|mic|hotwords|focus|idle|unload|restart)",
		handler: async (rawArgs, ctx) => {
			activeCtx = ctx;
			const parts = rawArgs.trim().split(/\s+/).filter(Boolean);
			const sub = (parts[0] || "status").toLowerCase();

			if (sub === "status") {
				if (!worker || !sendCmd({ cmd: "status" })) {
					const hasPy = Boolean(resolveExistingPython(config.pythonPath));
					notify(
						[
							`Model: ${config.model} (not started — ${hasPy ? "venv ready" : "will auto-setup venv on first use"})`,
							`Mode: ${config.mode} | Focus-only: ${config.focusOnly ? "on" : "off"} | Idle unload: ${config.idleUnloadSeconds}s`,
							`Trigger: ${isWindows ? "LCtrl+LAlt (or /stt start)" : "Alt+V (or /stt start)"}`,
						].join("\n"),
						"info",
					);
				}
				return;
			}
			if (sub === "restart") {
				shuttingDown = false;
				stopWorker();
				setTimeout(() => void startWorker(), 250);
				notify("Restarting Phonon STT worker...", "info");
				return;
			}
			if (sub === "mode") {
				const target = (parts[1] || "").toLowerCase();
				if (target !== "hold" && target !== "toggle") {
					notify(`Current mode: ${config.mode}. Usage: /stt mode hold | /stt mode toggle`, "info");
					return;
				}
				config.mode = target;
				saveConfig(config);
				setPhase(phase);
				sendCmd({ cmd: "set_mode", mode: target });
				notify(
					target === "hold"
						? "STT mode set to HOLD (hold LCtrl+LAlt to speak, release to paste)."
						: "STT mode set to TOGGLE (tap LCtrl+LAlt to start, tap again to paste).",
					"info",
				);
				return;
			}
			if (sub === "bar") {
				const arg = (parts[1] || "").toLowerCase();
				const order: VoiceBarStyle[] = ["hints", "icons", "detail"];
				let target: VoiceBarStyle;
				if (!arg) {
					const idx = order.indexOf(getVoiceBarStyle());
					target = order[(idx + 1) % order.length];
				} else if (arg === "hints" || arg === "icons" || arg === "detail") {
					target = arg;
				} else {
					notify(`Current status bar style: ${getVoiceBarStyle()}. Usage: /stt bar hints | icons | detail`, "warning");
					return;
				}
				setVoiceBarStyle(ctx, target);
				notify(`Status bar style set to ${target}.`, "info");
				return;
			}
			if (sub === "mic") {
				const arg = parts[1];
				if (!arg) {
					await ensureWorkerAndSend({ cmd: "list_devices" });
					return;
				}
				if (arg.toLowerCase() === "default") {
					config.device = null;
					saveConfig(config);
					sendCmd({ cmd: "set_device", device: null });
					notify("STT microphone set to system default.", "info");
					return;
				}
				const id = Number.parseInt(arg, 10);
				if (Number.isNaN(id) || id < 0) {
					notify("Usage: /stt mic [device_id|default]", "warning");
					return;
				}
				config.device = id;
				saveConfig(config);
				sendCmd({ cmd: "set_device", device: id });
				notify(`STT microphone set to device #${id}.`, "info");
				return;
			}
			if (sub === "focus") {
				const arg = (parts[1] || "").toLowerCase();
				if (arg !== "on" && arg !== "off") {
					notify(`Focus-only is ${config.focusOnly ? "on" : "off"}. Usage: /stt focus on | off`, "info");
					return;
				}
				config.focusOnly = arg === "on";
				saveConfig(config);
				sendCmd({ cmd: "set_focus_only", focusOnly: config.focusOnly });
				notify(
					config.focusOnly
						? "STT focus-only ON (LCtrl+LAlt only triggers when this terminal is focused)."
						: "STT focus-only OFF (LCtrl+LAlt triggers from any window).",
					"info",
				);
				return;
			}
			if (sub === "hotwords") {
				const rest = rawArgs.trim().slice(sub.length).trim();
				if (!rest) {
					notify(
						`Hotwords: ${config.hotwords.length > 0 ? config.hotwords.join(", ") : "(none)"}\nUsage: /stt hotwords word1, word2 | /stt hotwords clear`,
						"info",
					);
					return;
				}
				const words =
					rest.toLowerCase() === "clear"
						? []
						: rest.split(",").map((w) => w.trim()).filter(Boolean).slice(0, 25);
				config.hotwords = words;
				saveConfig(config);
				sendCmd({ cmd: "set_hotwords", hotwords: words });
				notify(words.length > 0 ? `STT hotwords updated: ${words.join(", ")}` : "STT hotwords cleared.", "info");
				return;
			}
			if (sub === "idle") {
				const v = Number.parseInt(parts[1] || "", 10);
				if (Number.isNaN(v) || v < 0) {
					notify(`Current STT idle auto-unload: ${config.idleUnloadSeconds}s (0 = never). Usage: /stt idle <seconds|0>`, "info");
					return;
				}
				config.idleUnloadSeconds = v;
				saveConfig(config);
				sendCmd({ cmd: "set_idle_unload", seconds: v });
				notify(v === 0 ? "STT auto-unload disabled." : `STT model will auto-unload after ${v}s idle.`, "info");
				return;
			}
			if (sub === "unload") {
				sendCmd({ cmd: "unload" });
				notify("Unloaded Phonon-2.5 model from RAM (hook still active).", "info");
				return;
			}
			if (sub === "start") {
				await ensureWorkerAndSend({ cmd: "start" });
				return;
			}
			if (sub === "stop") {
				sendCmd({ cmd: "stop" });
				return;
			}

			notify(
				"Usage:\n  /stt status\n  /stt mode hold | toggle\n  /stt bar hints | icons | detail\n  /stt mic [id|default]\n  /stt hotwords <w1, w2> | clear\n  /stt focus on | off\n  /stt idle <seconds|0>\n  /stt unload\n  /stt start | stop | restart",
				"info",
			);
		},
	});
}
