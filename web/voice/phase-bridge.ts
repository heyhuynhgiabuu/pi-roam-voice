export const VOICE_PHASE_EVENT = "work.voice:phase";

export type WorkVoicePhaseBridge = {
	readonly version: 1;
	getPhase(session: string): string | undefined;
};

export type WorkVoicePhaseEventDetail = {
	readonly session: string;
	readonly phase: string | undefined;
};

declare global {
	var __piWorkVoiceState: WorkVoicePhaseBridge | undefined;
}

const sessionPhases = new Map<string, string>();
const pageHideAttachedWindows = new WeakSet<object>();

function dispatchPhaseEvent(detail: WorkVoicePhaseEventDetail): void {
	if (typeof window === "undefined" || typeof window.dispatchEvent !== "function" || typeof CustomEvent === "undefined") {
		return;
	}
	window.dispatchEvent(new CustomEvent<WorkVoicePhaseEventDetail>(VOICE_PHASE_EVENT, { detail }));
}

/** Extracts the session ID from a registry key (`session#conversation`), returning `undefined` for draft keys. */
export function extractSessionFromVoiceKey(key: string): string | undefined {
	const sep = key.indexOf("#");
	if (sep <= 0) return undefined;
	return key.slice(0, sep);
}

/** Publishes a session's active voice phase to the global bridge and dispatches `work.voice:phase` on change. */
export function publishSessionVoicePhase(session: string, phase: string | undefined): void {
	if (session.length === 0) return;
	const next = phase === undefined || phase === "off" ? undefined : phase;
	const prev = sessionPhases.get(session);
	if (prev === next) return;

	if (next === undefined) {
		sessionPhases.delete(session);
	} else {
		sessionPhases.set(session, next);
	}
	dispatchPhaseEvent({ session, phase: next });
}

/** Removes every active session entry (called on `pagehide` so companion mascots never stick active). */
export function clearAllSessionVoicePhases(): void {
	const sessions = [...sessionPhases.keys()];
	for (const session of sessions) {
		sessionPhases.delete(session);
		dispatchPhaseEvent({ session, phase: undefined });
	}
}

/** Installs the frozen global bridge on `globalThis.__piWorkVoiceState` and binds `pagehide` cleanup once. */
export function installPhaseBridge(): WorkVoicePhaseBridge {
	const bridge: WorkVoicePhaseBridge = Object.freeze({
		version: 1 as const,
		getPhase(session: string): string | undefined {
			return sessionPhases.get(session);
		},
	});
	globalThis.__piWorkVoiceState = bridge;

	if (
		typeof window !== "undefined" &&
		typeof window.addEventListener === "function" &&
		!pageHideAttachedWindows.has(window)
	) {
		pageHideAttachedWindows.add(window);
		window.addEventListener("pagehide", () => {
			clearAllSessionVoicePhases();
		});
	}
	return bridge;
}

installPhaseBridge();
