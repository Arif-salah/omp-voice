import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import readline from "node:readline";
import { fileURLToPath } from "node:url";
import {
	ensureCacheDirs,
	ensurePythonRuntime,
	getCacheDir,
	getHfCacheDir,
	getTtsConfigPath,
	resolveExistingPython,
	runModelPreload,
} from "../shared/runtime.ts";
import {
	extractTelegramInboundFromMessage,
	isTelegramChatAllowed,
	isTelegramInstalled,
	isTelegramTranscribeLinked,
	linkTelegramTranscribeCommand,
	parseTelegramInbound,
	resolveTelegramToken,
	sendTelegramVoiceAction,
	sendTelegramVoiceNote,
	type TelegramInboundTarget,
} from "../shared/telegram.ts";
import {
	clearSetupBar,
	getVoiceBarStyle,
	notifySetupComplete,
	setNeedsSetup,
	setSetupBar,
	setTtsBarState,
	setVoiceBarStyle,
	type TtsPhase,
	type VoiceBarStyle,
} from "../shared/voice-bar.ts";

interface ExtensionUI {
	notify(message: string, level?: "info" | "warning" | "error"): void;
	setStatus(key: string, text: string | undefined): void;
	select?: (title: string, options: string[]) => Promise<string | undefined>;
}

interface ModelInfo {
	id?: string;
	provider?: string;
	api?: string;
	baseUrl?: string;
	headers?: Record<string, string>;
}

interface ModelRegistry {
	getApiKey?: (model: ModelInfo) => Promise<string | undefined> | string | undefined;
}

interface ExtensionContext {
	hasUI: boolean;
	cwd: string;
	ui: ExtensionUI;
	model?: ModelInfo;
	modelRegistry?: ModelRegistry;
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

interface VoiceMeta {
	id: string;
	name: string;
	lang: string;
	variety: string;
	gender: string;
}

interface CustomPreset {
	id: string;
	name: string;
	filename: string;
	source: string;
}

interface TtsConfig {
	pythonPath?: string;
	modelDir?: string;
	variant: "pokka" | "mini";
	autoSpeak: boolean;
	lang: string;
	variety: string;
	voice: string;
	enPrenorm: boolean;
	skipCodeBlocks: boolean;
	skipUrls: boolean;
	splitBySentence: boolean;
	speakIntermediate: boolean;
	smartSummary: boolean;
	summarizeThreshold: number;
	summaryMode: "prefix" | "standalone";
	readKeyMode: "full" | "summary";
	telegramMode: "off" | "voice" | "always";
	telegramMuteLocal: boolean;
	idleUnloadSeconds: number;
	temp: number;
	seed: number;
	pauseSeconds: number;
	maxChars: number;
}

const EXT_DIR = path.dirname(fileURLToPath(import.meta.url));
const WORKER_PATH = path.join(EXT_DIR, "worker.py");
const STT_TRANSCRIBE_CLI = path.resolve(EXT_DIR, "..", "phonon-stt", "transcribe-cli.py");
const CONFIG_PATH = getTtsConfigPath();

const DEFAULT_CONFIG: TtsConfig = {
	variant: "pokka",
	autoSpeak: true,
	lang: "en",
	variety: "",
	voice: "en-us-f",
	enPrenorm: true,
	skipCodeBlocks: true,
	skipUrls: true,
	splitBySentence: false,
	speakIntermediate: true,
	smartSummary: true,
	summarizeThreshold: 900,
	summaryMode: "prefix",
	readKeyMode: "full",
	telegramMode: "voice",
	telegramMuteLocal: true,
	idleUnloadSeconds: 180,
	temp: 0.25,
	seed: 470,
	pauseSeconds: 0.08,
	maxChars: 1200,
};

const LANGUAGES: Array<{ code: string; label: string }> = [
	{ code: "en", label: "English" },
	{ code: "ja", label: "Japanese (JP accent on EN)" },
	{ code: "auto", label: "Auto-detect" },
	{ code: "fr", label: "French" },
	{ code: "de", label: "German" },
	{ code: "es", label: "Spanish" },
	{ code: "it", label: "Italian" },
	{ code: "pt", label: "Portuguese" },
	{ code: "ru", label: "Russian" },
	{ code: "ko", label: "Korean" },
	{ code: "zh", label: "Mandarin Chinese" },
	{ code: "yue", label: "Cantonese" },
	{ code: "ar", label: "Arabic" },
	{ code: "hi", label: "Hindi" },
	{ code: "tr", label: "Turkish" },
	{ code: "nl", label: "Dutch" },
	{ code: "pl", label: "Polish" },
	{ code: "sv", label: "Swedish" },
	{ code: "cs", label: "Czech" },
	{ code: "uk", label: "Ukrainian" },
	{ code: "fa", label: "Persian" },
	{ code: "id", label: "Indonesian" },
	{ code: "vi", label: "Vietnamese" },
	{ code: "th", label: "Thai" },
	{ code: "ur", label: "Urdu" },
	{ code: "bn", label: "Bengali" },
];

const VARIETIES: Record<string, Array<{ code: string; label: string }>> = {
	en: [
		{ code: "", label: "Default (match voice)" },
		{ code: "en-US", label: "en-US (American)" },
		{ code: "en-GB", label: "en-GB (British)" },
		{ code: "en-AU", label: "en-AU (Australian)" },
	],
	pt: [
		{ code: "", label: "Default" },
		{ code: "pt-BR", label: "pt-BR (Brazilian)" },
		{ code: "pt-PT", label: "pt-PT (European)" },
	],
	ar: [
		{ code: "", label: "Default" },
		{ code: "ar-MSA", label: "ar-MSA (Modern Standard)" },
		{ code: "ar-EG", label: "ar-EG (Egyptian)" },
		{ code: "ar-LEV", label: "ar-LEV (Levantine)" },
		{ code: "ar-GLF", label: "ar-GLF (Gulf)" },
		{ code: "ar-MAG", label: "ar-MAG (Maghrebi)" },
	],
};

function extractPathArg(raw: string): string {
	const trimmed = raw.trim();
	const tagMatch = trimmed.match(/<(?:AUD|AUDIO|FILE)\b[^>]*\bpath="([^"]+)"[^>]*\/?>/i);
	if (tagMatch?.[1]) return tagMatch[1].trim();
	return trimmed.replace(/^@?["']|["']$/g, "").trim();
}

function loadConfig(): TtsConfig {
	try {
		if (!fs.existsSync(CONFIG_PATH)) return { ...DEFAULT_CONFIG };
		const p = JSON.parse(fs.readFileSync(CONFIG_PATH, "utf8")) as Partial<TtsConfig>;
		return {
			pythonPath: typeof p.pythonPath === "string" && p.pythonPath ? p.pythonPath : undefined,
			modelDir: typeof p.modelDir === "string" && p.modelDir ? p.modelDir : undefined,
			variant: p.variant === "mini" ? "mini" : "pokka",
			autoSpeak: typeof p.autoSpeak === "boolean" ? p.autoSpeak : DEFAULT_CONFIG.autoSpeak,
			lang: typeof p.lang === "string" && p.lang ? p.lang : DEFAULT_CONFIG.lang,
			variety: typeof p.variety === "string" ? p.variety : DEFAULT_CONFIG.variety,
			voice: typeof p.voice === "string" && p.voice ? p.voice : DEFAULT_CONFIG.voice,
			enPrenorm: typeof p.enPrenorm === "boolean" ? p.enPrenorm : DEFAULT_CONFIG.enPrenorm,
			skipCodeBlocks: typeof p.skipCodeBlocks === "boolean" ? p.skipCodeBlocks : DEFAULT_CONFIG.skipCodeBlocks,
			skipUrls: typeof p.skipUrls === "boolean" ? p.skipUrls : DEFAULT_CONFIG.skipUrls,
			splitBySentence: typeof p.splitBySentence === "boolean" ? p.splitBySentence : DEFAULT_CONFIG.splitBySentence,
			speakIntermediate: typeof p.speakIntermediate === "boolean" ? p.speakIntermediate : DEFAULT_CONFIG.speakIntermediate,
			smartSummary: typeof p.smartSummary === "boolean" ? p.smartSummary : DEFAULT_CONFIG.smartSummary,
			summarizeThreshold:
				typeof p.summarizeThreshold === "number" && p.summarizeThreshold >= 100
					? p.summarizeThreshold
					: DEFAULT_CONFIG.summarizeThreshold,
			summaryMode: p.summaryMode === "standalone" ? "standalone" : "prefix",
			readKeyMode: p.readKeyMode === "summary" ? "summary" : "full",
			telegramMode:
				p.telegramMode === "off" || p.telegramMode === "always" || p.telegramMode === "voice"
					? p.telegramMode
					: DEFAULT_CONFIG.telegramMode,
			telegramMuteLocal:
				typeof p.telegramMuteLocal === "boolean" ? p.telegramMuteLocal : DEFAULT_CONFIG.telegramMuteLocal,
			idleUnloadSeconds:
				typeof p.idleUnloadSeconds === "number" && p.idleUnloadSeconds >= 0
					? p.idleUnloadSeconds
					: DEFAULT_CONFIG.idleUnloadSeconds,
			temp: typeof p.temp === "number" ? p.temp : DEFAULT_CONFIG.temp,
			seed: typeof p.seed === "number" ? p.seed : DEFAULT_CONFIG.seed,
			pauseSeconds: typeof p.pauseSeconds === "number" ? p.pauseSeconds : DEFAULT_CONFIG.pauseSeconds,
			maxChars: typeof p.maxChars === "number" ? p.maxChars : DEFAULT_CONFIG.maxChars,
		};
	} catch {
		return { ...DEFAULT_CONFIG };
	}
}

function saveConfig(cfg: TtsConfig): void {
	try {
		ensureCacheDirs();
		fs.writeFileSync(CONFIG_PATH, JSON.stringify(cfg, null, 2) + "\n", "utf8");
	} catch {
		// Non-fatal
	}
}

function cleanTextForSpeech(raw: string, cfg: TtsConfig): string {
	let text = raw;
	if (cfg.skipCodeBlocks) {
		text = text.replace(/```[\s\S]*?```/g, " ");
	} else {
		text = text.replace(/```[a-zA-Z0-9_-]*\n?([\s\S]*?)```/g, "$1");
	}
	text = text.replace(/\[([^\]]+)\]\((?:[^)]+)\)/g, "$1");
	if (cfg.skipUrls) {
		text = text.replace(/https?:\/\/\S+/g, " ");
		text = text.replace(/file:\/\/\/\S+/g, " ");
	}
	text = text.replace(/`([^`]+)`/g, "$1");
	text = text.replace(/^#{1,6}\s+/gm, "");
	text = text.replace(/^>\s?/gm, "");
	text = text.replace(/^\s*[-*+]\s+/gm, "");
	text = text.replace(/[*~]+/g, "");
	text = text.replace(/^\s*\|?[\s:-]+\|[\s|:-]*$/gm, " ");
	text = text.replace(/\r\n/g, "\n").replace(/\n{2,}/g, "\n").replace(/[ \t]{2,}/g, " ").trim();

	if (cfg.maxChars > 0 && text.length > cfg.maxChars) {
		const slice = text.slice(0, cfg.maxChars);
		const lastStop = Math.max(slice.lastIndexOf(". "), slice.lastIndexOf("! "), slice.lastIndexOf("? "));
		text = lastStop > cfg.maxChars * 0.5 ? slice.slice(0, lastStop + 1) : slice.trim();
	}
	return text;
}

const FIRST_PERSON_SUMMARY_PROMPT =
	'Deliver the gist of what you just told me out loud in 2 short, punchy spoken sentences — staying 100% in your own voice, attitude, wit, and personality (keep your teasing, sharpness, and how you address me; never flatten into a bland or robotic status report). ' +
	'Speak directly to me in first person ("I" to "you"). Plain spoken dialogue only — no markdown, no tables, no lists, no code, no tool calls, no stage directions. /no_think';

const PERSONALITY_PATH = path.join(os.homedir(), ".omp", "agent", "PERSONALITY.md");
let cachedPersonaHint: string | null = null;

function loadPersonaHint(): string {
	if (cachedPersonaHint !== null) return cachedPersonaHint;
	try {
		if (fs.existsSync(PERSONALITY_PATH)) {
			const raw = fs.readFileSync(PERSONALITY_PATH, "utf8").trim();
			cachedPersonaHint = raw.slice(0, 900);
			return cachedPersonaHint;
		}
	} catch {
		// Fall through
	}
	cachedPersonaHint = "Stay concise, natural, and direct.";
	return cachedPersonaHint;
}

function shouldSummarizeReply(raw: string, cfg: TtsConfig): boolean {
	if (!cfg.smartSummary) return false;
	const hasTable = /^\s*\|.+\|\s*$/m.test(raw) && /^\s*\|?[\s:-]+\|[\s|:-]*$/m.test(raw);
	const hasCodeBlock = /```[\s\S]*?```/.test(raw);
	const listLines = (raw.match(/^\s*(?:[-*+]|\d+\.)\s+/gm) || []).length;
	if (hasTable || hasCodeBlock || listLines >= 4) return true;
	return raw.length > cfg.summarizeThreshold;
}

function fallbackShortExcerpt(raw: string, cfg: TtsConfig): string {
	const cleaned = cleanTextForSpeech(raw, { ...cfg, skipCodeBlocks: true, maxChars: 0 });
	if (!cleaned) return "";
	const sentences = cleaned.match(/[^.!?]+[.!?]+/g);
	if (sentences && sentences.length > 0) return sentences.slice(0, 2).join(" ").trim();
	return cleaned.slice(0, 220).trim();
}

function stripThinkTags(text: string): string {
	return text
		.replace(/<think>[\s\S]*?<\/think>/gi, "")
		.replace(/^\s*["']|["']\s*$/g, "")
		.replace(/\s+/g, " ")
		.trim();
}

function extractResponseText(data: unknown): string {
	if (!data || typeof data !== "object") return "";
	const d = data as Record<string, unknown>;
	if (typeof d.output_text === "string" && d.output_text.trim()) {
		return stripThinkTags(d.output_text);
	}
	if (Array.isArray(d.output)) {
		const parts: string[] = [];
		for (const item of d.output) {
			if (!item || typeof item !== "object") continue;
			const it = item as Record<string, unknown>;
			if (it.type === "reasoning") continue;
			if (typeof it.text === "string" && it.text.trim()) parts.push(it.text);
			if (Array.isArray(it.content)) {
				for (const c of it.content) {
					if (!c || typeof c !== "object") continue;
					const cb = c as Record<string, unknown>;
					if ((cb.type === "output_text" || cb.type === "text") && typeof cb.text === "string") {
						parts.push(cb.text);
					}
				}
			}
		}
		if (parts.length > 0) return stripThinkTags(parts.join(" "));
	}
	if (Array.isArray(d.choices) && d.choices.length > 0) {
		const ch = d.choices[0] as Record<string, unknown>;
		const msg = ch?.message as Record<string, unknown> | undefined;
		if (msg && typeof msg.content === "string") {
			return stripThinkTags(msg.content);
		}
	}
	return "";
}

function extractAssistantMessageText(msg: unknown): string {
	if (!msg || typeof msg !== "object") return "";
	const m = msg as Record<string, unknown>;
	if (m.role !== "assistant") return "";
	const content = m.content;
	if (typeof content === "string" && content.trim()) return content.trim();
	if (Array.isArray(content)) {
		const parts: string[] = [];
		for (const block of content) {
			if (!block || typeof block !== "object") continue;
			const b = block as Record<string, unknown>;
			if (b.type === "text" && typeof b.text === "string" && b.text.trim()) {
				parts.push(b.text.trim());
			}
		}
		if (parts.length > 0) return parts.join("\n\n");
	}
	return "";
}

function extractLastAssistantText(event: unknown): string {
	if (!event || typeof event !== "object") return "";
	const messages = (event as { messages?: unknown[] }).messages;
	if (!Array.isArray(messages)) return "";
	for (let i = messages.length - 1; i >= 0; i--) {
		const text = extractAssistantMessageText(messages[i]);
		if (text) return text;
	}
	return "";
}

function variantLabel(v: "pokka" | "mini"): string {
	return v === "mini" ? "Pokka Mini (162 MB)" : "Full Pokka (497 MB)";
}

export default function pokkaTtsExtension(pi: ExtensionAPI): void {
	let config = loadConfig();
	let activeCtx: ExtensionContext | null = null;
	let worker: ChildProcessWithoutNullStreams | null = null;
	let startingPromise: Promise<void> | null = null;
	let workerReady = false;
	let isInstalling = false;
	let hasError = false;
	let isSpeaking = false;
	let isSummarizing = false;
	let shuttingDown = false;
	let idleTimer: ReturnType<typeof setTimeout> | null = null;
	let pendingCmds: Array<Record<string, unknown>> = [];
	let lastReplyText = "";
	let lastSpokenRaw = "";
	let lastProviderPayload: Record<string, unknown> | null = null;
	let lastModel: ModelInfo | null = null;
	let voices: VoiceMeta[] = [];
	let customPresets: CustomPreset[] = [];
	let loadSeconds: number | null = null;
	let activeTelegramTarget: TelegramInboundTarget | null = null;
	const pendingSyntheses = new Map<
		string,
		{
			resolve: (v: { path: string; durationSeconds: number }) => void;
			reject: (err: Error) => void;
			timer: ReturnType<typeof setTimeout>;
		}
	>();
	let synthSeq = 0;

	const rejectPendingSyntheses = (reason: string): void => {
		for (const [, p] of pendingSyntheses) {
			clearTimeout(p.timer);
			p.reject(new Error(reason));
		}
		pendingSyntheses.clear();
	};

	const shortVoiceLabel = (): string => {
		if (config.voice.startsWith("custom:")) {
			return path.basename(config.voice.slice("custom:".length)).replace(/\.(safetensors|npy)$/i, "");
		}
		return config.voice || "auto";
	};

	const notify = (message: string, level: "info" | "warning" | "error" = "info"): void => {
		if (!activeCtx?.hasUI) return;
		try {
			activeCtx.ui.notify(message, level);
		} catch {
			// Ignore
		}
	};

	const clearIdleTimer = (): void => {
		if (idleTimer) {
			clearTimeout(idleTimer);
			idleTimer = null;
		}
	};

	const scheduleIdleUnload = (): void => {
		clearIdleTimer();
		if (config.idleUnloadSeconds <= 0 || !worker || isSpeaking || isSummarizing) return;
		idleTimer = setTimeout(() => {
			idleTimer = null;
			if (!isSpeaking && !isSummarizing && worker) {
				stopWorker();
				refreshStatus();
			}
		}, config.idleUnloadSeconds * 1000);
	};

	const refreshStatus = (): void => {
		let phase: TtsPhase;
		if (isSummarizing) phase = "summarizing";
		else if (isSpeaking) phase = "speaking";
		else if (isInstalling) phase = "installing";
		else if ((worker || startingPromise) && !workerReady) phase = "loading";
		else if (hasError) phase = "error";
		else if (!config.autoSpeak) phase = "off";
		else phase = workerReady ? "warm" : "standby";
		setTtsBarState(activeCtx, { phase, voice: shortVoiceLabel(), lang: config.lang });
	};

	const sendCmd = (payload: Record<string, unknown>, autoSpawn = false): boolean => {
		if (!worker || worker.killed || !worker.stdin.writable) {
			if (!autoSpawn) return false;
			pendingCmds.push(payload);
			void startWorker();
			return true;
		}
		try {
			worker.stdin.write(JSON.stringify(payload) + "\n");
			return true;
		} catch {
			return false;
		}
	};

	const summarizeWithPrefixReuse = async (reply: string, ctx: ExtensionContext): Promise<string | null> => {
		const model = ctx.model || lastModel;
		const baseUrl = model?.baseUrl;
		const payload = lastProviderPayload;
		if (!baseUrl || !payload) return null;

		const headers: Record<string, string> = {
			"Content-Type": "application/json",
			...(model?.headers || {}),
		};
		try {
			const apiKey = await ctx.modelRegistry?.getApiKey?.(model);
			if (apiKey && !headers.Authorization && !headers.authorization) {
				headers.Authorization = `Bearer ${apiKey}`;
			}
		} catch {
			// Local servers typically need no API key
		}

		const isResponsesApi = Array.isArray(payload.input);
		const isChatApi = Array.isArray(payload.messages);
		if (!isResponsesApi && !isChatApi) return null;

		const cleanBase = baseUrl.replace(/\/+$/, "");
		let url: string;
		let body: Record<string, unknown>;

		// Leave reasoning, tools, tool_choice, chat_template_kwargs, instructions, and system
		// 100% identical so the prompt prefix hits the hot KV cache.
		if (isResponsesApi) {
			url = `${cleanBase}/responses`;
			body = {
				...payload,
				stream: false,
				max_output_tokens: 2100,
				input: [
					...(payload.input as unknown[]),
					{ role: "assistant", content: reply },
					{ role: "user", content: FIRST_PERSON_SUMMARY_PROMPT },
				],
			};
		} else {
			url = `${cleanBase}/chat/completions`;
			body = {
				...payload,
				stream: false,
				max_tokens: 2100,
				messages: [
					...(payload.messages as unknown[]),
					{ role: "assistant", content: reply },
					{ role: "user", content: FIRST_PERSON_SUMMARY_PROMPT },
				],
			};
		}

		const ac = new AbortController();
		const timer = setTimeout(() => ac.abort(), 20000);
		try {
			const res = await fetch(url, {
				method: "POST",
				headers,
				body: JSON.stringify(body),
				signal: ac.signal,
			});
			if (!res.ok) return null;
			const data = await res.json();
			const out = extractResponseText(data);
			return out.length >= 4 ? out : null;
		} catch {
			return null;
		} finally {
			clearTimeout(timer);
		}
	};

	const summarizeStandalone = async (reply: string, ctx: ExtensionContext): Promise<string | null> => {
		const model = ctx.model || lastModel;
		const baseUrl = model?.baseUrl;
		if (!baseUrl || !model?.id) return null;

		const headers: Record<string, string> = {
			"Content-Type": "application/json",
			...(model?.headers || {}),
		};
		try {
			const apiKey = await ctx.modelRegistry?.getApiKey?.(model);
			if (apiKey && !headers.Authorization && !headers.authorization) {
				headers.Authorization = `Bearer ${apiKey}`;
			}
		} catch {
			// Local servers typically need no API key
		}

		const cleanBase = baseUrl.replace(/\/+$/, "");
		const sys = loadPersonaHint();
		const isResponsesApi = model.api === "openai-responses";
		let url: string;
		let body: Record<string, unknown>;

		if (isResponsesApi) {
			url = `${cleanBase}/responses`;
			body = {
				model: model.id,
				stream: false,
				max_output_tokens: 270,
				reasoning: { effort: "none" },
				cache_prompt: false,
				input: [
					{ role: "system", content: sys },
					{ role: "assistant", content: reply.slice(0, 3000) },
					{ role: "user", content: FIRST_PERSON_SUMMARY_PROMPT },
				],
			};
		} else {
			url = `${cleanBase}/chat/completions`;
			body = {
				model: model.id,
				stream: false,
				max_tokens: 270,
				cache_prompt: false,
				chat_template_kwargs: { enable_thinking: false },
				messages: [
					{ role: "system", content: sys },
					{ role: "assistant", content: reply.slice(0, 3000) },
					{ role: "user", content: FIRST_PERSON_SUMMARY_PROMPT },
				],
			};
		}

		const ac = new AbortController();
		const timer = setTimeout(() => ac.abort(), 12000);
		try {
			const res = await fetch(url, {
				method: "POST",
				headers,
				body: JSON.stringify(body),
				signal: ac.signal,
			});
			if (!res.ok) return null;
			const data = await res.json();
			const out = extractResponseText(data);
			return out.length >= 4 ? out : null;
		} catch {
			return null;
		} finally {
			clearTimeout(timer);
		}
	};

	const prepareSpokenText = async (
		reply: string,
		ctx: ExtensionContext,
		forceSummary = false,
	): Promise<{ text: string; alreadyClean: boolean }> => {
		if (!forceSummary && !shouldSummarizeReply(reply, config)) {
			return { text: cleanTextForSpeech(reply, config), alreadyClean: true };
		}
		isSummarizing = true;
		clearIdleTimer();
		refreshStatus();
		let summary: string | null = null;
		try {
			if (config.summaryMode === "prefix") {
				summary = await summarizeWithPrefixReuse(reply, ctx);
				if (!summary) summary = await summarizeStandalone(reply, ctx);
			} else {
				summary = await summarizeStandalone(reply, ctx);
			}
		} finally {
			isSummarizing = false;
			refreshStatus();
		}
		if (summary) return { text: summary.trim(), alreadyClean: true };
		return { text: fallbackShortExcerpt(reply, config), alreadyClean: true };
	};

	const speakAssistantReply = async (reply: string, ctx: ExtensionContext, forceSummary = false): Promise<void> => {
		const prepared = await prepareSpokenText(reply, ctx, forceSummary);
		if (prepared.text) speakText(prepared.text, prepared.alreadyClean, forceSummary);
	};

	const synthesizeToOgg = (text: string): Promise<{ path: string; durationSeconds: number }> => {
		const id = `tg_${Date.now()}_${++synthSeq}`;
		const outPath = path.join(os.tmpdir(), `omp-voice-${id}.ogg`);
		return new Promise((resolve, reject) => {
			const timer = setTimeout(() => {
				pendingSyntheses.delete(id);
				reject(new Error("OGG synthesis timed out"));
			}, 60_000);
			pendingSyntheses.set(id, { resolve, reject, timer });
			clearIdleTimer();
			const ok = sendCmd(
				{
					cmd: "synthesize_file",
					id,
					outPath,
					text,
					lang: config.lang,
					variety: config.variety,
					voice: config.voice,
					enPrenorm: config.enPrenorm,
					splitBySentence: config.splitBySentence,
					temp: config.temp,
					seed: config.seed,
					pauseSeconds: config.pauseSeconds,
				},
				true,
			);
			if (!ok) {
				clearTimeout(timer);
				pendingSyntheses.delete(id);
				reject(new Error("Failed to dispatch synthesize_file command"));
			}
		});
	};

	const sendTelegramVoiceReply = async (
		reply: string,
		target: TelegramInboundTarget,
		ctx: ExtensionContext,
	): Promise<void> => {
		const token = resolveTelegramToken();
		if (!token || !isTelegramChatAllowed(target.chatId)) return;
		let tempFile: string | null = null;
		try {
			void sendTelegramVoiceAction(token, target.chatId, target.threadId);
			const prepared = await prepareSpokenText(reply, ctx, false);
			if (!prepared.text) return;
			const synth = await synthesizeToOgg(prepared.text);
			tempFile = synth.path;
			await sendTelegramVoiceNote(token, {
				chatId: target.chatId,
				threadId: target.threadId,
				replyToMessageId: target.messageId,
				filePath: synth.path,
				durationSeconds: synth.durationSeconds,
			});
			scheduleIdleUnload();
		} catch (err) {
			notify(`Telegram voice reply failed: ${err instanceof Error ? err.message : String(err)}`, "warning");
		} finally {
			if (tempFile) {
				fs.promises.unlink(tempFile).catch(() => {});
			}
		}
	};

	const speakText = (rawText: string, alreadyClean = false, interrupt = true): void => {
		const cleaned = alreadyClean ? rawText.trim() : cleanTextForSpeech(rawText, config);
		if (!cleaned) return;
		clearIdleTimer();
		sendCmd(
			{
				cmd: "speak",
				text: cleaned,
				lang: config.lang,
				variety: config.variety,
				voice: config.voice,
				enPrenorm: config.enPrenorm,
				splitBySentence: config.splitBySentence,
				temp: config.temp,
				seed: config.seed,
				pauseSeconds: config.pauseSeconds,
				interrupt,
			},
			true,
		);
	};

	const speakFullVerbatim = (rawText: string): void => {
		const cleaned = cleanTextForSpeech(rawText, { ...config, skipCodeBlocks: false, maxChars: 0 });
		if (!cleaned) return;
		speakText(cleaned, true, true);
	};

	const stopWorker = (): void => {
		clearIdleTimer();
		pendingCmds = [];
		rejectPendingSyntheses("Pokka TTS worker stopped");
		const proc = worker;
		worker = null;
		workerReady = false;
		isSpeaking = false;
		if (!proc) return;
		try {
			if (proc.stdin.writable) {
				proc.stdin.write(JSON.stringify({ cmd: "quit" }) + "\n");
				proc.stdin.end();
			}
		} catch {
			// Ignore
		}
		setTimeout(() => {
			try {
				if (!proc.killed) proc.kill();
			} catch {
				// Already exited
			}
		}, 400);
	};

	const handleWorkerEvent = (msg: Record<string, unknown>): void => {
		const ev = String(msg.event ?? "");
		switch (ev) {
			case "loading":
				workerReady = false;
				refreshStatus();
				break;
			case "progress":
				setSetupBar(activeCtx, {
					percent: typeof msg.percent === "number" ? msg.percent : undefined,
					detail: String(msg.detail ?? `Downloading Pokka (${config.variant})...`),
				});
				break;
			case "ready":
				workerReady = true;
				hasError = false;
				clearSetupBar(activeCtx);
				if (Array.isArray(msg.voices)) voices = msg.voices as VoiceMeta[];
				if (Array.isArray(msg.customPresets)) customPresets = msg.customPresets as CustomPreset[];
				if (typeof msg.loadSeconds === "number") loadSeconds = msg.loadSeconds;
				if (pendingCmds.length > 0) {
					const toFlush = pendingCmds;
					pendingCmds = [];
					for (const cmd of toFlush) sendCmd(cmd, false);
				}
				refreshStatus();
				scheduleIdleUnload();
				break;
			case "voices":
				if (Array.isArray(msg.voices)) voices = msg.voices as VoiceMeta[];
				if (Array.isArray(msg.customPresets)) customPresets = msg.customPresets as CustomPreset[];
				break;
			case "speaking":
				isSpeaking = true;
				hasError = false;
				clearIdleTimer();
				refreshStatus();
				break;
			case "done":
			case "stopped":
				isSpeaking = false;
				refreshStatus();
				scheduleIdleUnload();
				break;
			case "synthesized": {
				const id = String(msg.id ?? "");
				const pending = pendingSyntheses.get(id);
				if (pending) {
					clearTimeout(pending.timer);
					pendingSyntheses.delete(id);
					pending.resolve({
						path: String(msg.path ?? ""),
						durationSeconds: typeof msg.durationSeconds === "number" ? msg.durationSeconds : 0,
					});
				}
				break;
			}
			case "synthesize_error": {
				const id = String(msg.id ?? "");
				const pending = pendingSyntheses.get(id);
				if (pending) {
					clearTimeout(pending.timer);
					pendingSyntheses.delete(id);
					pending.reject(new Error(String(msg.message ?? "Synthesis failed")));
				}
				break;
			}
			case "cloned": {
				const preset = msg.preset as CustomPreset | undefined;
				if (preset) {
					customPresets = [preset, ...customPresets.filter((p) => p.id !== preset.id)];
					config.voice = preset.id;
					saveConfig(config);
					refreshStatus();
					notify(`Cloned & selected voice "${preset.name}" (${msg.encodeMs} ms).`, "info");
				}
				break;
			}
			case "status": {
				const stats = msg.lastStats as Record<string, unknown> | null | undefined;
				const lines = [
					`Engine: ${variantLabel(config.variant)} (CPU) | Loaded: ${msg.ready ? `yes (${msg.loadSeconds}s)` : "loading"}`,
					`Auto-speak: ${config.autoSpeak ? "ON" : "OFF"} | Speaking: ${msg.speaking ? "yes" : "no"}`,
					`Language: ${config.lang}${config.variety ? ` (${config.variety})` : ""} | Voice: ${shortVoiceLabel()}`,
					`EN number pre-normalizer: ${config.enPrenorm ? "ON" : "OFF"} | Skip code blocks: ${config.skipCodeBlocks ? "ON" : "OFF"} | Skip URLs: ${config.skipUrls ? "ON" : "OFF"}`,
					`Smart voice summary: ${config.smartSummary ? `ON (>${config.summarizeThreshold} chars / tables / code)` : "OFF"} | Summary mode: ${config.summaryMode === "prefix" ? "prefix (same-slot KV)" : "standalone"} | Mid-turn: ${config.speakIntermediate ? "ON" : "OFF"}`,
					`Read key (Alt+K): ${config.readKeyMode} | Stop key: Alt+X`,
					`Telegram: ${config.telegramMode} | Mute PC on TG: ${config.telegramMuteLocal ? "ON" : "OFF"} | STT linked: ${isTelegramTranscribeLinked(STT_TRANSCRIBE_CLI) ? "yes" : "no"}`,
					`Status bar: ${getVoiceBarStyle()} (/tts bar hints|icons|detail)`,
					`Temp: ${config.temp} | Pause: ${config.pauseSeconds}s | Max chars: ${config.maxChars === 0 ? "unlimited" : config.maxChars}`,
				];
				if (stats && typeof stats.durationSeconds === "number") {
					lines.push(`Last clip: ${stats.durationSeconds}s audio (TTFA ${stats.ttfaMs ?? "?"} ms)`);
				}
				notify(lines.join("\n"), "info");
				break;
			}
			case "error":
				isSpeaking = false;
				hasError = true;
				clearSetupBar(activeCtx);
				notify(`Pokka TTS: ${String(msg.message ?? "unknown error")}`, "error");
				refreshStatus();
				break;
		}
	};

	const startWorker = async (): Promise<void> => {
		if (shuttingDown) return;
		if (worker && !worker.killed) return;
		if (startingPromise) return startingPromise;

		startingPromise = (async () => {
			hasError = false;
			if (!fs.existsSync(WORKER_PATH)) {
				notify(`Pokka TTS worker not found: ${WORKER_PATH}`, "error");
				hasError = true;
				refreshStatus();
				return;
			}

			let pythonPath = resolveExistingPython(config.pythonPath);
			if (!pythonPath) {
				isInstalling = true;
				refreshStatus();
				try {
					pythonPath = await ensurePythonRuntime(config.pythonPath, (p) => setSetupBar(activeCtx, p), 2);
					setNeedsSetup(activeCtx, false);
					notifySetupComplete();
				} catch (err) {
					hasError = true;
					clearSetupBar(activeCtx);
					refreshStatus();
					notify(`Pokka TTS setup failed: ${err instanceof Error ? err.message : String(err)}`, "error");
					return;
				} finally {
					isInstalling = false;
					clearSetupBar(activeCtx);
				}
			}

			if (shuttingDown) return;
			workerReady = false;
			const args = ["-u", WORKER_PATH, "--variant", config.variant, "--cache-dir", getCacheDir()];
			if (config.modelDir) args.push("--model-dir", config.modelDir);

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
			refreshStatus();

			const rl = readline.createInterface({ input: proc.stdout });
			rl.on("line", (line) => {
				const trimmed = line.trim();
				if (!trimmed) return;
				try {
					handleWorkerEvent(JSON.parse(trimmed) as Record<string, unknown>);
				} catch {
					// Ignore non-JSON stdout
				}
			});

			let stderrTail = "";
			proc.stderr.on("data", (chunk: Buffer) => {
				stderrTail = (stderrTail + chunk.toString("utf8")).slice(-800);
			});

			proc.on("exit", (code) => {
				if (worker === proc) {
					worker = null;
					workerReady = false;
					isSpeaking = false;
					rejectPendingSyntheses(`Pokka TTS worker exited (code ${code})`);
					if (!shuttingDown && code !== 0) {
						hasError = true;
						refreshStatus();
						const detail = stderrTail.trim() ? `\n${stderrTail.trim()}` : "";
						notify(`Pokka TTS worker exited (code ${code}). Run /tts restart.${detail}`, "warning");
					}
				}
			});
		})().finally(() => {
			startingPromise = null;
			refreshStatus();
		});

		return startingPromise;
	};

	const switchVariant = (target: "pokka" | "mini"): void => {
		if (config.variant === target) {
			notify(`Already using ${variantLabel(target)}.`, "info");
			return;
		}
		config.variant = target;
		config.modelDir = undefined;
		saveConfig(config);
		const wasRunning = Boolean(worker);
		stopWorker();
		voices = [];
		refreshStatus();
		if (wasRunning) {
			setTimeout(() => void startWorker(), 250);
			notify(`Switching to ${variantLabel(target)} (will download on first run if not cached)...`, "info");
		} else {
			notify(`Model set to ${variantLabel(target)} (loads lazily on next speak).`, "info");
		}
	};

	const pickLanguage = async (ctx: ExtensionContext): Promise<void> => {
		const options = LANGUAGES.map((l) => {
			const mark = l.code === config.lang ? " [active]" : "";
			return `${l.code} — ${l.label}${mark}`;
		});
		if (typeof ctx.ui.select !== "function") {
			notify(`Languages (use /tts lang <code>):\n${options.join("\n")}`, "info");
			return;
		}
		const chosen = await ctx.ui.select("Select Pokka TTS Language / Accent:", options);
		if (!chosen) return;
		const code = chosen.split(" — ")[0].trim();
		config.lang = code;
		if (!VARIETIES[code]) config.variety = "";
		saveConfig(config);
		refreshStatus();
		notify(
			code === "ja"
				? `Language set to ja (JP accent on EN · EN number pre-normalizer is ${config.enPrenorm ? "ON" : "OFF"}).`
				: `Language set to ${code}.`,
			"info",
		);
	};

	const pickVoice = async (ctx: ExtensionContext): Promise<void> => {
		sendCmd({ cmd: "list_voices" });
		const options: string[] = [];
		const idByLabel = new Map<string, string>();

		for (const p of customPresets) {
			const mark = config.voice === p.id ? " [active]" : "";
			const label = `[Cloned] ${p.name} (${p.source})${mark}`;
			options.push(label);
			idByLabel.set(label, p.id);
		}
		for (const v of voices) {
			const mark = config.voice === v.id ? " [active]" : "";
			const label = `${v.id} — ${v.name}${mark}`;
			options.push(label);
			idByLabel.set(label, v.id);
		}

		if (options.length === 0) {
			notify("Voice list not loaded yet—try again in a moment.", "warning");
			return;
		}
		if (typeof ctx.ui.select !== "function") {
			notify(`Voices (use /tts voice <id|path.wav>):\n${options.slice(0, 30).join("\n")}`, "info");
			return;
		}
		const chosen = await ctx.ui.select(`Select Pokka Voice (${variantLabel(config.variant)}):`, options);
		if (!chosen) return;
		const targetId = idByLabel.get(chosen);
		if (!targetId) return;
		config.voice = targetId;
		saveConfig(config);
		refreshStatus();
		notify(`Voice set to ${shortVoiceLabel()}.`, "info");
	};

	const pickVariety = async (ctx: ExtensionContext): Promise<void> => {
		const list = VARIETIES[config.lang] || VARIETIES.en;
		const options = list.map((v) => {
			const mark = v.code === config.variety ? " [active]" : "";
			return `${v.code || "default"} — ${v.label}${mark}`;
		});
		if (typeof ctx.ui.select !== "function") {
			notify(`Varieties (use /tts variety <code>):\n${options.join("\n")}`, "info");
			return;
		}
		const chosen = await ctx.ui.select("Select Accent Variety:", options);
		if (!chosen) return;
		const code = chosen.split(" — ")[0].trim();
		config.variety = code === "default" ? "" : code;
		saveConfig(config);
		refreshStatus();
		notify(`Variety set to ${config.variety || "default"}.`, "info");
	};

	const pickBarStyle = async (ctx: ExtensionContext): Promise<void> => {
		const current = getVoiceBarStyle();
		const styles: Array<{ code: VoiceBarStyle; label: string }> = [
			{ code: "hints", label: "Contextual keycaps (🎙 LCtrl+LAlt · 🔈 Alt+K)" },
			{ code: "icons", label: "Minimal icons (🎙  🔈)" },
			{ code: "detail", label: "Voice & language (🎙 LCtrl+LAlt │ 🔈 voice (lang) · Alt+K)" },
		];
		if (typeof ctx.ui.select !== "function") {
			const order: VoiceBarStyle[] = ["hints", "icons", "detail"];
			const next = order[(order.indexOf(current) + 1) % order.length];
			setVoiceBarStyle(ctx, next);
			notify(`Status bar style set to ${next}.`, "info");
			return;
		}
		const options = styles.map((s) => `${s.code} — ${s.label}${s.code === current ? " [active]" : ""}`);
		const chosen = await ctx.ui.select("Select Status Bar Style:", options);
		if (!chosen) return;
		const code = chosen.split(" — ")[0].trim() as VoiceBarStyle;
		if (code !== "hints" && code !== "icons" && code !== "detail") return;
		setVoiceBarStyle(ctx, code);
		notify(`Status bar style set to ${code}.`, "info");
	};

	const openQuickMenu = async (ctx: ExtensionContext): Promise<void> => {
		if (typeof ctx.ui.select !== "function") {
			sendCmd({ cmd: "status" });
			return;
		}
		const items = [
			`Toggle Auto-speak (currently ${config.autoSpeak ? "ON" : "OFF"})`,
			`Switch Model (currently ${variantLabel(config.variant)})`,
			`Select Language / Accent (current: ${config.lang})`,
			`Select Voice (current: ${shortVoiceLabel()})`,
			`Select Variety (current: ${config.variety || "default"})`,
			`Toggle EN Number Pre-Normalizer (currently ${config.enPrenorm ? "ON" : "OFF"})`,
			`Toggle Skip Code Blocks (currently ${config.skipCodeBlocks ? "ON" : "OFF"})`,
			`Toggle Skip URLs (currently ${config.skipUrls ? "ON" : "OFF"})`,
			`Toggle Split by Sentence (currently ${config.splitBySentence ? "ON" : "OFF — continuous"})`,
			`Toggle Speak Mid-Turn / Pre-Tool (currently ${config.speakIntermediate ? "ON" : "OFF"})`,
			`Toggle Smart Voice Summary (currently ${config.smartSummary ? `ON · >${config.summarizeThreshold}ch` : "OFF"})`,
			`Toggle Summary Mode (currently ${config.summaryMode === "prefix" ? "PREFIX same-slot KV" : "STANDALONE"})`,
			`Toggle Alt+K Read Key Mode (currently ${config.readKeyMode === "summary" ? "SUMMARY" : "FULL verbatim"})`,
			`Telegram Voice Reply (currently ${config.telegramMode}${config.telegramMuteLocal ? " · PC muted" : ""})`,
			`Status Bar Style (currently ${getVoiceBarStyle()})`,
			`Speak Last Reply`,
			`Speak Full Last Reply (no summary)`,
			`Stop Speaking`,
			`Show Full Status`,
		];
		const choice = await ctx.ui.select("Pokka TTS Controls", items);
		if (!choice) return;

		if (choice.startsWith("Toggle Auto-speak")) {
			config.autoSpeak = !config.autoSpeak;
			saveConfig(config);
			if (!config.autoSpeak) sendCmd({ cmd: "stop" });
			refreshStatus();
			notify(`Auto-speak ${config.autoSpeak ? "ON" : "OFF"}.`, "info");
		} else if (choice.startsWith("Switch Model")) {
			switchVariant(config.variant === "pokka" ? "mini" : "pokka");
		} else if (choice.startsWith("Select Language")) {
			await pickLanguage(ctx);
		} else if (choice.startsWith("Select Voice")) {
			if (voices.length === 0) {
				sendCmd({ cmd: "list_voices" }, true);
				await new Promise((r) => setTimeout(r, 600));
			}
			await pickVoice(ctx);
		} else if (choice.startsWith("Select Variety")) {
			await pickVariety(ctx);
		} else if (choice.startsWith("Toggle EN Number")) {
			config.enPrenorm = !config.enPrenorm;
			saveConfig(config);
			notify(`EN number pre-normalizer ${config.enPrenorm ? "ON" : "OFF"}.`, "info");
		} else if (choice.startsWith("Toggle Skip Code")) {
			config.skipCodeBlocks = !config.skipCodeBlocks;
			saveConfig(config);
			notify(`Skip code blocks ${config.skipCodeBlocks ? "ON" : "OFF"}.`, "info");
		} else if (choice.startsWith("Toggle Skip URLs")) {
			config.skipUrls = !config.skipUrls;
			saveConfig(config);
			notify(`Skip URLs ${config.skipUrls ? "ON" : "OFF"}.`, "info");
		} else if (choice.startsWith("Toggle Split by Sentence")) {
			config.splitBySentence = !config.splitBySentence;
			saveConfig(config);
			notify(
				config.splitBySentence
					? "Split by sentence ON (separate pause per sentence)."
					: "Split by sentence OFF (continuous natural paragraph streaming).",
				"info",
			);
		} else if (choice.startsWith("Toggle Speak Mid-Turn")) {
			config.speakIntermediate = !config.speakIntermediate;
			saveConfig(config);
			notify(
				config.speakIntermediate
					? "Mid-turn speech ON (speaks messages before tool calls immediately)."
					: "Mid-turn speech OFF (speaks only the final reply).",
				"info",
			);
		} else if (choice.startsWith("Toggle Smart Voice Summary")) {
			config.smartSummary = !config.smartSummary;
			saveConfig(config);
			notify(
				config.smartSummary
					? `Smart voice summary ON (compresses long/table/code replies >${config.summarizeThreshold} chars via ${config.summaryMode === "prefix" ? "same-slot KV prefix reuse" : "standalone call"}).`
					: "Smart voice summary OFF (speaks replies verbatim).",
				"info",
			);
		} else if (choice.startsWith("Toggle Summary Mode")) {
			config.summaryMode = config.summaryMode === "prefix" ? "standalone" : "prefix";
			saveConfig(config);
			notify(
				config.summaryMode === "prefix"
					? "Summary mode set to PREFIX (same-slot KV cache reuse, works even with 1 slot)."
					: "Summary mode set to STANDALONE (tiny separate call, uses an extra slot).",
				"info",
			);
		} else if (choice.startsWith("Toggle Alt+K Read Key Mode")) {
			config.readKeyMode = config.readKeyMode === "full" ? "summary" : "full";
			saveConfig(config);
			notify(
				config.readKeyMode === "summary"
					? "Alt+K now triggers Smart Summary of the last message."
					: "Alt+K now reads the full last message verbatim (including code/tables).",
				"info",
			);
		} else if (choice.startsWith("Telegram Voice Reply")) {
			const order: Array<"voice" | "always" | "off"> = ["voice", "always", "off"];
			config.telegramMode = order[(order.indexOf(config.telegramMode) + 1) % order.length];
			saveConfig(config);
			notify(
				`Telegram voice replies: ${config.telegramMode} (PC local mute: ${config.telegramMuteLocal ? "ON" : "OFF"}).`,
				"info",
			);
		} else if (choice.startsWith("Status Bar Style")) {
			await pickBarStyle(ctx);
		} else if (choice.startsWith("Speak Full Last")) {
			if (!lastReplyText) notify("No assistant reply recorded yet in this session.", "warning");
			else speakFullVerbatim(lastReplyText);
		} else if (choice.startsWith("Speak Last")) {
			if (!lastReplyText) notify("No assistant reply recorded yet in this session.", "warning");
			else void speakAssistantReply(lastReplyText, ctx);
		} else if (choice.startsWith("Stop Speaking")) {
			sendCmd({ cmd: "stop" });
		} else if (choice.startsWith("Show Full Status")) {
			sendCmd({ cmd: "status" });
		}
	};

	pi.on("session_start", (_event, ctx) => {
		activeCtx = ctx;
		if (!ctx.hasUI) return;
		if (!resolveExistingPython(config.pythonPath)) setNeedsSetup(ctx, true);
		refreshStatus();
	});

	pi.on("session_switch", (_event, ctx) => {
		activeCtx = ctx;
		if (!ctx.hasUI) return;
		refreshStatus();
	});

	pi.on("before_provider_request", (event, ctx) => {
		activeCtx = ctx;
		if (ctx.model) lastModel = ctx.model;
		if (event && typeof event === "object") {
			const ev = event as { payload?: unknown; model?: ModelInfo };
			if (ev.model) lastModel = ev.model;
			const rawPayload = ev.payload ?? event;
			if (rawPayload && typeof rawPayload === "object") {
				const p = rawPayload as Record<string, unknown>;
				if (Array.isArray(p.input) || Array.isArray(p.messages)) {
					try {
						lastProviderPayload = structuredClone(p);
					} catch {
						lastProviderPayload = { ...p };
					}
				}
			}
		}
		return undefined;
	});

	pi.on("before_agent_start", (event) => {
		lastSpokenRaw = "";
		if (isSpeaking) sendCmd({ cmd: "stop" });
		const prompt =
			event && typeof event === "object" ? (event as { prompt?: unknown }).prompt : undefined;
		activeTelegramTarget = typeof prompt === "string" ? parseTelegramInbound(prompt) : null;
	});

	pi.on("message_start", (event) => {
		const msg = event && typeof event === "object" ? (event as { message?: unknown }).message : undefined;
		const found = extractTelegramInboundFromMessage(msg);
		if (found) activeTelegramTarget = found;
	});

	pi.on("message_end", (event, ctx) => {
		activeCtx = ctx;
		if (ctx.model) lastModel = ctx.model;
		if (!ctx.hasUI) return;
		const msg = event && typeof event === "object" ? (event as { message?: unknown }).message : undefined;
		const stopReason =
			msg && typeof msg === "object" ? (msg as { stopReason?: unknown }).stopReason : undefined;
		if (stopReason === "aborted" || stopReason === "error") return;
		const text = extractAssistantMessageText(msg);
		if (!text) return;
		lastReplyText = text;
		if (activeTelegramTarget && config.telegramMuteLocal) return;
		if (config.autoSpeak && config.speakIntermediate) {
			lastSpokenRaw = text;
			if (stopReason === "toolUse") {
				if (!shouldSummarizeReply(text, config)) {
					speakText(text, false, false);
				} else {
					const excerpt = fallbackShortExcerpt(text, config);
					if (excerpt) speakText(excerpt, true, false);
				}
			} else {
				void speakAssistantReply(text, ctx);
			}
		}
	});

	pi.on("agent_end", (event, ctx) => {
		activeCtx = ctx;
		if (ctx.model) lastModel = ctx.model;
		if (!ctx.hasUI) return;
		const reply = extractLastAssistantText(event);
		const tgTarget = activeTelegramTarget;
		activeTelegramTarget = null;
		if (!reply) return;
		lastReplyText = reply;
		const shouldMuteLocal = Boolean(tgTarget && config.telegramMuteLocal);
		if (config.autoSpeak && reply !== lastSpokenRaw && !shouldMuteLocal) {
			lastSpokenRaw = reply;
			void speakAssistantReply(reply, ctx);
		}
		if (tgTarget && (config.telegramMode === "always" || (config.telegramMode === "voice" && tgTarget.isVoice))) {
			void sendTelegramVoiceReply(reply, tgTarget, ctx);
		}
	});

	pi.on("session_shutdown", () => {
		shuttingDown = true;
		clearSetupBar(activeCtx);
		stopWorker();
	});

	if (typeof pi.registerShortcut === "function") {
		pi.registerShortcut("alt+x", {
			description: "Stop Pokka TTS playback",
			handler: async (ctx) => {
				activeCtx = ctx;
				sendCmd({ cmd: "stop" });
			},
		});
		pi.registerShortcut("alt+k", {
			description: "Read the last assistant message (full verbatim or smart summary, per /tts keymode)",
			handler: async (ctx) => {
				activeCtx = ctx;
				if (!lastReplyText) {
					notify("No assistant reply to read yet.", "warning");
					return;
				}
				if (config.readKeyMode === "summary") {
					void speakAssistantReply(lastReplyText, ctx, true);
				} else {
					speakFullVerbatim(lastReplyText);
				}
			},
		});
	}

	let setupRunning = false;

	const runInteractiveSetup = async (ctx: ExtensionContext, requestedModel?: string): Promise<void> => {
		if (setupRunning) {
			notify("omp-voice setup is already running — watch the progress bar below.", "info");
			return;
		}

		let ttsChoice: "mini" | "pokka" | null = "mini";
		const norm = (requestedModel || "").toLowerCase();
		if (norm === "mini") {
			ttsChoice = "mini";
		} else if (norm === "full" || norm === "pokka") {
			ttsChoice = "pokka";
		} else if (norm === "none" || norm === "skip") {
			ttsChoice = null;
		} else if (typeof ctx.ui.select === "function") {
			const options = [
				"mini — Pokka Mini (162 MB · fast download, 30 voices) [recommended]",
				"full — Full Pokka (497 MB · highest quality, 40 voices, 25 langs)",
				"none — Runtime + Phonon STT only (download TTS model later)",
			];
			const chosen = await ctx.ui.select("omp-voice First-Time Setup — Choose TTS model:", options);
			if (!chosen) return;
			if (chosen.startsWith("full")) ttsChoice = "pokka";
			else if (chosen.startsWith("none")) ttsChoice = null;
			else ttsChoice = "mini";
		}

		setupRunning = true;
		const hasVenv = Boolean(resolveExistingPython(config.pythonPath));
		const modelSteps = 1 + (ttsChoice ? 1 : 0);
		const totalSteps = (hasVenv ? 0 : 2) + modelSteps;
		const triggerHint = process.platform === "win32" ? "LCtrl+LAlt" : "Alt+V";

		try {
			let pythonPath = resolveExistingPython(config.pythonPath);
			if (!pythonPath) {
				notify("Setting up omp-voice — watch the live progress bar in the status line.", "info");
				pythonPath = await ensurePythonRuntime(
					config.pythonPath,
					(p) => setSetupBar(ctx, p),
					totalSteps,
				);
				setNeedsSetup(ctx, false);
			}

			if (ttsChoice) {
				config.variant = ttsChoice;
				config.modelDir = undefined;
				saveConfig(config);
			}

			await runModelPreload(
				pythonPath,
				{
					stt: true,
					ttsVariant: ttsChoice,
					totalSteps,
					startStep: hasVenv ? 1 : 3,
				},
				(p) => setSetupBar(ctx, p),
			);

			setNeedsSetup(ctx, false);
			clearSetupBar(ctx);
			notifySetupComplete();
			refreshStatus();
			let tgNote = "";
			if (isTelegramInstalled() && !isTelegramTranscribeLinked(STT_TRANSCRIBE_CLI)) {
				const linkRes = linkTelegramTranscribeCommand(pythonPath, STT_TRANSCRIBE_CLI);
				if (linkRes.ok) tgNote = " Linked omp-telegram voice transcription.";
			}
			notify(
				`omp-voice setup complete! Hold ${triggerHint} to speak, press Alt+K to read, or run /tts for controls.${tgNote}`,
				"info",
			);
		} catch (err) {
			clearSetupBar(ctx);
			refreshStatus();
			notify(`omp-voice setup failed: ${err instanceof Error ? err.message : String(err)}`, "error");
		} finally {
			setupRunning = false;
			clearSetupBar(ctx);
		}
	};

	const handleTelegramCommand = async (rawArgs: string): Promise<void> => {
		const parts = rawArgs.trim().split(/\s+/).filter(Boolean);
		const action = (parts[0] || "status").toLowerCase();
		const arg = (parts[1] || "").toLowerCase();

		if (action === "voice" || action === "always" || action === "off") {
			config.telegramMode = action;
			saveConfig(config);
			notify(`Telegram voice reply mode set to ${action.toUpperCase()}.`, "info");
			return;
		}
		if (action === "mute") {
			config.telegramMuteLocal = arg === "on" || arg === "off" ? arg === "on" : !config.telegramMuteLocal;
			saveConfig(config);
			notify(`Mute PC speakers on Telegram turns: ${config.telegramMuteLocal ? "ON" : "OFF"}.`, "info");
			return;
		}
		if (action === "link") {
			const pythonPath = resolveExistingPython(config.pythonPath);
			if (!pythonPath) {
				notify("Run /voice setup first to install the omp-voice Python runtime.", "warning");
				return;
			}
			const res = linkTelegramTranscribeCommand(pythonPath, STT_TRANSCRIBE_CLI);
			if (res.ok) {
				notify(
					"Linked Phonon-2.5 STT into omp-telegram (transcribeCommand updated). Voice notes you send in Telegram will now auto-transcribe and get voice replies.",
					"info",
				);
			} else {
				notify(`Could not link omp-telegram: ${res.error}`, "error");
			}
			return;
		}

		notify(
			[
				`Telegram installed: ${isTelegramInstalled() ? "yes" : "no"}`,
				`Voice reply mode: ${config.telegramMode} (/tts telegram voice | always | off)`,
				`Mute PC speakers on Telegram turns: ${config.telegramMuteLocal ? "ON" : "OFF"} (/tts telegram mute [on|off])`,
				`Inbound STT linked: ${isTelegramTranscribeLinked(STT_TRANSCRIBE_CLI) ? "yes" : "no (/voice telegram link)"}`,
			].join("\n"),
			"info",
		);
	};

	pi.registerCommand("voice", {
		description: "Setup and inspect omp-voice (/voice setup [mini|full|none] | telegram [link|status|voice|always|off] | status)",
		handler: async (rawArgs, ctx) => {
			activeCtx = ctx;
			const parts = rawArgs.trim().split(/\s+/).filter(Boolean);
			const sub = (parts[0] || "").toLowerCase();
			const hasVenv = Boolean(resolveExistingPython(config.pythonPath));

			if (sub === "setup" || (!sub && !hasVenv)) {
				await runInteractiveSetup(ctx, parts[1]);
				return;
			}
			if (sub === "telegram") {
				await handleTelegramCommand(parts.slice(1).join(" "));
				return;
			}

			const triggerHint = process.platform === "win32" ? "LCtrl+LAlt" : "Alt+V";
			notify(
				[
					`omp-voice: ${hasVenv ? "ready" : "setup needed (run /voice setup)"}`,
					`STT: Phonon-2.5 English (${triggerHint})`,
					`TTS: ${variantLabel(config.variant)} · ${config.lang} · ${shortVoiceLabel()} (Alt+K read, Alt+X stop)`,
					`Telegram: ${config.telegramMode} · mute PC: ${config.telegramMuteLocal ? "ON" : "OFF"} · STT linked: ${isTelegramTranscribeLinked(STT_TRANSCRIBE_CLI) ? "yes" : "no"}`,
					`Status bar: ${getVoiceBarStyle()} (/tts bar hints|icons|detail)`,
				].join("\n"),
				"info",
			);
		},
	});

	pi.registerCommand("tts", {
		description: "Control local Pokka 1.0 (Full/Mini) TTS (/tts | model | lang | voice | bar | on | off | stop | last | full | say | status)",
		handler: async (rawArgs, ctx) => {
			activeCtx = ctx;
			const trimmed = rawArgs.trim();
			if (!trimmed) {
				await openQuickMenu(ctx);
				return;
			}

			const parts = trimmed.split(/\s+/);
			const sub = parts[0].toLowerCase();
			const rest = trimmed.slice(parts[0].length).trim();

			if (sub === "on") {
				config.autoSpeak = true;
				saveConfig(config);
				refreshStatus();
				notify(`Pokka TTS auto-speak ON (${variantLabel(config.variant)} · ${config.lang} · ${shortVoiceLabel()}).`, "info");
				return;
			}
			if (sub === "off") {
				config.autoSpeak = false;
				saveConfig(config);
				sendCmd({ cmd: "stop" });
				refreshStatus();
				notify("Pokka TTS auto-speak OFF.", "info");
				return;
			}
			if (sub === "stop") {
				sendCmd({ cmd: "stop" });
				return;
			}
			if (sub === "model" || sub === "variant") {
				const arg = rest.toLowerCase();
				if (arg === "full" || arg === "pokka") {
					switchVariant("pokka");
				} else if (arg === "mini") {
					switchVariant("mini");
				} else if (!arg) {
					switchVariant(config.variant === "pokka" ? "mini" : "pokka");
				} else {
					notify("Usage: /tts model [full|mini]", "warning");
				}
				return;
			}
			if (sub === "last") {
				if (!lastReplyText) notify("No assistant reply recorded yet in this session.", "warning");
				else void speakAssistantReply(lastReplyText, ctx);
				return;
			}
			if (sub === "full") {
				if (!lastReplyText) notify("No assistant reply recorded yet in this session.", "warning");
				else speakFullVerbatim(lastReplyText);
				return;
			}
			if (sub === "say") {
				if (!rest) {
					notify("Usage: /tts say <text to speak>", "warning");
					return;
				}
				speakText(rest, true);
				return;
			}
			if (sub === "lang" || sub === "language") {
				if (!rest) {
					await pickLanguage(ctx);
					return;
				}
				const code = rest.toLowerCase();
				if (!LANGUAGES.some((l) => l.code === code)) {
					notify(`Unknown language "${code}". Run /tts lang to pick from all 25 languages.`, "warning");
					return;
				}
				config.lang = code;
				if (!VARIETIES[code]) config.variety = "";
				saveConfig(config);
				refreshStatus();
				notify(`TTS language set to ${code}.`, "info");
				return;
			}
			if (sub === "voice") {
				if (!rest) {
					if (voices.length === 0) {
						sendCmd({ cmd: "list_voices" }, true);
						await new Promise((r) => setTimeout(r, 600));
					}
					await pickVoice(ctx);
					return;
				}
				const cleanPath = extractPathArg(rest);
				if (/\.(wav|mp3|flac|ogg)$/i.test(cleanPath)) {
					if (!fs.existsSync(cleanPath)) {
						notify(`Audio file not found: ${cleanPath}`, "error");
						return;
					}
					notify(`Cloning voice from ${path.basename(cleanPath)}...`, "info");
					sendCmd({ cmd: "clone", path: cleanPath }, true);
					return;
				}
				if (/\.(safetensors|npy)$/i.test(cleanPath)) {
					if (!fs.existsSync(cleanPath)) {
						notify(`Voice preset not found: ${cleanPath}`, "error");
						return;
					}
					config.voice = `custom:${path.resolve(cleanPath)}`;
					saveConfig(config);
					refreshStatus();
					notify(`Voice set to ${shortVoiceLabel()}.`, "info");
					return;
				}
				const preset = customPresets.find((p) => p.name.toLowerCase() === cleanPath.toLowerCase());
				if (preset) {
					config.voice = preset.id;
					saveConfig(config);
					refreshStatus();
					notify(`Voice set to ${shortVoiceLabel()}.`, "info");
					return;
				}
				const builtIn = voices.find((v) => v.id.toLowerCase() === cleanPath.toLowerCase());
				if (builtIn || voices.length === 0) {
					config.voice = builtIn ? builtIn.id : cleanPath;
					saveConfig(config);
					refreshStatus();
					notify(`Voice set to ${shortVoiceLabel()}.`, "info");
					return;
				}
				notify(`Unknown voice "${cleanPath}". Run /tts voice to pick a voice, or pass a .wav/.mp3 path.`, "warning");
				return;
			}
			if (sub === "variety") {
				if (!rest) {
					await pickVariety(ctx);
					return;
				}
				config.variety = rest.toLowerCase() === "default" ? "" : rest;
				saveConfig(config);
				refreshStatus();
				notify(`Variety set to ${config.variety || "default"}.`, "info");
				return;
			}
			if (sub === "prenorm") {
				config.enPrenorm = rest === "on" || rest === "off" ? rest === "on" : !config.enPrenorm;
				saveConfig(config);
				notify(`EN number pre-normalizer ${config.enPrenorm ? "ON" : "OFF"}.`, "info");
				return;
			}
			if (sub === "code") {
				config.skipCodeBlocks = rest === "on" || rest === "off" ? rest === "on" : !config.skipCodeBlocks;
				saveConfig(config);
				notify(`Skip code blocks ${config.skipCodeBlocks ? "ON" : "OFF"}.`, "info");
				return;
			}
			if (sub === "urls") {
				config.skipUrls = rest === "on" || rest === "off" ? rest === "on" : !config.skipUrls;
				saveConfig(config);
				notify(`Skip URLs ${config.skipUrls ? "ON" : "OFF"}.`, "info");
				return;
			}
			if (sub === "split") {
				config.splitBySentence = rest === "on" || rest === "off" ? rest === "on" : !config.splitBySentence;
				saveConfig(config);
				notify(config.splitBySentence ? "Split by sentence ON." : "Split by sentence OFF (continuous natural flow).", "info");
				return;
			}
			if (sub === "mid") {
				config.speakIntermediate = rest === "on" || rest === "off" ? rest === "on" : !config.speakIntermediate;
				saveConfig(config);
				notify(config.speakIntermediate ? "Mid-turn speech ON." : "Mid-turn speech OFF (final reply only).", "info");
				return;
			}
			if (sub === "summary") {
				config.smartSummary = rest === "on" || rest === "off" ? rest === "on" : !config.smartSummary;
				saveConfig(config);
				notify(
					config.smartSummary
						? `Smart voice summary ON (compresses long/table/code replies >${config.summarizeThreshold} chars via ${config.summaryMode === "prefix" ? "same-slot KV prefix reuse" : "standalone call"}).`
						: "Smart voice summary OFF (speaks replies verbatim).",
					"info",
				);
				return;
			}
			if (sub === "sumstyle") {
				config.summaryMode =
					rest === "prefix" || rest === "standalone"
						? rest
						: config.summaryMode === "prefix"
							? "standalone"
							: "prefix";
				saveConfig(config);
				notify(
					config.summaryMode === "prefix"
						? "Summary mode set to PREFIX (same-slot KV cache reuse)."
						: "Summary mode set to STANDALONE (tiny separate call).",
					"info",
				);
				return;
			}
			if (sub === "threshold") {
				const v = Number.parseInt(rest, 10);
				if (Number.isNaN(v) || v < 100) {
					notify(`Current summary threshold: ${config.summarizeThreshold} chars. Usage: /tts threshold <100+>`, "info");
					return;
				}
				config.summarizeThreshold = v;
				saveConfig(config);
				notify(`Smart summary threshold set to ${v} chars.`, "info");
				return;
			}
			if (sub === "temp") {
				const v = Number.parseFloat(rest);
				if (Number.isNaN(v) || v < 0.05 || v > 1.0) {
					notify(`Current temp: ${config.temp}. Usage: /tts temp <0.05-1.0>`, "info");
					return;
				}
				config.temp = v;
				saveConfig(config);
				notify(`TTS temperature set to ${v}.`, "info");
				return;
			}
			if (sub === "pause") {
				const v = Number.parseFloat(rest);
				if (Number.isNaN(v) || v < 0 || v > 2.0) {
					notify(`Current sentence pause: ${config.pauseSeconds}s. Usage: /tts pause <0.0-2.0>`, "info");
					return;
				}
				config.pauseSeconds = v;
				saveConfig(config);
				notify(`Sentence pause set to ${v}s.`, "info");
				return;
			}
			if (sub === "maxchars") {
				const v = Number.parseInt(rest, 10);
				if (Number.isNaN(v) || v < 0) {
					notify(`Current maxChars: ${config.maxChars} (0 = unlimited). Usage: /tts maxchars <N|0>`, "info");
					return;
				}
				config.maxChars = v;
				saveConfig(config);
				notify(`Max chars set to ${v === 0 ? "unlimited" : v}.`, "info");
				return;
			}
			if (sub === "keymode") {
				config.readKeyMode =
					rest === "full" || rest === "summary"
						? rest
						: config.readKeyMode === "full"
							? "summary"
							: "full";
				saveConfig(config);
				notify(
					config.readKeyMode === "summary"
						? "Alt+K mode set to SUMMARY (runs smart summary on last message)."
						: "Alt+K mode set to FULL (reads last message verbatim, including code/tables).",
					"info",
				);
				return;
			}
			if (sub === "idle") {
				const v = Number.parseInt(rest, 10);
				if (Number.isNaN(v) || v < 0) {
					notify(`Current TTS idle auto-unload: ${config.idleUnloadSeconds}s (0 = never). Usage: /tts idle <seconds|0>`, "info");
					return;
				}
				config.idleUnloadSeconds = v;
				saveConfig(config);
				if (v === 0) clearIdleTimer();
				else scheduleIdleUnload();
				notify(v === 0 ? "TTS auto-unload disabled." : `TTS will auto-unload after ${v}s idle.`, "info");
				return;
			}
			if (sub === "unload") {
				stopWorker();
				refreshStatus();
				notify("Unloaded Pokka TTS from RAM.", "info");
				return;
			}
			if (sub === "bar") {
				if (!rest) {
					await pickBarStyle(ctx);
					return;
				}
				const arg = rest.toLowerCase();
				if (arg !== "hints" && arg !== "icons" && arg !== "detail") {
					notify(`Current status bar style: ${getVoiceBarStyle()}. Usage: /tts bar hints | icons | detail`, "warning");
					return;
				}
				setVoiceBarStyle(ctx, arg);
				notify(`Status bar style set to ${arg}.`, "info");
				return;
			}
			if (sub === "telegram" || sub === "tg") {
				await handleTelegramCommand(rest);
				return;
			}
			if (sub === "status") {
				if (!worker || !sendCmd({ cmd: "status" })) {
					notify(
						[
							`Engine: ${variantLabel(config.variant)} (standby / unloaded — 0 MB RAM)`,
							`Auto-speak: ${config.autoSpeak ? "ON" : "OFF"} | Idle unload: ${config.idleUnloadSeconds}s`,
							`Language: ${config.lang}${config.variety ? ` (${config.variety})` : ""} | Voice: ${shortVoiceLabel()}`,
							`Smart summary: ${config.smartSummary ? `ON (>${config.summarizeThreshold}ch)` : "OFF"} | Summary mode: ${config.summaryMode === "prefix" ? "prefix (same-slot KV)" : "standalone"} | Mid-turn: ${config.speakIntermediate ? "ON" : "OFF"}`,
							`Shortcuts: Alt+K (read last: ${config.readKeyMode}) | Alt+X (stop)`,
							`Telegram: ${config.telegramMode} | Mute PC on TG: ${config.telegramMuteLocal ? "ON" : "OFF"} | STT linked: ${isTelegramTranscribeLinked(STT_TRANSCRIBE_CLI) ? "yes" : "no"}`,
							`Status bar: ${getVoiceBarStyle()} (/tts bar hints|icons|detail)`,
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
				notify("Restarting Pokka TTS worker...", "info");
				return;
			}

			notify(
				[
					"Pokka TTS Commands:",
					"  /tts                 — Interactive controls menu",
					"  /tts model full|mini — Switch Full Pokka (497 MB) vs Pokka Mini (162 MB)",
					"  /tts on | off | stop — Auto-speak toggle or instant stop (Alt+X)",
					"  /tts lang [code]     — Pick language/accent (en, ja, fr, de, ...)",
					"  /tts voice [id|wav]  — Pick voice or clone a .wav/.mp3 file",
					"  /tts variety [code]  — Pick en-US / en-GB / en-AU",
					"  /tts last | full | say <t>",
					"  /tts summary [on|off] | sumstyle [prefix|standalone] | threshold <N>",
					"  /tts keymode [full|summary] | prenorm | code | urls | split | mid",
					"  /tts bar [hints|icons|detail] — Single-line status bar style",
					"  /tts telegram [voice|always|off|mute|link|status]",
					"  /tts temp | pause | maxchars | idle | unload | status | restart",
				].join("\n"),
				"info",
			);
		},
	});
}
