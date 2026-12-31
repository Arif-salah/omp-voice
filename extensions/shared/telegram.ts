import crypto from "node:crypto";
import dns from "node:dns";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

try {
	dns.setDefaultResultOrder("ipv4first");
} catch {
	// Ignore on runtimes without setDefaultResultOrder.
}

const API_BASE = "https://api.telegram.org/bot";

export interface TelegramInboundTarget {
	chatId: string;
	chatType: string;
	fromId: string;
	messageId?: number;
	threadId?: number;
	isVoice: boolean;
}

interface TelegramAccessFile {
	dmPolicy?: string;
	allowFrom?: string[];
	groups?: Record<string, unknown>;
	transcribeCommand?: string[];
	[key: string]: unknown;
}

export function getTelegramStateDir(): string {
	return process.env.OMP_TELEGRAM_STATE_DIR?.trim() || path.join(os.homedir(), ".omp", "agent", "telegram");
}

function getAccessPath(): string {
	return path.join(getTelegramStateDir(), "access.json");
}

export function isTelegramInstalled(): boolean {
	return fs.existsSync(getAccessPath());
}

export function resolveTelegramToken(): string {
	const envToken = process.env.TELEGRAM_BOT_TOKEN?.trim();
	if (envToken) return envToken;
	try {
		const envPath = path.join(getTelegramStateDir(), ".env");
		if (!fs.existsSync(envPath)) return "";
		for (const line of fs.readFileSync(envPath, "utf8").split(/\r?\n/)) {
			const match = /^TELEGRAM_BOT_TOKEN=(.*)$/.exec(line.trim());
			if (match?.[1]?.trim()) return match[1].trim();
		}
	} catch {
		// No .env readable.
	}
	return "";
}

function readAccessFile(): TelegramAccessFile | null {
	try {
		const p = getAccessPath();
		if (!fs.existsSync(p)) return null;
		return JSON.parse(fs.readFileSync(p, "utf8")) as TelegramAccessFile;
	} catch {
		return null;
	}
}

export function isTelegramChatAllowed(chatId: string): boolean {
	const access = readAccessFile();
	if (!access) return false;
	const allowFrom = Array.isArray(access.allowFrom) ? access.allowFrom.map(String) : [];
	if (access.dmPolicy !== "disabled" && allowFrom.includes(chatId)) return true;
	if (access.groups && typeof access.groups === "object" && chatId in access.groups) return true;
	return false;
}

export function parseTelegramInbound(text: string): TelegramInboundTarget | null {
	const open = /<telegram-message\s+([^>]+)>/.exec(text);
	if (!open) return null;
	const attrs = open[1];
	const attr = (name: string): string | undefined => new RegExp(`${name}="([^"]*)"`).exec(attrs)?.[1];
	const chatId = attr("chat_id");
	const chatType = attr("chat_type") || "private";
	const fromId = attr("from_id") || "";
	if (!chatId) return null;

	const rawMsgId = attr("message_id");
	const messageId = rawMsgId && /^\d+$/.test(rawMsgId) ? Number(rawMsgId) : undefined;
	const rawThreadId = attr("thread_id");
	const threadId = rawThreadId && /^\d+$/.test(rawThreadId) ? Number(rawThreadId) : undefined;
	const kind = (attr("attachment_kind") || "").toLowerCase();

	return {
		chatId,
		chatType,
		fromId,
		...(messageId !== undefined ? { messageId } : {}),
		...(threadId !== undefined ? { threadId } : {}),
		isVoice: kind === "voice",
	};
}

export function extractTelegramInboundFromMessage(msg: unknown): TelegramInboundTarget | null {
	if (!msg || typeof msg !== "object") return null;
	const m = msg as { role?: unknown; content?: unknown };
	if (m.role !== "user") return null;
	if (typeof m.content === "string") {
		return parseTelegramInbound(m.content);
	}
	if (Array.isArray(m.content)) {
		for (const part of m.content) {
			if (!part || typeof part !== "object") continue;
			const p = part as { type?: unknown; text?: unknown };
			if (p.type === "text" && typeof p.text === "string") {
				const found = parseTelegramInbound(p.text);
				if (found) return found;
			}
		}
	}
	return null;
}

export async function sendTelegramVoiceAction(
	token: string,
	chatId: string,
	threadId?: number,
): Promise<void> {
	if (!token) return;
	try {
		await fetch(`${API_BASE}${token}/sendChatAction`, {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({
				chat_id: chatId,
				action: "record_voice",
				...(threadId !== undefined ? { message_thread_id: threadId } : {}),
			}),
			signal: AbortSignal.timeout(10_000),
		});
	} catch {
		// Best-effort typing/recording indicator.
	}
}

export async function sendTelegramVoiceNote(
	token: string,
	opts: {
		chatId: string;
		threadId?: number;
		replyToMessageId?: number;
		filePath: string;
		durationSeconds?: number;
	},
): Promise<number> {
	const bytes = await fs.promises.readFile(opts.filePath);
	const form = new FormData();
	form.append("chat_id", opts.chatId);
	if (opts.threadId !== undefined) {
		form.append("message_thread_id", String(opts.threadId));
	}
	if (opts.replyToMessageId !== undefined) {
		form.append(
			"reply_parameters",
			JSON.stringify({ message_id: opts.replyToMessageId, allow_sending_without_reply: true }),
		);
	}
	if (typeof opts.durationSeconds === "number" && Number.isFinite(opts.durationSeconds) && opts.durationSeconds > 0) {
		form.append("duration", String(Math.max(1, Math.round(opts.durationSeconds))));
	}
	form.append("voice", new Blob([bytes], { type: "audio/ogg" }), "voice.ogg");

	const res = await fetch(`${API_BASE}${token}/sendVoice`, {
		method: "POST",
		body: form,
		signal: AbortSignal.timeout(60_000),
	});
	const data = (await res.json()) as { ok?: boolean; result?: { message_id?: number }; description?: string };
	if (!data.ok || typeof data.result?.message_id !== "number") {
		throw new Error(data.description || `Telegram sendVoice failed (HTTP ${res.status})`);
	}
	return data.result.message_id;
}

export function getTelegramTranscribeArgv(pythonPath: string, cliPath: string): string[] {
	return [pythonPath, "-u", cliPath, "{file}"];
}

export function isTelegramTranscribeLinked(cliPath: string): boolean {
	const access = readAccessFile();
	if (!access || !Array.isArray(access.transcribeCommand)) return false;
	const targetBase = path.basename(cliPath).toLowerCase();
	return access.transcribeCommand.some((arg) => String(arg).toLowerCase().includes(targetBase));
}

export function linkTelegramTranscribeCommand(
	pythonPath: string,
	cliPath: string,
): { ok: true; argv: string[] } | { ok: false; error: string } {
	const accessPath = getAccessPath();
	if (!fs.existsSync(accessPath)) {
		return { ok: false, error: `omp-telegram access.json not found at ${accessPath}` };
	}
	try {
		const raw = fs.readFileSync(accessPath, "utf8");
		const parsed = JSON.parse(raw) as TelegramAccessFile;
		const argv = getTelegramTranscribeArgv(pythonPath, cliPath);
		parsed.transcribeCommand = argv;
		const tmp = `${accessPath}.${process.pid}.${crypto.randomBytes(6).toString("hex")}.tmp`;
		fs.writeFileSync(tmp, JSON.stringify(parsed, null, 2) + "\n", { mode: 0o600 });
		fs.renameSync(tmp, accessPath);
		return { ok: true, argv };
	} catch (err) {
		return { ok: false, error: err instanceof Error ? err.message : String(err) };
	}
}
