import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { messages } from "../messages.ts";
import { ComposerVoiceEngine } from "../web/voice/engine.ts";
import {
	clearAllSessionVoicePhases,
	extractSessionFromVoiceKey,
	installPhaseBridge,
	publishSessionVoicePhase,
	VOICE_PHASE_EVENT,
	type WorkVoicePhaseEventDetail,
} from "../web/voice/phase-bridge.ts";
import { SharedVoicePlayback, sharedPlayback, streamLocalTtsResponse } from "../web/voice/playback.ts";
import { AnswerReadAloudPlayer, resolveSessionIdFromElement } from "../web/voice/read-aloud.ts";
import { composerVoiceKey, voiceEngineRegistry } from "../web/voice/registry.ts";
import { encodePcm16ChunksToWav, Pcm16kResampler, resampleToWav16k } from "../web/voice/resampler.ts";
import { ScreenWakeLock, type WakeLockSentinelLike } from "../web/voice/wake-lock.ts";
import {
	readVoicePreferencesSync,
	sessionLangKey,
	sessionVoiceChoiceKey,
	type VoicePreferences,
	type VoiceStatus,
} from "../web/voice-prefs.ts";
import { SessionVoiceSettings } from "../web/web-plugin.ts";

function installFakeWindow(): {
	readonly listeners: Map<string, Set<(event: unknown) => void>>;
	readonly dispatched: CustomEvent<WorkVoicePhaseEventDetail>[];
	readonly restore: () => void;
} {
	const prevWindow = (globalThis as Record<string, unknown>).window;
	const listeners = new Map<string, Set<(event: unknown) => void>>();
	const dispatched: CustomEvent<WorkVoicePhaseEventDetail>[] = [];
	const fakeWindow = {
		addEventListener(type: string, fn: (event: unknown) => void) {
			const set = listeners.get(type) ?? new Set();
			set.add(fn);
			listeners.set(type, set);
		},
		removeEventListener(type: string, fn: (event: unknown) => void) {
			listeners.get(type)?.delete(fn);
		},
		dispatchEvent(event: Event) {
			if (event instanceof CustomEvent) {
				dispatched.push(event as CustomEvent<WorkVoicePhaseEventDetail>);
			}
			for (const fn of listeners.get(event.type) ?? []) fn(event);
			return true;
		},
	};
	(globalThis as Record<string, unknown>).window = fakeWindow;
	return {
		listeners,
		dispatched,
		restore: () => {
			if (prevWindow === undefined) delete (globalThis as Record<string, unknown>).window;
			else (globalThis as Record<string, unknown>).window = prevWindow;
		},
	};
}

function makeFakeAudioContextClass() {
	let created = 0;
	const scheduledBuffers: { readonly length: number; readonly sampleRate: number }[] = [];
	const activeEndCallbacks: (() => void)[] = [];

	class FakeAudioContext {
		state: AudioContextState = "running";
		currentTime = 1.0;
		sampleRate = 24_000;
		destination = {};
		onstatechange: (() => void) | null = null;
		constructor() {
			created += 1;
		}
		resume = async () => {
			this.state = "running";
		};
		createBiquadFilter() {
			return { type: "", frequency: { value: 0 }, Q: { value: 0 }, gain: { value: 0 }, connect() {} };
		}
		createDynamicsCompressor() {
			return {
				threshold: { value: 0 },
				knee: { value: 0 },
				ratio: { value: 0 },
				attack: { value: 0 },
				release: { value: 0 },
				connect() {},
			};
		}
		createGain() {
			return {
				gain: {
					value: 1,
					setValueAtTime(v: number) {
						this.value = v;
					},
					linearRampToValueAtTime(v: number) {
						this.value = v;
					},
					cancelScheduledValues() {},
				},
				connect() {},
			};
		}
		createAnalyser() {
			return { fftSize: 512, smoothingTimeConstant: 0.5, getByteTimeDomainData() {}, connect() {} };
		}
		createBuffer(_channels: number, length: number, sampleRate: number) {
			const data = new Float32Array(length);
			return {
				length,
				sampleRate,
				duration: length / sampleRate,
				copyToChannel(src: Float32Array) {
					data.set(src.subarray(0, length));
				},
				getChannelData() {
					return data;
				},
			};
		}
		createBufferSource() {
			const src = {
				buffer: null as { readonly length: number; readonly sampleRate: number } | null,
				onended: null as (() => void) | null,
				connect() {},
				disconnect() {},
				start() {
					if (src.buffer !== null && src.buffer.length > 1) {
						scheduledBuffers.push({ length: src.buffer.length, sampleRate: src.buffer.sampleRate });
						activeEndCallbacks.push(() => src.onended?.());
					}
				},
				stop() {},
			};
			return src;
		}
		decodeAudioData = async (raw: ArrayBuffer) => {
			return this.createBuffer(1, Math.max(2, raw.byteLength), 24_000);
		};
	}

	return {
		FakeAudioContext,
		getCreated: () => created,
		scheduledBuffers,
		drainAll: () => {
			while (activeEndCallbacks.length > 0) {
				activeEndCallbacks.shift()!();
			}
		},
	};
}

describe("Pcm16kResampler (stateful fractional resampling)", () => {
	it("resamples 48kHz across 1024-sample frames continuously with exact sample count and zero clicks", () => {
		const totalIn = 3072; // 3 x 1024 samples @ 48 kHz = 64 ms -> exactly 1024 samples @ 16 kHz
		const full = new Float32Array(totalIn);
		for (let i = 0; i < totalIn; i++) {
			full[i] = 0.6 * Math.sin((2 * Math.PI * 440 * i) / 48_000);
		}

		const streaming = new Pcm16kResampler(48_000);
		const parts: Int16Array[] = [];
		for (let off = 0; off < totalIn; off += 1024) {
			parts.push(streaming.push(full.subarray(off, off + 1024)));
		}
		const tail = streaming.flush();
		assert.equal(tail.length, 0);

		const merged = new Int16Array(parts.reduce((acc, p) => acc + p.length, 0));
		let pos = 0;
		for (const p of parts) {
			merged.set(p, pos);
			pos += p.length;
		}
		assert.equal(merged.length, 1024, "3072 samples at 48kHz must yield exactly 1024 samples at 16kHz");

		const oneShot = new Pcm16kResampler(48_000).push(full);
		assert.equal(oneShot.length, 1024);
		for (let i = 0; i < 1024; i++) {
			assert.equal(merged[i], oneShot[i], `sample mismatch at ${i} (boundary seam leak)`);
		}
	});

	it("resamples 44.1kHz across 1024-sample frames without frame-boundary clicks", () => {
		const totalIn = 1024 * 12; // ~278ms @ 44.1 kHz
		const full = new Float32Array(totalIn);
		for (let i = 0; i < totalIn; i++) {
			full[i] = 0.5 * Math.sin((2 * Math.PI * 440 * i) / 44_100);
		}

		const streaming = new Pcm16kResampler(44_100);
		const chunks: Int16Array[] = [];
		for (let off = 0; off < totalIn; off += 1024) {
			chunks.push(streaming.push(full.subarray(off, off + 1024)));
		}
		const streamed = new Int16Array(chunks.reduce((acc, c) => acc + c.length, 0));
		let off = 0;
		for (const c of chunks) {
			streamed.set(c, off);
			off += c.length;
		}

		const oneShot = new Pcm16kResampler(44_100).push(full);
		assert.equal(streamed.length, oneShot.length);

		let maxErr = 0;
		for (let i = 0; i < streamed.length; i++) {
			maxErr = Math.max(maxErr, Math.abs(streamed[i]! - oneShot[i]!));
		}
		assert.ok(maxErr <= 1, `44.1kHz streaming vs one-shot max error must be <= 1 LSB, got ${maxErr}`);

		// Verify smooth wave derivative everywhere (no 23.2ms boundary click spike)
		let maxStep = 0;
		for (let i = 1; i < streamed.length; i++) {
			maxStep = Math.max(maxStep, Math.abs(streamed[i]! - streamed[i - 1]!));
		}
		// 440 Hz sine at 16 kHz with amp 0.5*32767 (~16384) has theoretical max step ~2830 LSB
		assert.ok(maxStep < 3200, `unexpected boundary click spike: max adjacent diff = ${maxStep}`);
	});

	it("supports 16kHz pass-through, 8kHz upsampling, reset(), and valid RIFF/WAVE encoding", () => {
		const input16k = new Float32Array([0, 0.5, -0.5, 1, -1]);
		const r16 = new Pcm16kResampler(16_000);
		const out16 = r16.push(input16k);
		assert.deepEqual([...out16], [0, 16384, -16384, 32767, -32768]);

		// Upsampling 8kHz -> 16kHz interpolates midpoints smoothly
		const r8 = new Pcm16kResampler(8_000);
		const out8 = r8.push(new Float32Array([0, 0.5, 1.0]));
		assert.ok(out8.length >= 4);
		assert.equal(out8[0], 0);
		assert.ok(Math.abs(out8[1]! - 8192) <= 2);

		r8.reset(48_000);
		assert.equal(r8.inputSampleRate, 48_000);

		const wav = resampleToWav16k([new Float32Array(1024).fill(0.25), new Float32Array(1024).fill(0.25)], 48_000);
		assert.equal(String.fromCharCode(wav[0]!, wav[1]!, wav[2]!, wav[3]!), "RIFF");
		assert.equal(String.fromCharCode(wav[8]!, wav[9]!, wav[10]!, wav[11]!), "WAVE");
		const view = new DataView(wav.buffer, wav.byteOffset, wav.byteLength);
		assert.equal(view.getUint32(24, true), 16_000);
		assert.equal(view.getUint16(22, true), 1);
		assert.equal(view.getUint16(34, true), 16);

		const emptyWav = encodePcm16ChunksToWav([]);
		assert.equal(emptyWav.byteLength, 44);
	});

	it("matches one-shot upsampling identically for 11025 Hz -> 16000 Hz split (3 + 1 samples)", () => {
		const input = new Float32Array([0.1, 0.4, -0.2, 0.7]);

		const oneShot = new Pcm16kResampler(11_025);
		const oneShotPush = oneShot.push(input);
		const oneShotFlush = oneShot.flush();
		const expected = [...oneShotPush, ...oneShotFlush];

		const split = new Pcm16kResampler(11_025);
		const partA = split.push(input.subarray(0, 3));
		const partB = split.push(input.subarray(3, 4));
		const splitFlush = split.flush();
		const actual = [...partA, ...partB, ...splitFlush];

		assert.deepEqual(actual, expected);
	});
});

describe("ScreenWakeLock helper", () => {
	it("acquires on start, re-acquires on visibilitychange while active, releases cleanly, and ignores unsupported/rejected calls", async () => {
		let requestCount = 0;
		let releaseCount = 0;
		let visibilityState = "visible";
		const visListeners = new Set<() => void>();
		const sentinels: { released: boolean }[] = [];

		const wakeLock = new ScreenWakeLock({
			navigator: {
				wakeLock: {
					request: async (type) => {
						assert.equal(type, "screen");
						requestCount += 1;
						const s = {
							released: false,
							release: async () => {
								if (!s.released) {
									s.released = true;
									releaseCount += 1;
								}
							},
						};
						sentinels.push(s);
						return s;
					},
				},
			},
			document: {
				get visibilityState() {
					return visibilityState;
				},
				addEventListener: (_type, fn) => {
					visListeners.add(fn);
				},
				removeEventListener: (_type, fn) => {
					visListeners.delete(fn);
				},
			},
		});

		await wakeLock.acquire();
		assert.equal(wakeLock.active, true);
		assert.equal(wakeLock.held, true);
		assert.equal(requestCount, 1);

		// Calling acquire again while already held is a no-op
		await wakeLock.acquire();
		assert.equal(requestCount, 1);

		// OS drops sentinel when tab backgrounds; returning to visible re-acquires automatically
		visibilityState = "hidden";
		sentinels[0]!.released = true;
		for (const fn of visListeners) fn();
		assert.equal(requestCount, 1, "must not re-acquire while hidden");

		visibilityState = "visible";
		for (const fn of visListeners) fn();
		await new Promise((r) => setTimeout(r, 10));
		assert.equal(requestCount, 2, "must re-acquire on visibilitychange -> visible");

		// Release detaches listener and releases active sentinel
		wakeLock.release();
		assert.equal(wakeLock.active, false);
		assert.equal(visListeners.size, 0);
		assert.equal(releaseCount, 1);

		// Release while request() is still pending immediately releases the late sentinel
		let resolveLate!: (s: WakeLockSentinelLike) => void;
		let lateReleased = false;
		const lateLock = new ScreenWakeLock({
			navigator: {
				wakeLock: {
					request: () =>
						new Promise<WakeLockSentinelLike>((resolve) => {
							resolveLate = resolve;
						}),
				},
			},
			document: {
				visibilityState: "visible",
				addEventListener() {},
				removeEventListener() {},
			},
		});
		const pending = lateLock.acquire();
		lateLock.dispose();
		resolveLate({
			released: false,
			release: async () => {
				lateReleased = true;
			},
		});
		await pending;
		assert.equal(lateReleased, true, "sentinel granted after release() must be released immediately");

		// Unsupported & rejected wakeLock calls never throw
		const unsupported = new ScreenWakeLock({ navigator: {}, document: undefined });
		await unsupported.acquire();
		unsupported.release();

		const rejecting = new ScreenWakeLock({
			navigator: {
				wakeLock: {
					request: async () => {
						throw new Error("Low battery");
					},
				},
			},
		});
		await rejecting.acquire();
		assert.equal(rejecting.held, false);
		rejecting.release();
	});

	it("allows acquire -> release -> acquire while the first wakeLock request is still pending", async () => {
		const resolvers: ((s: WakeLockSentinelLike) => void)[] = [];
		const released: number[] = [];

		const wakeLock = new ScreenWakeLock({
			navigator: {
				wakeLock: {
					request: () =>
						new Promise<WakeLockSentinelLike>((resolve) => {
							resolvers.push(resolve);
						}),
				},
			},
			document: {
				visibilityState: "visible",
				addEventListener() {},
				removeEventListener() {},
			},
		});

		const firstAcquire = wakeLock.acquire();
		assert.equal(resolvers.length, 1);

		wakeLock.release();
		const secondAcquire = wakeLock.acquire();
		assert.equal(resolvers.length, 2, "second acquire must not be blocked by stale in-flight gen");

		const sentinel1: WakeLockSentinelLike = {
			released: false,
			release: async () => {
				released.push(1);
			},
		};
		const sentinel2: WakeLockSentinelLike = {
			released: false,
			release: async () => {
				released.push(2);
			},
		};

		resolvers[1]!(sentinel2);
		await secondAcquire;
		assert.equal(wakeLock.held, true);

		resolvers[0]!(sentinel1);
		await firstAcquire;
		assert.deepEqual(released, [1], "stale first sentinel must be released without dropping active second sentinel");
		assert.equal(wakeLock.held, true);

		wakeLock.release();
		assert.deepEqual(released, [1, 2]);
	});
});

describe("phase-bridge & VoiceEngineRegistry integration", () => {
	it("exposes frozen globalThis.__piWorkVoiceState, dispatches work.voice:phase, and clears on stop/unmount/pagehide", () => {
		const env = installFakeWindow();
		try {
			const bridge = installPhaseBridge();
			assert.equal(bridge.version, 1);
			assert.equal(Object.isFrozen(bridge), true);
			assert.equal(globalThis.__piWorkVoiceState, bridge);
			assert.equal(extractSessionFromVoiceKey("s-1#1"), "s-1");
			assert.equal(extractSessionFromVoiceKey("__composer_draft__"), undefined);

			const makeEngine = () =>
				new ComposerVoiceEngine(
					() => undefined,
					() => ({ lang: "auto", volume: 1, micDeviceId: "", voiceId: "" }),
					() => ({
						tts: { available: false, provider: null, defaultVoice: "", voices: [] },
						stt: { available: true, model: "cohere" },
					}),
					() => voiceEngineRegistry.notify(),
					{ openCapture: () => {} },
				);

			const key = composerVoiceKey("sess-bridge", "1");
			const engine = makeEngine();
			const unregister = voiceEngineRegistry.register(key, engine);
			assert.equal(bridge.getPhase("sess-bridge"), undefined);
			assert.equal(env.dispatched.length, 0);

			// Starting realtime publishes listening and dispatches CustomEvent
			engine.toggleRealtime();
			assert.equal(bridge.getPhase("sess-bridge"), "listening");
			assert.equal(env.dispatched.length, 1);
			assert.equal(env.dispatched[0]!.type, VOICE_PHASE_EVENT);
			assert.deepEqual(env.dispatched[0]!.detail, { session: "sess-bridge", phase: "listening" });

			// Duplicate notify with same phase does NOT dispatch duplicate event
			voiceEngineRegistry.notify();
			assert.equal(env.dispatched.length, 1);

			// Stop clears entry and dispatches phase: undefined
			engine.stop();
			assert.equal(bridge.getPhase("sess-bridge"), undefined);
			assert.equal(env.dispatched.length, 2);
			assert.deepEqual(env.dispatched[1]!.detail, { session: "sess-bridge", phase: undefined });

			// Unmount while active also clears entry cleanly
			engine.toggleRealtime();
			assert.equal(bridge.getPhase("sess-bridge"), "listening");
			unregister();
			assert.equal(bridge.getPhase("sess-bridge"), undefined);
			assert.deepEqual(env.dispatched.at(-1)?.detail, { session: "sess-bridge", phase: undefined });

			// Firing window pagehide clears all active phases so mascots never stick active
			publishSessionVoicePhase("sess-pagehide", "speaking");
			assert.equal(bridge.getPhase("sess-pagehide"), "speaking");
			window.dispatchEvent(new Event("pagehide"));
			assert.equal(bridge.getPhase("sess-pagehide"), undefined);
			assert.deepEqual(env.dispatched.at(-1)?.detail, { session: "sess-pagehide", phase: undefined });
		} finally {
			clearAllSessionVoicePhases();
			env.restore();
		}
	});
});

describe("SessionVoiceSettings token, per-session prefs, and translations", () => {
	it("exports SessionVoiceSettings token with exact component name work.voice.session-settings", () => {
		assert.equal(SessionVoiceSettings.name, "work.voice.session-settings");
	});

	it("isolates per-session lang in localStorage and falls back to legacy work.bots.voice.* keys", () => {
		const prevStorage = (globalThis as Record<string, unknown>).localStorage;
		const store = new Map<string, string>();
		(globalThis as Record<string, unknown>).localStorage = {
			getItem: (k: string) => store.get(k) ?? null,
			setItem: (k: string, v: string) => {
				store.set(k, v);
			},
			removeItem: (k: string) => {
				store.delete(k);
			},
		};
		try {
			// Legacy work.bots.voice.* keys work as initial fallback
			store.set("work.bots.voice.volume", "0.65");
			store.set("work.bots.voice.micDeviceId", "usb-mic-1");
			store.set("work.bots.voice.defaultVoice", "Hải Đăng");
			store.set("work.bots.voice.lang", "vi-VN");

			const globalPrefs = readVoicePreferencesSync(undefined);
			assert.equal(globalPrefs.volume, 0.65);
			assert.equal(globalPrefs.micDeviceId, "usb-mic-1");
			assert.equal(globalPrefs.voiceId, "Hải Đăng");
			assert.equal(globalPrefs.lang, "vi-VN");

			// Per-session lang override for English Tutor NEVER affects Kitchen Chef
			store.set(sessionLangKey("english-tutor"), "en-US");
			store.set(sessionVoiceChoiceKey("english-tutor"), "en-US-JennyNeural");

			const tutorPrefs = readVoicePreferencesSync("english-tutor");
			const kitchenPrefs = readVoicePreferencesSync("kitchen-chef");
			assert.equal(tutorPrefs.lang, "en-US");
			assert.equal(tutorPrefs.voiceId, "en-US-JennyNeural");
			assert.equal(kitchenPrefs.lang, "vi-VN");
			assert.equal(kitchenPrefs.voiceId, "Hải Đăng");

			// New work.voice.* global keys override legacy work.bots.voice.*
			store.set("work.voice.volume", "0.9");
			assert.equal(readVoicePreferencesSync(undefined).volume, 0.9);
		} finally {
			if (prevStorage === undefined) delete (globalThis as Record<string, unknown>).localStorage;
			else (globalThis as Record<string, unknown>).localStorage = prevStorage;
		}
	});

	it("keeps en and vi translation keys in 1:1 parity", () => {
		const enEntry = messages.translations.find((tr) => tr.locale === "en");
		const viEntry = messages.translations.find((tr) => tr.locale === "vi");
		assert.ok(enEntry !== undefined, "en translation catalog must exist");
		assert.ok(viEntry !== undefined, "vi translation catalog must exist");
		const enKeys = Object.keys(enEntry.messages).sort();
		const viKeys = Object.keys(viEntry.messages).sort();
		assert.deepEqual(enKeys, viKeys);
		for (const key of enKeys) {
			assert.ok(String(enEntry.messages[key] ?? "").length > 0);
			assert.ok(String(viEntry.messages[key] ?? "").length > 0);
		}
	});
});

describe("AnswerFoot Read-Aloud helper", () => {
	it("resolves enclosing session from [data-coding-session] and falls back to undefined", () => {
		const found = resolveSessionIdFromElement({
			closest(selector: string) {
				assert.equal(selector, "[data-coding-session]");
				return {
					getAttribute(name: string) {
						return name === "data-coding-session" ? "sess-42" : null;
					},
				};
			},
		});
		assert.equal(found, "sess-42");

		const missing = resolveSessionIdFromElement({
			closest() {
				return null;
			},
		});
		assert.equal(missing, undefined);
		assert.equal(resolveSessionIdFromElement(null), undefined);
	});

	it("synchronously unlocks sharedPlayback, stops Realtime Voice, strips markdown, streams local TTS, preempts prior answer, and falls back to speechSynthesis", async () => {
		const prevWindow = (globalThis as Record<string, unknown>).window;
		const prevUtterance = (globalThis as Record<string, unknown>).SpeechSynthesisUtterance;
		const audioMock = makeFakeAudioContextClass();
		const spokenBrowser: string[] = [];
		let synthCancelled = 0;

		class FakeUtterance {
			text: string;
			lang = "";
			volume = 1;
			voice: unknown;
			onend: (() => void) | null = null;
			onerror: (() => void) | null = null;
			constructor(text: string) {
				this.text = text;
			}
		}
		(globalThis as Record<string, unknown>).SpeechSynthesisUtterance = FakeUtterance;
		(globalThis as Record<string, unknown>).window = {
			AudioContext: audioMock.FakeAudioContext,
			speechSynthesis: {
				getVoices: () => [],
				cancel: () => {
					synthCancelled += 1;
				},
				speak: (utt: FakeUtterance) => {
					spokenBrowser.push(utt.text);
					setTimeout(() => utt.onend?.(), 5);
				},
			},
		};

		try {
			const playback = new SharedVoicePlayback();
			const sentPayloads: { readonly text: string; readonly voice: string }[] = [];
			let voiceStoppedCount = 0;

			const fakeFetch: typeof fetch = async (_input, init) => {
				const parsed = JSON.parse(String(init?.body)) as { text: string; voice: string };
				sentPayloads.push(parsed);
				const pcm = new Uint8Array(4800); // 2400 samples @ 24 kHz
				return new Response(pcm, {
					status: 200,
					headers: { "X-Audio-Format": "pcm_s16le", "X-Sample-Rate": "24000" },
				});
			};

			const prefs: VoicePreferences = { lang: "en-US", volume: 0.8, micDeviceId: "", voiceId: "Hải Đăng" };
			const localStatus: VoiceStatus = {
				tts: { available: true, provider: "vieneu", defaultVoice: "Hải Đăng", voices: [] },
				stt: { available: true, model: "cohere" },
			};

			let changesA = 0;
			const playerA = new AnswerReadAloudPlayer(
				() => {
					changesA += 1;
				},
				{
					playback,
					stopActiveVoice: () => {
						voiceStoppedCount += 1;
					},
					fetchFn: fakeFetch,
					headersFn: () => ({}),
				},
			);

			// Empty / whitespace markdown is a no-op
			assert.equal(playerA.start({ markdown: "   ", prefs, status: localStatus }), false);
			assert.equal(playerA.playing, false);

			// Start local TTS on markdown: synchronously unlocks AudioContext BEFORE fetch resolves!
			const started = playerA.start({
				markdown: "## Result\nCheck [link](https://example.com) and **done!**",
				prefs,
				status: localStatus,
			});
			assert.equal(started, true);
			assert.equal(audioMock.getCreated(), 1, "AudioContext must be unlocked synchronously inside start()");
			assert.equal(voiceStoppedCount, 1, "must stop active Realtime Voice call before reading");
			assert.equal(playerA.playing, true);
			assert.ok(changesA >= 1);

			await new Promise((r) => setTimeout(r, 20));
			assert.equal(sentPayloads.length, 1);
			assert.equal(sentPayloads[0]!.voice, "Hải Đăng");
			assert.equal(sentPayloads[0]!.text.includes("https://"), false);
			assert.equal(sentPayloads[0]!.text.includes("**"), false);
			assert.ok(sentPayloads[0]!.text.includes("Result"));
			assert.ok(sentPayloads[0]!.text.includes("done!"));
			assert.ok(audioMock.scheduledBuffers.length >= 1);

			// Starting Answer B preempts Answer A cleanly through SharedVoicePlayback
			const playerB = new AnswerReadAloudPlayer(() => {}, {
				playback,
				stopActiveVoice: () => {},
				fetchFn: fakeFetch,
				headersFn: () => ({}),
			});
			playerB.start({ markdown: "Second message.", prefs, status: localStatus });
			assert.equal(playerA.playing, false, "preempted playerA must immediately flip back to idle");
			assert.equal(playerB.playing, true);
			assert.equal(audioMock.getCreated(), 1, "must reuse single shared AudioContext across answers");

			await new Promise((r) => setTimeout(r, 20));
			audioMock.drainAll();
			assert.equal(playerB.playing, false, "playerB must return to idle once scheduled buffers drain");

			// Browser speechSynthesis fallback when local TTS is unavailable
			const browserStatus: VoiceStatus = {
				tts: { available: false, provider: null, defaultVoice: "", voices: [] },
				stt: { available: false, model: "" },
			};
			playerA.start({ markdown: "Hello from browser speech.", prefs, status: browserStatus });
			assert.equal(playerA.playing, true);
			await new Promise((r) => setTimeout(r, 25));
			assert.deepEqual(spokenBrowser, ["Hello from browser speech."]);
			assert.equal(playerA.playing, false);
			assert.ok(synthCancelled >= 1);

			// Toggle while playing stops cleanly
			playerA.start({ markdown: "Long message to interrupt.", prefs, status: browserStatus });
			assert.equal(playerA.playing, true);
			assert.equal(playerA.toggle({ markdown: "Long message to interrupt.", prefs, status: browserStatus }), false);
			assert.equal(playerA.playing, false);
		} finally {
			if (prevWindow === undefined) delete (globalThis as Record<string, unknown>).window;
			else (globalThis as Record<string, unknown>).window = prevWindow;
			if (prevUtterance === undefined) delete (globalThis as Record<string, unknown>).SpeechSynthesisUtterance;
			else (globalThis as Record<string, unknown>).SpeechSynthesisUtterance = prevUtterance;
		}
	});
});

describe("SharedVoicePlayback ownership recovery & stream guards", () => {
	it("reclaims sharedPlayback in ComposerVoiceEngine after a preview claims and releases it mid-call", async () => {
		const prevWindow = (globalThis as Record<string, unknown>).window;
		const audioMock = makeFakeAudioContextClass();
		(globalThis as Record<string, unknown>).window = {
			AudioContext: audioMock.FakeAudioContext,
		};

		try {
			const ttsCalls: string[] = [];
			const fakeFetch: typeof fetch = async (_input, init) => {
				const parsed = JSON.parse(String(init?.body)) as { text: string };
				ttsCalls.push(parsed.text);
				return new Response(new Uint8Array(4800), {
					status: 200,
					headers: { "X-Audio-Format": "pcm_s16le", "X-Sample-Rate": "24000" },
				});
			};

			const engine = new ComposerVoiceEngine(
				() => undefined,
				() => ({ lang: "en-US", volume: 1, micDeviceId: "", voiceId: "Hải Đăng" }),
				() => ({
					tts: { available: true, provider: "vieneu", defaultVoice: "Hải Đăng", voices: [] },
					stt: { available: true, model: "cohere" },
				}),
				() => {},
				{ fetchFn: fakeFetch, headersFn: () => ({}), openCapture: () => {} },
			);

			engine.toggleRealtime();
			engine.handleViewSnapshot({ entries: [], docs: {} });

			// Simulate VoicePickerModal preview preempting and releasing sharedPlayback mid-call
			const previewOwner = Symbol("voice-picker-preview");
			sharedPlayback.claim(previewOwner, {});
			sharedPlayback.releaseOwner(previewOwner);

			// Next assistant reply must reclaim sharedPlayback and play normally (never silenced)
			const buffersBefore = audioMock.scheduledBuffers.length;
			engine.handleViewSnapshot({
				entries: [
					{
						id: 1,
						model: [{ role: "assistant", stopReason: "stop", content: [{ type: "text", text: "Hello after preview." }] }],
					},
				],
				docs: {},
			});
			await new Promise((r) => setTimeout(r, 25));

			assert.deepEqual(ttsCalls, ["Hello after preview."]);
			assert.ok(
				audioMock.scheduledBuffers.length > buffersBefore,
				"ComposerVoiceEngine must reclaim sharedPlayback and schedule TTS buffers after preview release",
			);
			assert.equal(engine.phase, "speaking");
			audioMock.drainAll();
			assert.equal(engine.phase, "listening");
			engine.stop();
		} finally {
			if (prevWindow === undefined) delete (globalThis as Record<string, unknown>).window;
			else (globalThis as Record<string, unknown>).window = prevWindow;
		}
	});

	it("returns false from streamLocalTtsResponse when unowned and avoids flushing partial PCM on read error", async () => {
		const prevWindow = (globalThis as Record<string, unknown>).window;
		const audioMock = makeFakeAudioContextClass();
		(globalThis as Record<string, unknown>).window = {
			AudioContext: audioMock.FakeAudioContext,
		};

		try {
			const playback = new SharedVoicePlayback();
			playback.unlockSync(1);
			const unowned = Symbol("unowned");

			// 1. Unowned PCM response returns false
			const pcmOk = await streamLocalTtsResponse({
				playback,
				owner: unowned,
				response: new Response(new Uint8Array(4800), {
					status: 200,
					headers: { "X-Audio-Format": "pcm_s16le", "X-Sample-Rate": "24000" },
				}),
				isCancelled: () => false,
				onSourceEnded: () => {},
			});
			assert.equal(pcmOk, false);

			// 2. Unowned encoded audio response returns false
			const mp3Ok = await streamLocalTtsResponse({
				playback,
				owner: unowned,
				response: new Response(new Uint8Array([1, 2, 3, 4]), {
					status: 200,
					headers: { "X-Audio-Format": "encoded", "Content-Type": "audio/mpeg" },
				}),
				isCancelled: () => false,
				onSourceEnded: () => {},
			});
			assert.equal(mp3Ok, false);

			// 3. Throwing mid-PCM stream does NOT flush partial buffered samples into playback
			const owner = Symbol("owned");
			playback.claim(owner, {});
			const buffersBefore = audioMock.scheduledBuffers.length;
			let pulled = 0;
			const failingStream = new ReadableStream<Uint8Array>({
				pull(controller) {
					if (pulled === 0) {
						pulled += 1;
						controller.enqueue(new Uint8Array(400)); // below prebuffer threshold
						return;
					}
					controller.error(new Error("upstream reset"));
				},
			});
			await assert.rejects(
				() =>
					streamLocalTtsResponse({
						playback,
						owner,
						response: new Response(failingStream, {
							status: 200,
							headers: { "X-Audio-Format": "pcm_s16le", "X-Sample-Rate": "24000" },
						}),
						isCancelled: () => false,
						onSourceEnded: () => {},
					}),
				/upstream reset/,
			);
			assert.equal(
				audioMock.scheduledBuffers.length,
				buffersBefore,
				"partial PCM must not be flushed when stream throws mid-read",
			);
			playback.releaseOwner(owner);
		} finally {
			if (prevWindow === undefined) delete (globalThis as Record<string, unknown>).window;
			else (globalThis as Record<string, unknown>).window = prevWindow;
		}
	});

	it("reclaims sharedPlayback on browser TTS replies and prevents idle players from cancelling active speechSynthesis", () => {
		const prevWindow = (globalThis as Record<string, unknown>).window;
		const prevUtt = (globalThis as Record<string, unknown>).SpeechSynthesisUtterance;
		const audioMock = makeFakeAudioContextClass();

		type FakeUtt = {
			text: string;
			lang: string;
			volume: number;
			voice?: SpeechSynthesisVoice;
			onend?: (() => void) | null;
			onerror?: (() => void) | null;
		};
		const spoken: string[] = [];
		let activeUtt: FakeUtt | undefined;
		let cancelCount = 0;

		class FakeSpeechSynthesisUtterance {
			text: string;
			lang = "";
			volume = 1;
			voice: SpeechSynthesisVoice | undefined;
			onend: (() => void) | null = null;
			onerror: (() => void) | null = null;
			constructor(text: string) {
				this.text = text;
			}
		}

		(globalThis as Record<string, unknown>).SpeechSynthesisUtterance = FakeSpeechSynthesisUtterance;
		(globalThis as Record<string, unknown>).window = {
			AudioContext: audioMock.FakeAudioContext,
			speechSynthesis: {
				getVoices: () => [],
				speak: (utt: FakeUtt) => {
					spoken.push(utt.text);
					activeUtt = utt;
				},
				cancel: () => {
					cancelCount += 1;
					const prev = activeUtt;
					activeUtt = undefined;
					prev?.onerror?.();
				},
			},
			addEventListener: () => {},
			removeEventListener: () => {},
		};

		try {
			const browserOfflineStatus = {
				tts: { available: false, provider: null, defaultVoice: "", voices: [] },
				stt: { available: false, model: "" },
			} as const;
			const enPrefs = { lang: "en-US" as const, volume: 1, micDeviceId: "", voiceId: "" };

			// 1. Browser-TTS ComposerVoiceEngine reclaims sharedPlayback after mid-call preview release
			const engine = new ComposerVoiceEngine(
				() => undefined,
				() => enPrefs,
				() => browserOfflineStatus,
				() => {},
				{ openCapture: () => {} },
			);

			engine.toggleRealtime();
			engine.handleViewSnapshot({ entries: [], docs: {} });

			// Mid-call preview claims and releases sharedPlayback
			const preview1 = Symbol("preview-1");
			sharedPlayback.claim(preview1, {});
			sharedPlayback.releaseOwner(preview1);

			// Next browser-TTS reply must reclaim sharedPlayback before speaking
			engine.handleViewSnapshot({
				entries: [
					{
						id: 1,
						model: [
							{
								role: "assistant",
								stopReason: "stop",
								content: [{ type: "text", text: "First sentence here. Second sentence here." }],
							},
						],
					},
				],
				docs: {},
			});
			assert.equal(spoken.length, 1);
			assert.equal(spoken[0], "First sentence here.");
			assert.equal(engine.phase, "speaking");

			// Second preview claims sharedPlayback before cancelling speechSynthesis -> engine must stop cleanly
			const preview2 = Symbol("preview-2");
			sharedPlayback.claim(preview2, {});
			(globalThis as unknown as { window: { speechSynthesis: { cancel: () => void } } }).window.speechSynthesis.cancel();
			assert.deepEqual(spoken, ["First sentence here."], "preempted browser TTS must not advance to sentence 2");
			assert.equal(engine.phase, "listening");
			sharedPlayback.releaseOwner(preview2);

			// 2. Idle AnswerReadAloudPlayer.stop() and idle ComposerVoiceEngine.stop() must NOT cancel active speechSynthesis
			const activePlayer = new AnswerReadAloudPlayer(() => {}, {
				playback: sharedPlayback,
				stopActiveVoice: () => {},
			});
			const idlePlayer = new AnswerReadAloudPlayer(() => {}, {
				playback: sharedPlayback,
				stopActiveVoice: () => {},
			});

			const longText = `${"Hello world from chunk one. ".repeat(14)}Final tail chunk two.`;
			assert.equal(
				activePlayer.start({
					markdown: longText,
					status: browserOfflineStatus,
					prefs: enPrefs,
				}),
				true,
			);
			const cancelsBeforeIdleStops = cancelCount;
			const spokenCountBeforeIdleStops = spoken.length;

			idlePlayer.stop();
			engine.stop();

			assert.equal(cancelCount, cancelsBeforeIdleStops, "idle players must not call speechSynthesis.cancel()");
			assert.equal(
				spoken.length,
				spokenCountBeforeIdleStops,
				"idle player cleanup must not abort active speechSynthesis chunk",
			);
			assert.equal(activePlayer.playing, true);
			activePlayer.stop();
			assert.equal(activePlayer.playing, false);
		} finally {
			if (prevWindow === undefined) delete (globalThis as Record<string, unknown>).window;
			else (globalThis as Record<string, unknown>).window = prevWindow;
			if (prevUtt === undefined) delete (globalThis as Record<string, unknown>).SpeechSynthesisUtterance;
			else (globalThis as Record<string, unknown>).SpeechSynthesisUtterance = prevUtt;
		}
	});
});
