import type { ComposerVoiceEngine } from "./engine.ts";
import { extractSessionFromVoiceKey, publishSessionVoicePhase } from "./phase-bridge.ts";

/**
 * Page-level registry of active composer voice engines keyed by `session#conversation`
 * (or `__composer_draft__` on new-session screens) so `controls` and `below` slots share
 * state cleanly, at most one microphone runs anywhere on the page, and companion plugins
 * receive live per-session phase updates via `phase-bridge.ts`.
 */
class VoiceEngineRegistry {
	readonly #all = new Map<string, Set<ComposerVoiceEngine>>();
	readonly #trackedSessions = new Set<string>();
	readonly #listeners = new Set<() => void>();
	#version = 0;

	get version(): number {
		return this.#version;
	}

	subscribe = (listener: () => void): (() => void) => {
		this.#listeners.add(listener);
		return () => {
			this.#listeners.delete(listener);
		};
	};

	notify(): void {
		this.#syncBridgePhases();
		this.#version += 1;
		for (const listener of this.#listeners) listener();
	}

	register(key: string, engine: ComposerVoiceEngine): () => void {
		const set = this.#all.get(key) ?? new Set<ComposerVoiceEngine>();
		set.add(engine);
		this.#all.set(key, set);
		const session = extractSessionFromVoiceKey(key);
		if (session !== undefined) this.#trackedSessions.add(session);
		this.notify();

		return () => {
			engine.stop();
			set.delete(engine);
			if (set.size === 0) {
				this.#all.delete(key);
			}
			this.notify();
			if (session !== undefined && !this.#hasAnyEngineForSession(session)) {
				this.#trackedSessions.delete(session);
			}
		};
	}

	/**
	 * Resolves the active engine for `key` across split panes: prefers any running, dictating,
	 * blocked, or errored engine, falling back to the most recently mounted engine.
	 */
	get(key: string): ComposerVoiceEngine | undefined {
		const set = this.#all.get(key);
		if (set === undefined || set.size === 0) return undefined;
		let latest: ComposerVoiceEngine | undefined;
		for (const engine of set) {
			if (engine.mode !== "off" || engine.audioBlocked || engine.error !== undefined) {
				return engine;
			}
			latest = engine;
		}
		return latest;
	}

	/** Finds any active voice engine belonging to `session` across conversations. */
	findRunningForSession(session: string): ComposerVoiceEngine | undefined {
		const prefix = `${session}#`;
		for (const [key, set] of this.#all.entries()) {
			if (!key.startsWith(prefix)) continue;
			for (const engine of set) {
				if (engine.mode !== "off") return engine;
			}
		}
		return undefined;
	}

	stopAllExcept(except?: ComposerVoiceEngine): void {
		for (const set of this.#all.values()) {
			for (const engine of set) {
				if (engine !== except && engine.mode !== "off") {
					engine.stop();
				}
			}
		}
	}

	#hasAnyEngineForSession(session: string): boolean {
		const prefix = `${session}#`;
		for (const [key, set] of this.#all.entries()) {
			if (key.startsWith(prefix) && set.size > 0) return true;
		}
		return false;
	}

	#syncBridgePhases(): void {
		for (const session of this.#trackedSessions) {
			const running = this.findRunningForSession(session);
			publishSessionVoicePhase(session, running?.phase);
		}
	}
}

export const voiceEngineRegistry = new VoiceEngineRegistry();

export function composerVoiceKey(session: string | undefined, conversation: string | undefined): string {
	return session !== undefined && conversation !== undefined ? `${session}#${conversation}` : "__composer_draft__";
}
