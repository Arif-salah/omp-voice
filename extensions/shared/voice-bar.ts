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

export interface SetupBarState {
	active: boolean;
	step?: number;
	totalSteps?: number;
	percent?: number;
	detail: string;
	startedAt: number;
}

interface VoiceBarState {
	style: VoiceBarStyle;
	loaded: boolean;
	stt?: SttBarState;
	tts?: TtsBarState;
	needsSetup?: boolean;
	setup?: SetupBarState;
	spinnerTick?: number;
	spinnerTimer?: ReturnType<typeof setInterval> | null;
	lastCtx?: StatusHostContext | null;
}

interface VoiceHooks {
	onSetupComplete?: Array<() => void>;
}

export interface StatusHostUI {
	setStatus(key: string, text: string | undefined): void;
}

export interface StatusHostContext {
	hasUI: boolean;
	ui: StatusHostUI;
}

const VALID_STYLES = new Set<VoiceBarStyle>(["hints", "icons", "detail"]);
const SPINNER_FRAMES = ["⠋", "⠙", "⠹", "⠸", "⠼", "⠴", "⠦", "⠧", "⠇", "⠏"];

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

function getHooks(): VoiceHooks {
	const g = globalThis as typeof globalThis & { __ompVoiceHooks?: VoiceHooks };
	if (!g.__ompVoiceHooks) g.__ompVoiceHooks = {};
	return g.__ompVoiceHooks;
}

function saveBarStyle(style: VoiceBarStyle): void {
	try {
		ensureCacheDirs();
		fs.writeFileSync(getUiConfigPath(), JSON.stringify({ barStyle: style }, null, 2) + "\n", "utf8");
	} catch {
		// Non-fatal if UI config cannot be persisted.
	}
}

function renderBar(percent: number | undefined, tick: number, width = 12): string {
	if (typeof percent === "number" && Number.isFinite(percent)) {
		const clamped = Math.max(0, Math.min(100, percent));
		const filledCount = Math.round((clamped / 100) * width);
		const filled = "█".repeat(filledCount);
		const empty = "░".repeat(width - filledCount);
		return `[${filled}${empty}] ${Math.round(clamped)}%`;
	}
	const block = 3;
	const maxPos = Math.max(1, width - block);
	const cycle = maxPos * 2;
	const raw = tick % cycle;
	const pos = raw <= maxPos ? raw : cycle - raw;
	const chars = Array.from({ length: width }, (_, i) => (i >= pos && i < pos + block ? "█" : "░"));
	return `[${chars.join("")}]`;
}

function formatElapsed(startedAt: number, now = Date.now()): string {
	const totalSec = Math.max(0, Math.floor((now - startedAt) / 1000));
	const mins = Math.floor(totalSec / 60);
	const secs = String(totalSec % 60).padStart(2, "0");
	return `${mins}:${secs}`;
}

export function formatVoiceBar(
	state?: {
		style: VoiceBarStyle;
		stt?: SttBarState;
		tts?: TtsBarState;
		needsSetup?: boolean;
		setup?: SetupBarState;
	},
	tick = 0,
	now = Date.now(),
): string | undefined {
	const s = state ?? getStore();

	if (s.setup?.active) {
		const frame = SPINNER_FRAMES[tick % SPINNER_FRAMES.length];
		const stepTag = s.setup.step && s.setup.totalSteps ? `[${s.setup.step}/${s.setup.totalSteps}] ` : "";
		const bar = renderBar(s.setup.percent, tick);
		const elapsed = formatElapsed(s.setup.startedAt, now);
		return `${frame} Setup ${stepTag}${bar} · ${s.setup.detail} · ${elapsed}`;
	}

	if (s.needsSetup) {
		return "🎙 Setup needed · run /voice setup";
	}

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
	const store = getStore();
	if (ctx?.hasUI) store.lastCtx = ctx;
	const target = ctx?.hasUI ? ctx : store.lastCtx;
	if (!target?.hasUI) return;
	try {
		target.ui.setStatus(VOICE_BAR_STATUS_KEY, formatVoiceBar(store, store.spinnerTick ?? 0));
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

export function setNeedsSetup(ctx: StatusHostContext | null, needs: boolean): void {
	getStore().needsSetup = needs;
	renderVoiceBar(ctx);
}

export function setSetupBar(
	ctx: StatusHostContext | null,
	update: { step?: number; totalSteps?: number; percent?: number; detail: string },
): void {
	const store = getStore();
	if (ctx?.hasUI) store.lastCtx = ctx;
	const startedAt = store.setup?.active ? store.setup.startedAt : Date.now();
	store.setup = {
		active: true,
		step: update.step ?? store.setup?.step,
		totalSteps: update.totalSteps ?? store.setup?.totalSteps,
		percent: update.percent,
		detail: update.detail,
		startedAt,
	};
	if (!store.spinnerTimer) {
		store.spinnerTick = store.spinnerTick ?? 0;
		store.spinnerTimer = setInterval(() => {
			const s = getStore();
			if (!s.setup?.active) {
				if (s.spinnerTimer) {
					clearInterval(s.spinnerTimer);
					s.spinnerTimer = null;
				}
				return;
			}
			s.spinnerTick = (s.spinnerTick ?? 0) + 1;
			renderVoiceBar(s.lastCtx ?? null);
		}, 250);
		(store.spinnerTimer as { unref?: () => void }).unref?.();
	}
	renderVoiceBar(ctx);
}

export function clearSetupBar(ctx: StatusHostContext | null): void {
	const store = getStore();
	store.setup = undefined;
	if (store.spinnerTimer) {
		clearInterval(store.spinnerTimer);
		store.spinnerTimer = null;
	}
	renderVoiceBar(ctx);
}

export function registerSetupCompleteHook(fn: () => void): void {
	const hooks = getHooks();
	if (!hooks.onSetupComplete) hooks.onSetupComplete = [];
	if (!hooks.onSetupComplete.includes(fn)) {
		hooks.onSetupComplete.push(fn);
	}
}

export function notifySetupComplete(): void {
	const hooks = getHooks();
	for (const fn of hooks.onSetupComplete ?? []) {
		try {
			fn();
		} catch {
			// Ignore individual hook errors.
		}
	}
}
