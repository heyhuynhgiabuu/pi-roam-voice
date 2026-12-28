import type { SessionId } from "@earendil-works/pi-roam/v1";
import { VOICE_TTS_PATH } from "../../contract.ts";
import { chunkSpeechText, resolveSpeechLang, stripMarkdownForSpeech } from "../../voice-helpers.ts";
import { clampVolume, signedInHeaders, type VoicePreferences, type VoiceStatus } from "../voice-prefs.ts";
import { pickBrowserVoice, type SharedVoicePlayback, sharedPlayback, streamLocalTtsResponse } from "./playback.ts";
import { voiceEngineRegistry } from "./registry.ts";

const READ_ALOUD_CHUNK_CHARS = 240;

export type SessionHostElementLike = {
	closest(selector: string): { getAttribute(name: string): string | null } | null;
};

/** Resolves the enclosing session id from `[data-coding-session]`, returning `undefined` if absent. */
export function resolveSessionIdFromElement(el: SessionHostElementLike | null | undefined): SessionId | undefined {
	const raw = el?.closest("[data-coding-session]")?.getAttribute("data-coding-session")?.trim();
	return raw && raw.length > 0 ? (raw as SessionId) : undefined;
}

export type AnswerReadAloudDeps = {
	readonly playback?: SharedVoicePlayback;
	readonly stopActiveVoice?: () => void;
	readonly fetchFn?: typeof fetch;
	readonly headersFn?: () => Record<string, string>;
};

export type AnswerReadAloudRequest = {
	readonly markdown: string;
	readonly prefs: VoicePreferences;
	readonly status: VoiceStatus | undefined;
};

/**
 * Self-contained single-answer Read-Aloud player backed by `sharedPlayback` (with browser
 * `speechSynthesis` fallback). Synchronously unlocks audio inside the user click gesture
 * and stops any active Realtime Voice call before reading.
 */
export class AnswerReadAloudPlayer {
	readonly #owner = Symbol("answer-read-aloud");
	readonly #onChange: () => void;
	readonly #playback: SharedVoicePlayback;
	readonly #stopActiveVoice: () => void;
	readonly #fetchFn: typeof fetch;
	readonly #headersFn: () => Record<string, string>;

	#playing = false;
	#runGen = 0;
	#draining = false;
	#browserSpeechActive = false;
	#abort: AbortController | undefined;

	constructor(onChange: () => void, deps?: AnswerReadAloudDeps) {
		this.#onChange = onChange;
		this.#playback = deps?.playback ?? sharedPlayback;
		this.#stopActiveVoice = deps?.stopActiveVoice ?? (() => voiceEngineRegistry.stopAllExcept(undefined));
		this.#fetchFn = deps?.fetchFn ?? ((input, init) => fetch(input, init));
		this.#headersFn = deps?.headersFn ?? signedInHeaders;
	}

	get playing(): boolean {
		return this.#playing;
	}

	toggle(req: AnswerReadAloudRequest): boolean {
		if (this.#playing) {
			this.stop();
			return false;
		}
		return this.start(req);
	}

	start(req: AnswerReadAloudRequest): boolean {
		const clean = stripMarkdownForSpeech(req.markdown);
		const chunks = chunkSpeechText(clean, READ_ALOUD_CHUNK_CHARS);
		if (chunks.length === 0) return false;

		// Synchronously unlock playback inside the click handler (iOS Safari user-activation requirement)
		// and stop any running Realtime Voice call before claiming playback ownership.
		this.#playback.unlockSync(req.prefs.volume);
		this.#stopActiveVoice();

		const runGen = ++this.#runGen;
		if (this.#abort !== undefined) {
			this.#abort.abort();
			this.#abort = undefined;
		}

		this.#playing = true;
		this.#draining = true;
		this.#playback.claim(this.#owner, {
			onPreempted: () => {
				if (this.#runGen === runGen) {
					this.#cleanupPreempted();
				}
			},
			onDrained: () => {
				if (this.#runGen === runGen && !this.#draining) {
					this.#finish(runGen);
				}
			},
			onStalled: () => {
				if (this.#runGen === runGen) {
					this.stop();
				}
			},
		});
		this.#cancelBrowserSpeech();
		this.#onChange();

		if (req.status?.tts.available === true) {
			void this.#playLocalChunks(chunks, req, runGen);
		} else {
			this.#playBrowserChunks(chunks, req.prefs, runGen);
		}
		return true;
	}

	stop(): void {
		this.#runGen += 1;
		this.#draining = false;
		if (this.#abort !== undefined) {
			this.#abort.abort();
			this.#abort = undefined;
		}
		this.#playback.releaseOwner(this.#owner);
		this.#cancelBrowserSpeech();
		if (this.#playing) {
			this.#playing = false;
			this.#onChange();
		}
	}

	#cleanupPreempted(): void {
		this.#runGen += 1;
		this.#draining = false;
		if (this.#abort !== undefined) {
			this.#abort.abort();
			this.#abort = undefined;
		}
		this.#cancelBrowserSpeech();
		if (this.#playing) {
			this.#playing = false;
			this.#onChange();
		}
	}

	#finish(runGen: number): void {
		if (this.#runGen !== runGen) return;
		this.#draining = false;
		this.#browserSpeechActive = false;
		this.#playback.releaseOwner(this.#owner);
		if (this.#playing) {
			this.#playing = false;
			this.#onChange();
		}
	}

	#cancelBrowserSpeech(): void {
		if (!this.#browserSpeechActive) return;
		this.#browserSpeechActive = false;
		if (typeof window !== "undefined" && "speechSynthesis" in window) {
			window.speechSynthesis.cancel();
		}
	}

	#playBrowserChunks(chunks: readonly string[], prefs: VoicePreferences, runGen: number): void {
		if (typeof window !== "undefined" && "speechSynthesis" in window) {
			// Safe here: sharedPlayback.claim() already preempted any prior owner before start() entered this path.
			window.speechSynthesis.cancel();
		}
		const queue = [...chunks];
		const speakNext = () => {
			if (this.#runGen !== runGen) return;
			const piece = queue.shift();
			if (piece === undefined) {
				this.#finish(runGen);
				return;
			}
			if (typeof window === "undefined" || !("speechSynthesis" in window)) {
				this.#finish(runGen);
				return;
			}
			const utt = new SpeechSynthesisUtterance(piece);
			utt.lang = resolveSpeechLang(prefs.lang);
			utt.volume = clampVolume(prefs.volume);
			const browserVoice = pickBrowserVoice(prefs.lang);
			if (browserVoice !== undefined) utt.voice = browserVoice;
			utt.onend = () => {
				if (this.#runGen !== runGen) return;
				this.#browserSpeechActive = false;
				speakNext();
			};
			utt.onerror = () => {
				if (this.#runGen !== runGen) return;
				this.#browserSpeechActive = false;
				speakNext();
			};
			this.#browserSpeechActive = true;
			window.speechSynthesis.speak(utt);
		};
		speakNext();
	}

	async #playLocalChunks(chunks: readonly string[], req: AnswerReadAloudRequest, runGen: number): Promise<void> {
		const isCancelled = () => this.#runGen !== runGen;
		const onSourceEnded = () => {
			if (!isCancelled() && !this.#draining && this.#playback.activeSourceCount === 0) {
				this.#finish(runGen);
			}
		};

		let scheduledAny = false;
		let index = 0;
		try {
			this.#playback.setVolume(req.prefs.volume);
			const running = await this.#playback.ensureRunning();
			if (isCancelled()) return;
			if (!running || this.#playback.context === undefined) {
				this.#playBrowserChunks(chunks, req.prefs, runGen);
				return;
			}

			const voice = req.prefs.voiceId || req.status?.tts.defaultVoice || "";
			for (; index < chunks.length; index++) {
				if (isCancelled()) return;
				const controller = new AbortController();
				this.#abort = controller;
				const res = await this.#fetchFn(VOICE_TTS_PATH, {
					method: "POST",
					headers: { ...this.#headersFn(), "Content-Type": "application/json" },
					body: JSON.stringify({ text: chunks[index]!, voice }),
					signal: controller.signal,
				});
				if (isCancelled()) return;
				if (!res.ok) throw new Error(`Local TTS error (${res.status})`);
				const ok = await streamLocalTtsResponse({
					playback: this.#playback,
					owner: this.#owner,
					response: res,
					isCancelled,
					onSourceEnded,
				});
				if (!ok) return;
				scheduledAny = true;
			}

			if (isCancelled()) return;
			this.#draining = false;
			if (this.#playback.activeSourceCount === 0) {
				this.#finish(runGen);
			}
		} catch {
			if (isCancelled()) return;
			this.#abort = undefined;
			if (!scheduledAny) {
				this.#playback.stopSources(this.#owner);
				this.#playBrowserChunks(chunks.slice(index), req.prefs, runGen);
				return;
			}
			this.stop();
		} finally {
			if (this.#runGen === runGen) {
				this.#abort = undefined;
			}
		}
	}
}
