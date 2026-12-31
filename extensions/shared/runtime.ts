import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import readline from "node:readline";
import { fileURLToPath } from "node:url";

export interface SetupProgress {
	step?: number;
	totalSteps?: number;
	percent?: number;
	detail: string;
}

const SHARED_DIR = path.dirname(fileURLToPath(import.meta.url));
const PRELOAD_PATH = path.join(SHARED_DIR, "preload.py");

const REQUIRED_PACKAGES = [
	"fermion-research[speech]",
	"pokka-tts",
	"sounddevice",
	"num2words",
	"safetensors",
];

// On Linux, fermion-research unconditionally pulls nvidia-cublas-cu12 (~500 MB)
// and resolving fermion-research[speech] from PyPI can upgrade torch+cpu to CUDA torch (~3 GB).
// Installing CPU torch from the PyTorch CPU index, then pure-CPU deps, then fermion-research --no-deps
// keeps Linux 100% CPU-only (~280 MB total).
const LINUX_CPU_DEPS = [
	"pokka-tts",
	"transformers>=5.0",
	"jinja2",
	"zstandard",
	"sounddevice",
	"num2words",
	"safetensors",
];

export function getCacheDir(): string {
	const override = process.env.OMP_VOICE_CACHE_DIR?.trim();
	if (override) return override;
	return path.join(os.homedir(), ".omp", "agent", "cache", "omp-voice");
}

export function getVenvDir(): string {
	return path.join(getCacheDir(), "venv");
}

export function getVenvPythonPath(): string {
	const venvDir = getVenvDir();
	return process.platform === "win32"
		? path.join(venvDir, "Scripts", "python.exe")
		: path.join(venvDir, "bin", "python");
}

export function getVenvReadyMarkerPath(): string {
	return path.join(getVenvDir(), ".omp-voice-ready");
}

function hasManagedPackages(venvDir: string): boolean {
	try {
		if (process.platform === "win32") {
			const sp = path.join(venvDir, "Lib", "site-packages");
			return fs.existsSync(path.join(sp, "pokka")) && fs.existsSync(path.join(sp, "torch"));
		}
		const libDir = path.join(venvDir, "lib");
		if (!fs.existsSync(libDir)) return false;
		for (const entry of fs.readdirSync(libDir)) {
			if (!entry.startsWith("python")) continue;
			const sp = path.join(libDir, entry, "site-packages");
			if (fs.existsSync(path.join(sp, "pokka")) && fs.existsSync(path.join(sp, "torch"))) {
				return true;
			}
		}
	} catch {
		// Treat unreadable venv as incomplete.
	}
	return false;
}

export function getModelsDir(): string {
	return path.join(getCacheDir(), "models");
}

export function getVoicesDir(): string {
	return path.join(getCacheDir(), "voices");
}

export function getHfCacheDir(): string {
	return path.join(getCacheDir(), "hf_cache");
}

export function getSttConfigPath(): string {
	return path.join(getCacheDir(), "stt-config.json");
}

export function getTtsConfigPath(): string {
	return path.join(getCacheDir(), "tts-config.json");
}

export function getUiConfigPath(): string {
	return path.join(getCacheDir(), "ui-config.json");
}

export function ensureCacheDirs(): void {
	for (const dir of [getCacheDir(), getModelsDir(), getVoicesDir(), getHfCacheDir()]) {
		fs.mkdirSync(dir, { recursive: true });
	}
}

export function resolveExistingPython(customPythonPath?: string): string | null {
	const envPy = process.env.OMP_VOICE_PYTHON?.trim();
	if (envPy && fs.existsSync(envPy)) return envPy;

	const cfgPy = customPythonPath?.trim();
	if (cfgPy && fs.existsSync(cfgPy)) return cfgPy;

	const venvPy = getVenvPythonPath();
	if (fs.existsSync(venvPy)) {
		if (fs.existsSync(getVenvReadyMarkerPath()) || hasManagedPackages(getVenvDir())) {
			return venvPy;
		}
	}

	return null;
}

function runCommand(
	cmd: string,
	args: string[],
	env?: NodeJS.ProcessEnv,
	onLine?: (line: string) => void,
): Promise<{ code: number; stdout: string; stderr: string }> {
	return new Promise((resolve) => {
		let stdout = "";
		let stderr = "";
		let outBuf = "";
		let errBuf = "";
		let settled = false;
		const pumpLines = (chunk: string, isErr: boolean): void => {
			if (!onLine) return;
			const combined = (isErr ? errBuf : outBuf) + chunk;
			const parts = combined.split(/\r\n|\r|\n/);
			const remainder = parts.pop() ?? "";
			if (isErr) errBuf = remainder;
			else outBuf = remainder;
			for (const line of parts) {
				const trimmed = line.trim();
				if (trimmed) onLine(trimmed);
			}
		};
		const finish = (code: number) => {
			if (settled) return;
			settled = true;
			if (onLine) {
				if (outBuf.trim()) onLine(outBuf.trim());
				if (errBuf.trim()) onLine(errBuf.trim());
			}
			resolve({ code, stdout, stderr });
		};
		try {
			const child = spawn(cmd, args, {
				stdio: ["ignore", "pipe", "pipe"],
				windowsHide: true,
				env: {
					...(env ?? process.env),
					PYTHONUNBUFFERED: "1",
					PIP_PROGRESS_BAR: "ascii",
				},
			});
			child.stdout?.on("data", (chunk: Buffer) => {
				const text = chunk.toString("utf8");
				stdout = (stdout + text).slice(-2000);
				pumpLines(text, false);
			});
			child.stderr?.on("data", (chunk: Buffer) => {
				const text = chunk.toString("utf8");
				stderr = (stderr + text).slice(-2000);
				pumpLines(text, true);
			});
			child.on("error", (err) => {
				stderr = `${stderr}\n${err.message}`.trim();
				finish(-1);
			});
			child.on("exit", (code) => {
				finish(code ?? -1);
			});
		} catch (err) {
			stderr = err instanceof Error ? err.message : String(err);
			finish(-1);
		}
	});
}

function createInstallerLineParser(
	onProgress: (p: SetupProgress) => void,
	step: number,
	totalSteps: number,
): (line: string) => void {
	let currentPkg = "packages";
	let lastEmit = 0;

	return (rawLine: string) => {
		const line = rawLine.replace(/\x1b\[[0-9;]*[a-zA-Z]/g, "").trim();
		if (!line) return;
		const now = Date.now();

		// pip / uv progress: "64.0/132.2 MB" or "64.0/132.2 MiB"
		const fracMatch = line.match(/(\d+(?:\.\d+)?)\s*\/\s*(\d+(?:\.\d+)?)\s*(ki?B|Mi?B|Gi?B)/i);
		if (fracMatch) {
			const cur = Number.parseFloat(fracMatch[1]);
			const tot = Number.parseFloat(fracMatch[2]);
			const unit = fracMatch[3];
			if (tot > 0 && (now - lastEmit >= 180 || cur >= tot)) {
				lastEmit = now;
				const pct = Math.max(0, Math.min(100, Math.round((cur / tot) * 100)));
				onProgress({
					step,
					totalSteps,
					percent: pct,
					detail: `Downloading ${currentPkg} (${fracMatch[1]}/${fracMatch[2]} ${unit})`,
				});
			}
			return;
		}

		// pip / uv: "Downloading torch-2.16.0-...whl (132.2 MB)" or "Downloading fermion-research (38.7MiB)"
		const pipDlMatch = line.match(/^Downloading\s+([^\s]+?)(?:-\d[^\s]*)?(?:\.whl|\.tar\.gz)?(?:\s+\(([^)]+)\))?$/i);
		if (pipDlMatch) {
			currentPkg = pipDlMatch[1].replace(/\.(?:whl|tar\.gz)$/i, "");
			const size = pipDlMatch[2] ? ` (${pipDlMatch[2]})` : "";
			lastEmit = now;
			onProgress({ step, totalSteps, detail: `Downloading ${currentPkg}${size}` });
			return;
		}

		// pip: "Collecting ..."
		const collectMatch = line.match(/^Collecting\s+([A-Za-z0-9._-]+)/);
		if (collectMatch) {
			currentPkg = collectMatch[1];
			if (now - lastEmit >= 250) {
				lastEmit = now;
				onProgress({ step, totalSteps, detail: `Collecting ${currentPkg}...` });
			}
			return;
		}

		// pip: "Installing collected packages: ..."
		if (/^Installing collected packages:/i.test(line)) {
			lastEmit = now;
			onProgress({ step, totalSteps, percent: 90, detail: "Installing packages..." });
			return;
		}

		// uv summary lines
		const uvMatch = line.match(/^(Using CPython .+|Resolved \d+ packages?.+|Prepared \d+ packages?.+|Installed \d+ packages?.+)/i);
		if (uvMatch) {
			lastEmit = now;
			onProgress({ step, totalSteps, detail: uvMatch[1] });
		}
	};
}

async function hasCommand(cmd: string, args: string[] = ["--version"]): Promise<boolean> {
	const res = await runCommand(cmd, args);
	return res.code === 0;
}

async function findPython312(): Promise<{ cmd: string; prefixArgs: string[] } | null> {
	const candidates: Array<{ cmd: string; prefixArgs: string[] }> = [];

	if (process.platform === "win32") {
		candidates.push({ cmd: "py", prefixArgs: ["-3.12"] });
		candidates.push({ cmd: "py", prefixArgs: ["-3"] });
		const localAppData = process.env.LOCALAPPDATA;
		if (localAppData) {
			const direct312 = path.join(localAppData, "Programs", "Python", "Python312", "python.exe");
			if (fs.existsSync(direct312)) {
				candidates.push({ cmd: direct312, prefixArgs: [] });
			}
			const direct313 = path.join(localAppData, "Programs", "Python", "Python313", "python.exe");
			if (fs.existsSync(direct313)) {
				candidates.push({ cmd: direct313, prefixArgs: [] });
			}
		}
		candidates.push({ cmd: "python", prefixArgs: [] });
	} else {
		candidates.push({ cmd: "python3.12", prefixArgs: [] });
		candidates.push({ cmd: "python3.13", prefixArgs: [] });
		candidates.push({ cmd: "python3", prefixArgs: [] });
		candidates.push({ cmd: "python", prefixArgs: [] });
	}

	const checkCode = "import sys; raise SystemExit(0 if sys.version_info >= (3, 12) else 1)";
	for (const c of candidates) {
		const res = await runCommand(c.cmd, [...c.prefixArgs, "-c", checkCode]);
		if (res.code === 0) return c;
	}
	return null;
}

async function bootstrapVenv(
	onProgress: (p: SetupProgress) => void,
	totalSteps: number,
): Promise<string> {
	ensureCacheDirs();
	const venvDir = getVenvDir();
	const venvPy = getVenvPythonPath();
	const onLine = createInstallerLineParser(onProgress, 2, totalSteps);

	const writeReadyMarker = (): void => {
		try {
			fs.writeFileSync(getVenvReadyMarkerPath(), new Date().toISOString() + "\n", "utf8");
		} catch {
			// Non-fatal; package presence fallback still detects completion.
		}
	};

	// 1. Prefer `uv` if available (fast + auto-downloads Python 3.12 if missing).
	if (await hasCommand("uv", ["--version"])) {
		if (!fs.existsSync(venvPy)) {
			onProgress({ step: 1, totalSteps, detail: "Creating Python 3.12 venv with uv..." });
			const mk = await runCommand("uv", ["venv", "--python", "3.12", venvDir], undefined, (line) => {
				onLine(line);
			});
			if (mk.code !== 0) {
				throw new Error(`uv venv failed: ${(mk.stderr || mk.stdout).trim()}`);
			}
		} else {
			onProgress({ step: 1, totalSteps, detail: "Reusing existing Python venv..." });
		}
		if (process.platform === "linux") {
			onProgress({ step: 2, totalSteps, detail: "Downloading PyTorch CPU (~180 MB)..." });
			const torchInst = await runCommand(
				"uv",
				[
					"pip",
					"install",
					"--python",
					venvPy,
					"--index-url",
					"https://download.pytorch.org/whl/cpu",
					"torch>=2.5",
				],
				undefined,
				onLine,
			);
			if (torchInst.code !== 0) {
				throw new Error(`uv pip install torch (cpu) failed: ${(torchInst.stderr || torchInst.stdout).trim()}`);
			}
			onProgress({ step: 2, totalSteps, detail: "Installing Pokka TTS & speech deps..." });
			const depsInst = await runCommand("uv", ["pip", "install", "--python", venvPy, ...LINUX_CPU_DEPS], undefined, onLine);
			if (depsInst.code !== 0) {
				throw new Error(`uv pip install deps failed: ${(depsInst.stderr || depsInst.stdout).trim()}`);
			}
			onProgress({ step: 2, totalSteps, detail: "Installing Phonon STT (39 MB)..." });
			const fermionInst = await runCommand(
				"uv",
				["pip", "install", "--python", venvPy, "--no-deps", "fermion-research"],
				undefined,
				onLine,
			);
			if (fermionInst.code !== 0) {
				throw new Error(`uv pip install fermion-research failed: ${(fermionInst.stderr || fermionInst.stdout).trim()}`);
			}
		} else {
			onProgress({ step: 2, totalSteps, detail: "Installing Phonon STT & Pokka TTS packages..." });
			const inst = await runCommand("uv", ["pip", "install", "--python", venvPy, ...REQUIRED_PACKAGES], undefined, onLine);
			if (inst.code !== 0) {
				throw new Error(`uv pip install failed: ${(inst.stderr || inst.stdout).trim()}`);
			}
		}
		writeReadyMarker();
		return venvPy;
	}

	// 2. Fallback to system Python >= 3.12 + pip.
	const py = await findPython312();
	if (!py) {
		const installHint =
			process.platform === "win32"
				? "winget install astral-sh.uv"
				: "curl -LsSf https://astral.sh/uv/install.sh | sh";
		throw new Error(
			`Neither 'uv' nor Python 3.12+ was found. Install uv (${installHint}) or Python 3.12+, then retry.`,
		);
	}

	if (!fs.existsSync(venvPy)) {
		onProgress({ step: 1, totalSteps, detail: "Creating isolated Python venv..." });
		const mk = await runCommand(py.cmd, [...py.prefixArgs, "-m", "venv", venvDir]);
		if (mk.code !== 0) {
			throw new Error(`python -m venv failed: ${(mk.stderr || mk.stdout).trim()}`);
		}
	} else {
		onProgress({ step: 1, totalSteps, detail: "Reusing existing Python venv..." });
	}
	if (process.platform === "linux") {
		onProgress({ step: 2, totalSteps, detail: "Downloading PyTorch CPU (~180 MB)..." });
		const torchInst = await runCommand(
			venvPy,
			[
				"-m",
				"pip",
				"install",
				"--index-url",
				"https://download.pytorch.org/whl/cpu",
				"torch>=2.5",
			],
			undefined,
			onLine,
		);
		if (torchInst.code !== 0) {
			throw new Error(`pip install torch (cpu) failed: ${(torchInst.stderr || torchInst.stdout).trim()}`);
		}
		onProgress({ step: 2, totalSteps, detail: "Installing Pokka TTS & speech deps..." });
		const depsInst = await runCommand(venvPy, ["-m", "pip", "install", "--upgrade", ...LINUX_CPU_DEPS], undefined, onLine);
		if (depsInst.code !== 0) {
			throw new Error(`pip install deps failed: ${(depsInst.stderr || depsInst.stdout).trim()}`);
		}
		onProgress({ step: 2, totalSteps, detail: "Installing Phonon STT (39 MB)..." });
		const fermionInst = await runCommand(
			venvPy,
			["-m", "pip", "install", "--no-deps", "fermion-research"],
			undefined,
			onLine,
		);
		if (fermionInst.code !== 0) {
			throw new Error(`pip install fermion-research failed: ${(fermionInst.stderr || fermionInst.stdout).trim()}`);
		}
	} else {
		onProgress({ step: 2, totalSteps, detail: "Installing Phonon STT & Pokka TTS packages..." });
		const inst = await runCommand(venvPy, ["-m", "pip", "install", "--upgrade", ...REQUIRED_PACKAGES], undefined, onLine);
		if (inst.code !== 0) {
			throw new Error(`pip install failed: ${(inst.stderr || inst.stdout).trim()}`);
		}
	}
	writeReadyMarker();
	return venvPy;
}

export async function ensurePythonRuntime(
	customPythonPath?: string,
	onProgress?: (p: SetupProgress) => void,
	totalSteps = 2,
): Promise<string> {
	const existing = resolveExistingPython(customPythonPath);
	if (existing) return existing;

	const g = globalThis as typeof globalThis & {
		__ompVoiceBootstrapPromise?: Promise<string>;
		__ompVoiceBootstrapListeners?: Set<(p: SetupProgress) => void>;
	};
	if (!g.__ompVoiceBootstrapListeners) g.__ompVoiceBootstrapListeners = new Set();
	if (onProgress) g.__ompVoiceBootstrapListeners.add(onProgress);

	const broadcast = (p: SetupProgress): void => {
		for (const listener of g.__ompVoiceBootstrapListeners ?? []) {
			try {
				listener(p);
			} catch {
				// Ignore listener errors.
			}
		}
	};

	if (!g.__ompVoiceBootstrapPromise) {
		g.__ompVoiceBootstrapPromise = bootstrapVenv(broadcast, totalSteps).finally(() => {
			g.__ompVoiceBootstrapPromise = undefined;
			g.__ompVoiceBootstrapListeners?.clear();
		});
	}
	return g.__ompVoiceBootstrapPromise;
}

export async function runModelPreload(
	pythonPath: string,
	opts: { stt?: boolean; ttsVariant?: "pokka" | "mini" | null; totalSteps?: number; startStep?: number },
	onProgress?: (p: SetupProgress) => void,
): Promise<void> {
	ensureCacheDirs();
	const args = ["-u", PRELOAD_PATH, "--cache-dir", getCacheDir()];
	if (opts.stt) args.push("--stt");
	args.push("--tts", opts.ttsVariant ?? "none");

	const totalSteps = opts.totalSteps ?? ((opts.stt ? 1 : 0) + (opts.ttsVariant ? 1 : 0));
	let currentStep = (opts.startStep ?? 1) - 1;

	await new Promise<void>((resolve, reject) => {
		const proc = spawn(pythonPath, args, {
			stdio: ["ignore", "pipe", "pipe"],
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

		const rl = readline.createInterface({ input: proc.stdout });
		let lastError = "";
		let stderrTail = "";

		rl.on("line", (line) => {
			const trimmed = line.trim();
			if (!trimmed) return;
			try {
				const msg = JSON.parse(trimmed) as Record<string, unknown>;
				const ev = String(msg.event ?? "");
				if (ev === "stage") {
					currentStep += 1;
					onProgress?.({
						step: currentStep,
						totalSteps,
						detail: String(msg.detail ?? "Downloading model..."),
					});
				} else if (ev === "progress") {
					onProgress?.({
						step: currentStep > 0 ? currentStep : undefined,
						totalSteps,
						percent: typeof msg.percent === "number" ? msg.percent : undefined,
						detail: String(msg.detail ?? "Downloading..."),
					});
				} else if (ev === "stage_done") {
					onProgress?.({
						step: currentStep > 0 ? currentStep : undefined,
						totalSteps,
						percent: 100,
						detail: String(msg.detail ?? "Done"),
					});
				} else if (ev === "error") {
					lastError = String(msg.message ?? "Model preload error");
				}
			} catch {
				// Ignore non-JSON stdout noise.
			}
		});

		proc.stderr.on("data", (chunk: Buffer) => {
			stderrTail = (stderrTail + chunk.toString("utf8")).slice(-800);
		});

		proc.on("error", (err) => reject(err));
		proc.on("exit", (code) => {
			if (code === 0) resolve();
			else reject(new Error(lastError || stderrTail.trim() || `preload.py exited with code ${code}`));
		});
	});
}
