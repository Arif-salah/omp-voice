export const VOICE_BAR_STATUS_KEY = "voice-bar";

interface VoiceBarState {
	stt?: string;
	tts?: string;
}

export interface StatusHostUI {
	setStatus(key: string, text: string | undefined): void;
}

export interface StatusHostContext {
	hasUI: boolean;
	ui: StatusHostUI;
}

export function setVoiceBarIcon(
	ctx: StatusHostContext | null,
	slot: "stt" | "tts",
	icon: string | undefined,
): void {
	const g = globalThis as typeof globalThis & { __ompVoiceBar?: VoiceBarState };
	if (!g.__ompVoiceBar) g.__ompVoiceBar = {};
	g.__ompVoiceBar[slot] = icon;
	if (!ctx?.hasUI) return;
	const parts = [g.__ompVoiceBar.stt, g.__ompVoiceBar.tts].filter(Boolean);
	try {
		ctx.ui.setStatus(VOICE_BAR_STATUS_KEY, parts.length > 0 ? parts.join("  ") : undefined);
	} catch {
		// Ignore status updates if TUI is tearing down.
	}
}
