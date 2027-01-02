import { PAGE_SIGN_IN_STORAGE, type SessionId, SIGN_IN_STORAGE } from "@earendil-works/pi-roam/v1";
import { useAction, useHeld } from "@earendil-works/pi-roam/v1/web";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { SessionVoice, VOICE_STATUS_PATH, VoiceGlossary } from "../contract.ts";
import type { VoiceGlossaryEntry, VoiceLang } from "../voice-helpers.ts";

export function signedInHeaders(): Record<string, string> {
	try {
		const token = localStorage.getItem(SIGN_IN_STORAGE) || sessionStorage.getItem(PAGE_SIGN_IN_STORAGE) || "";
		return token === "" ? {} : { Authorization: `Bearer ${token}` };
	} catch {
		return {};
	}
}

export type VoiceChoice = {
	readonly id: string;
	readonly name: string;
	readonly description?: string;
};

export type VoiceStatus = {
	readonly tts: {
		readonly available: boolean;
		readonly provider: "vieneu" | "openai" | null;
		readonly defaultVoice: string;
		readonly voices: readonly VoiceChoice[];
	};
	readonly stt: {
		readonly available: boolean;
		readonly model: string;
	};
};

export type VoicePreferences = {
	readonly lang: VoiceLang;
	readonly volume: number; // clamped 0..1
	readonly micDeviceId: string; // "" = system default
	readonly voiceId: string; // per-session synced voice (or local override for non-editors) -> global default -> ""
};

export type AudioInputDevice = {
	readonly deviceId: string;
	readonly label: string;
};

const LANG_KEY = "work.voice.lang";
const LEGACY_LANG_KEY = "work.bots.voice.lang";
const VOLUME_KEY = "work.voice.volume";
const LEGACY_VOLUME_KEY = "work.bots.voice.volume";
const MIC_DEVICE_KEY = "work.voice.micDeviceId";
const LEGACY_MIC_DEVICE_KEY = "work.bots.voice.micDeviceId";
const DEFAULT_VOICE_KEY = "work.voice.defaultVoice";
const LEGACY_DEFAULT_VOICE_KEY = "work.bots.voice.defaultVoice";
const PREFS_EVENT = "work.voice.prefs";
const VOICE_READ = ["voiceId", "lang", "canEdit"] as const;

export function sessionVoiceChoiceKey(session: SessionId | string): string {
	return `work.voice.choice.${session}`;
}

function legacyVoiceChoiceKey(session: SessionId | string): string {
	return `work.bots.voice.choice.${session}`;
}

export function sessionLangKey(session: SessionId | string): string {
	return `work.voice.lang.${session}`;
}

export function parseVoiceLang(raw: string | null | undefined): VoiceLang | undefined {
	if (raw === "auto" || raw === "vi-VN" || raw === "en-US") return raw;
	return undefined;
}

export function clampVolume(value: number): number {
	if (!Number.isFinite(value)) return 1;
	return Math.max(0, Math.min(1, value));
}

function readWithFallback(primaryKey: string, legacyKey?: string): string | null {
	const primary = localStorage.getItem(primaryKey);
	if (primary !== null) return primary;
	return legacyKey !== undefined ? localStorage.getItem(legacyKey) : null;
}

type LocalVoiceState = {
	readonly globalLang: VoiceLang;
	readonly sessionLang: VoiceLang | null; // null = never locally overridden for this session
	readonly volume: number;
	readonly micDeviceId: string;
	readonly globalVoice: string;
	readonly sessionVoice: string | null; // null = never locally overridden for this session
};

function readLocalState(session?: SessionId | string): LocalVoiceState {
	try {
		const globalLang = parseVoiceLang(readWithFallback(LANG_KEY, LEGACY_LANG_KEY)) ?? "auto";
		const sessionLang = session !== undefined ? (parseVoiceLang(localStorage.getItem(sessionLangKey(session))) ?? null) : null;
		const rawVol = readWithFallback(VOLUME_KEY, LEGACY_VOLUME_KEY);
		const volume = rawVol === null ? 1 : clampVolume(Number(rawVol));
		const micDeviceId = readWithFallback(MIC_DEVICE_KEY, LEGACY_MIC_DEVICE_KEY) ?? "";
		const globalVoice = readWithFallback(DEFAULT_VOICE_KEY, LEGACY_DEFAULT_VOICE_KEY) ?? "";
		const sessionVoice =
			session !== undefined ? readWithFallback(sessionVoiceChoiceKey(session), legacyVoiceChoiceKey(session)) : null;
		return { globalLang, sessionLang, volume, micDeviceId, globalVoice, sessionVoice };
	} catch {
		return {
			globalLang: "auto",
			sessionLang: null,
			volume: 1,
			micDeviceId: "",
			globalVoice: "",
			sessionVoice: null,
		};
	}
}

type CachedSyncedSession = {
	readonly voiceId: string;
	readonly lang: VoiceLang | undefined;
	readonly canEdit: boolean;
};

const syncedSessionCache = new Map<string, CachedSyncedSession>();

/** Synchronous snapshot of voice preferences combining synced session state (when loaded) and local storage. */
export function readVoicePreferencesSync(session?: SessionId | string): VoicePreferences {
	const state = readLocalState(session);
	if (session === undefined) {
		return {
			lang: state.globalLang,
			volume: state.volume,
			micDeviceId: state.micDeviceId,
			voiceId: state.globalVoice,
		};
	}
	const synced = syncedSessionCache.get(String(session));
	let voiceId: string;
	let lang: VoiceLang;
	if (synced !== undefined && !synced.canEdit) {
		voiceId = state.sessionVoice ?? (synced.voiceId || state.globalVoice);
		lang = state.sessionLang ?? synced.lang ?? state.globalLang;
	} else if (synced !== undefined) {
		voiceId = synced.voiceId || state.globalVoice;
		lang = synced.lang ?? state.sessionLang ?? state.globalLang;
	} else {
		voiceId = state.sessionVoice ?? state.globalVoice;
		lang = state.sessionLang ?? state.globalLang;
	}
	return {
		lang,
		volume: state.volume,
		micDeviceId: state.micDeviceId,
		voiceId,
	};
}

function broadcastPrefs(): void {
	if (typeof window !== "undefined") {
		window.dispatchEvent(new CustomEvent(PREFS_EVENT));
	}
}

type PendingSessionPatch = {
	readonly voiceId?: string;
	readonly lang?: VoiceLang;
};

export function useVoicePreferences(session?: SessionId) {
	const [localState, setLocalState] = useState<LocalVoiceState>(() => readLocalState(session));
	const [pendingPatch, setPendingPatch] = useState<PendingSessionPatch | undefined>(undefined);
	const voiceParams = useMemo(() => (session === undefined ? undefined : { session }), [session]);
	const syncedVoiceHold = useHeld(SessionVoice, voiceParams, VOICE_READ);
	const action = useAction();

	const syncedReady = syncedVoiceHold.kind === "ready";
	const syncedVoiceId = syncedReady ? syncedVoiceHold.held.data.voiceId : undefined;
	const syncedLang = syncedReady ? parseVoiceLang(syncedVoiceHold.held.data.lang) : undefined;
	const canEditSynced = syncedReady ? syncedVoiceHold.held.data.canEdit : false;
	const syncedPlain = syncedReady ? syncedVoiceHold.held.plain : undefined;
	const flushingKeyRef = useRef<string | undefined>(undefined);

	useEffect(() => {
		setLocalState(readLocalState(session));
		setPendingPatch(undefined);
		flushingKeyRef.current = undefined;
		const onSync = () => setLocalState(readLocalState(session));
		window.addEventListener(PREFS_EVENT, onSync);
		window.addEventListener("storage", onSync);
		return () => {
			window.removeEventListener(PREFS_EVENT, onSync);
			window.removeEventListener("storage", onSync);
		};
	}, [session]);

	useEffect(() => {
		if (session === undefined || !syncedReady) return;
		syncedSessionCache.set(String(session), {
			voiceId: syncedVoiceId ?? "",
			lang: syncedLang,
			canEdit: canEditSynced,
		});
	}, [session, syncedReady, syncedVoiceId, syncedLang, canEditSynced]);

	// Flush any session voice/lang selection made before SessionVoice finished loading once editable hold is ready.
	useEffect(() => {
		if (session === undefined) return;
		if (syncedReady && !canEditSynced) {
			if (pendingPatch !== undefined) setPendingPatch(undefined);
			flushingKeyRef.current = undefined;
			return;
		}
		if (pendingPatch === undefined || !canEditSynced || syncedPlain === undefined) return;

		const needVoice = pendingPatch.voiceId !== undefined && pendingPatch.voiceId !== syncedVoiceId;
		const needLang = pendingPatch.lang !== undefined && pendingPatch.lang !== syncedLang;
		if (!needVoice && !needLang) {
			setPendingPatch(undefined);
			flushingKeyRef.current = undefined;
			return;
		}

		const payload = {
			...(needVoice ? { voiceId: pendingPatch.voiceId } : {}),
			...(needLang ? { lang: pendingPatch.lang } : {}),
		};
		const flushKey = JSON.stringify(payload);
		if (flushingKeyRef.current === flushKey) return;
		flushingKeyRef.current = flushKey;

		void action.overlap((ctx) => syncedPlain.set(payload, ctx)).then((res) => {
			if (res.kind !== "done" && flushingKeyRef.current === flushKey) {
				setPendingPatch(undefined);
				flushingKeyRef.current = undefined;
			}
		});
	}, [session, pendingPatch, syncedReady, canEditSynced, syncedPlain, syncedVoiceId, syncedLang, action.overlap]);

	const prefs = useMemo<VoicePreferences>(() => {
		let voiceId: string;
		if (session === undefined) {
			voiceId = localState.globalVoice;
		} else if (pendingPatch?.voiceId !== undefined) {
			voiceId = pendingPatch.voiceId;
		} else if (syncedReady && !canEditSynced) {
			// Non-editors can still override voice locally without snapping back to syncedVoiceId.
			voiceId = localState.sessionVoice ?? (syncedVoiceId || localState.globalVoice);
		} else if (syncedReady) {
			// Editors follow cross-device synced SessionVoice (falling back to global default when unset).
			voiceId = syncedVoiceId || localState.globalVoice;
		} else {
			voiceId = localState.sessionVoice ?? localState.globalVoice;
		}

		let lang: VoiceLang;
		if (session === undefined) {
			lang = localState.globalLang;
		} else if (pendingPatch?.lang !== undefined) {
			lang = pendingPatch.lang;
		} else if (syncedReady && !canEditSynced) {
			lang = localState.sessionLang ?? syncedLang ?? localState.globalLang;
		} else if (syncedReady) {
			lang = syncedLang ?? localState.sessionLang ?? localState.globalLang;
		} else {
			lang = localState.sessionLang ?? localState.globalLang;
		}

		return {
			lang,
			volume: localState.volume,
			micDeviceId: localState.micDeviceId,
			voiceId,
		};
	}, [session, localState, pendingPatch, syncedReady, canEditSynced, syncedVoiceId, syncedLang]);

	const updatePrefs = useCallback(
		(patch: Partial<VoicePreferences>) => {
			const cleanVoiceId = patch.voiceId?.trim();
			try {
				if (patch.lang !== undefined) {
					if (session !== undefined) localStorage.setItem(sessionLangKey(session), patch.lang);
					else localStorage.setItem(LANG_KEY, patch.lang);
				}
				if (patch.volume !== undefined) localStorage.setItem(VOLUME_KEY, String(clampVolume(patch.volume)));
				if (patch.micDeviceId !== undefined) localStorage.setItem(MIC_DEVICE_KEY, patch.micDeviceId);
				if (cleanVoiceId !== undefined) {
					if (session !== undefined) localStorage.setItem(sessionVoiceChoiceKey(session), cleanVoiceId);
					else localStorage.setItem(DEFAULT_VOICE_KEY, cleanVoiceId);
				}
			} catch {
				// Ignore private-mode storage errors.
			}
			setLocalState(readLocalState(session));
			broadcastPrefs();

			if (session !== undefined && (cleanVoiceId !== undefined || patch.lang !== undefined)) {
				if (syncedReady && !canEditSynced) {
					// Read-only viewer/participant: local override only, never issue forbidden server write.
					setPendingPatch(undefined);
					flushingKeyRef.current = undefined;
					return;
				}
				flushingKeyRef.current = undefined;
				setPendingPatch((prev) => ({
					...prev,
					...(cleanVoiceId !== undefined ? { voiceId: cleanVoiceId } : {}),
					...(patch.lang !== undefined ? { lang: patch.lang } : {}),
				}));
			}
		},
		[session, syncedReady, canEditSynced],
	);

	return { prefs, updatePrefs };
}

const STATUS_CACHE_TTL_MS = 30_000;
let cachedVoiceStatus: { readonly value: VoiceStatus; readonly at: number } | undefined;
let inflightVoiceStatus: Promise<VoiceStatus | undefined> | undefined;

function loadSharedVoiceStatus(): Promise<VoiceStatus | undefined> {
	const now = Date.now();
	if (cachedVoiceStatus !== undefined && now - cachedVoiceStatus.at < STATUS_CACHE_TTL_MS) {
		return Promise.resolve(cachedVoiceStatus.value);
	}
	if (inflightVoiceStatus !== undefined) return inflightVoiceStatus;
	inflightVoiceStatus = fetch(VOICE_STATUS_PATH, { headers: signedInHeaders() })
		.then(async (res) => {
			if (!res.ok) return cachedVoiceStatus?.value;
			const data = (await res.json()) as VoiceStatus;
			cachedVoiceStatus = { value: data, at: Date.now() };
			return data;
		})
		.catch(() => cachedVoiceStatus?.value)
		.finally(() => {
			inflightVoiceStatus = undefined;
		});
	return inflightVoiceStatus;
}

export function useVoiceStatus(): VoiceStatus | undefined {
	const [status, setStatus] = useState<VoiceStatus | undefined>(() => cachedVoiceStatus?.value);

	useEffect(() => {
		let active = true;
		void loadSharedVoiceStatus().then((data) => {
			if (active && data !== undefined) setStatus(data);
		});
		return () => {
			active = false;
		};
	}, []);

	return status;
}

export function useAudioInputs(): {
	readonly devices: readonly AudioInputDevice[];
	readonly refresh: () => void;
} {
	const [devices, setDevices] = useState<readonly AudioInputDevice[]>([]);

	const refresh = useCallback(() => {
		if (typeof navigator === "undefined" || typeof navigator.mediaDevices?.enumerateDevices !== "function") {
			return;
		}
		void navigator.mediaDevices
			.enumerateDevices()
			.then((list) => {
				const inputs: AudioInputDevice[] = [];
				let idx = 1;
				for (const item of list) {
					if (item.kind !== "audioinput" || item.deviceId === "" || item.deviceId === "default") continue;
					inputs.push({
						deviceId: item.deviceId,
						label: item.label.trim() || `Microphone ${idx++}`,
					});
				}
				setDevices(inputs);
			})
			.catch(() => {});
	}, []);

	useEffect(() => {
		refresh();
		const media = typeof navigator !== "undefined" ? navigator.mediaDevices : undefined;
		if (media === undefined || typeof media.addEventListener !== "function") return;
		media.addEventListener("devicechange", refresh);
		return () => media.removeEventListener("devicechange", refresh);
	}, [refresh]);

	return { devices, refresh };
}

const GLOSSARY_READ = ["entries"] as const;
const EMPTY_GLOSSARY_PARAMS = {};

/** Per-person synced voice vocabulary entries for Settings -> Voice. */
export function useVoiceGlossary(): {
	readonly ready: boolean;
	readonly saving: boolean;
	readonly entries: readonly VoiceGlossaryEntry[];
	readonly error: string | undefined;
	readonly saveEntries: (next: readonly VoiceGlossaryEntry[]) => Promise<boolean>;
} {
	const hold = useHeld(VoiceGlossary, EMPTY_GLOSSARY_PARAMS, GLOSSARY_READ);
	const action = useAction();
	const [saving, setSaving] = useState(false);
	const [error, setError] = useState<string | undefined>(undefined);

	const ready = hold.kind === "ready";
	const entries = ready ? hold.held.data.entries : [];
	const plain = ready ? hold.held.plain : undefined;

	const saveEntries = useCallback(
		async (next: readonly VoiceGlossaryEntry[]): Promise<boolean> => {
			if (plain === undefined) return false;
			setSaving(true);
			setError(undefined);
			try {
				const res = await action.overlap((ctx) => plain.set({ entries: [...next] }, ctx));
				if (res.kind !== "done") {
					setError(res.kind === "failed" ? res.error : "Failed to save vocabulary");
					return false;
				}
				return true;
			} finally {
				setSaving(false);
			}
		},
		[plain, action.overlap],
	);

	return { ready, saving, entries, error, saveEntries };
}
