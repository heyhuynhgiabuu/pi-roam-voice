import {
	PlaybackEnvelopeRef,
	pcm16ToFloat32,
	resolveSpeechLang,
	splitEvenPcmBytes,
	type VoiceLang,
} from "../../voice-helpers.ts";
import { clampVolume } from "../voice-prefs.ts";

const INITIAL_PREBUFFER_SEC = 0.16;
const REBUFFER_ON_UNDERRUN_SEC = 0.3;
const MIN_SCHEDULE_CHUNK_SEC = 0.08;
const WATCHDOG_SLACK_MS = 2_000;
const RESUME_WAIT_MS = 1_500;

export function isAudioContextRunning(ctx: AudioContext): boolean {
	return ctx.state === "running";
}

export function pickBrowserVoice(lang: VoiceLang): SpeechSynthesisVoice | undefined {
	if (typeof window === "undefined" || !("speechSynthesis" in window)) return undefined;
	const bcp = resolveSpeechLang(lang);
	const list = window.speechSynthesis.getVoices();
	const prefix = bcp.slice(0, 2).toLowerCase();
	return (
		list.find((v) => v.lang.toLowerCase() === bcp.toLowerCase()) ??
		list.find((v) => v.lang.toLowerCase().startsWith(prefix))
	);
}

function mergeFloat32(parts: readonly Float32Array[], totalLength: number): Float32Array {
	const merged = new Float32Array(totalLength);
	let off = 0;
	for (const part of parts) {
		merged.set(part, off);
		off += part.length;
	}
	return merged;
}

export type SharedPlaybackCallbacks = {
	readonly onLevel?: (level: number) => void;
	readonly onStalled?: () => void;
	readonly onDrained?: () => void;
	readonly onStateRunning?: () => void;
	/** Called when another owner claims the shared playback chain (e.g. Read Aloud vs Realtime Voice). */
	readonly onPreempted?: () => void;
};

/**
 * Single shared playback AudioContext + voice DSP chain across the page.
 * Used by BOTH `ComposerVoiceEngine` and `AnswerFoot` Read-Aloud (as well as voice previews),
 * keeping iOS Safari well below its 4-6 active AudioContext limit and isolating TTS playback
 * from microphone reopen / Bluetooth HFP sample-rate changes.
 */
export class SharedVoicePlayback {
	#ctx: AudioContext | undefined;
	#inputNode: AudioNode | undefined;
	#gainNode: GainNode | undefined;
	#analyser: AnalyserNode | undefined;
	#volume = 1;
	#duckFactor = 1;
	readonly #envelope = new PlaybackEnvelopeRef();
	#owner: symbol | undefined;
	#activeSources = new Set<AudioBufferSourceNode>();
	#nextPlayTime = 0;
	#watchdog: ReturnType<typeof setTimeout> | undefined;
	#ampFrame = 0;
	#onLevel: ((level: number) => void) | undefined;
	#onStalled: (() => void) | undefined;
	#onDrained: (() => void) | undefined;
	#onStateRunning: (() => void) | undefined;
	#onPreempted: (() => void) | undefined;

	get context(): AudioContext | undefined {
		return this.#ctx;
	}

	get activeSourceCount(): number {
		return this.#activeSources.size;
	}

	get nextPlayTime(): number {
		return this.#nextPlayTime;
	}

	get playbackTime(): number {
		return this.#ctx?.currentTime ?? 0;
	}

	get effectiveVolume(): number {
		return this.#volume * this.#duckFactor;
	}

	get duckFactor(): number {
		return this.#duckFactor;
	}

	get envelope(): PlaybackEnvelopeRef {
		return this.#envelope;
	}

	isOwner(owner: symbol): boolean {
		return this.#owner === owner;
	}

	#applyGain(rampMs = 0): void {
		const target = this.#volume * this.#duckFactor;
		if (this.#gainNode === undefined || this.#ctx === undefined) return;
		const now = this.#ctx.currentTime;
		const param = this.#gainNode.gain;
		const current = param.value;
		if (typeof param.cancelScheduledValues === "function") {
			param.cancelScheduledValues(now);
		}
		if (rampMs > 0 && typeof param.linearRampToValueAtTime === "function") {
			param.setValueAtTime(current, now);
			param.linearRampToValueAtTime(target, now + rampMs / 1000);
		} else {
			param.setValueAtTime(target, now);
		}
	}

	setVolume(volume: number): void {
		this.#volume = clampVolume(volume);
		this.#applyGain(0);
	}

	setDuck(owner: symbol, factor: number, rampMs: number): void {
		if (this.#owner !== owner) return;
		this.#duckFactor = Math.max(0, Math.min(1, factor));
		this.#applyGain(rampMs);
	}

	/**
	 * Must be called synchronously inside a user tap BEFORE awaiting getUserMedia or fetch,
	 * otherwise iOS Safari loses transient user activation and suspends playback.
	 */
	unlockSync(volume: number): AudioContext | undefined {
		this.#volume = clampVolume(volume);
		if (this.#ctx?.state === "closed") {
			this.#clearWatchdog();
			if (this.#ampFrame !== 0 && typeof cancelAnimationFrame === "function") {
				cancelAnimationFrame(this.#ampFrame);
				this.#ampFrame = 0;
			}
			for (const source of this.#activeSources) {
				source.onended = null;
			}
			this.#activeSources.clear();
			this.#nextPlayTime = 0;
			this.#duckFactor = 1;
			this.#envelope.reset();
			this.#ctx = undefined;
			this.#inputNode = undefined;
			this.#gainNode = undefined;
			this.#analyser = undefined;
		}
		if (typeof window === "undefined") return undefined;
		const Ctor =
			window.AudioContext ??
			(window as unknown as { readonly webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
		if (Ctor === undefined) return undefined;

		if (this.#ctx === undefined) {
			const ctx = new Ctor();
			const highpass = ctx.createBiquadFilter();
			highpass.type = "highpass";
			highpass.frequency.value = 150;

			const lowpass = ctx.createBiquadFilter();
			lowpass.type = "lowpass";
			lowpass.frequency.value = 7200;

			const presence = ctx.createBiquadFilter();
			presence.type = "peaking";
			presence.frequency.value = 2600;
			presence.Q.value = 0.9;
			presence.gain.value = 3.5;

			const compressor = ctx.createDynamicsCompressor();
			compressor.threshold.value = -24;
			compressor.knee.value = 18;
			compressor.ratio.value = 3;
			compressor.attack.value = 0.006;
			compressor.release.value = 0.12;

			const gain = ctx.createGain();
			gain.gain.value = this.#volume * this.#duckFactor;

			const analyser = ctx.createAnalyser();
			analyser.fftSize = 512;
			analyser.smoothingTimeConstant = 0.55;

			highpass.connect(lowpass);
			lowpass.connect(presence);
			presence.connect(compressor);
			compressor.connect(gain);
			gain.connect(ctx.destination);
			gain.connect(analyser);

			ctx.onstatechange = () => {
				if (isAudioContextRunning(ctx)) {
					this.#onStateRunning?.();
				}
			};

			this.#ctx = ctx;
			this.#inputNode = highpass;
			this.#gainNode = gain;
			this.#analyser = analyser;
		}

		const ctx = this.#ctx;
		this.#applyGain(0);
		if (!isAudioContextRunning(ctx)) {
			void ctx.resume().catch(() => {});
		}
		// One silent sample inside the gesture unlocks iOS Safari media output reliably.
		try {
			const silence = ctx.createBuffer(1, 1, ctx.sampleRate);
			const src = ctx.createBufferSource();
			src.buffer = silence;
			src.connect(ctx.destination);
			src.start(0);
		} catch {
			// Ignore unlock probe failure on restricted runtimes.
		}
		return ctx;
	}

	async ensureRunning(): Promise<boolean> {
		const ctx = this.#ctx;
		if (ctx === undefined) return false;
		if (isAudioContextRunning(ctx)) return true;
		let timer: ReturnType<typeof setTimeout> | undefined;
		await Promise.race([
			ctx.resume().catch(() => {}),
			new Promise<void>((resolve) => {
				timer = setTimeout(resolve, RESUME_WAIT_MS);
			}),
		]);
		if (timer !== undefined) clearTimeout(timer);
		return isAudioContextRunning(ctx);
	}

	claim(owner: symbol, callbacks: SharedPlaybackCallbacks): void {
		if (this.#owner !== undefined && this.#owner !== owner) {
			const prevPreempted = this.#onPreempted;
			this.stopSources(this.#owner);
			this.#owner = undefined;
			this.#onLevel = undefined;
			this.#onStalled = undefined;
			this.#onDrained = undefined;
			this.#onStateRunning = undefined;
			this.#onPreempted = undefined;
			prevPreempted?.();
		}
		this.#owner = owner;
		this.#onLevel = callbacks.onLevel;
		this.#onStalled = callbacks.onStalled;
		this.#onDrained = callbacks.onDrained;
		this.#onStateRunning = callbacks.onStateRunning;
		this.#onPreempted = callbacks.onPreempted;
	}

	startLevelLoop(owner: symbol): void {
		if (this.#owner !== owner || this.#analyser === undefined || typeof requestAnimationFrame !== "function") {
			return;
		}
		if (this.#ampFrame !== 0) return;
		const analyser = this.#analyser;
		const data = new Uint8Array(analyser.fftSize);
		let smoothed = 0;
		const tick = () => {
			if (this.#owner !== owner || this.#activeSources.size === 0) {
				this.#ampFrame = 0;
				this.#onLevel?.(0);
				return;
			}
			analyser.getByteTimeDomainData(data);
			let sum = 0;
			for (let i = 0; i < data.length; i++) {
				const centered = (data[i]! - 128) / 128;
				sum += centered * centered;
			}
			const rms = Math.sqrt(sum / data.length);
			const amp = Math.min(1, rms * 3.4);
			smoothed = smoothed * 0.55 + amp * 0.45;
			this.#onLevel?.(smoothed);
			this.#ampFrame = requestAnimationFrame(tick);
		};
		this.#ampFrame = requestAnimationFrame(tick);
	}

	scheduleBuffer(owner: symbol, audioBuffer: AudioBuffer, onEnded: () => void): boolean {
		const ctx = this.#ctx;
		const input = this.#inputNode;
		if (this.#owner !== owner || ctx === undefined || input === undefined) return false;
		const source = ctx.createBufferSource();
		source.buffer = audioBuffer;
		source.connect(input);
		const startAt = Math.max(ctx.currentTime + 0.02, this.#nextPlayTime);
		this.#nextPlayTime = startAt + audioBuffer.duration;
		this.#envelope.prune(ctx.currentTime);
		this.#envelope.pushPcm(audioBuffer.getChannelData(0), audioBuffer.sampleRate, startAt, 1);
		this.#activeSources.add(source);
		source.onended = () => {
			source.disconnect();
			this.#activeSources.delete(source);
			if (this.#activeSources.size === 0) {
				this.#clearWatchdog();
			}
			onEnded();
		};
		source.start(startAt);
		this.startLevelLoop(owner);
		this.#armWatchdog(owner, ctx);
		return true;
	}

	stopSources(owner: symbol): void {
		if (this.#owner !== owner) return;
		this.#clearWatchdog();
		if (this.#ampFrame !== 0 && typeof cancelAnimationFrame === "function") {
			cancelAnimationFrame(this.#ampFrame);
			this.#ampFrame = 0;
		}
		for (const source of this.#activeSources) {
			source.onended = null;
			try {
				source.stop();
				source.disconnect();
			} catch {
				// Ignore already stopped buffer source.
			}
		}
		this.#activeSources.clear();
		this.#nextPlayTime = 0;
		this.#duckFactor = 1;
		this.#applyGain(0);
		if (this.#ctx !== undefined) this.#envelope.truncateFrom(this.#ctx.currentTime);
		else this.#envelope.reset();
		this.#onLevel?.(0);
	}

	releaseOwner(owner: symbol): void {
		if (this.#owner !== owner) return;
		this.stopSources(owner);
		this.#duckFactor = 1;
		this.#envelope.reset();
		this.#owner = undefined;
		this.#onLevel = undefined;
		this.#onStalled = undefined;
		this.#onDrained = undefined;
		this.#onStateRunning = undefined;
		this.#onPreempted = undefined;
	}

	#clearWatchdog(): void {
		if (this.#watchdog !== undefined) {
			clearTimeout(this.#watchdog);
			this.#watchdog = undefined;
		}
	}

	#armWatchdog(owner: symbol, ctx: AudioContext): void {
		this.#clearWatchdog();
		const remainingMs = Math.max(0, (this.#nextPlayTime - ctx.currentTime) * 1000);
		this.#watchdog = setTimeout(() => {
			if (this.#owner !== owner || this.#activeSources.size === 0) return;
			this.stopSources(owner);
			if (!isAudioContextRunning(ctx)) {
				this.#onStalled?.();
			} else {
				this.#onDrained?.();
			}
		}, remainingMs + WATCHDOG_SLACK_MS);
	}
}

export const sharedPlayback = new SharedVoicePlayback();

/**
 * Streams a local TTS HTTP response (`pcm_s16le` or encoded audio like MP3) into `playback`
 * for `owner`, checking `isCancelled()` before every chunk and buffer schedule.
 */
export async function streamLocalTtsResponse(opts: {
	readonly playback: SharedVoicePlayback;
	readonly owner: symbol;
	readonly response: Response;
	readonly isCancelled: () => boolean;
	readonly onSourceEnded: () => void;
}): Promise<boolean> {
	const { playback, owner, response, isCancelled, onSourceEnded } = opts;
	const ctx = playback.context;
	if (ctx === undefined || isCancelled()) return false;

	const format = response.headers.get("X-Audio-Format");
	if (format === "pcm_s16le" && response.body !== null) {
		const sr = Number(response.headers.get("X-Sample-Rate") ?? "24000") || 24000;
		const reader = response.body.getReader();
		let pendingByte: Uint8Array | null = null;
		const pendingParts: Float32Array[] = [];
		let pendingCount = 0;

		const minScheduleSamples = Math.floor(sr * MIN_SCHEDULE_CHUNK_SEC);
		const initialPrebufferSamples = Math.floor(sr * INITIAL_PREBUFFER_SEC);
		const rebufferSamples = Math.floor(sr * REBUFFER_ON_UNDERRUN_SEC);
		let targetSamples =
			playback.nextPlayTime - ctx.currentTime >= INITIAL_PREBUFFER_SEC ? minScheduleSamples : initialPrebufferSamples;

		const flushPending = (): boolean => {
			if (isCancelled()) return false;
			if (pendingCount === 0) return true;
			const merged = mergeFloat32(pendingParts, pendingCount);
			pendingParts.length = 0;
			pendingCount = 0;
			const audioBuffer = ctx.createBuffer(1, merged.length, sr);
			audioBuffer.copyToChannel(new Float32Array(merged), 0);
			return playback.scheduleBuffer(owner, audioBuffer, onSourceEnded);
		};

		while (true) {
			const { done, value } = await reader.read();
			if (isCancelled()) {
				void reader.cancel().catch(() => {});
				return false;
			}
			if (done) break;
			if (value === undefined || value.byteLength === 0) continue;
			const split = splitEvenPcmBytes(value, pendingByte);
			pendingByte = split.pendingByte;
			if (split.even.byteLength === 0) continue;

			if (
				targetSamples === minScheduleSamples &&
				playback.nextPlayTime > 0 &&
				ctx.currentTime >= playback.nextPlayTime - 0.015
			) {
				targetSamples = rebufferSamples;
			}

			const samples = pcm16ToFloat32(split.even);
			pendingParts.push(samples);
			pendingCount += samples.length;
			if (pendingCount >= targetSamples) {
				if (!flushPending()) {
					void reader.cancel().catch(() => {});
					return false;
				}
				targetSamples = minScheduleSamples;
			}
		}

		if (pendingCount > 0 && !flushPending()) {
			return false;
		}
		return !isCancelled();
	}

	const raw = await response.arrayBuffer();
	if (isCancelled()) return false;
	const audioBuffer = await ctx.decodeAudioData(raw.slice(0));
	if (isCancelled()) return false;
	return playback.scheduleBuffer(owner, audioBuffer, onSourceEnded);
}
