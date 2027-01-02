import { type Context, uuidv7, type Watchable, withAbortSignal } from "@earendil-works/pi-roam/v1";
import type { Action } from "@earendil-works/pi-roam/v1/web";
import { VOICE_TTS_PATH } from "../../contract.ts";
import {
	type ActiveToolSlot,
	AdaptiveVad,
	type AudioDeviceLike,
	BARGE_IN_DUCK_CONFIRM_TIMEOUT_MS,
	BARGE_IN_DUCK_FACTOR,
	BARGE_IN_DUCK_PARTIAL_MS,
	BARGE_IN_ECHO_CORR_THRESHOLD,
	BARGE_IN_ONSET_MS_HEADSET,
	BARGE_IN_ONSET_MS_SPEAKER,
	BARGE_IN_PRE_ROLL_MS_HEADSET,
	BARGE_IN_PRE_ROLL_MS_SPEAKER,
	bargeInRmsThreshold,
	chunkSpeechText,
	classifyToolActivity,
	DICTATE_IDLE_TIMEOUT_MS,
	ECHO_GUARD_MS,
	ECHO_TAIL_MS,
	echoCancellationFor,
	extractLiveAssistantSnapshot,
	extractReadySentences,
	isConfirmedBargeInTranscript,
	isEcho,
	isStopVoiceCommand,
	isUnfinishedUtterance,
	isWhisperHallucination,
	isWornHeadsetDevice,
	MAX_DICTATE_SECONDS,
	meaningfulTranscript,
	MicEnvelopeAccumulator,
	microphoneErrorMessage,
	resolveSpeechLang,
	type ToolActivityCategory,
	type ToolActivitySummary,
	toolProgressPhrase,
	UNFINISHED_HOLD_MS,
	VAD_DICTATE_SILENCE_MS,
	VAD_MIN_VOICED_MS,
	VAD_PIECE_MAX_MS,
	VAD_PIECE_MIN_MS,
	VAD_PIECE_PAUSE_MS,
	VAD_PIECE_QUIET_SEARCH_MS,
	VAD_SILENCE_MS,
	type VoiceLang,
} from "../../voice-helpers.ts";
import { playVoiceEarcon, type VoiceEarconKind } from "../voice-earcons.ts";
import { clampVolume, signedInHeaders, type VoicePreferences, type VoiceStatus } from "../voice-prefs.ts";
import { KEPT_REPLAY_WINDOW_MS, type KeptRealtimeCursor, type KeptRealtimeVoice } from "./kept.ts";
import { isAudioContextRunning, pickBrowserVoice, sharedPlayback, streamLocalTtsResponse } from "./playback.ts";
import { resampleToWav16k } from "./resampler.ts";
import { FINAL_TIMEOUT_MS, requestFinalSttWav, requestPartialStt } from "./stt-client.ts";
import { ScreenWakeLock } from "./wake-lock.ts";

export type ComposerVoiceMode = "off" | "dictate" | "realtime";

export type ComposerVoicePhase =
	| "off"
	| "listening"
	| "hearing"
	| "transcribing"
	| "thinking"
	| "working"
	| "speaking"
	| "error";

export type VoiceChatTarget = {
	readonly view: Watchable<unknown>;
	readonly run: Action["overlap"];
	readonly send: (text: string, requestId: string) => Promise<unknown>;
	readonly stop: () => Promise<void>;
};

export type DictateSink = {
	readonly insert: (text: string) => void;
	readonly focus: () => void;
};

export type ComposerVoiceEngineDeps = {
	readonly fetchFn?: typeof fetch;
	readonly now?: () => number;
	readonly isCoarsePointer?: () => boolean;
	readonly headersFn?: () => Record<string, string>;
	/** Optional capture hook for deterministic tests without browser MediaDevices. */
	readonly openCapture?: () => void;
	/** Optional override for final STT timeout (defaults to 45s). */
	readonly finalTimeoutMs?: number;
	/** Optional override for worn-headset detection in deterministic tests. */
	readonly isWornHeadset?: () => boolean;
	/** Optional override for duck-confirm timeout (defaults to 2.5s). */
	readonly duckConfirmTimeoutMs?: number;
	/** Optional overrides for tool progress narrator cadence in tests. */
	readonly toolGraceMs?: number;
	readonly toolCheckInMs?: number;
	/** Optional overrides for continuous Dictate phrase silence and idle timeout in tests. */
	readonly dictateSilenceMs?: number;
	readonly dictateIdleTimeoutMs?: number;
	/** Optional overrides for pause-aligned piece splitting and unfinished mid-thought hold in tests. */
	readonly pieceMinMs?: number;
	readonly pieceMaxMs?: number;
	readonly piecePauseMs?: number;
	readonly pieceQuietSearchMs?: number;
	readonly unfinishedHoldMs?: number;
	/** Called on explicit `stop()` (not on `suspendForUnmount()`), e.g. to clear tab-resume storage. */
	readonly onExplicitStop?: () => void;
};

type DictateQueueItem = {
	readonly wav: Uint8Array;
	readonly lang: VoiceLang;
	readonly sink: DictateSink;
};

type RealtimeSttJob = {
	readonly kind: "piece" | "end";
	readonly utteranceId: number;
	readonly wav: Uint8Array;
	readonly lang: VoiceLang;
	readonly overlappedSpeakerTts: boolean;
	readonly wasDucked: boolean;
	readonly wasBargeIn: boolean;
};

type RealtimeUtteranceFlags = {
	readonly wasDucked: boolean;
	readonly wasBargeIn: boolean;
	readonly overlappedSpeakerTts: boolean;
};

type SpeechRecognitionResultLike = {
	readonly isFinal: boolean;
	readonly 0?: { readonly transcript?: string };
};

type SpeechRecognitionEventLike = {
	readonly results: {
		readonly length: number;
		readonly [index: number]: SpeechRecognitionResultLike | undefined;
	};
};

type SpeechRecognitionLike = {
	lang: string;
	continuous: boolean;
	interimResults: boolean;
	onresult: ((event: SpeechRecognitionEventLike) => void) | null;
	onerror: ((event: { readonly error?: string }) => void) | null;
	onend: (() => void) | null;
	start: () => void;
	stop: () => void;
	abort: () => void;
};

type SpeechRecognitionCtor = new () => SpeechRecognitionLike;

const CAPTURE_BUFFER_SIZE = 1024;
const PARTIAL_INTERVAL_MS = 650;
const PARTIAL_MIN_AUDIO_SEC = 0.4;
const MAX_COALESCED_TTS_CHARS = 140;
const SPOKEN_HISTORY_LIMIT = 30;
const RESUME_WAIT_MS = 1_500;
const ERROR_DISPLAY_MS = 8_000;
const TOOL_FILLER_GRACE_MS = 1_600;
const TOOL_FILLER_CHECKIN_MS = 12_500;
const TOOL_FILLER_SPEECH_COOLDOWN_MS = 5_000;
const MAX_TOOL_FILLERS_PER_RUN = 3;
const MAX_HELD_UTTERANCE_CHARS = 1_200;

function getSpeechRecognitionCtor(): SpeechRecognitionCtor | undefined {
	if (typeof window === "undefined") return undefined;
	const win = window as unknown as {
		SpeechRecognition?: SpeechRecognitionCtor;
		webkitSpeechRecognition?: SpeechRecognitionCtor;
	};
	return win.SpeechRecognition ?? win.webkitSpeechRecognition;
}

export function isCoarsePointerDevice(): boolean {
	if (typeof window === "undefined" || typeof window.matchMedia !== "function") return false;
	return window.matchMedia("(pointer: coarse)").matches;
}

/**
 * Class-based voice engine for a single composer target (`session#conversation` or draft screen).
 * Decouples 60fps audio amplitude, warm MediaStream capture, rolling partial STT, and TTS queue
 * from React render cycles while exposing a clean snapshot for `useSyncExternalStore`.
 */
export class ComposerVoiceEngine {
	mode: ComposerVoiceMode = "off";
	phase: ComposerVoicePhase = "off";
	muted = false;
	level = 0;
	caption = "";
	spokenCaption = "";
	error: string | undefined = undefined;
	audioBlocked = false;

	readonly #owner = Symbol("voice-engine");
	readonly #getChat: () => VoiceChatTarget | undefined;
	readonly #getPrefs: () => VoicePreferences;
	readonly #getStatus: () => VoiceStatus | undefined;
	readonly #onChange: () => void;
	readonly #fetchFn: typeof fetch;
	readonly #now: () => number;
	readonly #isCoarsePointer: () => boolean;
	readonly #headersFn: () => Record<string, string>;
	readonly #openCaptureOverride: (() => void) | undefined;
	readonly #finalTimeoutMs: number;
	readonly #isWornHeadsetOverride: (() => boolean) | undefined;
	readonly #duckConfirmTimeoutMs: number;
	readonly #toolGraceMs: number;
	readonly #toolCheckInMs: number;
	readonly #dictateSilenceMs: number;
	readonly #dictateIdleTimeoutMs: number;
	readonly #pieceMinMs: number;
	readonly #pieceMaxMs: number;
	readonly #piecePauseMs: number;
	readonly #pieceQuietSearchMs: number;
	readonly #unfinishedHoldMs: number;
	readonly #onExplicitStop: (() => void) | undefined;
	readonly #wakeLock = new ScreenWakeLock();

	#sessionGen = 0;
	#captureGen = 0;
	#capturePending = false;
	#captureOpened = false;
	#captureKind: "none" | "local" | "webspeech" = "none";
	#turnGen = 0;
	#utteranceSeq = 0;
	#activeUtteranceId = 0;
	#activeJobUtteranceId = 0;
	#activeCaptionPrefix = "";
	#realtimeQueueGen = 0;
	#realtimeQueue: RealtimeSttJob[] = [];
	#realtimeQueueBusy = false;
	readonly #utterancePieces = new Map<number, string[]>();
	#heldTexts: string[] = [];
	#heldTimer: ReturnType<typeof setTimeout> | undefined;
	#heldExpiresAt = 0;
	#webSpeechActiveInterim = false;
	#deferredRebind = false;
	#activeTools: readonly ActiveToolSlot[] = [];
	#currentRunKey: string | undefined;
	#currentRunFirst: number | undefined;
	#runEpoch = 0;
	#lastRealSpeechAt = 0;
	#fillerCountOnRun = 0;
	#speakingFiller = false;
	#toolFillerTimer: ReturnType<typeof setTimeout> | undefined;
	#bargeIn: "none" | "ducked" | "pending" | "confirmed" = "none";
	#overlappedSpeakerTts = false;
	#isWornHeadset = false;
	#headsetRefreshGen = 0;
	#bargeInOnsetMs = 0;
	#bargeInPreRoll: Float32Array[] = [];
	readonly #micEnv = new MicEnvelopeAccumulator(20);
	#duckTimeoutTimer: ReturnType<typeof setTimeout> | undefined;
	#partialSeq = 0;
	#partialInFlight = false;
	#partialTimer: ReturnType<typeof setInterval> | undefined;
	#partialAbort: AbortController | undefined;
	#finalAbort: AbortController | undefined;
	#dictateIdleTimer: ReturnType<typeof setTimeout> | undefined;
	#errorTimer: ReturnType<typeof setTimeout> | undefined;

	#vad = new AdaptiveVad();
	#dictateSink: DictateSink | undefined;
	#dictateQueue: DictateQueueItem[] = [];
	#dictateQueueBusy = false;
	#dictateStopAfterDrain = false;
	#retryDictate: readonly DictateQueueItem[] | undefined;
	#captureSampleRate = 16_000;
	#micStream: MediaStream | undefined;
	#micCtx: AudioContext | undefined;
	#micSource: MediaStreamAudioSourceNode | undefined;
	#micProcessor: ScriptProcessorNode | undefined;
	#micSilentGain: GainNode | undefined;
	#echoCancellation = true;
	#reopeningMic: Promise<void> = Promise.resolve();
	#recognition: SpeechRecognitionLike | undefined;

	#viewRef: Watchable<unknown> | undefined;
	#unsubView: (() => void) | undefined;
	#baselineInitialized = false;
	#lastCommittedId = -1;
	#baselineLiveKey: string | undefined;
	#currentLiveKey: string | undefined;
	#spokenLiveKey: string | undefined;
	#spokenLiveOffset = 0;
	#skippedLiveKeys = new Set<string>();
	#skippedCommitKey: string | undefined;
	#botBusy = false;
	#botWorking = false;
	#appliedMicDeviceId = "";
	#lastUnblockAt = 0;

	#speakGen = 0;
	#ttsDraining = false;
	#activeTtsBackend: "none" | "local" | "browser" = "none";
	#ttsQueue: string[] = [];
	#ttsAbort: AbortController | undefined;
	#speaking = false;
	#spokeAt = 0;
	#recentSpoken: { readonly text: string; readonly at: number }[] = [];
	#transcribing = false;
	#listenersAttached = false;

	readonly #onDevices = (): void => {
		this.#followAudioOutput();
	};

	readonly #onVisibility = (): void => {
		if (typeof document === "undefined" || document.visibilityState !== "visible") return;
		if (this.mode !== "realtime") return;
		void this.#checkContexts();
	};

	constructor(
		getChat: () => VoiceChatTarget | undefined,
		getPrefs: () => VoicePreferences,
		getStatus: () => VoiceStatus | undefined,
		onChange: () => void,
		deps?: ComposerVoiceEngineDeps,
	) {
		this.#getChat = getChat;
		this.#getPrefs = getPrefs;
		this.#getStatus = getStatus;
		this.#onChange = onChange;
		this.#fetchFn = deps?.fetchFn ?? ((input, init) => fetch(input, init));
		this.#now = deps?.now ?? (() => Date.now());
		this.#isCoarsePointer = deps?.isCoarsePointer ?? isCoarsePointerDevice;
		this.#headersFn = deps?.headersFn ?? signedInHeaders;
		this.#openCaptureOverride = deps?.openCapture;
		this.#finalTimeoutMs = deps?.finalTimeoutMs ?? FINAL_TIMEOUT_MS;
		this.#isWornHeadsetOverride = deps?.isWornHeadset;
		this.#duckConfirmTimeoutMs = deps?.duckConfirmTimeoutMs ?? BARGE_IN_DUCK_CONFIRM_TIMEOUT_MS;
		this.#toolGraceMs = deps?.toolGraceMs ?? TOOL_FILLER_GRACE_MS;
		this.#toolCheckInMs = deps?.toolCheckInMs ?? TOOL_FILLER_CHECKIN_MS;
		this.#dictateSilenceMs = deps?.dictateSilenceMs ?? VAD_DICTATE_SILENCE_MS;
		this.#dictateIdleTimeoutMs = deps?.dictateIdleTimeoutMs ?? DICTATE_IDLE_TIMEOUT_MS;
		this.#pieceMinMs = deps?.pieceMinMs ?? VAD_PIECE_MIN_MS;
		this.#pieceMaxMs = deps?.pieceMaxMs ?? VAD_PIECE_MAX_MS;
		this.#piecePauseMs = deps?.piecePauseMs ?? VAD_PIECE_PAUSE_MS;
		this.#pieceQuietSearchMs = deps?.pieceQuietSearchMs ?? VAD_PIECE_QUIET_SEARCH_MS;
		this.#unfinishedHoldMs = deps?.unfinishedHoldMs ?? UNFINISHED_HOLD_MS;
		this.#onExplicitStop = deps?.onExplicitStop;
	}

	get ducked(): boolean {
		return this.#bargeIn === "ducked";
	}

	get holding(): boolean {
		return this.mode === "realtime" && this.#heldTexts.length > 0;
	}

	get running(): boolean {
		return this.mode === "realtime";
	}

	/** Captures the active Realtime Voice cursor for tab-reload / navigation auto-resume. */
	snapshotKeptState(): KeptRealtimeCursor | undefined {
		if (this.mode !== "realtime") return undefined;
		return {
			muted: this.muted,
			lastCommittedId: this.#baselineInitialized ? this.#lastCommittedId : -1,
			...(this.#spokenLiveKey === undefined ? {} : { spokenLiveKey: this.#spokenLiveKey }),
			spokenLiveOffset: this.#spokenLiveOffset,
		};
	}

	get #hasPendingRealtimeStt(): boolean {
		return this.#transcribing || this.#realtimeQueueBusy || this.#realtimeQueue.length > 0;
	}

	get dictating(): boolean {
		return this.mode === "dictate";
	}

	/** True after user taps Mic to stop Dictate while the final phrase finishes transcribing. */
	get dictateDraining(): boolean {
		return this.mode === "dictate" && this.#dictateStopAfterDrain;
	}

	get canRetryDictate(): boolean {
		return this.mode === "off" && this.phase === "error" && this.#retryDictate !== undefined && this.#retryDictate.length > 0;
	}

	get reading(): boolean {
		return this.mode === "realtime" && (this.#speaking || this.#ttsDraining || this.#ttsQueue.length > 0);
	}

	toolActivityFor(lang: VoiceLang = this.#getPrefs().lang): ToolActivitySummary | undefined {
		return classifyToolActivity(this.#activeTools, lang);
	}

	get speakingFiller(): boolean {
		return this.#speakingFiller;
	}

	/** Synchronizes live volume slider updates to the shared playback chain. */
	syncVolume(volume?: number): void {
		sharedPlayback.setVolume(volume ?? this.#getPrefs().volume);
	}

	/** Reopens microphone capture if the user selects a different input device mid-call. */
	syncMicDevice(micDeviceId?: string): void {
		if (this.mode === "off" || this.muted || this.#micStream === undefined) return;
		const wantedMic = (micDeviceId ?? this.#getPrefs().micDeviceId).trim();
		if (wantedMic === this.#appliedMicDeviceId) return;
		void this.#openCapture(this.#sessionGen);
	}

	/** Rebinds conversation view subscription when `AgentConversation` reference refreshes. */
	rebind(): void {
		if (this.mode !== "realtime" || this.#deferredRebind) return;
		const chat = this.#getChat();
		const nextView = chat?.view;
		if (nextView === this.#viewRef) return;
		this.#unsubView?.();
		this.#unsubView = undefined;
		this.#viewRef = nextView;
		if (chat !== undefined && nextView !== undefined) {
			const ended = new AbortController();
			const gen = this.#sessionGen;
			void chat
				.run((ctx) => nextView.watch(withAbortSignal(ended.signal, ctx)))
				.then((watched) => {
					if (ended.signal.aborted || this.#sessionGen !== gen) return;
					if (watched.kind === "failed") {
						this.#reportError(`Conversation unavailable: ${watched.error}`);
						return;
					}
					this.handleViewSnapshot(watched.value.value);
					watched.value.start(async (call) => {
						if (ended.signal.aborted || this.#sessionGen !== gen) return;
						if (call.kind === "value") this.handleViewSnapshot(call.value);
					});
				});
			this.#unsubView = () => ended.abort();
		}
		this.#recomputePhase();
	}

	/** Toggles continuous Google-style Dictate-to-composer mode (never activates worker VOICE_PROMPT). */
	toggleDictate(sink: DictateSink): void {
		if (this.mode === "dictate") {
			if (this.#dictateStopAfterDrain) {
				this.stop();
			} else {
				this.#stopDictateGracefully();
			}
			return;
		}
		if (this.mode === "realtime") {
			this.stop();
		}
		this.#startDictate(sink);
	}

	/** Cancels active Dictate recording or in-flight transcription without inserting text. */
	cancelDictate(): void {
		if (this.mode !== "dictate") return;
		this.stop();
	}

	/** Retries preserved 16 kHz WAV dictation phrase(s) after a transient STT error or timeout. */
	retryDictate(): void {
		if (!this.canRetryDictate || this.#retryDictate === undefined || this.#retryDictate.length === 0) return;
		const pending = [...this.#retryDictate];
		const gen = ++this.#sessionGen;
		this.#turnGen += 1;
		this.#abortPartialStt();
		this.#abortFinalStt();
		if (this.#errorTimer !== undefined) {
			clearTimeout(this.#errorTimer);
			this.#errorTimer = undefined;
		}
		this.mode = "dictate";
		this.muted = false;
		this.error = undefined;
		this.caption = "";
		this.audioBlocked = false;
		this.#retryDictate = undefined;
		this.#dictateSink = pending[0]!.sink;
		this.#dictateQueue = pending;
		this.#dictateQueueBusy = false;
		this.#dictateStopAfterDrain = true;
		this.#recomputePhase();
		void this.#drainDictateQueue(gen);
	}

	/** Dismisses a preserved dictation retry buffer and clears the error notice. */
	dismissRetry(): void {
		this.#retryDictate = undefined;
		if (this.#errorTimer !== undefined) {
			clearTimeout(this.#errorTimer);
			this.#errorTimer = undefined;
		}
		this.error = undefined;
		if (this.phase === "error") this.phase = "off";
		this.#onChange();
	}

	/** Symmetric start/stop toggle for continuous Realtime Voice mode (with audioBlocked unblock guard). */
	toggleRealtime(): void {
		if (this.mode === "dictate") {
			// Discard un-finalized dictate audio cleanly without mutating composer draft.
			this.stop();
		} else if (this.mode === "realtime") {
			if (this.audioBlocked) {
				this.unblock();
				return;
			}
			// Guard against the same tap triggering unblock() via pointerdown right before click.
			if (this.#lastUnblockAt > 0 && this.#now() - this.#lastUnblockAt < 250) {
				return;
			}
			this.stop();
			return;
		}
		this.#startRealtime();
	}

	/** Mutes or unmutes the microphone while keeping Realtime Voice mode active. */
	setMuted(nextMuted: boolean): void {
		if (this.mode !== "realtime" || this.muted === nextMuted) return;
		this.muted = nextMuted;
		if (nextMuted) {
			this.#turnGen += 1;
			this.#captureGen += 1;
			this.#capturePending = false;
			this.#captureOpened = false;
			this.#captureKind = "none";
			this.#headsetRefreshGen += 1;
			this.#isWornHeadset = false;
			this.#clearDuckTimer();
			this.#clearBargeInDetector();
			this.#bargeIn = "none";
			this.#overlappedSpeakerTts = false;
			sharedPlayback.setDuck(this.#owner, 1, 0);
			this.#abortPartialStt();
			this.#clearRealtimeQueue();
			this.#clearHeldUtterance();
			this.#releaseMicHardware();
			this.#stopWebSpeech();
			this.#vad.flushUtterance();
			this.caption = "";
			this.level = 0;
		} else if (this.audioBlocked) {
			this.unblock();
		} else {
			this.error = undefined;
			void this.#openCapture(this.#sessionGen);
		}
		this.#recomputePhase();
	}

	/** Stops reading the current answer; Realtime Voice stays on and listens after echo guard. */
	interrupt(): void {
		if (this.mode !== "realtime") return;
		const wasFiller = this.#speakingFiller;
		const wasSpeaking = this.#speaking;
		this.#clearDuckTimer();
		this.#clearBargeInDetector();
		this.#bargeIn = "none";
		this.#abortPartialStt();
		this.#abortActiveRealtimeUtterance();
		this.#overlappedSpeakerTts = false;
		if (!this.#transcribing && this.#realtimeQueue.length === 0) {
			this.#turnGen += 1;
			this.caption = this.#heldTexts.join(" ");
		}
		this.#stopSpeaking(true);
		if (!wasFiller && this.#currentLiveKey !== undefined) {
			this.#skippedLiveKeys.add(this.#currentLiveKey);
			this.#skippedCommitKey = this.#currentLiveKey;
		}
		if (wasSpeaking) this.#playEarcon("bargeIn");
		this.#recomputePhase();
		this.#maybeRestartWebSpeech();
	}

	/** Resumes blocked playback & capture AudioContexts synchronously inside a user tap. */
	unblock(opts?: { readonly passive?: boolean }): void {
		if (this.mode !== "realtime") return;
		this.#lastUnblockAt = this.#now();
		sharedPlayback.unlockSync(this.#getPrefs().volume);
		if (this.#micCtx !== undefined && !isAudioContextRunning(this.#micCtx)) {
			void this.#micCtx.resume().catch(() => {});
		}
		if (this.#deferredRebind && (sharedPlayback.context === undefined || isAudioContextRunning(sharedPlayback.context))) {
			this.#deferredRebind = false;
			this.rebind();
		}
		const attemptedCapture = !this.muted && !this.#captureOpened && !this.#capturePending;
		if (attemptedCapture) {
			void this.#openCapture(this.#sessionGen, opts?.passive === true);
		}
		// If capture failed synchronously into audioBlocked (e.g. Web Speech rec.start() without activation),
		// preserve audioBlocked instead of letting #checkContexts() clear it on an already-running playback context.
		if (attemptedCapture && !this.#captureOpened && !this.#capturePending && this.audioBlocked) {
			return;
		}
		void this.#checkContexts({ skipOpenCapture: attemptedCapture });
	}

	/**
	 * Resumes a previously active Realtime Voice call after page reload, plugin hot-reload, or
	 * returning to the conversation in the same tab. Never calls `getUserMedia` when muted or
	 * when playback is suspended without a user gesture (surfaces `audioBlocked` instead).
	 */
	resumeRealtime(saved: KeptRealtimeVoice): void {
		if (this.mode !== "off") return;
		const gen = this.#initRealtimeState(saved.muted);

		const withinReplay = this.#now() - saved.savedAt <= KEPT_REPLAY_WINDOW_MS;
		if (withinReplay && saved.lastCommittedId >= 0) {
			this.#baselineInitialized = true;
			this.#lastCommittedId = saved.lastCommittedId;
			this.#currentLiveKey = saved.spokenLiveKey;
			this.#spokenLiveKey = saved.spokenLiveKey;
			this.#spokenLiveOffset = saved.spokenLiveOffset;
		}

		sharedPlayback.unlockSync(this.#getPrefs().volume);
		this.#claimPlayback();
		this.#attachGlobalListeners();
		void this.#wakeLock.acquire();

		const playbackSuspended =
			sharedPlayback.context !== undefined &&
			sharedPlayback.context.state !== "closed" &&
			!isAudioContextRunning(sharedPlayback.context);
		if (playbackSuspended) {
			// Defer rebind() until playback unlocks so missed replies within 30s aren't drained into a blocked queue and dropped.
			this.#deferredRebind = true;
			this.#markAudioBlocked();
			return;
		}
		this.rebind();
		this.#recomputePhase();
		if (!this.muted) {
			void this.#openCapture(gen, true);
		}
	}

	/**
	 * Stops hardware/timers for component unmount or `pagehide` and returns the active Realtime
	 * cursor (if any) so callers can preserve tab resume state without triggering explicit-stop clearing.
	 */
	suspendForUnmount(): KeptRealtimeCursor | undefined {
		const snap = this.snapshotKeptState();
		this.#stopInternal(false);
		return snap;
	}

	/** Completely stops Dictate or Realtime mode and releases every hardware/network resource. */
	stop(): void {
		const wasRealtime = this.mode === "realtime";
		this.#stopInternal(false);
		if (wasRealtime) {
			this.#onExplicitStop?.();
		}
	}

	#stopInternal(preserveRetry: boolean): void {
		this.#sessionGen += 1;
		this.#captureGen += 1;
		this.#capturePending = false;
		this.#captureOpened = false;
		this.#captureKind = "none";
		this.#turnGen += 1;
		this.#headsetRefreshGen += 1;
		this.#isWornHeadset = false;
		this.#clearToolFillerTimer();
		this.#clearDictateIdleTimer();
		this.#clearDuckTimer();
		this.#clearBargeInDetector();
		this.#bargeIn = "none";
		this.#overlappedSpeakerTts = false;
		this.#abortPartialStt();
		this.#clearRealtimeQueue();
		this.#clearHeldUtterance();
		this.#abortFinalStt();
		this.#stopSpeaking(false);
		sharedPlayback.releaseOwner(this.#owner);
		this.#releaseMicHardware();
		this.#stopWebSpeech();
		this.#unsubView?.();
		this.#unsubView = undefined;
		this.#viewRef = undefined;
		this.#detachGlobalListeners();
		this.#wakeLock.release();
		if (this.#errorTimer !== undefined) {
			clearTimeout(this.#errorTimer);
			this.#errorTimer = undefined;
		}

		this.#vad.resetAll();
		this.#dictateSink = undefined;
		this.#dictateQueue = [];
		this.#dictateQueueBusy = false;
		this.#dictateStopAfterDrain = false;
		if (!preserveRetry) {
			this.#retryDictate = undefined;
		}
		this.#baselineInitialized = false;
		this.#lastCommittedId = -1;
		this.#baselineLiveKey = undefined;
		this.#deferredRebind = false;
		this.#webSpeechActiveInterim = false;
		this.#currentLiveKey = undefined;
		this.#spokenLiveKey = undefined;
		this.#spokenLiveOffset = 0;
		this.#skippedLiveKeys.clear();
		this.#skippedCommitKey = undefined;
		this.#lastUnblockAt = 0;
		this.#botBusy = false;
		this.#botWorking = false;
		this.#transcribing = false;
		this.#recentSpoken = [];
		this.#activeTools = [];
		this.#currentRunKey = undefined;
		this.#currentRunFirst = undefined;
		this.#runEpoch += 1;
		this.#lastRealSpeechAt = 0;
		this.#fillerCountOnRun = 0;
		this.#speakingFiller = false;

		this.mode = "off";
		this.phase = "off";
		this.muted = false;
		this.level = 0;
		this.caption = "";
		this.spokenCaption = "";
		this.error = undefined;
		this.audioBlocked = false;
		this.#onChange();
	}

	/** Clears transient error notice (and any preserved dictation retry buffer) without touching active mode. */
	clearError(): void {
		if (this.audioBlocked) return;
		if (this.canRetryDictate) {
			this.dismissRetry();
			return;
		}
		if (this.#errorTimer !== undefined) {
			clearTimeout(this.#errorTimer);
			this.#errorTimer = undefined;
		}
		if (this.error !== undefined) {
			this.error = undefined;
			if (this.phase === "error") this.phase = "off";
			this.#onChange();
		}
	}

	/** Processes a conversation view update (also callable in unit tests). */
	handleViewSnapshot(view: unknown): void {
		if (this.mode !== "realtime") return;
		const snap = extractLiveAssistantSnapshot(view);
		const wasBusy = this.#botBusy;
		this.#botBusy = snap.busy || snap.live !== undefined;
		this.#botWorking = snap.working;
		this.#currentLiveKey = snap.live?.key;
		this.#activeTools = snap.activeTools;

		if (!this.#baselineInitialized) {
			this.#baselineInitialized = true;
			this.#lastCommittedId = snap.maxEntryId;
			this.#baselineLiveKey = snap.live?.key;
			this.#currentRunKey = snap.runKey;
			this.#currentRunFirst = snap.runFirst;
			if (snap.live !== undefined) {
				this.#skippedLiveKeys.add(snap.live.key);
				this.#skippedCommitKey = snap.live.key;
			}
			this.#recomputePhase();
			return;
		}

		// Reset per-run filler counters only when a genuinely new run starts — NOT on pi-durable
		// multi-round tool handOvers (which mint a new run.taskId while keeping run.first constant / turns > 0).
		if (snap.busy) {
			let isNewRun = !wasBusy || this.#currentRunKey === undefined;
			if (!isNewRun) {
				if (snap.runFirst !== undefined) {
					if (this.#currentRunFirst === undefined) {
						this.#currentRunFirst = snap.runFirst;
						this.#currentRunKey = snap.runKey;
					} else if (snap.runFirst !== this.#currentRunFirst) {
						isNewRun = true;
					}
				} else if ((snap.runTurns === undefined || snap.runTurns === 0) && snap.runKey !== this.#currentRunKey) {
					isNewRun = true;
				} else {
					this.#currentRunKey = snap.runKey;
				}
			}
			if (isNewRun) {
				this.#runEpoch += 1;
				this.#currentRunKey = snap.runKey;
				this.#currentRunFirst = snap.runFirst;
				this.#fillerCountOnRun = 0;
				this.#lastRealSpeechAt = 0;
				this.#clearToolFillerTimer();
			}
		} else if (snap.live === undefined) {
			if (this.#currentRunKey !== undefined || this.#currentRunFirst !== undefined) {
				this.#runEpoch += 1;
			}
			this.#currentRunKey = undefined;
			this.#currentRunFirst = undefined;
			this.#fillerCountOnRun = 0;
			this.#lastRealSpeechAt = 0;
			this.#clearToolFillerTimer();
		}

		if (snap.activeTools.length === 0) {
			this.#clearToolFillerTimer();
		}

		// Settle committed entries BEFORE reading snap.live so folded Chord snapshots
		// (committed turn N + streaming turn N+1) never leak skip markers or clobber N+1's cursor.
		const newlyCommitted = snap.committed.filter((entry) => entry.id > this.#lastCommittedId);
		if (newlyCommitted.length > 0) {
			const maxSeen = newlyCommitted.reduce((m, e) => Math.max(m, e.id), this.#lastCommittedId);
			this.#lastCommittedId = maxSeen;
			if (this.#skippedCommitKey !== undefined) {
				this.#skippedCommitKey = undefined;
			} else {
				const newest = newlyCommitted.at(-1);
				if (newest !== undefined && newest.stopReason !== "aborted" && newest.text.trim().length > 0) {
					const startOffset =
						newlyCommitted.length === 1 &&
						this.#spokenLiveKey !== undefined &&
						newest.text.length >= this.#spokenLiveOffset
							? this.#spokenLiveOffset
							: 0;
					const { sentences } = extractReadySentences(newest.text, startOffset, true);
					if (sentences.length > 0) {
						this.#enqueueSentences(sentences);
					}
				}
			}
			this.#spokenLiveKey = undefined;
			this.#spokenLiveOffset = 0;
			this.#baselineLiveKey = undefined;
		} else {
			if (snap.maxEntryId > this.#lastCommittedId) {
				this.#lastCommittedId = snap.maxEntryId;
			}
			// If an interrupted/aborted run went idle without appending an assistant entry,
			// clear its skip marker so the next turn's short reply committing directly isn't swallowed.
			if (!snap.busy && snap.live === undefined) {
				this.#skippedCommitKey = undefined;
				this.#spokenLiveKey = undefined;
				this.#spokenLiveOffset = 0;
				this.#baselineLiveKey = undefined;
			}
		}

		if (snap.live !== undefined) {
			if (snap.live.key !== this.#baselineLiveKey && !this.#skippedLiveKeys.has(snap.live.key)) {
				if (snap.live.key !== this.#spokenLiveKey) {
					this.#spokenLiveKey = snap.live.key;
					this.#spokenLiveOffset = 0;
					this.#skippedCommitKey = undefined;
				} else if (snap.live.text.length < this.#spokenLiveOffset) {
					this.#spokenLiveOffset = 0;
				}
				const { sentences, nextOffset } = extractReadySentences(
					snap.live.text,
					this.#spokenLiveOffset,
					snap.live.closed,
					{ earlyFirstClause: this.#spokenLiveOffset === 0 },
				);
				if (nextOffset !== this.#spokenLiveOffset) {
					this.#spokenLiveOffset = nextOffset;
				}
				if (sentences.length > 0) {
					this.#enqueueSentences(sentences);
				}
			}
		}

		this.#syncToolNarrator();
		this.#recomputePhase();
	}

	/**
	 * Processes a single decoded final transcript according to the active mode.
	 * Public so deterministic unit tests can verify echo filtering, whole-utterance stop commands,
	 * and strict non-rearm without mocking Web Audio hardware.
	 */
	async handleFinalTranscript(
		rawText: string,
		expectedMode: ComposerVoiceMode,
		expectedGen: number,
		dictateSinkOverride?: DictateSink,
	): Promise<void> {
		if (this.#sessionGen !== expectedGen || this.mode !== expectedMode) return;
		const spoken = rawText.trim();

		if (expectedMode === "dictate") {
			if (spoken.length === 0 || isWhisperHallucination(spoken)) {
				if (!this.#vad.speechActive) this.caption = "";
				if (!this.#dictateQueueBusy && this.#dictateStopAfterDrain && this.#dictateQueue.length === 0) {
					this.stop();
				} else {
					this.#recomputePhase();
				}
				return;
			}
			const sink = dictateSinkOverride ?? this.#dictateSink;
			sink?.insert(spoken);
			if (!this.#isCoarsePointer()) {
				sink?.focus();
			}
			if (!this.#vad.speechActive) this.caption = "";
			if (!this.#dictateQueueBusy && this.#dictateStopAfterDrain && this.#dictateQueue.length === 0) {
				this.stop();
			} else {
				this.#recomputePhase();
			}
			return;
		}

		const flags: RealtimeUtteranceFlags = {
			wasDucked: this.#bargeIn === "ducked",
			wasBargeIn: this.#bargeIn !== "none",
			overlappedSpeakerTts: this.#overlappedSpeakerTts,
		};
		this.#overlappedSpeakerTts = false;
		await this.#handleRealtimeUtterance(spoken, flags, expectedGen);
	}

	async #handleRealtimeUtterance(
		rawText: string,
		flags: RealtimeUtteranceFlags,
		expectedGen: number,
	): Promise<void> {
		if (this.#sessionGen !== expectedGen || this.mode !== "realtime") return;
		const spoken = rawText.trim();
		const { wasDucked, wasBargeIn, overlappedSpeakerTts } = flags;
		const strictSpeakerCheck = wasDucked || overlappedSpeakerTts;

		const keepHeldCaption = (): void => {
			this.caption = this.#heldTexts.join(" ");
		};
		const isIdle = (): boolean => !this.#vad.speechActive && this.#realtimeQueue.length === 0;
		const clearIdleBargeIn = (): void => {
			if (isIdle()) {
				this.#bargeIn = "none";
				this.#overlappedSpeakerTts = false;
			}
		};

		if (spoken.length === 0 || isWhisperHallucination(spoken)) {
			// Coughs / silence hallucinations never cancel or reset a held unfinished thought.
			if (wasDucked && this.#speaking && isIdle()) {
				keepHeldCaption();
				this.#restoreFromDuck();
			} else {
				if (isIdle()) keepHeldCaption();
				clearIdleBargeIn();
				this.#syncToolNarrator();
				this.#recomputePhase();
			}
			return;
		}

		// Realtime mode: validate full joined utterance against fillers & echo rules.
		const wornHeadset = this.#effectiveWornHeadset();
		if (strictSpeakerCheck) {
			if (!isConfirmedBargeInTranscript(spoken, this.#recentSpokenTexts(), wornHeadset)) {
				if (wasDucked && this.#speaking && isIdle()) {
					keepHeldCaption();
					this.#restoreFromDuck();
				} else {
					if (isIdle()) keepHeldCaption();
					clearIdleBargeIn();
					this.#syncToolNarrator();
					this.#recomputePhase();
				}
				return;
			}
		} else {
			if (!meaningfulTranscript(spoken)) {
				if (isIdle()) keepHeldCaption();
				clearIdleBargeIn();
				this.#syncToolNarrator();
				this.#recomputePhase();
				return;
			}
			if (!wornHeadset && this.#isWithinEchoTail() && isEcho(spoken, this.#recentSpokenTexts())) {
				if (isIdle()) keepHeldCaption();
				clearIdleBargeIn();
				this.#syncToolNarrator();
				this.#recomputePhase();
				return;
			}
		}

		// Check whole-utterance stop command on the NEW segment BEFORE joining held text so
		// saying "Dừng lại" after a broken-off fragment discards the fragment instead of sending it.
		if (isStopVoiceCommand(spoken)) {
			this.#clearHeldUtterance();
			this.caption = "";
			const wasFiller = this.#speakingFiller;
			this.#clearDuckTimer();
			this.#clearBargeInDetector();
			this.#clearToolFillerTimer();
			this.#fillerCountOnRun = MAX_TOOL_FILLERS_PER_RUN;
			this.#bargeIn = "none";
			this.#overlappedSpeakerTts = false;
			const wasSpeaking = this.#speaking;
			this.#stopSpeaking(wasSpeaking);
			if (!wasFiller && this.#currentLiveKey !== undefined) {
				this.#skippedLiveKeys.add(this.#currentLiveKey);
				this.#skippedCommitKey = this.#currentLiveKey;
			}
			const chat = this.#getChat();
			if (chat !== undefined && (this.#botBusy || this.#botWorking)) {
				void chat.stop().catch((err: unknown) => {
					this.#reportError(err instanceof Error ? err.message : "Failed to stop agent");
				});
			}
			this.#recomputePhase();
			return;
		}

		const chat = this.#getChat();
		if (chat === undefined) {
			if (wasDucked && this.#speaking && isIdle()) {
				keepHeldCaption();
				this.#restoreFromDuck();
			} else {
				if (isIdle()) keepHeldCaption();
				clearIdleBargeIn();
				this.#recomputePhase();
			}
			return;
		}

		const wasSpeaking = this.#speaking;
		if (wasBargeIn || wasSpeaking) {
			this.#cutTtsForBargeIn();
			if (wasSpeaking && !wornHeadset && !this.#vad.speechActive) {
				this.#vad.setGatedUntil(this.#now() + ECHO_GUARD_MS);
			}
		}
		clearIdleBargeIn();

		const combined = this.#heldTexts.length > 0 ? [...this.#heldTexts, spoken].join(" ") : spoken;
		const userStillSpeaking = this.#vad.speechActive || this.#realtimeQueue.length > 0;
		const shouldHold =
			combined.length < MAX_HELD_UTTERANCE_CHARS &&
			(userStillSpeaking || isUnfinishedUtterance(combined));

		if (shouldHold) {
			this.#heldTexts = [combined];
			this.caption = combined;
			this.#armHeldTimer(expectedGen);
			this.#recomputePhase();
			return;
		}

		this.#clearHeldUtterance();
		this.caption = "";
		await this.#sendRealtimeText(combined, expectedGen);
	}

	async #sendRealtimeText(text: string, expectedGen: number): Promise<void> {
		if (this.#sessionGen !== expectedGen || this.mode !== "realtime") return;
		const chat = this.#getChat();
		if (chat === undefined) {
			this.#recomputePhase();
			return;
		}
		this.#botBusy = true;
		// Fresh budget & cooldown for the user's new/steered turn (steered runs keep pi.live.run.first constant).
		this.#runEpoch += 1;
		this.#fillerCountOnRun = 0;
		this.#lastRealSpeechAt = 0;
		this.#clearToolFillerTimer();
		this.#recomputePhase();

		try {
			await chat.send(text, uuidv7());
		} catch (err) {
			if (this.#sessionGen === expectedGen && this.mode === "realtime") {
				this.#botBusy = false;
				this.#reportError(err instanceof Error ? err.message : "Failed to send spoken message");
			}
		}
	}

	#clearHeldUtterance(): void {
		if (this.#heldTimer !== undefined) {
			clearTimeout(this.#heldTimer);
			this.#heldTimer = undefined;
		}
		this.#heldTexts = [];
		this.#heldExpiresAt = 0;
	}

	#armHeldTimer(gen: number): void {
		if (this.#heldTimer !== undefined) {
			clearTimeout(this.#heldTimer);
			this.#heldTimer = undefined;
		}
		this.#heldExpiresAt = this.#now() + this.#unfinishedHoldMs;
		const timer = setTimeout(() => {
			if (this.#heldTimer === timer) {
				this.#heldTimer = undefined;
			}
			if (this.#sessionGen !== gen || this.mode !== "realtime" || this.#heldTexts.length === 0) return;
			// Do not flush while user is actively speaking or another STT job is queued/in-flight;
			// if active speech collapses as a <200ms cough, the `quiet` handler flushes immediately.
			if (this.#vad.speechActive || this.#webSpeechActiveInterim || this.#hasPendingRealtimeStt) return;
			void this.#flushHeldUtterance(gen);
		}, this.#unfinishedHoldMs);
		(timer as { readonly unref?: () => void }).unref?.();
		this.#heldTimer = timer;
	}

	async #flushHeldUtterance(gen: number): Promise<void> {
		if (this.#sessionGen !== gen || this.mode !== "realtime" || this.#heldTexts.length === 0) return;
		const text = this.#heldTexts.join(" ").trim();
		this.#clearHeldUtterance();
		this.caption = "";
		if (text.length === 0) {
			this.#recomputePhase();
			return;
		}
		await this.#sendRealtimeText(text, gen);
	}

	#clearRealtimeQueue(): void {
		this.#realtimeQueueGen += 1;
		this.#utteranceSeq += 1;
		this.#activeUtteranceId = 0;
		this.#activeJobUtteranceId = 0;
		this.#activeCaptionPrefix = "";
		this.#realtimeQueue = [];
		this.#utterancePieces.clear();
		this.#realtimeQueueBusy = false;
		this.#abortFinalStt();
	}

	/**
	 * Aborts only the in-progress open utterance (`#activeUtteranceId`) whose VAD capture was
	 * flushed by TTS gating, leaving any already-ended (`kind: "end"`) utterances in `#realtimeQueue` intact.
	 */
	#abortActiveRealtimeUtterance(): void {
		const uid = this.#activeUtteranceId;
		if (uid === 0) return;
		this.#activeUtteranceId = 0;
		this.#activeCaptionPrefix = "";
		this.#utterancePieces.delete(uid);
		this.#realtimeQueue = this.#realtimeQueue.filter((job) => job.utteranceId !== uid);
		if (this.#activeJobUtteranceId === uid) {
			this.#activeJobUtteranceId = 0;
			this.#abortFinalStt();
		}
	}

	#enqueueRealtimePiece(chunks: readonly Float32Array[], sampleRate: number): void {
		const uid = this.#activeUtteranceId || (this.#activeUtteranceId = ++this.#utteranceSeq);
		this.#turnGen += 1;
		this.#abortPartialStt();
		const wav = resampleToWav16k(chunks, sampleRate);
		if (wav.byteLength > 44) {
			this.#realtimeQueue.push({
				kind: "piece",
				utteranceId: uid,
				wav,
				lang: this.#getPrefs().lang,
				overlappedSpeakerTts: this.#overlappedSpeakerTts,
				wasDucked: this.#bargeIn === "ducked",
				wasBargeIn: this.#bargeIn !== "none",
			});
			void this.#drainRealtimeQueue(this.#sessionGen);
		}
		this.#startPartialLoop(PARTIAL_INTERVAL_MS);
		this.#recomputePhase();
	}

	#enqueueRealtimeSpeechEnd(chunks: readonly Float32Array[], sampleRate: number): void {
		const uid = this.#activeUtteranceId || ++this.#utteranceSeq;
		this.#activeUtteranceId = 0;
		this.#turnGen += 1;
		this.#abortPartialStt();
		const wav = resampleToWav16k(chunks, sampleRate);
		const hasPriorPieces =
			this.#utterancePieces.has(uid) ||
			this.#activeJobUtteranceId === uid ||
			this.#realtimeQueue.some((job) => job.utteranceId === uid);
		const overlappedSpeakerTts = this.#overlappedSpeakerTts;
		const wasDucked = this.#bargeIn === "ducked";
		const wasBargeIn = this.#bargeIn !== "none";
		this.#overlappedSpeakerTts = false;

		if (wav.byteLength > 44 || hasPriorPieces) {
			this.#realtimeQueue.push({
				kind: "end",
				utteranceId: uid,
				wav,
				lang: this.#getPrefs().lang,
				overlappedSpeakerTts,
				wasDucked,
				wasBargeIn,
			});
			void this.#drainRealtimeQueue(this.#sessionGen);
		} else if (wasDucked && this.#speaking) {
			this.#restoreFromDuck();
		} else {
			this.#bargeIn = "none";
		}
		this.#recomputePhase();
	}

	/** Feeds a single PCM capture frame through the active VAD, barge-in detector, and partial scheduler. */
	processCaptureFrame(frame: Float32Array, sampleRate: number): void {
		if (
			this.mode === "off" ||
			this.muted ||
			(this.mode === "dictate" && this.#dictateStopAfterDrain)
		) {
			if (!this.#speaking) this.level = 0;
			return;
		}
		this.#captureSampleRate = sampleRate;

		// While TTS is playing in realtime mode, run B1-hybrid barge-in instead of blind mic gating.
		if (this.mode === "realtime" && this.#speaking) {
			this.#processSpeakingFrame(frame, sampleRate);
			return;
		}

		const obs = this.#vad.observe(frame, sampleRate, this.#now(), {
			allowPieceSplit: this.#bargeIn !== "pending",
		});
		this.level = obs.level;

		if (obs.kind === "speech_start") {
			if (this.mode === "dictate") {
				this.#clearDictateIdleTimer();
			} else if (this.mode === "realtime") {
				this.#activeUtteranceId = ++this.#utteranceSeq;
				this.#activeCaptionPrefix = "";
			}
			this.#turnGen += 1;
			this.#partialSeq = 0;
			this.caption = this.mode === "realtime" ? this.#heldTexts.join(" ") : "";
			this.#startPartialLoop(PARTIAL_INTERVAL_MS);
			this.#recomputePhase();
			return;
		}

		if (obs.kind === "speech_piece") {
			if (this.mode === "dictate") {
				this.#turnGen += 1;
				this.#abortPartialStt();
				const wav = resampleToWav16k(obs.chunks, sampleRate);
				if (wav.byteLength > 44 && this.#dictateSink !== undefined) {
					this.#dictateQueue.push({ wav, lang: this.#getPrefs().lang, sink: this.#dictateSink });
					void this.#drainDictateQueue(this.#sessionGen);
				}
				this.#startPartialLoop(PARTIAL_INTERVAL_MS);
				this.#recomputePhase();
			} else if (this.mode === "realtime") {
				this.#enqueueRealtimePiece(obs.chunks, sampleRate);
			}
			return;
		}

		if (obs.kind === "speech_end") {
			if (this.mode === "dictate") {
				this.#turnGen += 1;
				this.#abortPartialStt();
				const wav = resampleToWav16k(obs.chunks, sampleRate);
				if (wav.byteLength > 44 && this.#dictateSink !== undefined) {
					this.#dictateQueue.push({ wav, lang: this.#getPrefs().lang, sink: this.#dictateSink });
					void this.#drainDictateQueue(this.#sessionGen);
				} else if (!this.#dictateQueueBusy) {
					this.caption = "";
					this.#armDictateIdleTimer(this.#sessionGen);
				}
				this.#recomputePhase();
			} else if (this.mode === "realtime") {
				this.#enqueueRealtimeSpeechEnd(obs.chunks, sampleRate);
			}
			return;
		}

		if (obs.kind === "quiet" && !this.#vad.speechActive) {
			if (this.mode === "realtime") {
				if (
					this.#activeUtteranceId !== 0 &&
					this.#activeJobUtteranceId !== this.#activeUtteranceId &&
					!this.#utterancePieces.has(this.#activeUtteranceId) &&
					!this.#realtimeQueue.some((job) => job.utteranceId === this.#activeUtteranceId)
				) {
					this.#activeUtteranceId = 0;
					this.#activeCaptionPrefix = "";
				}
				let needsRecompute = false;
				if (this.#partialTimer !== undefined || this.#partialInFlight || this.phase === "hearing") {
					this.#turnGen += 1;
					this.#abortPartialStt();
					if (!this.#hasPendingRealtimeStt) {
						this.#bargeIn = "none";
						this.#overlappedSpeakerTts = false;
						this.caption = this.#heldTexts.join(" ");
					}
					needsRecompute = true;
				} else if (this.#bargeIn !== "none" && !this.#hasPendingRealtimeStt) {
					this.#turnGen += 1;
					this.#bargeIn = "none";
					this.#overlappedSpeakerTts = false;
					this.caption = this.#heldTexts.join(" ");
					needsRecompute = true;
				}
				if (
					this.#heldTexts.length > 0 &&
					this.#heldExpiresAt > 0 &&
					this.#now() >= this.#heldExpiresAt &&
					!this.#hasPendingRealtimeStt
				) {
					void this.#flushHeldUtterance(this.#sessionGen);
					return;
				}
				if (needsRecompute) {
					this.#recomputePhase();
					return;
				}
			}
			if (this.mode === "dictate") {
				if (this.#partialTimer !== undefined || this.#partialInFlight || this.phase === "hearing") {
					this.#turnGen += 1;
					this.#abortPartialStt();
					if (!this.#dictateQueueBusy) this.caption = "";
					this.#recomputePhase();
				}
				// Re-arm idle timer after a brief <200ms cough collapsed back to quiet without emitting speech_end.
				if (!this.#dictateQueueBusy && this.#dictateIdleTimer === undefined) {
					this.#armDictateIdleTimer(this.#sessionGen);
				}
			}
		}
	}

	#effectiveWornHeadset(): boolean {
		return this.#isWornHeadsetOverride !== undefined ? this.#isWornHeadsetOverride() : this.#isWornHeadset;
	}

	#clearBargeInDetector(): void {
		this.#bargeInOnsetMs = 0;
		this.#bargeInPreRoll.length = 0;
		this.#micEnv.reset();
	}

	#clearDuckTimer(): void {
		if (this.#duckTimeoutTimer !== undefined) {
			clearTimeout(this.#duckTimeoutTimer);
			this.#duckTimeoutTimer = undefined;
		}
	}

	#armDuckTimeout(): void {
		const duckGen = this.#sessionGen;
		const duckTurnGen = this.#turnGen;
		this.#clearDuckTimer();
		this.#duckTimeoutTimer = setTimeout(() => {
			if (
				this.#sessionGen === duckGen &&
				this.#turnGen === duckTurnGen &&
				this.#bargeIn === "ducked" &&
				!this.#transcribing &&
				!this.#realtimeQueueBusy
			) {
				this.#restoreFromDuck();
			}
		}, this.#duckConfirmTimeoutMs);
	}

	#playEarcon(kind: VoiceEarconKind): void {
		playVoiceEarcon(sharedPlayback.context, kind, this.#getPrefs().volume);
	}

	#clearToolFillerTimer(): void {
		if (this.#toolFillerTimer !== undefined) {
			clearTimeout(this.#toolFillerTimer);
			this.#toolFillerTimer = undefined;
		}
	}

	#syncToolNarrator(): void {
		if (this.mode !== "realtime") {
			this.#clearToolFillerTimer();
			return;
		}
		const activity = classifyToolActivity(this.#activeTools, this.#getPrefs().lang);
		if (activity === undefined || !activity.shouldNarrate || this.#fillerCountOnRun >= MAX_TOOL_FILLERS_PER_RUN) {
			this.#clearToolFillerTimer();
			return;
		}
		if (this.#toolFillerTimer !== undefined) return;
		const gen = this.#sessionGen;
		const epoch = this.#runEpoch;
		const recentlySpoke =
			this.#lastRealSpeechAt > 0 && this.#now() - this.#lastRealSpeechAt < TOOL_FILLER_SPEECH_COOLDOWN_MS;
		const delay = this.#fillerCountOnRun === 0 && !recentlySpoke ? this.#toolGraceMs : this.#toolCheckInMs;

		this.#toolFillerTimer = setTimeout(() => {
			this.#toolFillerTimer = undefined;
			if (this.#sessionGen !== gen || this.mode !== "realtime") return;
			if (epoch !== this.#runEpoch || this.#fillerCountOnRun >= MAX_TOOL_FILLERS_PER_RUN) return;
			const cur = classifyToolActivity(this.#activeTools, this.#getPrefs().lang);
			if (cur === undefined || !cur.shouldNarrate) return;
			if (
				this.reading ||
				this.#vad.speechActive ||
				(this.#recognition !== undefined && this.caption.length > 0) ||
				this.#hasPendingRealtimeStt ||
				this.#heldTexts.length > 0 ||
				this.#bargeIn !== "none" ||
				this.audioBlocked
			) {
				return;
			}
			const minGap = this.#fillerCountOnRun === 0 ? TOOL_FILLER_SPEECH_COOLDOWN_MS : this.#toolCheckInMs - 500;
			if (this.#lastRealSpeechAt > 0 && this.#now() - this.#lastRealSpeechAt < minGap) {
				this.#syncToolNarrator();
				return;
			}
			const phrase = toolProgressPhrase(
				cur.category as Exclude<ToolActivityCategory, "waiting">,
				this.#getPrefs().lang,
				this.#fillerCountOnRun,
			);
			this.#fillerCountOnRun += 1;
			this.#enqueueFiller(phrase);
		}, delay);
	}

	/** Speaks a brief deterministic progress status without suppressing real assistant answers. */
	#enqueueFiller(phrase: string): void {
		const clean = phrase.trim();
		if (clean.length === 0 || this.mode !== "realtime") return;
		this.#stopWebSpeech();
		if (this.#bargeIn === "none") {
			this.#vad.setGatedUntil(this.#now() + ECHO_GUARD_MS);
		}
		this.#speakingFiller = true;
		this.#ttsQueue.push(clean);
		this.#drainTtsQueue();
	}

	/** Cuts TTS for confirmed voice barge-in WITHOUT wiping the in-progress VAD utterance or partial loop. */
	#cutTtsForBargeIn(): void {
		const wasFiller = this.#speakingFiller;
		this.#clearDuckTimer();
		this.#clearBargeInDetector();
		this.#bargeIn = "confirmed";
		this.#vad.ensureMinVoiced();
		this.#stopSpeaking(false);
		// Never mark the live assistant generation skipped when the user only interrupted a client-side progress filler.
		if (!wasFiller && this.#currentLiveKey !== undefined) {
			this.#skippedLiveKeys.add(this.#currentLiveKey);
			this.#skippedCommitKey = this.#currentLiveKey;
		}
		if (this.#partialTimer !== undefined) {
			this.#stopPartialLoop();
			this.#startPartialLoop(PARTIAL_INTERVAL_MS);
		}
		this.#recomputePhase();
	}

	/** Restores ducked TTS smoothly after a false barge-in trigger (cough, bump, or pure echo). */
	#restoreFromDuck(): void {
		this.#turnGen += 1;
		this.#clearDuckTimer();
		this.#clearBargeInDetector();
		this.#bargeIn = "none";
		this.#overlappedSpeakerTts = false;
		this.#abortPartialStt();
		this.#vad.flushUtterance();
		this.caption = this.#heldTexts.join(" ");
		sharedPlayback.setDuck(this.#owner, 1, 120);
		this.#recomputePhase();
	}

	#processSpeakingFrame(frame: Float32Array, sampleRate: number): void {
		// Already ducked & capturing candidate utterance: flow straight through AdaptiveVad
		// with piece splitting suppressed until barge-in is confirmed.
		if (this.#bargeIn === "ducked") {
			// Hold the duck while the ended barge-in utterance's final STT is still in flight.
			if (!this.#vad.speechActive && this.#hasPendingRealtimeStt) {
				this.level = 0;
				return;
			}
			const obs = this.#vad.observe(frame, sampleRate, this.#now(), { allowPieceSplit: false });
			this.level = obs.level;
			if (obs.kind === "speech_end") {
				this.#clearDuckTimer();
				this.#enqueueRealtimeSpeechEnd(obs.chunks, sampleRate);
			} else if (obs.kind === "quiet" && !this.#vad.speechActive) {
				this.#restoreFromDuck();
			}
			return;
		}

		const wornHeadset = this.#effectiveWornHeadset();
		const isLocalTts = this.#activeTtsBackend === "local";
		// Browser speechSynthesis has no reference audio or mid-utterance ducking: allow worn-headset cut only.
		if (!isLocalTts && !wornHeadset) {
			this.#vad.setGatedUntil(this.#now() + ECHO_GUARD_MS);
			return;
		}

		let sumSq = 0;
		for (let i = 0; i < frame.length; i++) sumSq += frame[i]! * frame[i]!;
		const rms = Math.sqrt(sumSq / Math.max(1, frame.length));
		const frameMs = (frame.length / Math.max(1, sampleRate)) * 1000;

		const requiredOnsetMs = wornHeadset ? BARGE_IN_ONSET_MS_HEADSET : BARGE_IN_ONSET_MS_SPEAKER;
		const preRollMs = (wornHeadset ? BARGE_IN_PRE_ROLL_MS_HEADSET : BARGE_IN_PRE_ROLL_MS_SPEAKER) + requiredOnsetMs;
		const maxPreRollFrames = Math.max(2, Math.ceil(preRollMs / Math.max(1, frameMs)));
		this.#bargeInPreRoll.push(frame);
		if (this.#bargeInPreRoll.length > maxPreRollFrames) this.#bargeInPreRoll.shift();

		if (!wornHeadset) {
			const micBins = this.#micEnv.pushFrame(frame, sampleRate);
			if (sharedPlayback.effectiveVolume > 0) {
				const corr = sharedPlayback.envelope.maxCorrelationWithMic(micBins, sharedPlayback.playbackTime);
				if (corr >= BARGE_IN_ECHO_CORR_THRESHOLD) {
					this.#bargeInOnsetMs = Math.max(0, this.#bargeInOnsetMs - frameMs);
					return;
				}
			}
		}

		const threshold = bargeInRmsThreshold(this.#vad.floor, wornHeadset);
		if (rms >= threshold) {
			this.#bargeInOnsetMs += frameMs;
		} else {
			this.#bargeInOnsetMs = Math.max(0, this.#bargeInOnsetMs - frameMs);
		}

		if (this.#bargeInOnsetMs < requiredOnsetMs) return;

		const seedChunks = [...this.#bargeInPreRoll];
		const onsetMs = this.#bargeInOnsetMs;
		this.#clearBargeInDetector();
		this.#activeUtteranceId = ++this.#utteranceSeq;
		this.#activeCaptionPrefix = "";
		this.#turnGen += 1;
		this.#partialSeq = 0;
		this.caption = this.#heldTexts.join(" ");

		if (wornHeadset) {
			// Once worn headset cuts TTS, treat onset as min-voiced so crisp short stop commands aren't dropped.
			this.#vad.beginSpeechFrom(seedChunks, Math.max(onsetMs, VAD_MIN_VOICED_MS));
			this.#cutTtsForBargeIn();
			this.#playEarcon("bargeIn");
			this.#startPartialLoop(PARTIAL_INTERVAL_MS);
			void this.#firePartialStt();
			return;
		}

		// Speaker / unknown output: keep raw onsetMs so brief <200ms coughs auto-discard and restore duck cleanly.
		this.#vad.beginSpeechFrom(seedChunks, onsetMs);
		this.#bargeIn = "ducked";
		this.#overlappedSpeakerTts = true;
		sharedPlayback.setDuck(this.#owner, BARGE_IN_DUCK_FACTOR, 25);
		this.#startPartialLoop(BARGE_IN_DUCK_PARTIAL_MS);
		void this.#firePartialStt();
		this.#armDuckTimeout();
		this.#recomputePhase();
	}

	#clearDictateIdleTimer(): void {
		if (this.#dictateIdleTimer !== undefined) {
			clearTimeout(this.#dictateIdleTimer);
			this.#dictateIdleTimer = undefined;
		}
	}

	#armDictateIdleTimer(gen: number): void {
		this.#clearDictateIdleTimer();
		const timer = setTimeout(() => {
			if (this.#dictateIdleTimer === timer) {
				this.#dictateIdleTimer = undefined;
			}
			if (
				this.#sessionGen === gen &&
				this.mode === "dictate" &&
				!this.#vad.speechActive &&
				!this.#dictateQueueBusy &&
				!this.#dictateStopAfterDrain
			) {
				this.stop();
			}
		}, this.#dictateIdleTimeoutMs);
		(timer as { readonly unref?: () => void }).unref?.();
		this.#dictateIdleTimer = timer;
	}

	#createRealtimeVad(): AdaptiveVad {
		return new AdaptiveVad({
			silenceMs: VAD_SILENCE_MS,
			pieceMinMs: this.#pieceMinMs,
			pieceMaxMs: this.#pieceMaxMs,
			piecePauseMs: this.#piecePauseMs,
			pieceQuietSearchMs: this.#pieceQuietSearchMs,
		});
	}

	#startDictate(sink: DictateSink): void {
		const gen = ++this.#sessionGen;
		this.#turnGen += 1;
		this.#retryDictate = undefined;
		if (this.#errorTimer !== undefined) {
			clearTimeout(this.#errorTimer);
			this.#errorTimer = undefined;
		}
		this.mode = "dictate";
		this.muted = false;
		this.error = undefined;
		this.caption = "";
		this.audioBlocked = false;
		this.#dictateSink = sink;
		this.#dictateQueue = [];
		this.#dictateQueueBusy = false;
		this.#dictateStopAfterDrain = false;
		this.#vad = new AdaptiveVad({
			silenceMs: this.#dictateSilenceMs,
			maxUtteranceMs: MAX_DICTATE_SECONDS * 1000,
			pieceMinMs: this.#pieceMinMs,
			pieceMaxMs: this.#pieceMaxMs,
			piecePauseMs: this.#piecePauseMs,
			pieceQuietSearchMs: this.#pieceQuietSearchMs,
		});
		this.#clearDictateIdleTimer();
		this.#recomputePhase();
		void this.#openCapture(gen);
	}

	#initRealtimeState(muted: boolean): number {
		const gen = ++this.#sessionGen;
		this.#turnGen += 1;
		this.#retryDictate = undefined;
		if (this.#errorTimer !== undefined) {
			clearTimeout(this.#errorTimer);
			this.#errorTimer = undefined;
		}
		this.#clearDictateIdleTimer();
		this.#clearRealtimeQueue();
		this.#clearHeldUtterance();
		this.mode = "realtime";
		this.muted = muted;
		this.error = undefined;
		this.caption = "";
		this.spokenCaption = "";
		this.audioBlocked = false;
		this.#activeTools = [];
		this.#currentRunKey = undefined;
		this.#currentRunFirst = undefined;
		this.#runEpoch += 1;
		this.#lastRealSpeechAt = 0;
		this.#fillerCountOnRun = 0;
		this.#speakingFiller = false;
		this.#baselineInitialized = false;
		this.#lastCommittedId = -1;
		this.#baselineLiveKey = undefined;
		this.#deferredRebind = false;
		this.#webSpeechActiveInterim = false;
		this.#currentLiveKey = undefined;
		this.#spokenLiveKey = undefined;
		this.#spokenLiveOffset = 0;
		this.#skippedLiveKeys.clear();
		this.#skippedCommitKey = undefined;
		this.#lastUnblockAt = 0;
		this.#bargeIn = "none";
		this.#overlappedSpeakerTts = false;
		this.#recentSpoken = [];
		this.#vad = this.#createRealtimeVad();
		return gen;
	}

	#startRealtime(): void {
		const gen = this.#initRealtimeState(false);

		// CRITICAL (iOS Safari): unlock shared playback AudioContext synchronously BEFORE awaiting getUserMedia.
		sharedPlayback.unlockSync(this.#getPrefs().volume);
		this.#playEarcon("start");
		this.#claimPlayback();

		this.#attachGlobalListeners();
		void this.#wakeLock.acquire();
		this.rebind();
		this.#recomputePhase();
		void this.#openCapture(gen);
	}

	#claimPlayback(): void {
		sharedPlayback.claim(this.#owner, {
			onLevel: (lvl) => {
				if (this.#speaking && this.#bargeIn === "none") this.level = lvl;
			},
			onStalled: () => {
				if (this.mode === "realtime") this.#markAudioBlocked();
			},
			onDrained: () => {
				if (this.mode === "realtime" && !this.#ttsDraining && this.#ttsQueue.length === 0) {
					this.#finishSpeaking(this.#speakGen);
				}
			},
			onStateRunning: () => {
				if (this.mode !== "realtime") return;
				if (this.#micCtx !== undefined && !isAudioContextRunning(this.#micCtx)) {
					void this.#checkContexts();
					return;
				}
				const wasBlocked = this.audioBlocked;
				if (wasBlocked) {
					this.audioBlocked = false;
					this.error = undefined;
				}
				if (this.#deferredRebind) {
					this.#deferredRebind = false;
					this.rebind();
				}
				if (!this.muted && !this.#captureOpened && !this.#capturePending) {
					void this.#openCapture(this.#sessionGen, true);
				}
				if (wasBlocked && !this.audioBlocked) {
					this.#maybeRestartWebSpeech();
					this.#recomputePhase();
				}
			},
			onPreempted: () => {
				if (this.mode === "realtime" && this.#speaking) {
					this.#stopSpeaking(false);
					this.#recomputePhase();
				}
			},
		});
	}

	async #openCapture(gen: number, isAutoResume = false): Promise<void> {
		if (this.#openCaptureOverride !== undefined) {
			this.#captureOpened = true;
			this.#openCaptureOverride();
			if (this.#sessionGen === gen && this.mode === "dictate" && !this.#dictateStopAfterDrain) {
				this.#armDictateIdleTimer(gen);
			}
			return;
		}
		const captureGen = ++this.#captureGen;
		const status = this.#getStatus();
		const hasMedia = typeof navigator !== "undefined" && typeof navigator.mediaDevices?.getUserMedia === "function";

		if (status?.stt.available === true && hasMedia) {
			this.#captureKind = "local";
			this.#capturePending = true;
			try {
				const wanted = await this.#wantedEchoCancellation();
				if (
					this.#sessionGen !== gen ||
					this.#captureGen !== captureGen ||
					this.#isOff() ||
					this.muted ||
					this.#dictateStopAfterDrain
				) {
					return;
				}
				this.#echoCancellation = wanted;
				const chosenMic = this.#getPrefs().micDeviceId.trim();
				const stream = await this.#openMicStream(wanted, chosenMic);
				if (
					this.#sessionGen !== gen ||
					this.#captureGen !== captureGen ||
					this.#isOff() ||
					this.muted ||
					this.#dictateStopAfterDrain
				) {
					for (const track of stream.getTracks()) track.stop();
					return;
				}
				this.#appliedMicDeviceId = chosenMic;
				this.#attachMicStream(stream, gen);
			} catch (err) {
				if (this.#sessionGen !== gen || this.#captureGen !== captureGen || this.#dictateStopAfterDrain) return;
				const errName =
					err instanceof Error || (typeof DOMException !== "undefined" && err instanceof DOMException)
						? err.name
						: "";
				if (isAutoResume && (errName === "NotAllowedError" || errName === "SecurityError")) {
					// On iOS Safari reload without user activation, keep realtime paused for 1-tap unblock instead of wiping kept state.
					this.#markAudioBlocked();
					return;
				}
				this.#fail(microphoneErrorMessage(err));
			} finally {
				if (this.#captureGen === captureGen) {
					this.#capturePending = false;
				}
			}
			return;
		}

		// Fallback path when local STT daemon is offline or getUserMedia unavailable: browser Web Speech API.
		// Record captureKind before the speaking guard so unmuting mid-TTS still resumes Web Speech after TTS ends.
		this.#captureKind = "webspeech";
		if (this.mode === "realtime" && this.#speaking) return;
		this.#startWebSpeech(gen, isAutoResume);
	}

	async #wantedEchoCancellation(): Promise<boolean> {
		try {
			if (typeof navigator === "undefined" || typeof navigator.mediaDevices?.enumerateDevices !== "function") {
				return true;
			}
			const list = (await navigator.mediaDevices.enumerateDevices()) as readonly AudioDeviceLike[];
			return echoCancellationFor(list);
		} catch {
			return true;
		}
	}

	async #openMicStream(echoCancellation: boolean, chosenMic: string): Promise<MediaStream> {
		const constraints: MediaTrackConstraints = {
			channelCount: { ideal: 1 },
			echoCancellation: { ideal: echoCancellation },
			noiseSuppression: { ideal: false },
			autoGainControl: { ideal: false },
			...(chosenMic.length > 0 ? { deviceId: { ideal: chosenMic } } : {}),
		};
		const stream = await navigator.mediaDevices.getUserMedia({ audio: constraints, video: false });
		const [track] = stream.getAudioTracks();
		await track?.applyConstraints(constraints).catch(() => {});
		return stream;
	}

	async #refreshHeadsetStatus(stream: MediaStream | undefined, gen: number, captureGen: number): Promise<void> {
		const refreshGen = ++this.#headsetRefreshGen;
		const activeLabel = stream?.getAudioTracks()[0]?.label;
		let list: readonly AudioDeviceLike[] = [];
		try {
			if (typeof navigator !== "undefined" && typeof navigator.mediaDevices?.enumerateDevices === "function") {
				list = (await navigator.mediaDevices.enumerateDevices()) as readonly AudioDeviceLike[];
			}
		} catch {
			list = [];
		}
		if (
			this.#sessionGen !== gen ||
			this.#captureGen !== captureGen ||
			this.#headsetRefreshGen !== refreshGen ||
			this.#isOff() ||
			this.muted
		) {
			return;
		}
		this.#isWornHeadset = isWornHeadsetDevice(list, activeLabel);
	}

	#attachMicStream(stream: MediaStream, gen: number): void {
		this.#releaseMicHardware();
		const Ctor =
			typeof window !== "undefined"
				? (window.AudioContext ??
					(window as unknown as { readonly webkitAudioContext?: typeof AudioContext }).webkitAudioContext)
				: undefined;
		if (Ctor === undefined) {
			for (const track of stream.getTracks()) track.stop();
			this.#fail("Audio capture is unavailable in this browser.");
			return;
		}

		let micCtx: AudioContext | undefined;
		let source: MediaStreamAudioSourceNode;
		let processor: ScriptProcessorNode;
		let silentGain: GainNode;
		try {
			micCtx = new Ctor();
			source = micCtx.createMediaStreamSource(stream);
			processor = micCtx.createScriptProcessor(CAPTURE_BUFFER_SIZE, 1, 1);
			silentGain = micCtx.createGain();
			silentGain.gain.value = 0;
		} catch {
			if (micCtx !== undefined) void micCtx.close().catch(() => {});
			for (const track of stream.getTracks()) track.stop();
			this.#fail("Audio capture initialization failed.");
			return;
		}

		if (!isAudioContextRunning(micCtx)) {
			void micCtx.resume().catch(() => {});
		}
		micCtx.onstatechange = () => {
			if (this.#sessionGen === gen && this.mode === "realtime") {
				void this.#checkContexts();
			}
		};

		this.#captureSampleRate = micCtx.sampleRate;
		processor.onaudioprocess = (event) => {
			if (this.#sessionGen !== gen || this.mode === "off" || this.muted) return;
			const input = new Float32Array(event.inputBuffer.getChannelData(0));
			this.processCaptureFrame(input, event.inputBuffer.sampleRate);
		};

		source.connect(processor);
		processor.connect(silentGain);
		silentGain.connect(micCtx.destination);

		this.#micStream = stream;
		this.#micCtx = micCtx;
		this.#micSource = source;
		this.#micProcessor = processor;
		this.#micSilentGain = silentGain;
		this.#captureOpened = true;
		void this.#refreshHeadsetStatus(stream, gen, this.#captureGen);

		if (this.mode === "dictate") {
			this.#armDictateIdleTimer(gen);
		} else if (!isAudioContextRunning(micCtx)) {
			// AudioContext.onstatechange does not fire if micCtx stays suspended; probe immediately.
			void this.#checkContexts();
		}
		this.#recomputePhase();
	}

	readonly #isOff = (): boolean => this.mode === "off";

	#followAudioOutput(): void {
		this.#reopeningMic = this.#reopeningMic
			.then(async () => {
				if (this.#isOff() || this.muted || this.#micCtx === undefined || this.#micProcessor === undefined) {
					return;
				}
				const gen = this.#sessionGen;
				const captureGen = this.#captureGen;
				await this.#refreshHeadsetStatus(this.#micStream, gen, captureGen);
				const wanted = await this.#wantedEchoCancellation();
				if (
					wanted === this.#echoCancellation ||
					this.#sessionGen !== gen ||
					this.#captureGen !== captureGen ||
					this.#isOff() ||
					this.muted ||
					this.#micCtx === undefined ||
					this.#micProcessor === undefined
				) {
					return;
				}
				const chosenMic = this.#getPrefs().micDeviceId.trim();
				let nextStream: MediaStream;
				try {
					nextStream = await this.#openMicStream(wanted, chosenMic);
				} catch {
					return;
				}
				if (
					this.#sessionGen !== gen ||
					this.#captureGen !== captureGen ||
					this.#isOff() ||
					this.muted ||
					this.#micCtx === undefined ||
					this.#micProcessor === undefined
				) {
					for (const track of nextStream.getTracks()) track.stop();
					return;
				}
				try {
					const nextSource = this.#micCtx.createMediaStreamSource(nextStream);
					nextSource.connect(this.#micProcessor);
					this.#micSource?.disconnect();
					for (const track of this.#micStream?.getTracks() ?? []) track.stop();
					this.#micSource = nextSource;
					this.#micStream = nextStream;
					this.#echoCancellation = wanted;
					this.#appliedMicDeviceId = chosenMic;
					const hadActiveSpeech = this.#vad.speechActive;
					this.#clearBargeInDetector();
					this.#abortPartialStt();
					this.#abortActiveRealtimeUtterance();
					this.#vad.resetAll();
					if (hadActiveSpeech) {
						if (this.#bargeIn === "ducked") {
							this.#restoreFromDuck();
						} else {
							this.#turnGen += 1;
							this.#overlappedSpeakerTts = false;
							if (!this.#transcribing && this.#realtimeQueue.length === 0) {
								this.#bargeIn = "none";
								this.caption = this.mode === "realtime" ? this.#heldTexts.join(" ") : "";
							}
							if (this.mode === "dictate" && !this.#dictateQueueBusy && !this.#dictateStopAfterDrain) {
								this.#armDictateIdleTimer(gen);
							}
							this.#recomputePhase();
						}
					}
					await this.#refreshHeadsetStatus(nextStream, gen, captureGen);
				} catch {
					for (const track of nextStream.getTracks()) track.stop();
				}
			})
			.catch(() => {});
	}

	#releaseMicHardware(): void {
		if (this.#micProcessor !== undefined) {
			this.#micProcessor.onaudioprocess = null;
			try {
				this.#micProcessor.disconnect();
			} catch {
				// Ignore already disconnected processor.
			}
			this.#micProcessor = undefined;
		}
		try {
			this.#micSource?.disconnect();
		} catch {
			// Ignore already disconnected source.
		}
		this.#micSource = undefined;
		try {
			this.#micSilentGain?.disconnect();
		} catch {
			// Ignore already disconnected gain.
		}
		this.#micSilentGain = undefined;
		for (const track of this.#micStream?.getTracks() ?? []) {
			track.stop();
		}
		this.#micStream = undefined;
		if (this.#micCtx !== undefined) {
			this.#micCtx.onstatechange = null;
			void this.#micCtx.close().catch(() => {});
			this.#micCtx = undefined;
		}
	}

	#startPartialLoop(intervalMs = PARTIAL_INTERVAL_MS): void {
		if (this.#partialTimer !== undefined) return;
		const gen = this.#sessionGen;
		this.#partialTimer = setInterval(() => {
			if (
				this.#sessionGen !== gen ||
				this.mode === "off" ||
				this.muted ||
				(this.mode === "dictate" && this.#dictateStopAfterDrain)
			) {
				this.#stopPartialLoop();
				return;
			}
			void this.#firePartialStt();
		}, intervalMs);
	}

	#stopPartialLoop(): void {
		if (this.#partialTimer !== undefined) {
			clearInterval(this.#partialTimer);
			this.#partialTimer = undefined;
		}
	}

	#abortPartialStt(): void {
		this.#stopPartialLoop();
		if (this.#partialAbort !== undefined) {
			this.#partialAbort.abort();
			this.#partialAbort = undefined;
		}
		this.#partialInFlight = false;
	}

	#abortFinalStt(): void {
		if (this.#finalAbort !== undefined) {
			this.#finalAbort.abort();
			this.#finalAbort = undefined;
		}
		this.#transcribing = false;
	}

	/** Fires one bounded single-flight rolling `?partial=1` STT request for live caption updates. */
	async #firePartialStt(): Promise<void> {
		if (
			this.#partialInFlight ||
			this.#transcribing ||
			this.#realtimeQueueBusy ||
			this.#dictateQueueBusy ||
			this.#dictateStopAfterDrain ||
			this.mode === "off" ||
			this.muted ||
			this.audioBlocked
		) {
			return;
		}
		const sourceChunks = this.#vad.speechActive ? this.#vad.activeChunks : [];
		if (sourceChunks.length === 0) return;
		const sampleRate = this.#captureSampleRate;
		const totalSamples = sourceChunks.reduce((acc, c) => acc + c.length, 0);
		if (totalSamples < sampleRate * PARTIAL_MIN_AUDIO_SEC) return;

		const mySessionGen = this.#sessionGen;
		const myTurnGen = this.#turnGen;
		const myPartialSeq = ++this.#partialSeq;
		const controller = new AbortController();
		this.#partialAbort = controller;
		this.#partialInFlight = true;

		try {
			const result = await requestPartialStt({
				chunks: sourceChunks,
				sampleRate,
				lang: this.#getPrefs().lang,
				controller,
				fetchFn: this.#fetchFn,
				headers: this.#headersFn(),
			});
			if (
				result.kind !== "text" ||
				this.#sessionGen !== mySessionGen ||
				this.#turnGen !== myTurnGen ||
				this.#partialSeq !== myPartialSeq ||
				this.#isOff()
			) {
				return;
			}
			const partial = result.text;
			if (partial.length > 0 && !isWhisperHallucination(partial)) {
				if (this.#bargeIn === "ducked" || this.#bargeIn === "pending") {
					if (isConfirmedBargeInTranscript(partial, this.#recentSpokenTexts(), this.#effectiveWornHeadset())) {
						this.#cutTtsForBargeIn();
						const parts = [...this.#heldTexts, this.#activeCaptionPrefix, partial].filter((p) => p.length > 0);
						this.caption = parts.join(" ");
						this.#onChange();
					}
					return;
				}
				const parts =
					this.mode === "realtime"
						? [...this.#heldTexts, this.#activeCaptionPrefix, partial].filter((p) => p.length > 0)
						: [partial];
				this.caption = parts.join(" ");
				this.#onChange();
			}
		} finally {
			if (this.#partialAbort === controller) {
				this.#partialAbort = undefined;
				this.#partialInFlight = false;
			}
		}
	}

	#stopDictateGracefully(): void {
		if (this.mode !== "dictate" || this.#dictateStopAfterDrain) return;
		this.#clearDictateIdleTimer();
		// Invalidate any in-flight #openCapture (e.g. from syncMicDevice) so it cannot reopen mic or fail drain.
		this.#captureGen += 1;
		if (this.#recognition !== undefined) {
			this.#dictateStopAfterDrain = true;
			this.#transcribing = true;
			this.#recomputePhase();
			try {
				this.#recognition.stop();
			} catch {
				this.stop();
			}
			return;
		}

		// Flush any active in-progress phrase without requiring voicedMs >= 200ms so crisp short words aren't lost.
		const activeChunks = this.#vad.speechActive ? [...this.#vad.activeChunks] : [];
		const sampleRate = this.#captureSampleRate;
		const sink = this.#dictateSink;
		this.#releaseMicHardware();
		this.#vad.flushUtterance();
		this.level = 0;
		this.#turnGen += 1;
		this.#abortPartialStt();

		if (activeChunks.length > 0 && sink !== undefined) {
			const wav = resampleToWav16k(activeChunks, sampleRate);
			if (wav.byteLength > 44) {
				this.#dictateQueue.push({ wav, lang: this.#getPrefs().lang, sink });
			}
		}

		if (this.#dictateQueue.length === 0 && !this.#dictateQueueBusy) {
			this.stop();
			return;
		}
		this.#dictateStopAfterDrain = true;
		this.#recomputePhase();
		void this.#drainDictateQueue(this.#sessionGen);
	}

	async #drainDictateQueue(mySessionGen: number): Promise<void> {
		if (this.#dictateQueueBusy) return;
		this.#dictateQueueBusy = true;
		this.#recomputePhase();

		try {
			while (this.#sessionGen === mySessionGen && this.mode === "dictate" && this.#dictateQueue.length > 0) {
				const item = this.#dictateQueue[0]!;
				const controller = new AbortController();
				this.#finalAbort = controller;

				const result = await requestFinalSttWav({
					wav: item.wav,
					lang: item.lang,
					controller,
					fetchFn: this.#fetchFn,
					headers: this.#headersFn(),
					timeoutMs: this.#finalTimeoutMs,
				});
				if (this.#finalAbort === controller) {
					this.#finalAbort = undefined;
				}
				if (this.#sessionGen !== mySessionGen || this.mode !== "dictate") return;
				if (result.kind === "aborted") return;
				if (result.kind === "timeout" || result.kind === "error") {
					const pending: DictateQueueItem[] = [...this.#dictateQueue];
					if (!this.#dictateStopAfterDrain && this.#vad.speechActive && this.#vad.activeChunks.length > 0) {
						const tailWav = resampleToWav16k(this.#vad.activeChunks, this.#captureSampleRate);
						if (tailWav.byteLength > 44) {
							pending.push({ wav: tailWav, lang: this.#getPrefs().lang, sink: item.sink });
						}
					}
					this.#failDictateWithRetry(
						result.kind === "timeout" ? "Local STT timed out." : result.message,
						pending,
					);
					return;
				}

				this.#dictateQueue.shift();
				await this.handleFinalTranscript(result.text, "dictate", mySessionGen, item.sink);
				if (this.#sessionGen !== mySessionGen || this.mode !== "dictate") return;
			}
		} finally {
			// Guard against a cancelled session's finally clobbering a freshly started next Dictate session.
			if (this.#sessionGen === mySessionGen) {
				this.#dictateQueueBusy = false;
				if (this.mode === "dictate") {
					if (this.#dictateStopAfterDrain && this.#dictateQueue.length === 0) {
						this.stop();
					} else if (this.#vad.speechActive) {
						this.#recomputePhase();
						void this.#firePartialStt();
					} else {
						this.caption = "";
						this.#armDictateIdleTimer(mySessionGen);
						this.#recomputePhase();
					}
				}
			}
		}
	}

	async #drainRealtimeQueue(mySessionGen: number): Promise<void> {
		if (this.#realtimeQueueBusy) return;
		const myQueueGen = this.#realtimeQueueGen;
		const stillCurrent = (): boolean =>
			this.#sessionGen === mySessionGen && this.#realtimeQueueGen === myQueueGen && this.mode === "realtime";

		this.#realtimeQueueBusy = true;
		this.#recomputePhase();

		const reportFailure = (job: RealtimeSttJob, msg: string) => {
			this.#utterancePieces.delete(job.utteranceId);
			this.#realtimeQueue = this.#realtimeQueue.filter((queued) => queued.utteranceId !== job.utteranceId);
			if (job.utteranceId === this.#activeUtteranceId) {
				this.#activeCaptionPrefix = "";
			}
			const isIdle = !this.#vad.speechActive && this.#realtimeQueue.length === 0;
			if (job.wasDucked && this.#speaking) {
				if (isIdle) this.#restoreFromDuck();
			} else if (isIdle) {
				this.#bargeIn = "none";
				this.#overlappedSpeakerTts = false;
				this.caption = this.#heldTexts.join(" ");
			}
			this.#reportError(msg);
		};

		try {
			while (stillCurrent() && this.#realtimeQueue.length > 0) {
				const job = this.#realtimeQueue.shift()!;

				if (job.wav.byteLength > 44) {
					const controller = new AbortController();
					this.#finalAbort = controller;
					this.#activeJobUtteranceId = job.utteranceId;
					this.#transcribing = true;
					this.#recomputePhase();

					const result = await requestFinalSttWav({
						wav: job.wav,
						lang: job.lang,
						controller,
						fetchFn: this.#fetchFn,
						headers: this.#headersFn(),
						timeoutMs: this.#finalTimeoutMs,
					});
					if (!stillCurrent()) return;
					if (this.#finalAbort === controller) {
						this.#finalAbort = undefined;
					}
					if (this.#activeJobUtteranceId === job.utteranceId) {
						this.#activeJobUtteranceId = 0;
					}
					this.#transcribing = false;
					if (result.kind === "aborted") {
						// Selective abort of an active open utterance leaves completed utterances in the queue.
						continue;
					}
					if (result.kind === "timeout") {
						reportFailure(job, "Local STT timed out.");
						continue;
					}
					if (result.kind === "error") {
						reportFailure(job, result.message);
						continue;
					}

					const pieceText = result.text.trim();
					if (pieceText.length > 0 && !isWhisperHallucination(pieceText)) {
						const list = this.#utterancePieces.get(job.utteranceId) ?? [];
						list.push(pieceText);
						this.#utterancePieces.set(job.utteranceId, list);
						if (job.kind === "piece" && job.utteranceId === this.#activeUtteranceId) {
							this.#activeCaptionPrefix = list.join(" ");
							const parts = [...this.#heldTexts, this.#activeCaptionPrefix].filter((p) => p.length > 0);
							this.caption = parts.join(" ");
							this.#onChange();
						}
					}
				}

				if (job.kind === "end") {
					const pieces = this.#utterancePieces.get(job.utteranceId) ?? [];
					this.#utterancePieces.delete(job.utteranceId);
					if (job.utteranceId === this.#activeUtteranceId) {
						this.#activeCaptionPrefix = "";
					}
					const fullText = pieces.join(" ").trim();
					await this.#handleRealtimeUtterance(
						fullText,
						{
							wasDucked: job.wasDucked,
							wasBargeIn: job.wasBargeIn,
							overlappedSpeakerTts: job.overlappedSpeakerTts,
						},
						mySessionGen,
					);
					if (!stillCurrent()) return;
				}
			}
		} finally {
			if (this.#sessionGen === mySessionGen && this.#realtimeQueueGen === myQueueGen) {
				this.#realtimeQueueBusy = false;
				this.#activeJobUtteranceId = 0;
				this.#transcribing = false;
				if (this.mode === "realtime") {
					if (
						this.#heldTexts.length > 0 &&
						this.#heldExpiresAt > 0 &&
						this.#now() >= this.#heldExpiresAt &&
						!this.#vad.speechActive &&
						!this.#webSpeechActiveInterim &&
						this.#realtimeQueue.length === 0
					) {
						void this.#flushHeldUtterance(mySessionGen);
					} else {
						this.#recomputePhase();
					}
				}
			}
		}
	}

	#startWebSpeech(gen: number, isAutoResume = false): void {
		const SpeechCtor = getSpeechRecognitionCtor();
		if (SpeechCtor === undefined) {
			this.#fail("Browser dictation isn't available here (use Safari/Chrome over HTTPS or enable local STT).");
			return;
		}
		let rec: SpeechRecognitionLike;
		try {
			rec = new SpeechCtor();
		} catch {
			this.#fail("Browser dictation failed to initialize.");
			return;
		}

		const activeMode = this.mode;
		rec.lang = resolveSpeechLang(this.#getPrefs().lang);
		rec.continuous = false;
		rec.interimResults = true;
		let finalCaptured = "";
		let lastInterim = "";

		rec.onresult = (event) => {
			if (this.#sessionGen !== gen || this.#recognition !== rec) return;
			let interimText = "";
			let finalText = "";
			for (let i = 0; i < event.results.length; i++) {
				const row = event.results[i];
				const piece = row?.[0]?.transcript ?? "";
				if (row?.isFinal) finalText += piece;
				else interimText += piece;
			}
			finalCaptured = finalText.trim();
			lastInterim = interimText.trim();
			const visible = [finalCaptured, lastInterim].filter(Boolean).join(" ");
			if (visible.length > 0) {
				if (activeMode === "dictate" && !this.#dictateStopAfterDrain) {
					this.#armDictateIdleTimer(gen);
				}
				if (activeMode === "realtime") {
					this.#webSpeechActiveInterim = true;
					this.caption = [...this.#heldTexts, visible].join(" ");
				} else {
					this.caption = visible;
				}
				this.#recomputePhase();
			}
		};

		rec.onerror = (event) => {
			if (this.#sessionGen !== gen || this.#recognition !== rec) return;
			const code = event.error ?? "";
			// Let onend handle clean restart after no-speech or browser-initiated abort in realtime.
			if (code === "no-speech" || code === "aborted") return;
			this.#recognition = undefined;
			this.#captureOpened = false;
			this.#webSpeechActiveInterim = false;
			if (code === "not-allowed" || code === "service-not-allowed") {
				if (isAutoResume && activeMode === "realtime") {
					this.#markAudioBlocked();
					return;
				}
				this.#fail("Microphone access is blocked for browser dictation.");
				return;
			}
			const msg = code === "network" ? "Browser speech recognition network error." : `Speech error (${code})`;
			this.#fail(msg);
		};

		rec.onend = () => {
			if (this.#recognition !== rec) return;
			this.#recognition = undefined;
			// Strict guard: never process or re-arm if user stopped, muted, or switched modes.
			if (this.#sessionGen !== gen || this.mode !== activeMode || this.muted) return;
			if (activeMode === "dictate") {
				this.#transcribing = false;
				// Safari rec.stop() may leave trailing words in interimText alongside or without finalCaptured.
				const spoken = this.#dictateStopAfterDrain
					? [finalCaptured, lastInterim].filter(Boolean).join(" ").trim()
					: finalCaptured.trim();
				finalCaptured = "";
				lastInterim = "";
				if (spoken.length > 0) {
					void this.handleFinalTranscript(spoken, "dictate", gen).then(() => {
						if (this.#sessionGen !== gen || this.mode !== "dictate" || this.muted) return;
						if (this.#dictateStopAfterDrain) {
							this.stop();
							return;
						}
						this.caption = "";
						this.#startWebSpeech(gen);
					});
				} else {
					// Browser's own silence cutoff (no-speech) or quiet manual stop: end cleanly without restart chimes.
					this.stop();
				}
				return;
			}
			const spoken = finalCaptured.trim();
			finalCaptured = "";
			lastInterim = "";
			this.#webSpeechActiveInterim = false;
			if (spoken.length > 0) {
				void this.handleFinalTranscript(spoken, activeMode, gen).then(() => {
					if (this.#sessionGen !== gen || this.mode !== "realtime") return;
					if (
						this.#heldTexts.length > 0 &&
						this.#heldExpiresAt > 0 &&
						this.#now() >= this.#heldExpiresAt &&
						!this.#webSpeechActiveInterim &&
						!this.#hasPendingRealtimeStt
					) {
						void this.#flushHeldUtterance(gen);
					}
					this.#maybeRestartWebSpeech();
				});
			} else if (this.#sessionGen === gen) {
				this.caption = this.#heldTexts.join(" ");
				if (
					this.#heldTexts.length > 0 &&
					this.#heldExpiresAt > 0 &&
					this.#now() >= this.#heldExpiresAt &&
					!this.#hasPendingRealtimeStt
				) {
					void this.#flushHeldUtterance(gen);
				} else {
					this.#recomputePhase();
				}
				this.#maybeRestartWebSpeech();
			}
		};

		this.#recognition = rec;
		try {
			rec.start();
			this.#captureOpened = true;
			if (activeMode === "dictate") {
				this.#armDictateIdleTimer(gen);
			}
			this.#recomputePhase();
		} catch {
			this.#recognition = undefined;
			this.#captureOpened = false;
			if (isAutoResume && activeMode === "realtime") {
				this.#markAudioBlocked();
				return;
			}
			this.#fail("Browser dictation could not start.");
		}
	}

	#stopWebSpeech(): void {
		const rec = this.#recognition;
		this.#recognition = undefined;
		this.#webSpeechActiveInterim = false;
		if (rec !== undefined) {
			rec.onresult = null;
			rec.onerror = null;
			rec.onend = null;
			try {
				rec.abort();
			} catch {
				// Ignore abort errors on stopped recognition.
			}
		}
	}

	#enqueueSentences(sentences: readonly string[]): void {
		const clean = sentences.flatMap((s) => chunkSpeechText(s.replace(/\s+/g, " "), MAX_COALESCED_TTS_CHARS));
		if (clean.length === 0) return;
		// If the user already cut TTS via confirmed barge-in, don't talk over their live capture.
		if (this.#bargeIn === "confirmed") {
			if (this.#currentLiveKey !== undefined) {
				this.#skippedLiveKeys.add(this.#currentLiveKey);
				this.#skippedCommitKey = this.#currentLiveKey;
			}
			return;
		}
		this.#clearToolFillerTimer();
		// Real assistant text preempts any in-flight spoken progress filler immediately;
		// if user was ducking the filler, preserve ducking so real TTS doesn't blast at 100%.
		if (this.#speakingFiller) {
			const wasDucked = this.#bargeIn === "ducked";
			this.#stopSpeaking(false);
			if (wasDucked) {
				sharedPlayback.setDuck(this.#owner, BARGE_IN_DUCK_FACTOR, 0);
			}
		}
		this.#lastRealSpeechAt = this.#now();
		this.#stopWebSpeech();
		// Re-duck an unconfirmed post-TTS utterance when a follow-up sentence arrives; only reset VAD when idle ("none").
		if (this.#bargeIn === "pending") {
			if (this.#getStatus()?.tts.available === true) {
				this.#bargeIn = "ducked";
				sharedPlayback.setDuck(this.#owner, BARGE_IN_DUCK_FACTOR, 25);
				if (this.#vad.speechActive && !this.#hasPendingRealtimeStt) {
					this.#stopPartialLoop();
					this.#startPartialLoop(BARGE_IN_DUCK_PARTIAL_MS);
					this.#armDuckTimeout();
				}
			} else {
				this.#bargeIn = "none";
				this.#abortPartialStt();
				if (!this.#hasPendingRealtimeStt) {
					this.#overlappedSpeakerTts = false;
					this.#turnGen += 1;
					this.caption = this.#heldTexts.join(" ");
				}
				this.#vad.setGatedUntil(this.#now() + ECHO_GUARD_MS);
			}
		} else if (this.#bargeIn === "none") {
			if (
				this.#vad.speechActive ||
				this.#partialTimer !== undefined ||
				this.#partialInFlight ||
				this.#activeUtteranceId !== 0
			) {
				this.#turnGen += 1;
				this.#abortPartialStt();
				// Abort only the open in-progress utterance flushed by VAD gating; keep already-ended utterances queued.
				this.#abortActiveRealtimeUtterance();
				// Preserve any held mid-thought utterance so unrelated delayed TTS never drops user speech.
				this.caption = this.#heldTexts.join(" ");
			}
			this.#vad.setGatedUntil(this.#now() + ECHO_GUARD_MS);
		}
		this.#ttsQueue.push(...clean);
		this.#drainTtsQueue();
	}

	#recordSpoken(sentence: string): void {
		this.#recentSpoken.push({ text: sentence, at: this.#now() });
		if (this.#recentSpoken.length > SPOKEN_HISTORY_LIMIT) {
			this.#recentSpoken.splice(0, this.#recentSpoken.length - SPOKEN_HISTORY_LIMIT);
		}
	}

	#recentSpokenTexts(): readonly string[] {
		const cutoff = this.#now() - 60_000;
		return this.#recentSpoken.filter((item) => item.at >= cutoff).map((item) => item.text);
	}

	#isWithinEchoTail(): boolean {
		return this.#speaking || this.#now() - this.#spokeAt < ECHO_TAIL_MS;
	}

	#stopSpeaking(applyEchoGuard: boolean): void {
		const wasBrowser = this.#activeTtsBackend === "browser";
		this.#speakGen += 1;
		this.#ttsQueue = [];
		this.#ttsDraining = false;
		this.#activeTtsBackend = "none";
		this.#speakingFiller = false;
		this.spokenCaption = "";
		if (this.#ttsAbort !== undefined) {
			this.#ttsAbort.abort();
			this.#ttsAbort = undefined;
		}
		sharedPlayback.stopSources(this.#owner);
		if (wasBrowser && typeof window !== "undefined" && "speechSynthesis" in window) {
			window.speechSynthesis.cancel();
		}
		if (this.#speaking) {
			this.#speaking = false;
			this.#spokeAt = this.#now();
		}
		if (applyEchoGuard) {
			this.#vad.setGatedUntil(this.#now() + ECHO_GUARD_MS);
		}
	}

	#maybeRestartWebSpeech(): void {
		if (
			this.mode === "realtime" &&
			this.#captureKind === "webspeech" &&
			!this.muted &&
			!this.audioBlocked &&
			!this.#speaking &&
			this.#micStream === undefined &&
			this.#recognition === undefined
		) {
			this.#startWebSpeech(this.#sessionGen);
		}
	}

	#demoteDuckToPending(): void {
		const activeUtterance = this.#vad.speechActive || this.#hasPendingRealtimeStt;
		this.#bargeIn = activeUtterance ? "pending" : "none";
		// Already-queued end jobs snapshotted their own overlappedSpeakerTts; only flag an open capture in VAD.
		this.#overlappedSpeakerTts = this.#vad.speechActive && !this.#effectiveWornHeadset();
		if (this.#partialTimer !== undefined) {
			this.#stopPartialLoop();
			if (this.#bargeIn === "pending" && !this.#hasPendingRealtimeStt) {
				this.#startPartialLoop(PARTIAL_INTERVAL_MS);
			}
		}
	}

	#finishSpeaking(runGen: number): void {
		if (this.#speakGen !== runGen) return;
		this.#speaking = false;
		this.#activeTtsBackend = "none";
		this.#speakingFiller = false;
		this.spokenCaption = "";
		this.#spokeAt = this.#now();
		this.#clearBargeInDetector();
		if (this.#bargeIn === "ducked") {
			// TTS ended naturally while an unconfirmed utterance overlapped it: restore gain and keep it "pending"
			// so unconfirmed coughs/echoes never silence follow-up sentences while confirmed partials still promote.
			this.#clearDuckTimer();
			sharedPlayback.setDuck(this.#owner, 1, 0);
			this.#demoteDuckToPending();
		} else if (this.#bargeIn === "none" && !this.#vad.speechActive) {
			// Flush preRoll and block frames for 500ms after TTS ends so speaker echo never leaks into next utterance.
			this.#vad.setGatedUntil(this.#now() + ECHO_GUARD_MS);
		}
		this.#syncToolNarrator();
		this.#recomputePhase();
		this.#maybeRestartWebSpeech();
	}

	#drainTtsQueue(): void {
		if (this.#ttsDraining || this.#ttsQueue.length === 0 || this.mode !== "realtime") return;
		this.#ttsDraining = true;
		this.#speaking = true;
		const runGen = this.#speakGen;
		const sessionGen = this.#sessionGen;
		this.#recomputePhase();

		const status = this.#getStatus();
		const prefs = this.#getPrefs();

		if (status?.tts.available !== true) {
			if (!sharedPlayback.isOwner(this.#owner)) {
				this.#claimPlayback();
			}
			this.#activeTtsBackend = "browser";
			const nextBrowserSentence = () => {
				if (this.#speakGen !== runGen || this.#sessionGen !== sessionGen) return;
				const piece = this.#ttsQueue.shift();
				if (piece === undefined) {
					this.#ttsDraining = false;
					this.#finishSpeaking(runGen);
					return;
				}
				const livePrefs = this.#getPrefs();
				this.#recordSpoken(piece);
				this.spokenCaption = piece;
				this.#onChange();
				if (typeof window === "undefined" || !("speechSynthesis" in window)) {
					nextBrowserSentence();
					return;
				}
				const utt = new SpeechSynthesisUtterance(piece);
				utt.lang = resolveSpeechLang(livePrefs.lang);
				utt.volume = clampVolume(livePrefs.volume);
				const voice = pickBrowserVoice(livePrefs.lang);
				if (voice !== undefined) utt.voice = voice;
				utt.onend = () => nextBrowserSentence();
				utt.onerror = () => nextBrowserSentence();
				window.speechSynthesis.speak(utt);
			};
			nextBrowserSentence();
			return;
		}

		this.#activeTtsBackend = "local";
		void (async () => {
			try {
				if (!sharedPlayback.isOwner(this.#owner)) {
					this.#claimPlayback();
				}
				sharedPlayback.setVolume(prefs.volume);
				const running = await sharedPlayback.ensureRunning();
				if (this.#speakGen !== runGen || this.#sessionGen !== sessionGen) return;
				if (!running) {
					this.#ttsDraining = false;
					this.#ttsQueue = [];
					this.#markAudioBlocked();
					return;
				}
				if (sharedPlayback.context === undefined) {
					this.#ttsDraining = false;
					this.#finishSpeaking(runGen);
					return;
				}

				const chosenVoice = prefs.voiceId || status.tts.defaultVoice;
				const isCancelled = () => this.#speakGen !== runGen || this.#sessionGen !== sessionGen;
				const onSourceEnded = () => {
					if (
						this.#speakGen === runGen &&
						!this.#ttsDraining &&
						this.#ttsQueue.length === 0 &&
						sharedPlayback.activeSourceCount === 0
					) {
						this.#finishSpeaking(runGen);
					}
				};

				while (this.#ttsQueue.length > 0) {
					if (isCancelled()) return;

					let sentence = this.#ttsQueue.shift()!;
					while (
						this.#ttsQueue.length > 0 &&
						sentence.length + 1 + this.#ttsQueue[0]!.length <= MAX_COALESCED_TTS_CHARS
					) {
						sentence = `${sentence} ${this.#ttsQueue.shift()!}`;
					}
					this.#recordSpoken(sentence);
					this.spokenCaption = sentence;
					this.#onChange();

					const controller = new AbortController();
					this.#ttsAbort = controller;
					const res = await this.#fetchFn(VOICE_TTS_PATH, {
						method: "POST",
						headers: { ...this.#headersFn(), "Content-Type": "application/json" },
						body: JSON.stringify({ text: sentence, voice: chosenVoice }),
						signal: controller.signal,
					});
					if (isCancelled()) return;
					if (!res.ok) {
						throw new Error(`Local TTS error (${res.status})`);
					}

					const ok = await streamLocalTtsResponse({
						playback: sharedPlayback,
						owner: this.#owner,
						response: res,
						isCancelled,
						onSourceEnded,
					});
					if (!ok) return;
				}

				if (isCancelled()) return;
				this.#ttsDraining = false;
				if (this.#ttsQueue.length === 0 && sharedPlayback.activeSourceCount === 0) {
					this.#finishSpeaking(runGen);
				}
			} catch (err) {
				if (this.#speakGen !== runGen || this.#sessionGen !== sessionGen) return;
				this.#ttsDraining = false;
				this.#ttsQueue = [];
				sharedPlayback.stopSources(this.#owner);
				this.#reportError(err instanceof Error ? err.message : "Local TTS failed");
				this.#finishSpeaking(runGen);
			}
		})();
	}

	#markAudioBlocked(): void {
		this.#clearToolFillerTimer();
		this.#clearDuckTimer();
		this.#clearBargeInDetector();
		this.#stopSpeaking(false);
		if (this.#bargeIn === "ducked") {
			this.#demoteDuckToPending();
		}
		this.audioBlocked = true;
		this.error = "Audio is blocked — tap the voice orb to enable playback.";
		this.#recomputePhase();
	}

	async #checkContexts(opts?: { readonly skipOpenCapture?: boolean }): Promise<void> {
		if (this.mode !== "realtime") return;
		const gen = this.#sessionGen;
		const contexts = [sharedPlayback.context, this.#micCtx].filter((c): c is AudioContext => c !== undefined);
		for (const ctx of contexts) {
			if (isAudioContextRunning(ctx)) continue;
			let timer: ReturnType<typeof setTimeout> | undefined;
			await Promise.race([
				ctx.resume().catch(() => {}),
				new Promise<void>((resolve) => {
					timer = setTimeout(resolve, RESUME_WAIT_MS);
				}),
			]);
			if (timer !== undefined) clearTimeout(timer);
			if (this.#sessionGen !== gen || this.mode !== "realtime") return;
			if (ctx !== sharedPlayback.context && ctx !== this.#micCtx) continue;
			if (!isAudioContextRunning(ctx)) {
				this.#markAudioBlocked();
				return;
			}
		}
		if (this.#sessionGen !== gen || this.mode !== "realtime") return;
		const wasBlocked = this.audioBlocked;
		if (wasBlocked) {
			this.audioBlocked = false;
			this.error = undefined;
		}
		if (this.#deferredRebind) {
			this.#deferredRebind = false;
			this.rebind();
		}
		if (!opts?.skipOpenCapture && !this.muted && !this.#captureOpened && !this.#capturePending) {
			void this.#openCapture(this.#sessionGen, true);
		}
		if (wasBlocked && !this.audioBlocked) {
			this.#maybeRestartWebSpeech();
			this.#recomputePhase();
		}
	}

	#attachGlobalListeners(): void {
		if (this.#listenersAttached) return;
		this.#listenersAttached = true;
		if (typeof document !== "undefined") {
			document.addEventListener("visibilitychange", this.#onVisibility);
		}
		if (typeof navigator !== "undefined" && typeof navigator.mediaDevices?.addEventListener === "function") {
			navigator.mediaDevices.addEventListener("devicechange", this.#onDevices);
		}
	}

	#detachGlobalListeners(): void {
		if (!this.#listenersAttached) return;
		this.#listenersAttached = false;
		if (typeof document !== "undefined") {
			document.removeEventListener("visibilitychange", this.#onVisibility);
		}
		if (typeof navigator !== "undefined" && typeof navigator.mediaDevices?.removeEventListener === "function") {
			navigator.mediaDevices.removeEventListener("devicechange", this.#onDevices);
		}
	}

	#failDictateWithRetry(message: string, retry: readonly DictateQueueItem[]): void {
		this.#stopInternal(true);
		this.#retryDictate = retry;
		this.error = message;
		this.phase = "error";
		// Keep Retry banner visible until user taps Retry, Dismiss, or starts a new recording.
		this.#onChange();
	}

	#fail(message: string): void {
		this.stop();
		this.error = message;
		this.phase = "error";
		this.#scheduleErrorClear(message);
		this.#onChange();
	}

	#reportError(message: string): void {
		this.error = message;
		this.#scheduleErrorClear(message);
		this.#recomputePhase();
	}

	#scheduleErrorClear(message: string): void {
		if (this.#errorTimer !== undefined) clearTimeout(this.#errorTimer);
		this.#errorTimer = setTimeout(() => {
			if (this.error !== message || this.audioBlocked) return;
			this.error = undefined;
			if (this.phase === "error") this.phase = "off";
			this.#onChange();
		}, ERROR_DISPLAY_MS);
	}

	#recomputePhase(): void {
		if (this.mode === "off") {
			this.phase = this.error !== undefined ? "error" : "off";
		} else if (this.mode === "dictate") {
			this.phase = this.#dictateStopAfterDrain
				? "transcribing"
				: this.#vad.speechActive || (this.#recognition !== undefined && this.caption.length > 0)
					? "hearing"
					: this.#dictateQueueBusy || this.#transcribing
						? "transcribing"
						: "listening";
		} else if (this.#bargeIn === "ducked") {
			this.phase = "hearing";
		} else if (this.#speaking) {
			this.phase = "speaking";
		} else if (this.#vad.speechActive || this.#webSpeechActiveInterim) {
			this.phase = "hearing";
		} else if (this.#transcribing || this.#realtimeQueue.length > 0) {
			this.phase = "transcribing";
		} else if (this.#botWorking) {
			this.phase = "working";
		} else if (this.#botBusy) {
			this.phase = "thinking";
		} else {
			this.phase = "listening";
		}
		if (
			this.mode === "realtime" &&
			this.phase === "working" &&
			!this.audioBlocked &&
			this.#bargeIn === "none" &&
			this.#toolFillerTimer === undefined
		) {
			this.#syncToolNarrator();
		}
		this.#onChange();
	}
}

/** Helper used by `ComposerVoiceControl` to run a Chord action and unwrap `failed` into throws. */
export async function callVoiceAction<T>(run: Action["overlap"], call: (ctx: Context) => Promise<T>): Promise<T> {
	const result = await run(call);
	if (result.kind === "failed") throw new Error(result.error);
	return result.value;
}
