import fs from "node:fs";
import { ensureCacheDirs, getUiConfigPath } from "./runtime.ts";

export const VOICE_BAR_STATUS_KEY = "voice-bar";

export type VoiceBarStyle = "hints" | "icons" | "detail";

export type SttPhase = "idle" | "installing" | "loading" | "recording" | "transcribing" | "error";

export type TtsPhase = "off" | "standby" | "warm" | "installing" | "loading" | "summarizing" | "speaking" | "error";

export interface SttBarState {
	phase: SttPhase;
	trigger: string;
	mode: "hold" | "toggle";
}

export interface TtsBarState {
	phase: TtsPhase;
	voice: string;
	lang: string;
}

interface VoiceBarState {
	style: VoiceBarStyle;
	loaded: boolean;
	stt?: SttBarState;
	tts?: TtsBarState;
}

export interface StatusHostUI {
	setStatus(key: string, text: string | undefined): void;
}

export interface StatusHostContext {
	hasUI: boolean;
	ui: StatusHostUI;
}

const VALID_STYLES = new Set<VoiceBarStyle>(["hints", "icons", "detail"]);

function getStore(): VoiceBarState {
	const g = globalThis as typeof globalThis & { __ompVoiceBar?: VoiceBarState };
	if (!g.__ompVoiceBar) {
		g.__ompVoiceBar = { style: "hints", loaded: false };
	}
	if (!g.__ompVoiceBar.loaded) {
		g.__ompVoiceBar.loaded = true;
		try {
			const cfgPath = getUiConfigPath();
			if (fs.existsSync(cfgPath)) {
				const parsed = JSON.parse(fs.readFileSync(cfgPath, "utf8")) as { barStyle?: unknown };
				if (typeof parsed.barStyle === "string" && VALID_STYLES.has(parsed.barStyle as VoiceBarStyle)) {
					g.__ompVoiceBar.style = parsed.barStyle as VoiceBarStyle;
				}
			}
		} catch {
			// Default to "hints" if ui-config.json is missing or unreadable.
		}
	}
	return g.__ompVoiceBar;
}

function saveBarStyle(style: VoiceBarStyle): void {
	try {
		ensureCacheDirs();
		fs.writeFileSync(getUiConfigPath(), JSON.stringify({ barStyle: style }, null, 2) + "\n", "utf8");
	} catch {
		// Non-fatal if UI config cannot be persisted.
	}
}

export function formatVoiceBar(state?: { style: VoiceBarStyle; stt?: SttBarState; tts?: TtsBarState }): string | undefined {
	const s = state ?? getStore();
	const style = VALID_STYLES.has(s.style) ? s.style : "hints";
	const parts: string[] = [];

	if (s.stt) {
		const { phase, trigger, mode } = s.stt;
		switch (phase) {
			case "recording":
				parts.push(mode === "toggle" ? "🔴🎙 tap stop" : "🔴🎙 release");
				break;
			case "transcribing":
				parts.push("⏳🎙");
				break;
			case "loading":
				parts.push("🎙…");
				break;
			case "installing":
				parts.push("🎙↓");
				break;
			case "error":
				parts.push("⚠️🎙");
				break;
			case "idle":
			default:
				parts.push(style === "icons" ? "🎙" : `🎙 ${trigger}`);
				break;
		}
	}

	if (s.tts) {
		const { phase, voice, lang } = s.tts;
		switch (phase) {
			case "speaking":
				if (style === "detail") parts.push(`🔊 ${voice} · Alt+X stop`);
				else if (style === "hints") parts.push("🔊 Alt+X stop");
				else parts.push("🔊 Alt+X");
				break;
			case "summarizing":
				parts.push("💬");
				break;
			case "loading":
				parts.push("🔈…");
				break;
			case "installing":
				parts.push("🔈↓");
				break;
			case "error":
				parts.push("⚠️🔈");
				break;
			case "off":
				if (style === "icons") parts.push("🔇");
				else if (style === "hints") parts.push("🔇 /tts");
				else parts.push("🔇 off");
				break;
			case "warm":
			case "standby":
			default: {
				const icon = phase === "warm" ? "🔉" : "🔈";
				if (style === "icons") parts.push(icon);
				else if (style === "hints") parts.push(`${icon} Alt+K`);
				else parts.push(`${icon} ${voice} (${lang}) · Alt+K`);
				break;
			}
		}
	}

	if (parts.length === 0) return undefined;
	const sep = style === "detail" ? " │ " : style === "hints" ? "  ·  " : "  ";
	return parts.join(sep);
}

function renderVoiceBar(ctx: StatusHostContext | null): void {
	if (!ctx?.hasUI) return;
	try {
		ctx.ui.setStatus(VOICE_BAR_STATUS_KEY, formatVoiceBar(getStore()));
	} catch {
		// Ignore status updates if TUI is tearing down.
	}
}

export function getVoiceBarStyle(): VoiceBarStyle {
	return getStore().style;
}

export function setVoiceBarStyle(ctx: StatusHostContext | null, style: VoiceBarStyle): void {
	const store = getStore();
	store.style = VALID_STYLES.has(style) ? style : "hints";
	saveBarStyle(store.style);
	renderVoiceBar(ctx);
}

export function setSttBarState(ctx: StatusHostContext | null, stt: SttBarState | undefined): void {
	getStore().stt = stt;
	renderVoiceBar(ctx);
}

export function setTtsBarState(ctx: StatusHostContext | null, tts: TtsBarState | undefined): void {
	getStore().tts = tts;
	renderVoiceBar(ctx);
}
