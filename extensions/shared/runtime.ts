import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const REQUIRED_PACKAGES = [
	"fermion-research[speech]",
	"pokka-tts",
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
	if (fs.existsSync(venvPy)) return venvPy;

	return null;
}

function runCommand(cmd: string, args: string[], env?: NodeJS.ProcessEnv): Promise<{ code: number; stdout: string; stderr: string }> {
	return new Promise((resolve) => {
		let stdout = "";
		let stderr = "";
		let settled = false;
		const finish = (code: number) => {
			if (settled) return;
			settled = true;
			resolve({ code, stdout, stderr });
		};
		try {
			const child = spawn(cmd, args, {
				stdio: ["ignore", "pipe", "pipe"],
				windowsHide: true,
				env: env ?? process.env,
			});
			child.stdout?.on("data", (chunk: Buffer) => {
				stdout = (stdout + chunk.toString("utf8")).slice(-2000);
			});
			child.stderr?.on("data", (chunk: Buffer) => {
				stderr = (stderr + chunk.toString("utf8")).slice(-2000);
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

async function bootstrapVenv(onStatus?: (msg: string) => void): Promise<string> {
	ensureCacheDirs();
	const venvDir = getVenvDir();
	const venvPy = getVenvPythonPath();

	// 1. Prefer `uv` if available (fast + auto-downloads Python 3.12 if missing).
	if (await hasCommand("uv", ["--version"])) {
		onStatus?.("omp-voice: creating isolated Python 3.12 venv with uv (first run)...");
		const mk = await runCommand("uv", ["venv", "--python", "3.12", venvDir]);
		if (mk.code !== 0) {
			throw new Error(`uv venv failed: ${(mk.stderr || mk.stdout).trim()}`);
		}
		onStatus?.("omp-voice: installing Phonon STT & Pokka TTS packages with uv (first run)...");
		if (process.platform === "linux") {
			const torchInst = await runCommand("uv", [
				"pip",
				"install",
				"--python",
				venvPy,
				"--index-url",
				"https://download.pytorch.org/whl/cpu",
				"torch>=2.5",
			]);
			if (torchInst.code !== 0) {
				throw new Error(`uv pip install torch (cpu) failed: ${(torchInst.stderr || torchInst.stdout).trim()}`);
			}
		}
		const inst = await runCommand("uv", ["pip", "install", "--python", venvPy, ...REQUIRED_PACKAGES]);
		if (inst.code !== 0) {
			throw new Error(`uv pip install failed: ${(inst.stderr || inst.stdout).trim()}`);
		}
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

	onStatus?.("omp-voice: creating isolated Python venv (first run)...");
	const mk = await runCommand(py.cmd, [...py.prefixArgs, "-m", "venv", venvDir]);
	if (mk.code !== 0) {
		throw new Error(`python -m venv failed: ${(mk.stderr || mk.stdout).trim()}`);
	}
	onStatus?.("omp-voice: installing Phonon STT & Pokka TTS packages via pip (first run)...");
	if (process.platform === "linux") {
		const torchInst = await runCommand(venvPy, [
			"-m",
			"pip",
			"install",
			"--index-url",
			"https://download.pytorch.org/whl/cpu",
			"torch>=2.5",
		]);
		if (torchInst.code !== 0) {
			throw new Error(`pip install torch (cpu) failed: ${(torchInst.stderr || torchInst.stdout).trim()}`);
		}
	}
	const inst = await runCommand(venvPy, ["-m", "pip", "install", "--upgrade", ...REQUIRED_PACKAGES]);
	if (inst.code !== 0) {
		throw new Error(`pip install failed: ${(inst.stderr || inst.stdout).trim()}`);
	}
	return venvPy;
}

export async function ensurePythonRuntime(
	customPythonPath?: string,
	onStatus?: (msg: string) => void,
): Promise<string> {
	const existing = resolveExistingPython(customPythonPath);
	if (existing) return existing;

	const g = globalThis as typeof globalThis & { __ompVoiceBootstrapPromise?: Promise<string> };
	if (!g.__ompVoiceBootstrapPromise) {
		g.__ompVoiceBootstrapPromise = bootstrapVenv(onStatus).finally(() => {
			g.__ompVoiceBootstrapPromise = undefined;
		});
	}
	return g.__ompVoiceBootstrapPromise;
}
