#!/usr/bin/env node
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import readline from "node:readline";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, "..");
const PRELOAD_PY = path.join(REPO_ROOT, "extensions", "shared", "preload.py");

const CACHE_DIR =
	process.env.OMP_VOICE_CACHE_DIR?.trim() || path.join(os.homedir(), ".omp", "agent", "cache", "omp-voice");
const VENV_DIR = path.join(CACHE_DIR, "venv");
const VENV_PY =
	process.platform === "win32"
		? path.join(VENV_DIR, "Scripts", "python.exe")
		: path.join(VENV_DIR, "bin", "python");

const REQUIRED_PACKAGES = [
	"fermion-research[speech]",
	"pokka-tts",
	"sounddevice",
	"num2words",
	"safetensors",
];

// Keep Linux strictly CPU-only (avoids nvidia-cublas-cu12 ~500 MB and CUDA torch ~3 GB).
const LINUX_CPU_DEPS = [
	"pokka-tts",
	"transformers>=5.0",
	"jinja2",
	"zstandard",
	"sounddevice",
	"num2words",
	"safetensors",
];

const READY_MARKER = path.join(VENV_DIR, ".omp-voice-ready");

function parseArgs(argv) {
	let model = "mini";
	for (let i = 0; i < argv.length; i++) {
		const a = argv[i];
		if ((a === "--model" || a === "-m") && argv[i + 1]) {
			model = argv[i + 1].toLowerCase();
			i++;
		} else if (a.startsWith("--model=")) {
			model = a.slice("--model=".length).toLowerCase();
		} else if (a === "--help" || a === "-h") {
			console.log("Usage: node scripts/setup.mjs [--model mini|full|none]");
			process.exit(0);
		}
	}
	if (model === "full") model = "pokka";
	if (!["pokka", "mini", "none"].includes(model)) {
		console.error(`Invalid --model "${model}". Use mini, full, or none.`);
		process.exit(1);
	}
	return { model };
}

function commandExists(cmd, args = ["--version"]) {
	const res = spawnSync(cmd, args, { stdio: "ignore", windowsHide: true });
	return res.status === 0;
}

function findPython312() {
	const candidates =
		process.platform === "win32"
			? [
					{ cmd: "py", args: ["-3.12"] },
					{ cmd: "py", args: ["-3"] },
					...(process.env.LOCALAPPDATA
						? [
								{
									cmd: path.join(process.env.LOCALAPPDATA, "Programs", "Python", "Python312", "python.exe"),
									args: [],
								},
								{
									cmd: path.join(process.env.LOCALAPPDATA, "Programs", "Python", "Python313", "python.exe"),
									args: [],
								},
							]
						: []),
					{ cmd: "python", args: [] },
				]
			: [
					{ cmd: "python3.12", args: [] },
					{ cmd: "python3.13", args: [] },
					{ cmd: "python3", args: [] },
					{ cmd: "python", args: [] },
				];

	const check = "import sys; raise SystemExit(0 if sys.version_info >= (3, 12) else 1)";
	for (const c of candidates) {
		if (c.cmd.includes(path.sep) && !fs.existsSync(c.cmd)) continue;
		const res = spawnSync(c.cmd, [...c.args, "-c", check], { stdio: "ignore", windowsHide: true });
		if (res.status === 0) return c;
	}
	return null;
}

function runInherit(cmd, args) {
	const res = spawnSync(cmd, args, { stdio: "inherit" });
	if (res.status !== 0) {
		throw new Error(`Command failed (${res.status}): ${cmd} ${args.join(" ")}`);
	}
}

async function runPreload(model) {
	console.log(`\nDownloading models (STT: Phonon-2.5 English, TTS: ${model === "none" ? "skip" : model})...`);
	const args = ["-u", PRELOAD_PY, "--cache-dir", CACHE_DIR, "--stt", "--tts", model];
	await new Promise((resolve, reject) => {
		const child = spawn(VENV_PY, args, {
			stdio: ["ignore", "pipe", "inherit"],
			env: {
				...process.env,
				CUDA_VISIBLE_DEVICES: "",
				OMP_VOICE_CACHE_DIR: CACHE_DIR,
				HF_HOME: process.env.HF_HOME || path.join(CACHE_DIR, "hf_cache"),
				HF_HUB_DISABLE_SYMLINKS_WARNING: "1",
				PYTHONUTF8: "1",
			},
		});
		const rl = readline.createInterface({ input: child.stdout });
		let lastErr = "";
		rl.on("line", (line) => {
			const t = line.trim();
			if (!t) return;
			try {
				const msg = JSON.parse(t);
				if (msg.event === "stage") {
					process.stdout.write(`\n• ${msg.detail}\n`);
				} else if (msg.event === "progress") {
					const pct = typeof msg.percent === "number" ? `${msg.percent}% ` : "";
					process.stdout.write(`\r  ${pct}${msg.detail}          `);
				} else if (msg.event === "stage_done") {
					process.stdout.write(`\r  ✓ ${msg.detail}                              \n`);
				} else if (msg.event === "error") {
					lastErr = msg.message || "Unknown preload error";
				}
			} catch {
				// Ignore non-JSON lines.
			}
		});
		child.on("error", reject);
		child.on("exit", (code) => {
			if (code === 0) resolve();
			else reject(new Error(lastErr || `preload.py exited with code ${code}`));
		});
	});
}

async function main() {
	const { model } = parseArgs(process.argv.slice(2));
	fs.mkdirSync(CACHE_DIR, { recursive: true });
	fs.mkdirSync(path.join(CACHE_DIR, "models"), { recursive: true });
	fs.mkdirSync(path.join(CACHE_DIR, "voices"), { recursive: true });
	fs.mkdirSync(path.join(CACHE_DIR, "hf_cache"), { recursive: true });

	if (!fs.existsSync(VENV_PY) || !fs.existsSync(READY_MARKER)) {
		if (commandExists("uv")) {
			if (!fs.existsSync(VENV_PY)) {
				console.log("Creating Python 3.12 venv with uv...");
				runInherit("uv", ["venv", "--python", "3.12", VENV_DIR]);
			} else {
				console.log(`Repairing incomplete venv: ${VENV_PY}`);
			}
			if (process.platform === "linux") {
				console.log("Downloading PyTorch CPU (~180 MB)...");
				runInherit("uv", [
					"pip",
					"install",
					"--python",
					VENV_PY,
					"--index-url",
					"https://download.pytorch.org/whl/cpu",
					"torch>=2.5",
				]);
				console.log("Installing Pokka TTS & speech dependencies...");
				runInherit("uv", ["pip", "install", "--python", VENV_PY, ...LINUX_CPU_DEPS]);
				console.log("Installing Phonon STT (CPU-only, skipping nvidia-cublas-cu12)...");
				runInherit("uv", ["pip", "install", "--python", VENV_PY, "--no-deps", "fermion-research"]);
			} else {
				runInherit("uv", ["pip", "install", "--python", VENV_PY, ...REQUIRED_PACKAGES]);
			}
		} else {
			const py = findPython312();
			if (!py) {
				const hint =
					process.platform === "win32"
						? "winget install astral-sh.uv"
						: "curl -LsSf https://astral.sh/uv/install.sh | sh";
				throw new Error(`Neither 'uv' nor Python 3.12+ found. Install uv (${hint}) and retry.`);
			}
			if (!fs.existsSync(VENV_PY)) {
				console.log("Creating Python venv...");
				runInherit(py.cmd, [...py.args, "-m", "venv", VENV_DIR]);
			} else {
				console.log(`Repairing incomplete venv: ${VENV_PY}`);
			}
			if (process.platform === "linux") {
				console.log("Downloading PyTorch CPU (~180 MB)...");
				runInherit(VENV_PY, [
					"-m",
					"pip",
					"install",
					"--index-url",
					"https://download.pytorch.org/whl/cpu",
					"torch>=2.5",
				]);
				console.log("Installing Pokka TTS & speech dependencies...");
				runInherit(VENV_PY, ["-m", "pip", "install", "--upgrade", ...LINUX_CPU_DEPS]);
				console.log("Installing Phonon STT (CPU-only, skipping nvidia-cublas-cu12)...");
				runInherit(VENV_PY, ["-m", "pip", "install", "--no-deps", "fermion-research"]);
			} else {
				runInherit(VENV_PY, ["-m", "pip", "install", "--upgrade", ...REQUIRED_PACKAGES]);
			}
		}
		fs.writeFileSync(READY_MARKER, new Date().toISOString() + "\n", "utf8");
	} else {
		console.log(`Using existing venv: ${VENV_PY}`);
	}

	await runPreload(model);
	console.log("\n✓ omp-voice setup complete! Open omp and hold LCtrl+LAlt (or Alt+V) to speak, Alt+K to read.");
}

main().catch((err) => {
	console.error(`\nSetup failed: ${err instanceof Error ? err.message : String(err)}`);
	process.exit(1);
});
