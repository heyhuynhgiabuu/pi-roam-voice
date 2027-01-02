/**
 * Single tab-scoped `sessionStorage` slot remembering an active Realtime Voice call across
 * page reloads, plugin hot-reloads (`pi-roam apply`), and brief SPA navigation back to the
 * same conversation. Closing the tab clears `sessionStorage` automatically, and using one
 * slot per tab guarantees starting Voice or Dictate in conversation B never leaves a stale
 * resume marker for conversation A.
 */

const KEPT_STORAGE_KEY = "work.voice.kept.v1";

/** Maximum age for auto-resuming a suspended Realtime Voice call in this tab (15 minutes). */
export const KEPT_RESUME_TTL_MS = 15 * 60 * 1000;

/** Maximum age for replaying assistant replies that arrived while reloading (30 seconds). */
export const KEPT_REPLAY_WINDOW_MS = 30 * 1000;

export type KeptRealtimeVoice = {
	readonly key: string;
	readonly muted: boolean;
	readonly lastCommittedId: number;
	readonly spokenLiveKey?: string;
	readonly spokenLiveOffset: number;
	readonly savedAt: number;
};

export type KeptRealtimeCursor = Omit<KeptRealtimeVoice, "key" | "savedAt">;

function resolveStorage(override?: Storage): Storage | undefined {
	if (override !== undefined) return override;
	try {
		return typeof window !== "undefined" ? window.sessionStorage : undefined;
	} catch {
		return undefined;
	}
}

function isValidKey(key: string): boolean {
	return key.length > 0 && key !== "__composer_draft__" && key.includes("#");
}

function parseEntry(raw: string | null): KeptRealtimeVoice | undefined {
	if (raw === null || raw.length === 0) return undefined;
	try {
		const parsed = JSON.parse(raw) as Record<string, unknown>;
		if (parsed === null || typeof parsed !== "object") return undefined;
		if (typeof parsed.key !== "string" || !isValidKey(parsed.key)) return undefined;
		if (typeof parsed.muted !== "boolean") return undefined;
		if (typeof parsed.lastCommittedId !== "number" || !Number.isFinite(parsed.lastCommittedId)) return undefined;
		if (typeof parsed.spokenLiveOffset !== "number" || !Number.isFinite(parsed.spokenLiveOffset) || parsed.spokenLiveOffset < 0) {
			return undefined;
		}
		if (typeof parsed.savedAt !== "number" || !Number.isFinite(parsed.savedAt)) return undefined;
		const spokenLiveKey =
			typeof parsed.spokenLiveKey === "string" && parsed.spokenLiveKey.length > 0 ? parsed.spokenLiveKey : undefined;
		return {
			key: parsed.key,
			muted: parsed.muted,
			lastCommittedId: parsed.lastCommittedId,
			...(spokenLiveKey === undefined ? {} : { spokenLiveKey }),
			spokenLiveOffset: parsed.spokenLiveOffset,
			savedAt: parsed.savedAt,
		};
	} catch {
		return undefined;
	}
}

/**
 * Reads the kept Realtime Voice state for `key` if it is still within `KEPT_RESUME_TTL_MS`.
 * Does NOT delete a valid entry on read (safe across React StrictMode double-mount and
 * consecutive reloads while waiting on user gesture unlock).
 */
export function readKeptRealtime(
	key: string,
	nowMs = Date.now(),
	storage?: Storage,
): KeptRealtimeVoice | undefined {
	if (!isValidKey(key)) return undefined;
	const store = resolveStorage(storage);
	if (store === undefined) return undefined;
	try {
		const entry = parseEntry(store.getItem(KEPT_STORAGE_KEY));
		if (entry === undefined) return undefined;
		if (nowMs - entry.savedAt > KEPT_RESUME_TTL_MS) {
			store.removeItem(KEPT_STORAGE_KEY);
			return undefined;
		}
		return entry.key === key ? entry : undefined;
	} catch {
		return undefined;
	}
}

/** Persists the tab's active Realtime Voice state (overwriting any other conversation's slot). */
export function writeKeptRealtime(entry: KeptRealtimeVoice, storage?: Storage): void {
	if (!isValidKey(entry.key)) return;
	const store = resolveStorage(storage);
	if (store === undefined) return;
	try {
		store.setItem(KEPT_STORAGE_KEY, JSON.stringify(entry));
	} catch {
		// Ignore private-mode / quota errors.
	}
}

/** Clears the tab's kept Realtime Voice slot unconditionally, or only if it belongs to `onlyKey`. */
export function clearKeptRealtime(onlyKey?: string, storage?: Storage): void {
	const store = resolveStorage(storage);
	if (store === undefined) return;
	try {
		if (onlyKey === undefined) {
			store.removeItem(KEPT_STORAGE_KEY);
			return;
		}
		const entry = parseEntry(store.getItem(KEPT_STORAGE_KEY));
		if (entry === undefined || entry.key === onlyKey) {
			store.removeItem(KEPT_STORAGE_KEY);
		}
	} catch {
		// Ignore private-mode errors.
	}
}
