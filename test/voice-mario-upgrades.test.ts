import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { AdaptiveVad, isUnfinishedUtterance } from "../voice-helpers.ts";
import {
	ComposerVoiceEngine,
	clearKeptRealtime,
	KEPT_REPLAY_WINDOW_MS,
	KEPT_RESUME_TTL_MS,
	readKeptRealtime,
	SharedVoicePlayback,
	type VoiceChatTarget,
	voiceEngineRegistry,
	writeKeptRealtime,
} from "../web/voice-engine.ts";
import type { VoicePreferences, VoiceStatus } from "../web/voice-prefs.ts";

function makePrefs(overrides?: Partial<VoicePreferences>): VoicePreferences {
	return {
		lang: "vi-VN",
		volume: 1,
		micDeviceId: "",
		voiceId: "",
		...overrides,
	};
}

function makeStatus(sttAvailable = true, ttsAvailable = false): VoiceStatus {
	return {
		tts: { available: ttsAvailable, provider: ttsAvailable ? "vieneu" : null, defaultVoice: "Hải Đăng", voices: [] },
		stt: { available: sttAvailable, model: "nativ-community/cohere-transcribe-2.0-8bit" },
	};
}

function makeChat(sent: string[], stops: { count: number }, initialView: unknown = null): VoiceChatTarget {
	return {
		view: {
			value: initialView,
			watch: async () => ({
				value: initialView,
				start: () => {},
				stop: async () => {},
			}),
		} as unknown as VoiceChatTarget["view"],
		run: (async (fn: (ctx: never) => Promise<unknown>) => ({ kind: "done", value: await fn({} as never) })) as unknown as VoiceChatTarget["run"],
		send: async (text) => {
			sent.push(text);
		},
		stop: async () => {
			stops.count += 1;
		},
	};
}

function makeMemoryStorage(): Storage {
	const map = new Map<string, string>();
	return {
		get length() {
			return map.size;
		},
		clear() {
			map.clear();
		},
		getItem(key: string) {
			return map.get(key) ?? null;
		},
		key(index: number) {
			return [...map.keys()][index] ?? null;
		},
		removeItem(key: string) {
			map.delete(key);
		},
		setItem(key: string, value: string) {
			map.set(key, String(value));
		},
	};
}

describe("AdaptiveVad pause-aligned & 24s piece splitting", () => {
	const SR = 16_000;
	// 100ms frames (1600 samples) keep multi-second simulations fast and deterministic.
	const quiet = new Float32Array(1600).fill(0.0004);
	const loud = new Float32Array(1600).fill(0.02);
	const dip = new Float32Array(1600).fill(0.003); // still voiced above close threshold, quieter than loud

	it("splits on resume after micro-pause past pieceMinMs and always emits speech_end even for <200ms trailing tail", () => {
		const vad = new AdaptiveVad({
			silenceMs: 800,
			minVoicedMs: 200,
			onsetMs: 100,
			maxUtteranceMs: 60_000,
			pieceMinMs: 2_000,
			pieceMaxMs: 5_000,
			piecePauseMs: 300,
			pieceQuietSearchMs: 1_000,
		});

		let t = 0;
		const events: { kind: string; count?: number }[] = [];
		const feed = (frame: Float32Array, times: number) => {
			for (let i = 0; i < times; i++) {
				t += 100;
				const obs = vad.observe(frame, SR, t);
				if (obs.kind !== "quiet" && obs.kind !== "speaking") {
					events.push({ kind: obs.kind, count: "chunks" in obs ? obs.chunks.length : undefined });
				}
			}
		};

		feed(quiet, 3); // calibrate floor
		feed(loud, 22); // 2.2s continuous speech (> pieceMinMs)
		feed(quiet, 3); // 300ms micro-pause (< 800ms silenceMs, >= 300ms piecePauseMs)
		feed(loud, 1); // 100ms trailing syllable (< 200ms minVoicedMs!) -> triggers speech_piece
		feed(quiet, 8); // 800ms silence -> MUST still emit speech_end so piece 1 is never stranded

		assert.deepEqual(
			events.map((e) => e.kind),
			["speech_start", "speech_piece", "speech_end"],
		);
		assert.ok((events[1]?.count ?? 0) >= 22, "piece 1 holds the pre-pause frames");
		assert.ok((events[2]?.count ?? 0) >= 1, "trailing speech_end carries the short tail");
		assert.equal(vad.speechActive, false);
	});

	it("force-splits at pieceMaxMs at the quietest frame inside pieceQuietSearchMs and enforces totalUtteranceMs cap", () => {
		const vad = new AdaptiveVad({
			silenceMs: 800,
			minVoicedMs: 200,
			onsetMs: 100,
			maxUtteranceMs: 6_500,
			pieceMinMs: 2_000,
			pieceMaxMs: 3_000,
			piecePauseMs: 300,
			pieceQuietSearchMs: 1_000,
		});

		let t = 0;
		const pieces: number[] = [];
		let ends = 0;

		for (let i = 0; i < 3; i++) {
			t += 100;
			vad.observe(quiet, SR, t);
		}
		// Continuous speech with a deliberate quiet dip at frame 24 (600ms before 3.0s force-split)
		for (let i = 0; i < 70; i++) {
			t += 100;
			const frame = i === 24 ? dip : loud;
			const obs = vad.observe(frame, SR, t);
			if (obs.kind === "speech_piece") pieces.push(obs.chunks.length);
			if (obs.kind === "speech_end") {
				ends += 1;
				break;
			}
		}

		assert.ok(pieces.length >= 1, "must force-split continuous speech at pieceMaxMs");
		// 3 calibration frames were in preroll + frames 0..23 before the dip at frame 24 -> split must land at the dip (27 chunks, not 32).
		assert.equal(pieces[0], 27, "force-split must cut at the planted quiet dip inside pieceQuietSearchMs");
		assert.equal(ends, 1, "must cap total utterance duration at maxUtteranceMs instead of streaming forever");
		assert.equal(vad.speechActive, false);
	});

	it("suppresses piece splitting when allowPieceSplit is false (ducked barge-in)", () => {
		const vad = new AdaptiveVad({
			silenceMs: 800,
			minVoicedMs: 200,
			onsetMs: 100,
			maxUtteranceMs: 10_000,
			pieceMinMs: 500,
			pieceMaxMs: 1_000,
			piecePauseMs: 200,
		});

		let t = 0;
		let sawPiece = false;
		for (let i = 0; i < 3; i++) {
			t += 100;
			vad.observe(quiet, SR, t, { allowPieceSplit: false });
		}
		for (let i = 0; i < 20; i++) {
			t += 100;
			const obs = vad.observe(loud, SR, t, { allowPieceSplit: false });
			if (obs.kind === "speech_piece") sawPiece = true;
		}
		assert.equal(sawPiece, false);
	});
});

describe("isUnfinishedUtterance (VI + EN)", () => {
	it("holds clear mid-thought fragments and hesitations in Vietnamese and English", () => {
		const shouldHold = [
			"Nhưng mà",
			"Nhưng mà...",
			"Tại vì",
			"Và",
			"Mở cái",
			"Nó kiểu",
			"Ý em là",
			"Tức là",
			"Nên",
			"Ừm",
			"Ờ thì",
			"And",
			"But",
			"Okay, um I've tried the.",
			"So",
			"I saw an",
			"And then",
		];
		for (const sample of shouldHold) {
			assert.equal(isUnfinishedUtterance(sample), true, `expected unfinished: ${JSON.stringify(sample)}`);
		}
	});

	it("does NOT falsely hold complete Vietnamese particles, quantified nouns, questions, or stop commands", () => {
		const shouldSend = [
			"Em biết rồi mà",
			"Không sao đâu mà",
			"Được mà",
			"Giúp mình với",
			"Xem hộ em với",
			"Anh về rồi à",
			"Vậy à",
			"Lấy hai cái",
			"Mua 3 cái",
			"Có nhiều kiểu",
			"Không nên",
			"Rất nên",
			"Cũng nên",
			"Bình an",
			"Công an",
			"Bàn là",
			"Chọn phương án A",
			"Đúng rồi",
			"Xong rồi",
			"Còn mấy cái?",
			"I think so.",
			"I guess so",
			"It's okay",
			"I'm okay",
			"We're ok",
			"Thì ok",
			"What do you like",
			"Stop",
			"Dừng lại",
			"Okay.",
			"Really?",
			"An",
		];
		for (const sample of shouldSend) {
			assert.equal(isUnfinishedUtterance(sample), false, `expected complete: ${JSON.stringify(sample)}`);
		}
	});
});

describe("ComposerVoiceEngine serialized realtime STT, piece stitching, and mid-thought hold", () => {
	const SR = 16_000;
	const quiet = new Float32Array(1600).fill(0.0004);
	const loud = new Float32Array(1600).fill(0.02);

	it("captures piece 2 while piece 1 STT is pending, preserves piece 1 in caption, and sends stitched utterance once", async () => {
		let t = 10_000;
		const sent: string[] = [];
		const stops = { count: 0 };
		const chat = makeChat(sent, stops);

		let sttCalls = 0;
		let releasePiece1: ((res: Response) => void) | undefined;
		const engine = new ComposerVoiceEngine(
			() => chat,
			() => makePrefs(),
			() => makeStatus(true, false),
			() => {},
			{
				fetchFn: async (input) => {
					if (String(input).includes("partial=1")) {
						return new Response(JSON.stringify({ text: "phần hai đang nói" }), { status: 200 });
					}
					sttCalls += 1;
					if (sttCalls === 1) {
						return new Promise<Response>((resolve) => {
							releasePiece1 = resolve;
						});
					}
					return new Response(JSON.stringify({ text: "phần hai kết thúc." }), { status: 200 });
				},
				now: () => t,
				isCoarsePointer: () => false,
				headersFn: () => ({}),
				openCapture: () => {},
				pieceMinMs: 500,
				pieceMaxMs: 2_000,
				piecePauseMs: 200,
				unfinishedHoldMs: 80,
			},
		);

		engine.toggleRealtime();
		await new Promise((r) => setTimeout(r, 10));

		// Calibrate -> 600ms speech -> 200ms pause -> resume (triggers piece 1 STT while still speaking!)
		for (let i = 0; i < 3; i++) {
			t += 100;
			engine.processCaptureFrame(quiet, SR);
		}
		for (let i = 0; i < 6; i++) {
			t += 100;
			engine.processCaptureFrame(loud, SR);
		}
		for (let i = 0; i < 2; i++) {
			t += 100;
			engine.processCaptureFrame(quiet, SR);
		}
		t += 100;
		engine.processCaptureFrame(loud, SR); // triggers speech_piece #1
		await new Promise((r) => setTimeout(r, 10));
		assert.equal(sttCalls, 1, "piece 1 STT must start immediately while user keeps speaking");
		assert.equal(engine.phase, "hearing", "phase stays hearing while user speaks piece 2");

		// Keep speaking piece 2 while piece 1 STT is STILL in flight (must NOT drop frames!)
		for (let i = 0; i < 3; i++) {
			t += 100;
			engine.processCaptureFrame(loud, SR);
		}

		// Resolve piece 1 while piece 2 is still active -> caption displays piece 1 prefix
		releasePiece1?.(new Response(JSON.stringify({ text: "Phần một của câu dài" }), { status: 200 }));
		await new Promise((r) => setTimeout(r, 15));
		assert.equal(engine.caption, "Phần một của câu dài");
		assert.deepEqual(sent, [], "piece 1 must NOT send before speech_end");

		// Now finish piece 2 with 800ms silence -> emits speech_end -> stitches piece 1 + piece 2 into ONE send
		for (let i = 0; i < 9; i++) {
			t += 100;
			engine.processCaptureFrame(quiet, SR);
		}
		await new Promise((r) => setTimeout(r, 30));
		assert.equal(sttCalls, 2);
		assert.deepEqual(sent, ["Phần một của câu dài phần hai kết thúc."]);
		engine.stop();
	});

	it("inserts Dictate speech_piece incrementally into composer while continuing to record", async () => {
		let t = 20_000;
		const inserted: string[] = [];
		let call = 0;
		const engine = new ComposerVoiceEngine(
			() => undefined,
			() => makePrefs(),
			() => makeStatus(true, false),
			() => {},
			{
				fetchFn: async (input) => {
					if (String(input).includes("partial=1")) {
						return new Response(JSON.stringify({ text: "", skipped: true }), { status: 200 });
					}
					call += 1;
					return new Response(JSON.stringify({ text: call === 1 ? "Đoạn đầu tiên" : "đoạn tiếp theo." }), {
						status: 200,
					});
				},
				now: () => t,
				isCoarsePointer: () => true,
				headersFn: () => ({}),
				openCapture: () => {},
				pieceMinMs: 500,
				pieceMaxMs: 2_000,
				piecePauseMs: 200,
			},
		);

		engine.toggleDictate({ insert: (txt) => inserted.push(txt), focus: () => {} });
		for (let i = 0; i < 3; i++) {
			t += 100;
			engine.processCaptureFrame(quiet, SR);
		}
		for (let i = 0; i < 6; i++) {
			t += 100;
			engine.processCaptureFrame(loud, SR);
		}
		for (let i = 0; i < 2; i++) {
			t += 100;
			engine.processCaptureFrame(quiet, SR);
		}
		t += 100;
		engine.processCaptureFrame(loud, SR); // emits speech_piece -> inserts piece 1 while dictate stays active
		await new Promise((r) => setTimeout(r, 25));
		assert.deepEqual(inserted, ["Đoạn đầu tiên"]);
		assert.equal(engine.mode, "dictate");

		for (let i = 0; i < 14; i++) {
			t += 100;
			engine.processCaptureFrame(quiet, SR);
		}
		await new Promise((r) => setTimeout(r, 25));
		assert.deepEqual(inserted, ["Đoạn đầu tiên", "đoạn tiếp theo."]);
		engine.stop();
	});

	it("cancels queued realtime pieces cleanly on setMuted(true), selective delayed TTS abort, and preserves completed utterances + concurrent runner isolation", async () => {
		const globalObj = globalThis as unknown as {
			window?: Record<string, unknown>;
			SpeechSynthesisUtterance?: unknown;
		};
		const prevWindow = globalObj.window;
		const prevUtor = globalObj.SpeechSynthesisUtterance;
		class DummyUtterance {
			lang = "";
			volume = 1;
			voice = undefined;
			onend: (() => void) | null = null;
			onerror: (() => void) | null = null;
			readonly text: string;
			constructor(text: string) {
				this.text = text;
			}
		}
		globalObj.window = {
			speechSynthesis: {
				getVoices: () => [],
				speak: () => {},
				cancel: () => {},
			},
		};
		globalObj.SpeechSynthesisUtterance = DummyUtterance;

		try {
			// 1. setMuted(true) aborts in-flight piece STT AND concurrent Runner #1 abort MUST NOT clobber Runner #2
			let t = 30_000;
			const sent: string[] = [];
			const stops = { count: 0 };
			const chat = makeChat(sent, stops, { entries: [{ id: 1, model: [] }], docs: {} });

			let fetchSeq = 0;
			let abortedCount = 0;
			let resolveSecond: ((res: Response) => void) | undefined;
			const engine = new ComposerVoiceEngine(
				() => chat,
				() => makePrefs(),
				() => makeStatus(true, false),
				() => {},
				{
					fetchFn: (input, init) => {
						if (String(input).includes("partial=1")) {
							return Promise.resolve(new Response(JSON.stringify({ text: "", skipped: true }), { status: 200 }));
						}
						fetchSeq += 1;
						const mySeq = fetchSeq;
						return new Promise<Response>((resolve, reject) => {
							if (mySeq === 2) resolveSecond = resolve;
							init?.signal?.addEventListener("abort", () => {
								abortedCount += 1;
								// Defer rejection slightly so Runner #2 has already started under a newer queueGen
								setTimeout(() => {
									const err = new Error("Aborted");
									err.name = "AbortError";
									reject(err);
								}, 15);
							});
						});
					},
					now: () => t,
					isCoarsePointer: () => false,
					headersFn: () => ({}),
					openCapture: () => {},
					pieceMinMs: 500,
					pieceMaxMs: 2_000,
					piecePauseMs: 200,
				},
			);

			engine.toggleRealtime();
			await new Promise((r) => setTimeout(r, 10));

			for (let i = 0; i < 3; i++) {
				t += 100;
				engine.processCaptureFrame(quiet, SR);
			}
			for (let i = 0; i < 6; i++) {
				t += 100;
				engine.processCaptureFrame(loud, SR);
			}
			for (let i = 0; i < 2; i++) {
				t += 100;
				engine.processCaptureFrame(quiet, SR);
			}
			t += 100;
			engine.processCaptureFrame(loud, SR); // triggers Runner #1 piece STT
			await new Promise((r) => setTimeout(r, 10));

			// Mute aborts Runner #1; unmute and immediately complete utterance #2 (spawns Runner #2 while Runner #1 abort settles)
			engine.setMuted(true);
			engine.setMuted(false);
			for (let i = 0; i < 3; i++) {
				t += 100;
				engine.processCaptureFrame(quiet, SR);
			}
			for (let i = 0; i < 3; i++) {
				t += 100;
				engine.processCaptureFrame(loud, SR);
			}
			for (let i = 0; i < 9; i++) {
				t += 100;
				engine.processCaptureFrame(quiet, SR);
			}
			await new Promise((r) => setTimeout(r, 30)); // Runner #1's delayed AbortError now settled!
			assert.ok(abortedCount >= 1, "setMuted(true) must abort Runner #1 piece STT");
			assert.equal(engine.phase, "transcribing", "Runner #1 finally must NOT clobber Runner #2's transcribing phase");

			resolveSecond?.(new Response(JSON.stringify({ text: "Tin nhắn mới ổn." }), { status: 200 }));
			await new Promise((r) => setTimeout(r, 20));
			assert.deepEqual(sent, ["Tin nhắn mới ổn."]);
			engine.stop();

			// 2. Delayed TTS hitting #enqueueSentences(): aborts in-progress open piece, preserves already-completed speech_end
			let t2 = 35_000;
			const sent2: string[] = [];
			let stt2Calls = 0;
			let stt2Aborts = 0;
			let releaseCompleted: ((res: Response) => void) | undefined;
			const chat2 = makeChat(sent2, { count: 0 }, { entries: [{ id: 1, model: [] }], docs: {} });
			const engine2 = new ComposerVoiceEngine(
				() => chat2,
				() => makePrefs(),
				() => makeStatus(true, false),
				() => {},
				{
					fetchFn: (input, init) => {
						if (String(input).includes("partial=1")) {
							return Promise.resolve(new Response(JSON.stringify({ text: "", skipped: true }), { status: 200 }));
						}
						stt2Calls += 1;
						const seq = stt2Calls;
						return new Promise<Response>((resolve, reject) => {
							if (seq === 2) releaseCompleted = resolve;
							init?.signal?.addEventListener("abort", () => {
								stt2Aborts += 1;
								const err = new Error("Aborted");
								err.name = "AbortError";
								reject(err);
							});
						});
					},
					now: () => t2,
					isCoarsePointer: () => false,
					headersFn: () => ({}),
					openCapture: () => {},
					pieceMinMs: 500,
					pieceMaxMs: 2_000,
					piecePauseMs: 200,
				},
			);

			engine2.toggleRealtime();
			await new Promise((r) => setTimeout(r, 10));

			// Case 2a: open speech_piece in progress -> delayed TTS arrives -> open utterance IS aborted cleanly
			for (let i = 0; i < 3; i++) {
				t2 += 100;
				engine2.processCaptureFrame(quiet, SR);
			}
			for (let i = 0; i < 6; i++) {
				t2 += 100;
				engine2.processCaptureFrame(loud, SR);
			}
			for (let i = 0; i < 2; i++) {
				t2 += 100;
				engine2.processCaptureFrame(quiet, SR);
			}
			t2 += 100;
			engine2.processCaptureFrame(loud, SR); // open piece in flight
			await new Promise((r) => setTimeout(r, 10));
			engine2.handleViewSnapshot({
				entries: [{ id: 1, model: [] }],
				docs: {
					"pi.live": {
						run: { taskId: 501 },
						generation: { attempt: 1, message: { role: "assistant", content: [{ type: "text", text: "Câu trả lời vừa tới đây. " }] } },
					},
				},
			});
			await new Promise((r) => setTimeout(r, 15));
			assert.equal(stt2Aborts, 1, "delayed TTS must abort incomplete open speech_piece flushed by VAD gating");
			engine2.interrupt();

			// Case 2b: user already completed speech_end -> delayed TTS arrives mid-STT -> completed utterance is NOT aborted!
			t2 += 600;
			for (let i = 0; i < 3; i++) {
				t2 += 100;
				engine2.processCaptureFrame(quiet, SR);
			}
			for (let i = 0; i < 3; i++) {
				t2 += 100;
				engine2.processCaptureFrame(loud, SR);
			}
			for (let i = 0; i < 9; i++) {
				t2 += 100;
				engine2.processCaptureFrame(quiet, SR);
			}
			await new Promise((r) => setTimeout(r, 10));
			engine2.handleViewSnapshot({
				entries: [{ id: 1, model: [] }],
				docs: {
					"pi.live": {
						run: { taskId: 502 },
						generation: { attempt: 1, message: { role: "assistant", content: [{ type: "text", text: "Phản hồi đến sau khi nói xong. " }] } },
					},
				},
			});
			assert.equal(stt2Aborts, 1, "delayed TTS must NOT abort an already-completed speech_end utterance");
			releaseCompleted?.(new Response(JSON.stringify({ text: "Câu nói đã xong từ trước." }), { status: 200 }));
			await new Promise((r) => setTimeout(r, 20));
			assert.deepEqual(sent2, ["Câu nói đã xong từ trước."]);
			engine2.stop();
		} finally {
			if (prevWindow === undefined) delete globalObj.window;
			else globalObj.window = prevWindow;
			if (prevUtor === undefined) delete globalObj.SpeechSynthesisUtterance;
			else globalObj.SpeechSynthesisUtterance = prevUtor;
		}
	});

	it("holds speaker duck and confirmed headset barge-in across 21ms quiet frames while final STT is in flight", async () => {
		const globalObj = globalThis as unknown as {
			window?: Record<string, unknown>;
			SpeechSynthesisUtterance?: unknown;
		};
		const prevWindow = globalObj.window;
		const prevUtor = globalObj.SpeechSynthesisUtterance;
		const duckEvents: number[] = [];
		let createdMockCtx: { state: string } | undefined;

		class MockAudioCtx {
			state = "running";
			currentTime = 0;
			sampleRate = 24_000;
			destination = {};
			onstatechange: (() => void) | null = null;
			constructor() {
				createdMockCtx = this;
			}
			createBiquadFilter() {
				return { type: "", frequency: { value: 0 }, Q: { value: 0 }, gain: { value: 0 }, connect() {} };
			}
			createDynamicsCompressor() {
				return { threshold: { value: 0 }, knee: { value: 0 }, ratio: { value: 0 }, attack: { value: 0 }, release: { value: 0 }, connect() {} };
			}
			createGain() {
				return {
					gain: {
						value: 1,
						cancelScheduledValues() {},
						setValueAtTime(v: number) {
							this.value = v;
							duckEvents.push(v);
						},
						linearRampToValueAtTime(v: number) {
							this.value = v;
							duckEvents.push(v);
						},
					},
					connect() {},
				};
			}
			createAnalyser() {
				return { fftSize: 512, smoothingTimeConstant: 0.55, getByteTimeDomainData() {} };
			}
			createBuffer(_ch: number, len: number, sr: number) {
				const data = new Float32Array(len);
				return { duration: len / sr, sampleRate: sr, copyToChannel(s: Float32Array) { data.set(s); }, getChannelData: () => data };
			}
			createBufferSource() {
				return { buffer: null, onended: null as (() => void) | null, connect() {}, disconnect() {}, start() {}, stop() {} };
			}
			async decodeAudioData() {
				return this.createBuffer(1, 24_000, 24_000);
			}
			async resume() {
				this.state = "running";
			}
		}
		class MockUtor {
			lang = "";
			volume = 1;
			voice = undefined;
			onend: (() => void) | null = null;
			onerror: (() => void) | null = null;
			readonly text: string;
			constructor(text: string) {
				this.text = text;
			}
		}

		globalObj.window = {
			AudioContext: MockAudioCtx,
			speechSynthesis: { getVoices: () => [], speak: () => {}, cancel: () => {} },
		};
		globalObj.SpeechSynthesisUtterance = MockUtor;

		try {
			// A. Speaker ducked barge-in: quiet frames after speech_end must NOT restore duck to 100% before STT resolves
			let t = 60_000;
			const sentA: string[] = [];
			let releaseSttA: ((res: Response) => void) | undefined;
			const chatA = makeChat(sentA, { count: 0 }, { entries: [{ id: 1, model: [] }], docs: {} });
			const engineA = new ComposerVoiceEngine(
				() => chatA,
				() => makePrefs(),
				() => makeStatus(true, true),
				() => {},
				{
					fetchFn: (input) => {
						const url = String(input);
						if (url.includes("/voice/tts")) {
							return Promise.resolve(
								new Response(new Uint8Array(64), {
									status: 200,
									headers: { "Content-Type": "audio/mpeg", "X-Audio-Format": "encoded" },
								}),
							);
						}
						if (url.includes("partial=1")) {
							return Promise.resolve(new Response(JSON.stringify({ text: "", skipped: true }), { status: 200 }));
						}
						return new Promise<Response>((resolve) => {
							releaseSttA = resolve;
						});
					},
					now: () => t,
					isCoarsePointer: () => false,
					headersFn: () => ({}),
					openCapture: () => {},
					isWornHeadset: () => false,
				},
			);

			engineA.toggleRealtime();
			await new Promise((r) => setTimeout(r, 15));
			engineA.handleViewSnapshot({
				entries: [{ id: 1, model: [] }],
				docs: {
					"pi.live": {
						run: { taskId: 601 },
						generation: { attempt: 1, message: { role: "assistant", content: [{ type: "text", text: "Bot đang đọc rất dài đây nhé. " }] } },
					},
				},
			});
			await new Promise((r) => setTimeout(r, 20));
			assert.equal(engineA.reading, true);

			// Trigger speaker duck onset (>=150ms) then finish utterance with 800ms silence -> speech_end queues STT
			for (let i = 0; i < 3; i++) {
				t += 100;
				engineA.processCaptureFrame(loud, SR);
			}
			assert.equal(engineA.ducked, true);
			for (let i = 0; i < 9; i++) {
				t += 100;
				engineA.processCaptureFrame(quiet, SR);
			}
			// Now feed 5 more quiet frames (simulating 21ms ScriptProcessor cadence while STT is pending!)
			for (let i = 0; i < 5; i++) {
				t += 21;
				engineA.processCaptureFrame(new Float32Array(336).fill(0.0004), SR);
			}
			assert.equal(engineA.ducked, true, "quiet frames after speech_end must NOT restore duck while final STT is pending");

			releaseSttA?.(new Response(JSON.stringify({ text: "Khoan đã cho hỏi." }), { status: 200 }));
			await new Promise((r) => setTimeout(r, 20));
			assert.deepEqual(sentA, ["Khoan đã cho hỏi."]);
			engineA.stop();

			// B. Headset confirmed barge-in: quiet frames after speech_end must NOT wipe #bargeIn so streaming bot tokens can't talk over
			let tB = 70_000;
			const sentB: string[] = [];
			let abortedB = false;
			let releaseSttB: ((res: Response) => void) | undefined;
			const chatB = makeChat(sentB, { count: 0 }, { entries: [{ id: 1, model: [] }], docs: {} });
			const engineB = new ComposerVoiceEngine(
				() => chatB,
				() => makePrefs(),
				() => makeStatus(true, false),
				() => {},
				{
					fetchFn: (input, init) => {
						if (String(input).includes("partial=1")) {
							return Promise.resolve(new Response(JSON.stringify({ text: "", skipped: true }), { status: 200 }));
						}
						return new Promise<Response>((resolve, reject) => {
							releaseSttB = resolve;
							init?.signal?.addEventListener("abort", () => {
								abortedB = true;
								const err = new Error("Aborted");
								err.name = "AbortError";
								reject(err);
							});
						});
					},
					now: () => tB,
					isCoarsePointer: () => false,
					headersFn: () => ({}),
					openCapture: () => {},
					isWornHeadset: () => true,
				},
			);

			engineB.toggleRealtime();
			await new Promise((r) => setTimeout(r, 15));
			engineB.handleViewSnapshot({
				entries: [{ id: 1, model: [] }],
				docs: {
					"pi.live": {
						run: { taskId: 602 },
						generation: { attempt: 1, message: { role: "assistant", content: [{ type: "text", text: "Câu đầu bot đang nói. " }] } },
					},
				},
			});
			assert.equal(engineB.reading, true);

			// Headset instant barge-in cuts TTS -> finishes utterance -> quiet frames arrive during pending STT
			for (let i = 0; i < 3; i++) {
				tB += 100;
				engineB.processCaptureFrame(loud, SR);
			}
			assert.equal(engineB.reading, false);
			for (let i = 0; i < 9; i++) {
				tB += 100;
				engineB.processCaptureFrame(quiet, SR);
			}
			for (let i = 0; i < 5; i++) {
				tB += 21;
				engineB.processCaptureFrame(new Float32Array(336).fill(0.0004), SR);
			}

			// New streaming assistant sentence on a fresh attempt arrives while barge-in STT is still pending
			engineB.handleViewSnapshot({
				entries: [{ id: 1, model: [] }],
				docs: {
					"pi.live": {
						run: { taskId: 603 },
						generation: { attempt: 1, message: { role: "assistant", content: [{ type: "text", text: "Câu mới không được cắt ngang STT. " }] } },
					},
				},
			});
			assert.equal(abortedB, false, "quiet frames must not clear confirmed barge-in and abort final STT");
			assert.equal(engineB.reading, false, "bot must not start talking over confirmed barge-in STT");

			releaseSttB?.(new Response(JSON.stringify({ text: "Đổi hướng làm cái khác." }), { status: 200 }));
			await new Promise((r) => setTimeout(r, 20));
			assert.deepEqual(sentB, ["Đổi hướng làm cái khác."]);
			engineB.stop();
		} finally {
			if (createdMockCtx !== undefined) createdMockCtx.state = "closed";
			if (prevWindow === undefined) delete globalObj.window;
			else globalObj.window = prevWindow;
			if (prevUtor === undefined) delete globalObj.SpeechSynthesisUtterance;
			else globalObj.SpeechSynthesisUtterance = prevUtor;
		}
	});

	it("holds unfinished VI thoughts, ignores cough/hallucinations, discards on stop command, flushes on timeout, and stitches overlap", async () => {
		let t = 40_000;
		const sent: string[] = [];
		const stops = { count: 0 };
		const chat = makeChat(sent, stops, { entries: [{ id: 1, model: [] }], docs: { "pi.live": { run: { taskId: 1 } } } });

		const replies: string[] = [];
		let holdFirstFetch: ((res: Response) => void) | undefined;
		let holdNext = false;

		const engine = new ComposerVoiceEngine(
			() => chat,
			() => makePrefs(),
			() => makeStatus(true, false),
			() => {},
			{
				fetchFn: async (input) => {
					if (String(input).includes("partial=1")) {
						return new Response(JSON.stringify({ text: "", skipped: true }), { status: 200 });
					}
					if (holdNext) {
						holdNext = false;
						return new Promise<Response>((resolve) => {
							holdFirstFetch = resolve;
						});
					}
					const text = replies.shift() ?? "";
					return new Response(JSON.stringify({ text }), { status: 200 });
				},
				now: () => t,
				isCoarsePointer: () => false,
				headersFn: () => ({}),
				openCapture: () => {},
				unfinishedHoldMs: 120,
			},
		);

		const speak = async (text: string) => {
			replies.push(text);
			for (let i = 0; i < 3; i++) {
				t += 2;
				engine.processCaptureFrame(quiet, SR);
			}
			for (let i = 0; i < 3; i++) {
				t += 2;
				engine.processCaptureFrame(loud, SR);
			}
			for (let i = 0; i < 9; i++) {
				t += 2;
				engine.processCaptureFrame(quiet, SR);
			}
			await new Promise((r) => setTimeout(r, 20));
		};

		engine.toggleRealtime();
		await new Promise((r) => setTimeout(r, 10));

		// 1. Unfinished VI thought holds, ignores Whisper hallucination, and joins continuation into ONE send
		await speak("Nhưng mà cái");
		assert.equal(engine.holding, true);
		assert.equal(engine.caption, "Nhưng mà cái");
		assert.deepEqual(sent, []);

		await speak("Thank you for watching.");
		assert.equal(engine.holding, true, "hallucination must not break hold");
		assert.deepEqual(sent, []);

		await speak("này cần sửa lại.");
		assert.equal(engine.holding, false);
		assert.deepEqual(sent, ["Nhưng mà cái này cần sửa lại."]);

		// 2. Stop command during hold discards held text instead of sending "Tại vì dừng lại"
		await speak("Tại vì");
		assert.equal(engine.holding, true);
		await speak("Dừng lại");
		assert.equal(engine.holding, false);
		assert.equal(stops.count, 1);
		assert.deepEqual(sent, ["Nhưng mà cái này cần sửa lại."]);

		// 3. Held fragment flushes automatically after unfinishedHoldMs when quiet
		await speak("Và");
		assert.equal(engine.holding, true);
		t += 150;
		await new Promise((r) => setTimeout(r, 150));
		assert.equal(engine.holding, false);
		assert.deepEqual(sent, ["Nhưng mà cái này cần sửa lại.", "Và"]);

		// 4. setMuted(true) discards held fragment instead of sending half-sentence
		await speak("Nhưng mà");
		assert.equal(engine.holding, true);
		engine.setMuted(true);
		assert.equal(engine.holding, false);
		t += 150;
		await new Promise((r) => setTimeout(r, 150));
		assert.deepEqual(sent, ["Nhưng mà cái này cần sửa lại.", "Và"]);
		engine.setMuted(false);

		// 5. Overlap trigger: user starts speaking utterance #2 while utterance #1 STT is in flight -> stitches into ONE send
		holdNext = true;
		for (let i = 0; i < 3; i++) {
			t += 2;
			engine.processCaptureFrame(quiet, SR);
		}
		for (let i = 0; i < 3; i++) {
			t += 2;
			engine.processCaptureFrame(loud, SR);
		}
		for (let i = 0; i < 9; i++) {
			t += 2;
			engine.processCaptureFrame(quiet, SR);
		}
		await new Promise((r) => setTimeout(r, 15));

		// User starts speaking utterance #2 BEFORE utterance #1 STT resolves
		for (let i = 0; i < 3; i++) {
			t += 2;
			engine.processCaptureFrame(loud, SR);
		}
		holdFirstFetch?.(new Response(JSON.stringify({ text: "Câu đầu tiên." }), { status: 200 }));
		await new Promise((r) => setTimeout(r, 20));
		assert.equal(engine.holding, true, "utterance #1 must hold while user is already speaking utterance #2");

		replies.push("Câu thứ hai.");
		for (let i = 0; i < 9; i++) {
			t += 2;
			engine.processCaptureFrame(quiet, SR);
		}
		await new Promise((r) => setTimeout(r, 25));
		assert.equal(engine.holding, false);
		assert.deepEqual(sent, ["Nhưng mà cái này cần sửa lại.", "Và", "Câu đầu tiên. Câu thứ hai."]);
		engine.stop();
	});

	it("aborts in-flight cough partial before flushing expired held text and restores duck on devicechange AEC swap", async () => {
		// 1. Cough (<200ms) collapsing to quiet right after #heldExpiresAt must abort in-flight partial BEFORE flushing held text
		let t = 50_000;
		const sent: string[] = [];
		let partialAborted = false;
		let partialStarted = false;
		let resolvePartial: ((res: Response) => void) | undefined;
		const chat = makeChat(sent, { count: 0 });
		const engine = new ComposerVoiceEngine(
			() => chat,
			() => makePrefs(),
			() => makeStatus(true, false),
			() => {},
			{
				fetchFn: (input, init) => {
					if (String(input).includes("partial=1")) {
						partialStarted = true;
						return new Promise<Response>((resolve, reject) => {
							resolvePartial = resolve;
							init?.signal?.addEventListener("abort", () => {
								partialAborted = true;
								const err = new Error("Aborted");
								err.name = "AbortError";
								reject(err);
							});
						});
					}
					return Promise.resolve(new Response(JSON.stringify({ text: "Nhưng mà" }), { status: 200 }));
				},
				now: () => t,
				isCoarsePointer: () => false,
				headersFn: () => ({}),
				openCapture: () => {},
				unfinishedHoldMs: 120,
			},
		);

		engine.toggleRealtime();
		await new Promise((r) => setTimeout(r, 10));
		for (let i = 0; i < 3; i++) {
			t += 2;
			engine.processCaptureFrame(quiet, SR);
		}
		for (let i = 0; i < 3; i++) {
			t += 2;
			engine.processCaptureFrame(loud, SR);
		}
		for (let i = 0; i < 9; i++) {
			t += 2;
			engine.processCaptureFrame(quiet, SR);
		}
		await new Promise((r) => setTimeout(r, 20));
		assert.equal(engine.holding, true);

		// Start a <200ms cough (100ms loud frame triggers speech_start -> 650ms partial timer)
		// Feed 400ms of quiet so total >= 0.4s for #firePartialStt without reaching 800ms silenceMs yet!
		t += 2;
		engine.processCaptureFrame(loud, SR); // 100ms voiced (<200ms minVoicedMs)
		for (let i = 0; i < 4; i++) {
			t += 2;
			engine.processCaptureFrame(quiet, SR);
		}
		// Wait past 650ms partial interval AND past 120ms unfinishedHoldMs while cough is still active in VAD
		t += 700;
		await new Promise((r) => setTimeout(r, 700));
		assert.equal(partialStarted, true, "cough partial should be in flight before collapse");
		assert.deepEqual(sent, [], "held text must not flush while VAD speechActive is true");

		// Remaining 400ms silence collapses cough (<200ms voiced) to quiet -> must abort cough partial AND flush held text!
		for (let i = 0; i < 4; i++) {
			t += 2;
			engine.processCaptureFrame(quiet, SR);
		}
		await new Promise((r) => setTimeout(r, 25));
		assert.equal(partialAborted, true, "cough collapse before expired-hold flush must abort in-flight partial STT");
		assert.deepEqual(sent, ["Nhưng mà"]);

		// Late partial resolve must not resurrect caption after flush
		resolvePartial?.(new Response(JSON.stringify({ text: "stale cough" }), { status: 200 }));
		await new Promise((r) => setTimeout(r, 15));
		assert.equal(engine.caption, "");
		engine.stop();

		// 2. devicechange AEC swap during speaker-ducked U1 with queued U0 must restore duck (never stuck at 12%)
		const globalObj = globalThis as unknown as {
			window?: Record<string, unknown>;
			navigator?: Record<string, unknown>;
		};
		const prevWindow = globalObj.window;
		const prevNav = globalObj.navigator;
		const deviceListeners = new Set<() => void>();
		let currentDevices: { kind: string; deviceId: string; label: string }[] = [
			{ kind: "audiooutput", deviceId: "default", label: "MacBook Pro Speakers" },
		];
		const createdCtxs: { state: string }[] = [];
		let lastGainValue = 1;

		class DeviceSwapAudioCtx {
			state = "running";
			currentTime = 0;
			sampleRate = 24_000;
			destination = {};
			onstatechange: (() => void) | null = null;
			constructor() {
				createdCtxs.push(this);
			}
			createBiquadFilter() {
				return { type: "", frequency: { value: 0 }, Q: { value: 0 }, gain: { value: 0 }, connect() {} };
			}
			createDynamicsCompressor() {
				return { threshold: { value: 0 }, knee: { value: 0 }, ratio: { value: 0 }, attack: { value: 0 }, release: { value: 0 }, connect() {} };
			}
			createGain() {
				return {
					gain: {
						value: 1,
						cancelScheduledValues() {},
						setValueAtTime(v: number) {
							this.value = v;
							lastGainValue = v;
						},
						linearRampToValueAtTime(v: number) {
							this.value = v;
							lastGainValue = v;
						},
					},
					connect() {},
					disconnect() {},
				};
			}
			createAnalyser() {
				return { fftSize: 512, smoothingTimeConstant: 0.55, getByteTimeDomainData() {} };
			}
			createMediaStreamSource() {
				return { connect() {}, disconnect() {} };
			}
			createScriptProcessor() {
				return { onaudioprocess: null, connect() {}, disconnect() {} };
			}
			createBuffer(_ch: number, len: number, sr: number) {
				const data = new Float32Array(len);
				return { duration: len / sr, sampleRate: sr, copyToChannel(s: Float32Array) { data.set(s); }, getChannelData: () => data };
			}
			createBufferSource() {
				return { buffer: null, onended: null as (() => void) | null, connect() {}, disconnect() {}, start() {}, stop() {} };
			}
			async decodeAudioData() {
				return this.createBuffer(1, 24_000, 24_000);
			}
			async resume() {
				this.state = "running";
			}
			async close() {
				this.state = "closed";
			}
		}

		globalObj.window = { AudioContext: DeviceSwapAudioCtx };
		Object.defineProperty(globalThis, "navigator", {
			configurable: true,
			value: {
				mediaDevices: {
					enumerateDevices: async () => currentDevices,
					getUserMedia: async () => ({
						getTracks: () => [{ stop: () => {}, label: "Built-in Mic" }],
						getAudioTracks: () => [{ stop: () => {}, label: "Built-in Mic", applyConstraints: async () => {} }],
					}),
					addEventListener: (name: string, fn: () => void) => {
						if (name === "devicechange") deviceListeners.add(fn);
					},
					removeEventListener: (name: string, fn: () => void) => {
						if (name === "devicechange") deviceListeners.delete(fn);
					},
				},
			},
		});

		try {
			let t2 = 80_000;
			let releaseU0: ((res: Response) => void) | undefined;
			const chat2 = makeChat([], { count: 0 }, { entries: [{ id: 1, model: [] }], docs: {} });
			const engine2 = new ComposerVoiceEngine(
				() => chat2,
				() => makePrefs(),
				() => makeStatus(true, true),
				() => {},
				{
					fetchFn: (input) => {
						const url = String(input);
						if (url.includes("/voice/tts")) {
							return Promise.resolve(
								new Response(new Uint8Array(64), {
									status: 200,
									headers: { "Content-Type": "audio/mpeg", "X-Audio-Format": "encoded" },
								}),
							);
						}
						if (url.includes("partial=1")) {
							return Promise.resolve(new Response(JSON.stringify({ text: "", skipped: true }), { status: 200 }));
						}
						return new Promise<Response>((resolve) => {
							releaseU0 = resolve;
						});
					},
					now: () => t2,
					isCoarsePointer: () => false,
					headersFn: () => ({}),
				},
			);

			engine2.toggleRealtime();
			await new Promise((r) => setTimeout(r, 25));

			// Queue completed U0 (wasDucked=false) while speaker output is active
			for (let i = 0; i < 3; i++) {
				t2 += 100;
				engine2.processCaptureFrame(quiet, SR);
			}
			for (let i = 0; i < 3; i++) {
				t2 += 100;
				engine2.processCaptureFrame(loud, SR);
			}
			for (let i = 0; i < 9; i++) {
				t2 += 100;
				engine2.processCaptureFrame(quiet, SR);
			}
			await new Promise((r) => setTimeout(r, 15));

			// Delayed TTS starts -> user begins speaker-ducked U1 (duckFactor = 0.12)
			engine2.handleViewSnapshot({
				entries: [{ id: 1, model: [] }],
				docs: {
					"pi.live": {
						run: { taskId: 801 },
						generation: { attempt: 1, message: { role: "assistant", content: [{ type: "text", text: "Câu trả lời đang phát trên loa. " }] } },
					},
				},
			});
			await new Promise((r) => setTimeout(r, 20));
			t2 += 600;
			for (let i = 0; i < 3; i++) {
				t2 += 100;
				engine2.processCaptureFrame(loud, SR);
			}
			assert.equal(engine2.ducked, true);
			assert.ok(lastGainValue < 0.5, "TTS should be ducked before devicechange");

			// Plug in AirPods -> devicechange flips echoCancellation true -> false -> swaps mic stream mid-ducked U1
			currentDevices = [{ kind: "audiooutput", deviceId: "default", label: "AirPods Pro" }];
			for (const listener of deviceListeners) listener();
			await new Promise((r) => setTimeout(r, 30));

			assert.equal(engine2.ducked, false, "devicechange resetting VAD mid-duck must restore duck immediately");
			assert.equal(lastGainValue, 1, "playback volume must return to 100% instead of sticking at 12%");

			releaseU0?.(new Response(JSON.stringify({ text: "" }), { status: 200 }));
			await new Promise((r) => setTimeout(r, 20));
			assert.equal(lastGainValue, 1);
			engine2.stop();

			// 3. devicechange mid-piece (when the aborted piece was the only job in flight) must clear caption
			//    AND clear confirmed headset barge-in so the next assistant turn is NOT swallowed!
			const spokenAfterUnplug: string[] = [];
			const prevUtor = (globalThis as unknown as { SpeechSynthesisUtterance?: unknown }).SpeechSynthesisUtterance;
			class CaptureSwapUtor {
				lang = "";
				volume = 1;
				voice = undefined;
				onend: (() => void) | null = null;
				onerror: (() => void) | null = null;
				readonly text: string;
				constructor(text: string) {
					this.text = text;
				}
			}
			(globalThis as unknown as { SpeechSynthesisUtterance?: unknown }).SpeechSynthesisUtterance = CaptureSwapUtor;
			(globalObj.window as Record<string, unknown>).speechSynthesis = {
				getVoices: () => [],
				speak: (u: { text: string; onend?: (() => void) | null }) => {
					spokenAfterUnplug.push(u.text);
					u.onend?.();
				},
				cancel: () => {},
			};

			try {
				// 3A. Frozen caption check: Piece 1 resolved -> Piece 2 in flight -> plug in AirPods -> caption clears!
				currentDevices = [{ kind: "audiooutput", deviceId: "default", label: "MacBook Pro Speakers" }];
				let t3 = 90_000;
				let pieceCalls = 0;
				const eng3A = new ComposerVoiceEngine(
					() => makeChat([], { count: 0 }, { entries: [{ id: 1, model: [] }], docs: {} }),
					() => makePrefs(),
					() => makeStatus(true, false),
					() => {},
					{
						fetchFn: (input, init) => {
							if (String(input).includes("partial=1")) {
								return Promise.resolve(new Response(JSON.stringify({ text: "", skipped: true }), { status: 200 }));
							}
							pieceCalls += 1;
							if (pieceCalls === 1) {
								return Promise.resolve(new Response(JSON.stringify({ text: "Phần một của câu dài" }), { status: 200 }));
							}
							return new Promise<Response>((_resolve, reject) => {
								init?.signal?.addEventListener("abort", () => {
									const err = new Error("Aborted");
									err.name = "AbortError";
									reject(err);
								});
							});
						},
						now: () => t3,
						isCoarsePointer: () => false,
						headersFn: () => ({}),
						pieceMinMs: 500,
						pieceMaxMs: 2_000,
						piecePauseMs: 200,
					},
				);
				eng3A.toggleRealtime();
				await new Promise((r) => setTimeout(r, 25));
				for (let i = 0; i < 3; i++) {
					t3 += 100;
					eng3A.processCaptureFrame(quiet, SR);
				}
				for (let i = 0; i < 6; i++) {
					t3 += 100;
					eng3A.processCaptureFrame(loud, SR);
				}
				for (let i = 0; i < 2; i++) {
					t3 += 100;
					eng3A.processCaptureFrame(quiet, SR);
				}
				t3 += 100;
				eng3A.processCaptureFrame(loud, SR); // piece 1 emitted and resolves
				await new Promise((r) => setTimeout(r, 20));
				assert.equal(eng3A.caption, "Phần một của câu dài");
				for (let i = 0; i < 6; i++) {
					t3 += 100;
					eng3A.processCaptureFrame(loud, SR);
				}
				for (let i = 0; i < 2; i++) {
					t3 += 100;
					eng3A.processCaptureFrame(quiet, SR);
				}
				t3 += 100;
				eng3A.processCaptureFrame(loud, SR); // piece 2 in flight (only job!)
				await new Promise((r) => setTimeout(r, 10));

				currentDevices = [{ kind: "audiooutput", deviceId: "default", label: "AirPods Pro" }];
				for (const listener of deviceListeners) listener();
				await new Promise((r) => setTimeout(r, 30));
				assert.equal(eng3A.caption, "", "devicechange aborting the sole in-flight piece must clear stale caption");
				assert.equal(eng3A.phase, "listening");
				eng3A.stop();

				// 3B. Confirmed headset barge-in mid-piece -> unplug AirPods -> next assistant reply MUST still speak!
				currentDevices = [{ kind: "audiooutput", deviceId: "default", label: "AirPods Pro" }];
				let t4 = 95_000;
				const eng3B = new ComposerVoiceEngine(
					() => makeChat([], { count: 0 }, { entries: [{ id: 1, model: [] }], docs: {} }),
					() => makePrefs(),
					() => makeStatus(true, false),
					() => {},
					{
						fetchFn: (input, init) => {
							if (String(input).includes("partial=1")) {
								return Promise.resolve(new Response(JSON.stringify({ text: "", skipped: true }), { status: 200 }));
							}
							return new Promise<Response>((_resolve, reject) => {
								init?.signal?.addEventListener("abort", () => {
									const err = new Error("Aborted");
									err.name = "AbortError";
									reject(err);
								});
							});
						},
						now: () => t4,
						isCoarsePointer: () => false,
						headersFn: () => ({}),
						pieceMinMs: 500,
						pieceMaxMs: 2_000,
						piecePauseMs: 200,
					},
				);
				eng3B.toggleRealtime();
				await new Promise((r) => setTimeout(r, 25));
				// Start TTS #1 (speaking on AirPods) -> instant headset barge-in (#bargeIn = "confirmed")
				(globalObj.window as Record<string, unknown>).speechSynthesis = {
					getVoices: () => [],
					speak: () => {},
					cancel: () => {},
				};
				eng3B.handleViewSnapshot({
					entries: [{ id: 1, model: [] }],
					docs: {
						"pi.live": {
							run: { taskId: 810 },
							generation: { attempt: 1, message: { role: "assistant", content: [{ type: "text", text: "Câu bot đang đọc trên tai nghe. " }] } },
						},
					},
				});
				assert.equal(eng3B.reading, true);
				for (let i = 0; i < 6; i++) {
					t4 += 100;
					eng3B.processCaptureFrame(loud, SR);
				}
				assert.equal(eng3B.reading, false);
				for (let i = 0; i < 2; i++) {
					t4 += 100;
					eng3B.processCaptureFrame(quiet, SR);
				}
				t4 += 100;
				eng3B.processCaptureFrame(loud, SR); // piece 1 in flight under #bargeIn === "confirmed"
				await new Promise((r) => setTimeout(r, 10));

				// Unplug AirPods -> devicechange flips AEC false -> true
				(globalObj.window as Record<string, unknown>).speechSynthesis = {
					getVoices: () => [],
					speak: (u: { text: string; onend?: (() => void) | null }) => {
						spokenAfterUnplug.push(u.text);
						u.onend?.();
					},
					cancel: () => {},
				};
				currentDevices = [{ kind: "audiooutput", deviceId: "default", label: "MacBook Pro Speakers" }];
				for (const listener of deviceListeners) listener();
				await new Promise((r) => setTimeout(r, 30));

				// Next assistant turn arrives -> MUST speak instead of being swallowed by stale #bargeIn === "confirmed"!
				eng3B.handleViewSnapshot({
					entries: [{ id: 1, model: [] }],
					docs: {
						"pi.live": {
							run: { taskId: 811 },
							generation: { attempt: 1, message: { role: "assistant", content: [{ type: "text", text: "Câu trả lời mới phát trên loa. " }] } },
						},
					},
				});
				assert.deepEqual(spokenAfterUnplug, ["Câu trả lời mới phát trên loa."]);
				eng3B.stop();
			} finally {
				if (prevUtor === undefined) delete (globalThis as unknown as { SpeechSynthesisUtterance?: unknown }).SpeechSynthesisUtterance;
				else (globalThis as unknown as { SpeechSynthesisUtterance?: unknown }).SpeechSynthesisUtterance = prevUtor;
			}
		} finally {
			for (const ctx of createdCtxs) ctx.state = "closed";
			if (prevWindow === undefined) delete globalObj.window;
			else globalObj.window = prevWindow;
			if (prevNav === undefined) delete globalObj.navigator;
			else Object.defineProperty(globalThis, "navigator", { configurable: true, value: prevNav });
		}
	});
});

describe("Tab-wide kept.ts & Realtime auto-resume", () => {
	it("enforces single-slot storage, TTL expiry, StrictMode non-destructive read, and key-scoped clear", () => {
		const storage = makeMemoryStorage();
		const now = 1_000_000;

		writeKeptRealtime(
			{ key: "sessA#main", muted: false, lastCommittedId: 5, spokenLiveKey: "101:1", spokenLiveOffset: 24, savedAt: now },
			storage,
		);
		// Multiple reads (StrictMode double-mount) must not delete the valid entry
		assert.equal(readKeptRealtime("sessA#main", now + 1_000, storage)?.lastCommittedId, 5);
		assert.equal(readKeptRealtime("sessA#main", now + 2_000, storage)?.spokenLiveOffset, 24);
		assert.equal(readKeptRealtime("sessB#main", now + 2_000, storage), undefined);

		// Starting in B overwrites A (prevents cross-chat ambush when returning to A)
		writeKeptRealtime({ key: "sessB#main", muted: true, lastCommittedId: 2, spokenLiveOffset: 0, savedAt: now + 3_000 }, storage);
		assert.equal(readKeptRealtime("sessA#main", now + 4_000, storage), undefined);
		assert.equal(readKeptRealtime("sessB#main", now + 4_000, storage)?.muted, true);

		// Scoped clear for A must not clobber B
		clearKeptRealtime("sessA#main", storage);
		assert.equal(readKeptRealtime("sessB#main", now + 4_000, storage)?.key, "sessB#main");

		// Expired entry (> KEPT_RESUME_TTL_MS) is dropped
		assert.equal(readKeptRealtime("sessB#main", now + 3_000 + KEPT_RESUME_TTL_MS + 1, storage), undefined);

		// Draft keys are never stored
		writeKeptRealtime({ key: "__composer_draft__", muted: false, lastCommittedId: -1, spokenLiveOffset: 0, savedAt: now }, storage);
		assert.equal(readKeptRealtime("__composer_draft__", now, storage), undefined);
	});

	it("replays missed replies within 30s, re-baselines after >30s, handles muted & iOS gesture-blocked resume, and separates unmount from explicit stop", async () => {
		const globalObj = globalThis as unknown as {
			window?: Record<string, unknown>;
			navigator?: Record<string, unknown>;
			SpeechSynthesisUtterance?: unknown;
		};
		const prevWindow = globalObj.window;
		const prevNav = globalObj.navigator;
		const prevUtor = globalObj.SpeechSynthesisUtterance;

		const spoken: string[] = [];
		let getUserMediaCalls = 0;
		let rejectNextMicWithNotAllowed = false;

		class FakeUtterance {
			lang = "";
			volume = 1;
			voice = undefined;
			onend: (() => void) | null = null;
			onerror: (() => void) | null = null;
			readonly text: string;
			constructor(text: string) {
				this.text = text;
			}
		}

		globalObj.window = {
			speechSynthesis: {
				getVoices: () => [],
				speak: (u: { text: string; onend?: (() => void) | null }) => {
					spoken.push(u.text);
					u.onend?.();
				},
				cancel: () => {},
			},
		};
		globalObj.SpeechSynthesisUtterance = FakeUtterance;
		Object.defineProperty(globalThis, "navigator", {
			configurable: true,
			value: {
				mediaDevices: {
					enumerateDevices: async () => [],
					getUserMedia: async () => {
						getUserMediaCalls += 1;
						if (rejectNextMicWithNotAllowed) {
							rejectNextMicWithNotAllowed = false;
							const err = new Error("NotAllowed");
							err.name = "NotAllowedError";
							throw err;
						}
						return {
							getTracks: () => [{ stop: () => {}, label: "Built-in Mic" }],
							getAudioTracks: () => [{ stop: () => {}, label: "Built-in Mic", applyConstraints: async () => {} }],
						};
					},
				},
			},
		});

		try {
			let now = 500_000;
			let explicitStops = 0;
			const chat = makeChat([], { count: 0 });

			// 1. Within 30s reload window: replays missed committed entry id=3 (saved lastCommittedId=2) and skips id<=2
			const eng1 = new ComposerVoiceEngine(
				() => chat,
				() => makePrefs(),
				() => makeStatus(true, false),
				() => {},
				{
					now: () => now,
					openCapture: () => {},
					onExplicitStop: () => {
						explicitStops += 1;
					},
				},
			);
			eng1.resumeRealtime({
				key: "sess1#main",
				muted: false,
				lastCommittedId: 2,
				spokenLiveOffset: 0,
				savedAt: now - 5_000,
			});
			eng1.handleViewSnapshot({
				entries: [
					{ id: 2, model: [{ role: "assistant", stopReason: "stop", content: [{ type: "text", text: "Câu cũ đã đọc rồi." }] }] },
					{ id: 3, model: [{ role: "assistant", stopReason: "stop", content: [{ type: "text", text: "Câu mới đến lúc reload." }] }] },
				],
				docs: {},
			});
			assert.deepEqual(spoken, ["Câu mới đến lúc reload."]);

			// suspendForUnmount() returns fresh cursor (lastCommittedId=3) WITHOUT triggering onExplicitStop
			const snap = eng1.suspendForUnmount();
			assert.equal(snap?.lastCommittedId, 3);
			assert.equal(explicitStops, 0);

			// 2. Beyond 30s replay window (5 min later): re-baselines to maxEntryId without re-reading old replies
			spoken.length = 0;
			const eng2 = new ComposerVoiceEngine(
				() => chat,
				() => makePrefs(),
				() => makeStatus(true, false),
				() => {},
				{ now: () => now, openCapture: () => {} },
			);
			eng2.resumeRealtime({
				key: "sess1#main",
				muted: true,
				lastCommittedId: 3,
				spokenLiveOffset: 0,
				savedAt: now - KEPT_REPLAY_WINDOW_MS - 60_000,
			});
			assert.equal(eng2.muted, true);
			assert.equal(getUserMediaCalls, 0, "muted auto-resume must never call getUserMedia");
			eng2.handleViewSnapshot({
				entries: [
					{ id: 4, model: [{ role: "assistant", stopReason: "stop", content: [{ type: "text", text: "Tin cũ 5 phút trước." }] }] },
				],
				docs: {},
			});
			assert.deepEqual(spoken, [], "stale >30s return must not read old replies aloud");
			eng2.stop();

			// 3. Auto-resume NotAllowedError (iOS Safari without gesture) enters audioBlocked instead of wiping kept,
			//    and unblock() triggers capture opening cleanly inside the user tap.
			let explicitStops3 = 0;
			rejectNextMicWithNotAllowed = true;
			const eng3 = new ComposerVoiceEngine(
				() => chat,
				() => makePrefs(),
				() => makeStatus(true, false),
				() => {},
				{
					now: () => now,
					onExplicitStop: () => {
						explicitStops3 += 1;
					},
				},
			);
			eng3.resumeRealtime({
				key: "sess1#main",
				muted: false,
				lastCommittedId: 4,
				spokenLiveOffset: 0,
				savedAt: now - 1_000,
			});
			await new Promise((r) => setTimeout(r, 20));
			assert.equal(eng3.mode, "realtime", "auto-resume NotAllowedError must stay realtime (audioBlocked)");
			assert.equal(eng3.audioBlocked, true);
			assert.equal(explicitStops3, 0, "must NOT clear kept state when blocked by missing gesture");
			assert.equal(getUserMediaCalls, 1);

			// User taps to unblock -> retries capture
			eng3.unblock();
			await new Promise((r) => setTimeout(r, 20));
			assert.equal(getUserMediaCalls, 2, "unblock() must open deferred microphone capture");

			// Explicit stop() fires onExplicitStop
			eng3.stop();
			assert.equal(explicitStops3, 1);

			// 4. Split-pane unmount: unmounting an idle sibling pane returns undefined and does not clobber kept
			const storage = makeMemoryStorage();
			writeKeptRealtime({ key: "sessSplit#main", muted: false, lastCommittedId: 1, spokenLiveOffset: 0, savedAt: now }, storage);
			const idlePane = new ComposerVoiceEngine(
				() => undefined,
				() => makePrefs(),
				() => makeStatus(true, false),
				() => {},
				{ openCapture: () => {} },
			);
			const unreg = voiceEngineRegistry.register("sessSplit#main", idlePane, {
				onUnmount: (e) => {
					const s = e.suspendForUnmount();
					if (s !== undefined) writeKeptRealtime({ key: "sessSplit#main", ...s, savedAt: now }, storage);
				},
			});
			unreg();
			assert.equal(readKeptRealtime("sessSplit#main", now, storage)?.lastCommittedId, 1);

			// 5. StrictMode double-mount after >30s return must NOT replay 2-hour-old history on Mount 2
			spoken.length = 0;
			const oldHistoryView = {
				entries: [
					{ id: 10, model: [{ role: "assistant", stopReason: "stop", content: [{ type: "text", text: "Tin nhắn cũ từ 2 tiếng trước." }] }] },
				],
				docs: {},
			};
			const chatHistory = makeChat([], { count: 0 }, oldHistoryView);
			const strictMount1 = new ComposerVoiceEngine(
				() => chatHistory,
				() => makePrefs(),
				() => makeStatus(true, false),
				() => {},
				{ now: () => now, openCapture: () => {} },
			);
			// Mount 1 resumes after >30s (withinReplay=false), immediately unmounts before watch resolves
			strictMount1.resumeRealtime({
				key: "sessStrict#main",
				muted: false,
				lastCommittedId: 5,
				spokenLiveOffset: 0,
				savedAt: now - KEPT_REPLAY_WINDOW_MS - 60_000,
			});
			const snapAfterMount1 = strictMount1.suspendForUnmount();
			assert.equal(snapAfterMount1?.lastCommittedId, -1, "unbaselined engine must emit lastCommittedId: -1");

			const strictMount2 = new ComposerVoiceEngine(
				() => chatHistory,
				() => makePrefs(),
				() => makeStatus(true, false),
				() => {},
				{ now: () => now, openCapture: () => {} },
			);
			strictMount2.resumeRealtime({
				key: "sessStrict#main",
				...snapAfterMount1!,
				savedAt: now,
			});
			await new Promise((r) => setTimeout(r, 15));
			assert.deepEqual(spoken, [], "StrictMode Mount 2 with lastCommittedId=-1 must re-baseline instead of replaying old history");
			strictMount2.stop();
		} finally {
			if (prevWindow === undefined) delete globalObj.window;
			else globalObj.window = prevWindow;
			if (prevNav === undefined) delete globalObj.navigator;
			else Object.defineProperty(globalThis, "navigator", { configurable: true, value: prevNav });
			if (prevUtor === undefined) delete globalObj.SpeechSynthesisUtterance;
			else globalObj.SpeechSynthesisUtterance = prevUtor;
		}
	});

	it("recovers deferred mic & missed 30s reply when suspended AudioContext resolves asynchronously or on unblock() tap", async () => {
		const globalObj = globalThis as unknown as {
			window?: Record<string, unknown>;
			SpeechSynthesisUtterance?: unknown;
		};
		const prevWindow = globalObj.window;
		const prevUtor = globalObj.SpeechSynthesisUtterance;

		const spoken: string[] = [];
		let allowAutoResume = true;
		let latestCtx: { state: string; onstatechange: (() => void) | null } | undefined;

		class SuspendedAudioCtx {
			state = "suspended";
			currentTime = 0;
			sampleRate = 24_000;
			destination = {};
			onstatechange: (() => void) | null = null;
			constructor() {
				latestCtx = this;
			}
			createBiquadFilter() {
				return { type: "", frequency: { value: 0 }, Q: { value: 0 }, gain: { value: 0 }, connect() {} };
			}
			createDynamicsCompressor() {
				return { threshold: { value: 0 }, knee: { value: 0 }, ratio: { value: 0 }, attack: { value: 0 }, release: { value: 0 }, connect() {} };
			}
			createGain() {
				return {
					gain: { value: 1, cancelScheduledValues() {}, setValueAtTime() {}, linearRampToValueAtTime() {} },
					connect() {},
				};
			}
			createAnalyser() {
				return { fftSize: 512, smoothingTimeConstant: 0.55, getByteTimeDomainData() {} };
			}
			createBuffer(_ch: number, len: number, sr: number) {
				const data = new Float32Array(len);
				return { duration: len / sr, sampleRate: sr, copyToChannel() {}, getChannelData: () => data };
			}
			createBufferSource() {
				return { buffer: null, onended: null, connect() {}, disconnect() {}, start() {}, stop() {} };
			}
			async resume() {
				if (!allowAutoResume) return;
				await new Promise((r) => setTimeout(r, 10));
				this.state = "running";
				this.onstatechange?.();
			}
		}
		class FakeUtor {
			lang = "";
			volume = 1;
			voice = undefined;
			onend: (() => void) | null = null;
			onerror: (() => void) | null = null;
			readonly text: string;
			constructor(text: string) {
				this.text = text;
			}
		}

		globalObj.window = {
			AudioContext: SuspendedAudioCtx,
			speechSynthesis: {
				getVoices: () => [],
				speak: (u: { text: string; onend?: (() => void) | null }) => {
					spoken.push(u.text);
					u.onend?.();
				},
				cancel: () => {},
			},
		};
		globalObj.SpeechSynthesisUtterance = FakeUtor;

		try {
			const now = 900_000;
			const missedView = {
				entries: [
					{ id: 2, model: [{ role: "assistant", stopReason: "stop", content: [{ type: "text", text: "Câu cũ." }] }] },
					{ id: 3, model: [{ role: "assistant", stopReason: "stop", content: [{ type: "text", text: "Câu lỡ trong lúc reload." }] }] },
				],
				docs: {},
			};
			const chat = makeChat([], { count: 0 }, missedView);

			// Case A: AudioContext starts suspended and resumes asynchronously 10ms later (desktop Chrome/Safari)
			let micOpensA = 0;
			allowAutoResume = true;
			const engA = new ComposerVoiceEngine(
				() => chat,
				() => makePrefs(),
				() => makeStatus(true, false),
				() => {},
				{
					now: () => now,
					openCapture: () => {
						micOpensA += 1;
					},
				},
			);
			engA.resumeRealtime({
				key: "sessAsync#main",
				muted: false,
				lastCommittedId: 2,
				spokenLiveOffset: 0,
				savedAt: now - 3_000,
			});
			// Initially blocked until async resume completes
			assert.equal(engA.audioBlocked, true);
			assert.equal(micOpensA, 0);
			await new Promise((r) => setTimeout(r, 35));
			assert.equal(engA.audioBlocked, false);
			assert.equal(micOpensA, 1, "onStateRunning must open deferred mic capture once AudioContext resumes");
			assert.deepEqual(spoken, ["Câu lỡ trong lúc reload."], "deferred rebind must deliver missed 30s reply once unblocked");
			engA.stop();

			// Case B: iOS Safari stays suspended until user tap -> missed reply preserved until unblock()
			spoken.length = 0;
			if (latestCtx !== undefined) latestCtx.state = "suspended";
			allowAutoResume = false;
			let micOpensB = 0;
			const engB = new ComposerVoiceEngine(
				() => chat,
				() => makePrefs(),
				() => makeStatus(true, false),
				() => {},
				{
					now: () => now,
					openCapture: () => {
						micOpensB += 1;
					},
				},
			);
			engB.resumeRealtime({
				key: "sessIos#main",
				muted: false,
				lastCommittedId: 2,
				spokenLiveOffset: 0,
				savedAt: now - 3_000,
			});
			await new Promise((r) => setTimeout(r, 25));
			assert.equal(engB.audioBlocked, true);
			assert.equal(micOpensB, 0);
			assert.deepEqual(spoken, [], "must not drain/drop missed reply while audioBlocked");

			// User taps to unblock -> AudioContext resumes, mic opens, and missed reply is spoken
			// First simulate React's `useEffect(() => engine.rebind(), [engine, feed])` firing while still suspended!
			engB.rebind();
			await new Promise((r) => setTimeout(r, 15));
			assert.deepEqual(spoken, [], "rebind() while #deferredRebind is true must NOT drain/drop missed reply");

			allowAutoResume = true;
			engB.unblock();
			await new Promise((r) => setTimeout(r, 35));
			assert.equal(engB.audioBlocked, false);
			assert.equal(micOpensB, 1, "unblock() must open deferred mic once");
			assert.deepEqual(spoken, ["Câu lỡ trong lúc reload."], "unblock() must replay preserved missed reply");
			engB.stop();

			// Case C: Muted auto-resume on suspended AudioContext -> tapping Unmute (`setMuted(false)`) must
			//         unlock playback, clear #deferredRebind (delivering missed reply), and open mic in that same tap!
			spoken.length = 0;
			if (latestCtx !== undefined) latestCtx.state = "suspended";
			allowAutoResume = false;
			let micOpensC = 0;
			const engC = new ComposerVoiceEngine(
				() => chat,
				() => makePrefs(),
				() => makeStatus(true, false),
				() => {},
				{
					now: () => now,
					openCapture: () => {
						micOpensC += 1;
					},
				},
			);
			engC.resumeRealtime({
				key: "sessMutedBlocked#main",
				muted: true,
				lastCommittedId: 2,
				spokenLiveOffset: 0,
				savedAt: now - 3_000,
			});
			await new Promise((r) => setTimeout(r, 20));
			assert.equal(engC.muted, true);
			assert.equal(engC.audioBlocked, true);
			assert.equal(micOpensC, 0);

			allowAutoResume = true;
			engC.setMuted(false);
			await new Promise((r) => setTimeout(r, 35));
			assert.equal(engC.muted, false);
			assert.equal(engC.audioBlocked, false, "setMuted(false) while audioBlocked must route through unblock()");
			assert.equal(micOpensC, 1, "setMuted(false) must open mic once");
			assert.deepEqual(spoken, ["Câu lỡ trong lúc reload."], "setMuted(false) must run deferred rebind and deliver missed reply");
			engC.stop();
		} finally {
			if (latestCtx !== undefined) latestCtx.state = "closed";
			if (prevWindow === undefined) delete globalObj.window;
			else globalObj.window = prevWindow;
			if (prevUtor === undefined) delete globalObj.SpeechSynthesisUtterance;
			else globalObj.SpeechSynthesisUtterance = prevUtor;
		}
	});

	it("resets SharedVoicePlayback timeline on closed AudioContext and prevents #demoteDuckToPending leak + cross-utterance duck clobber", async () => {
		const globalObj = globalThis as unknown as {
			window?: Record<string, unknown>;
			SpeechSynthesisUtterance?: unknown;
		};
		const prevWindow = globalObj.window;
		const prevUtor = globalObj.SpeechSynthesisUtterance;

		const scheduledStarts: number[] = [];
		const sourceEndedRef: { current: (() => void) | null } = { current: null };
		let ctxCount = 0;
		let curCtx: { state: string; currentTime: number } | undefined;

		class ClockAudioCtx {
			state = "running";
			currentTime: number;
			sampleRate = 24_000;
			destination = {};
			onstatechange: (() => void) | null = null;
			constructor() {
				ctxCount += 1;
				this.currentTime = ctxCount === 1 ? 120 : 0;
				curCtx = this;
			}
			createBiquadFilter() {
				return { type: "", frequency: { value: 0 }, Q: { value: 0 }, gain: { value: 0 }, connect() {} };
			}
			createDynamicsCompressor() {
				return { threshold: { value: 0 }, knee: { value: 0 }, ratio: { value: 0 }, attack: { value: 0 }, release: { value: 0 }, connect() {} };
			}
			createGain() {
				return {
					gain: { value: 1, cancelScheduledValues() {}, setValueAtTime() {}, linearRampToValueAtTime() {} },
					connect() {},
				};
			}
			createAnalyser() {
				return { fftSize: 512, smoothingTimeConstant: 0.55, getByteTimeDomainData() {} };
			}
			createBuffer(_ch: number, len: number, sr: number) {
				const data = new Float32Array(len);
				return { duration: len / sr, sampleRate: sr, copyToChannel(s: Float32Array) { data.set(s); }, getChannelData: () => data };
			}
			createBufferSource() {
				const src = {
					buffer: null,
					onended: null as (() => void) | null,
					connect() {},
					disconnect() {},
					start(at = 0) {
						scheduledStarts.push(at);
						sourceEndedRef.current = () => src.onended?.();
					},
					stop() {},
				};
				return src;
			}
			async decodeAudioData() {
				return this.createBuffer(1, 24_000, 24_000);
			}
			async resume() {
				this.state = "running";
			}
		}

		globalObj.window = { AudioContext: ClockAudioCtx };

		try {
			// 1. Closed AudioContext reset: ctx1 played at t=120s -> closed -> ctx2 at t=0 must schedule at ~0.02s, not 121.02s!
			const pb = new SharedVoicePlayback();
			const owner = Symbol("test-owner");
			pb.claim(owner, {});
			const ctx1 = pb.unlockSync(1)!;
			pb.scheduleBuffer(owner, ctx1.createBuffer(1, 24_000, 24_000), () => {});
			assert.ok(pb.nextPlayTime > 120);
			(ctx1 as unknown as { state: string }).state = "closed";
			scheduledStarts.length = 0;

			const ctx2 = pb.unlockSync(1)!;
			assert.equal(pb.nextPlayTime, 0, "closed AudioContext reset must clear stale #nextPlayTime");
			pb.scheduleBuffer(owner, ctx2.createBuffer(1, 24_000, 24_000), () => {});
			assert.ok((scheduledStarts.at(-1) ?? 999) < 1, `fresh AudioContext must schedule near t=0, got ${scheduledStarts.at(-1)}`);
			pb.releaseOwner(owner);
			(ctx2 as unknown as { state: string }).state = "closed";

			// 2. Natural TTS end during ducked STT (#demoteDuckToPending) must NOT leak #overlappedSpeakerTts into next clean utterance
			const SR = 16_000;
			const quiet = new Float32Array(1600).fill(0.0004);
			const loud = new Float32Array(1600).fill(0.02);
			let t = 100_000;
			const sent: string[] = [];
			let sttCall = 0;
			let releaseStt1: ((res: Response) => void) | undefined;
			const chat = makeChat(sent, { count: 0 }, { entries: [{ id: 1, model: [] }], docs: {} });
			const engine = new ComposerVoiceEngine(
				() => chat,
				() => makePrefs({ lang: "en-US" }),
				() => makeStatus(true, true),
				() => {},
				{
					fetchFn: (input) => {
						const url = String(input);
						if (url.includes("/voice/tts")) {
							return Promise.resolve(
								new Response(new Uint8Array(64), {
									status: 200,
									headers: { "Content-Type": "audio/mpeg", "X-Audio-Format": "encoded" },
								}),
							);
						}
						if (url.includes("partial=1")) {
							return Promise.resolve(new Response(JSON.stringify({ text: "", skipped: true }), { status: 200 }));
						}
						sttCall += 1;
						if (sttCall === 1) {
							return new Promise<Response>((resolve) => {
								releaseStt1 = resolve;
							});
						}
						return Promise.resolve(new Response(JSON.stringify({ text: "Sure." }), { status: 200 }));
					},
					now: () => t,
					isCoarsePointer: () => false,
					headersFn: () => ({}),
					openCapture: () => {},
					isWornHeadset: () => false,
				},
			);

			engine.toggleRealtime();
			await new Promise((r) => setTimeout(r, 15));
			engine.handleViewSnapshot({
				entries: [{ id: 1, model: [] }],
				docs: {
					"pi.live": {
						run: { taskId: 701 },
						generation: { attempt: 1, message: { role: "assistant", content: [{ type: "text", text: "Sure, I can check that for you right now. " }] } },
					},
				},
			});
			await new Promise((r) => setTimeout(r, 20));
			assert.equal(engine.reading, true);

			// User triggers speaker duck -> finishes utterance -> STT 1 stays pending while TTS ends naturally (#demoteDuckToPending)
			for (let i = 0; i < 3; i++) {
				t += 100;
				engine.processCaptureFrame(loud, SR);
			}
			for (let i = 0; i < 9; i++) {
				t += 100;
				engine.processCaptureFrame(quiet, SR);
			}
			sourceEndedRef.current?.(); // TTS finishes naturally while STT 1 is still pending
			assert.equal(engine.reading, false);
			releaseStt1?.(new Response(JSON.stringify({ text: "" }), { status: 200 }));
			await new Promise((r) => setTimeout(r, 20));

			// >5s later (past ECHO_TAIL_MS), user cleanly replies "Sure." (which appeared in bot speech) -> MUST NOT be dropped!
			t += 5_000;
			for (let i = 0; i < 3; i++) {
				t += 100;
				engine.processCaptureFrame(quiet, SR);
			}
			for (let i = 0; i < 3; i++) {
				t += 100;
				engine.processCaptureFrame(loud, SR);
			}
			for (let i = 0; i < 9; i++) {
				t += 100;
				engine.processCaptureFrame(quiet, SR);
			}
			await new Promise((r) => setTimeout(r, 25));
			assert.deepEqual(sent, ["Sure."], "clean post-TTS reply must not be poisoned by stale #overlappedSpeakerTts");
			engine.stop();

			// 3. Utterance 1 resolving empty while user is actively speaking ducked Utterance 2 must NOT clobber ducking
			let t3 = 200_000;
			const sent3: string[] = [];
			let call3 = 0;
			let releaseU1: ((res: Response) => void) | undefined;
			const chat3 = makeChat(sent3, { count: 0 }, { entries: [{ id: 1, model: [] }], docs: {} });
			const engine3 = new ComposerVoiceEngine(
				() => chat3,
				() => makePrefs(),
				() => makeStatus(true, true),
				() => {},
				{
					fetchFn: (input) => {
						const url = String(input);
						if (url.includes("/voice/tts")) {
							return Promise.resolve(
								new Response(new Uint8Array(64), {
									status: 200,
									headers: { "Content-Type": "audio/mpeg", "X-Audio-Format": "encoded" },
								}),
							);
						}
						if (url.includes("partial=1")) {
							return Promise.resolve(new Response(JSON.stringify({ text: "", skipped: true }), { status: 200 }));
						}
						call3 += 1;
						if (call3 === 1) {
							return new Promise<Response>((resolve) => {
								releaseU1 = resolve;
							});
						}
						return Promise.resolve(new Response(JSON.stringify({ text: "Nói tiếp câu hai." }), { status: 200 }));
					},
					now: () => t3,
					isCoarsePointer: () => false,
					headersFn: () => ({}),
					openCapture: () => {},
					isWornHeadset: () => false,
				},
			);

			engine3.toggleRealtime();
			await new Promise((r) => setTimeout(r, 15));
			// Utterance 1 finishes and enters pending STT
			for (let i = 0; i < 3; i++) {
				t3 += 100;
				engine3.processCaptureFrame(quiet, SR);
			}
			for (let i = 0; i < 3; i++) {
				t3 += 100;
				engine3.processCaptureFrame(loud, SR);
			}
			for (let i = 0; i < 9; i++) {
				t3 += 100;
				engine3.processCaptureFrame(quiet, SR);
			}
			await new Promise((r) => setTimeout(r, 15));

			// Delayed TTS starts while U1 is pending -> user starts speaking ducked Utterance 2
			engine3.handleViewSnapshot({
				entries: [{ id: 1, model: [] }],
				docs: {
					"pi.live": {
						run: { taskId: 702 },
						generation: { attempt: 1, message: { role: "assistant", content: [{ type: "text", text: "Đang phát phản hồi trễ đây nhé. " }] } },
					},
				},
			});
			await new Promise((r) => setTimeout(r, 20));
			t3 += 600;
			for (let i = 0; i < 3; i++) {
				t3 += 100;
				engine3.processCaptureFrame(loud, SR);
			}
			assert.equal(engine3.ducked, true);

			// U1 resolves empty while U2 is actively capturing under duck -> duck MUST stay active and U2 must finish and send!
			releaseU1?.(new Response(JSON.stringify({ text: "" }), { status: 200 }));
			await new Promise((r) => setTimeout(r, 20));
			assert.equal(engine3.ducked, true, "U1 resolving empty must not clobber active ducked U2");

			for (let i = 0; i < 9; i++) {
				t3 += 100;
				engine3.processCaptureFrame(quiet, SR);
			}
			await new Promise((r) => setTimeout(r, 25));
			assert.deepEqual(sent3, ["Nói tiếp câu hai."]);
			engine3.stop();

			// 4. U1 failing with HTTP 500 AND U1 with wasDucked=true resolving empty after Sentence 2 re-ducked U2
			//    must BOTH preserve U2's active speaker ducking and deliver U2 cleanly!
			let t4 = 300_000;
			const sent4: string[] = [];
			let call4 = 0;
			let releaseU1Err: ((res: Response) => void) | undefined;
			const chat4 = makeChat(sent4, { count: 0 }, { entries: [{ id: 1, model: [] }], docs: {} });
			const engine4 = new ComposerVoiceEngine(
				() => chat4,
				() => makePrefs(),
				() => makeStatus(true, true),
				() => {},
				{
					fetchFn: (input) => {
						const url = String(input);
						if (url.includes("/voice/tts")) {
							return Promise.resolve(
								new Response(new Uint8Array(64), {
									status: 200,
									headers: { "Content-Type": "audio/mpeg", "X-Audio-Format": "encoded" },
								}),
							);
						}
						if (url.includes("partial=1")) {
							return Promise.resolve(new Response(JSON.stringify({ text: "", skipped: true }), { status: 200 }));
						}
						call4 += 1;
						if (call4 === 1) {
							return new Promise<Response>((resolve) => {
								releaseU1Err = resolve;
							});
						}
						return Promise.resolve(new Response(JSON.stringify({ text: "Câu hai vẫn gửi được." }), { status: 200 }));
					},
					now: () => t4,
					isCoarsePointer: () => false,
					headersFn: () => ({}),
					openCapture: () => {},
					isWornHeadset: () => false,
				},
			);

			engine4.toggleRealtime();
			await new Promise((r) => setTimeout(r, 15));
			for (let i = 0; i < 3; i++) {
				t4 += 100;
				engine4.processCaptureFrame(quiet, SR);
			}
			for (let i = 0; i < 3; i++) {
				t4 += 100;
				engine4.processCaptureFrame(loud, SR);
			}
			for (let i = 0; i < 9; i++) {
				t4 += 100;
				engine4.processCaptureFrame(quiet, SR);
			}
			await new Promise((r) => setTimeout(r, 15));

			engine4.handleViewSnapshot({
				entries: [{ id: 1, model: [] }],
				docs: {
					"pi.live": {
						run: { taskId: 703 },
						generation: { attempt: 1, message: { role: "assistant", content: [{ type: "text", text: "Câu bot đang phát song song. " }] } },
					},
				},
			});
			await new Promise((r) => setTimeout(r, 20));
			t4 += 600;
			for (let i = 0; i < 3; i++) {
				t4 += 100;
				engine4.processCaptureFrame(loud, SR);
			}
			assert.equal(engine4.ducked, true);

			// U1 returns HTTP 500 while U2 is actively capturing under duck -> duck MUST stay active and U2 must deliver
			releaseU1Err?.(new Response("err", { status: 500 }));
			await new Promise((r) => setTimeout(r, 20));
			assert.equal(engine4.ducked, true, "U1 HTTP error must not wipe active ducked U2");
			for (let i = 0; i < 9; i++) {
				t4 += 100;
				engine4.processCaptureFrame(quiet, SR);
			}
			await new Promise((r) => setTimeout(r, 25));
			assert.deepEqual(sent4, ["Câu hai vẫn gửi được."]);
			engine4.stop();

			// 5. U1 (wasDucked=true) settling empty after TTS #1 ended and Sentence 2 re-ducked U2 must NOT flush U2
			let t5 = 400_000;
			const sent5: string[] = [];
			let call5 = 0;
			let releaseDuckedU1: ((res: Response) => void) | undefined;
			const chat5 = makeChat(sent5, { count: 0 }, { entries: [{ id: 1, model: [] }], docs: {} });
			const engine5 = new ComposerVoiceEngine(
				() => chat5,
				() => makePrefs(),
				() => makeStatus(true, true),
				() => {},
				{
					fetchFn: (input) => {
						const url = String(input);
						if (url.includes("/voice/tts")) {
							return Promise.resolve(
								new Response(new Uint8Array(64), {
									status: 200,
									headers: { "Content-Type": "audio/mpeg", "X-Audio-Format": "encoded" },
								}),
							);
						}
						if (url.includes("partial=1")) {
							return Promise.resolve(new Response(JSON.stringify({ text: "", skipped: true }), { status: 200 }));
						}
						call5 += 1;
						if (call5 === 1) {
							return new Promise<Response>((resolve) => {
								releaseDuckedU1 = resolve;
							});
						}
						return Promise.resolve(new Response(JSON.stringify({ text: "Câu hai sau khi nối lại." }), { status: 200 }));
					},
					now: () => t5,
					isCoarsePointer: () => false,
					headersFn: () => ({}),
					openCapture: () => {},
					isWornHeadset: () => false,
				},
			);

			engine5.toggleRealtime();
			await new Promise((r) => setTimeout(r, 15));
			engine5.handleViewSnapshot({
				entries: [{ id: 1, model: [] }],
				docs: {
					"pi.live": {
						run: { taskId: 704 },
						generation: { attempt: 1, message: { role: "assistant", content: [{ type: "text", text: "Câu một của bot đang đọc. " }] } },
					},
				},
			});
			await new Promise((r) => setTimeout(r, 20));
			// U1 ducks TTS #1 and finishes speech -> wasDucked=true in queue
			for (let i = 0; i < 3; i++) {
				t5 += 100;
				engine5.processCaptureFrame(loud, SR);
			}
			for (let i = 0; i < 9; i++) {
				t5 += 100;
				engine5.processCaptureFrame(quiet, SR);
			}
			// TTS #1 ends naturally (#demoteDuckToPending), user starts U2, Sentence 2 arrives and re-ducks U2
			sourceEndedRef.current?.();
			for (let i = 0; i < 3; i++) {
				t5 += 100;
				engine5.processCaptureFrame(loud, SR);
			}
			engine5.handleViewSnapshot({
				entries: [{ id: 1, model: [] }],
				docs: {
					"pi.live": {
						run: { taskId: 704 },
						generation: {
							attempt: 1,
							message: { role: "assistant", content: [{ type: "text", text: "Câu một của bot đang đọc. Câu hai tiếp tục phát. " }] },
						},
					},
				},
			});
			await new Promise((r) => setTimeout(r, 20));
			assert.equal(engine5.ducked, true);

			// Now U1 (wasDucked=true) resolves empty while U2 is actively capturing under duck -> MUST NOT flush U2!
			releaseDuckedU1?.(new Response(JSON.stringify({ text: "" }), { status: 200 }));
			await new Promise((r) => setTimeout(r, 20));
			assert.equal(engine5.ducked, true, "stale wasDucked U1 must not call #restoreFromDuck and flush active U2");
			for (let i = 0; i < 9; i++) {
				t5 += 100;
				engine5.processCaptureFrame(quiet, SR);
			}
			await new Promise((r) => setTimeout(r, 25));
			assert.deepEqual(sent5, ["Câu hai sau khi nối lại."]);
			engine5.stop();

			// 6. Web Speech fallback auto-resume: when AudioContext resumes asynchronously and rec.start() throws
			//    without a user gesture, engine MUST stay in audioBlocked (not call #fail -> stop -> wipe kept)!
			let recStarts = 0;
			let explicitStopsWs = 0;
			let allowRecStart = false;
			class FlakyRec {
				lang = "vi-VN";
				continuous = false;
				interimResults = true;
				onresult = null;
				onerror = null;
				onend = null;
				start() {
					recStarts += 1;
					if (!allowRecStart) throw new Error("NotAllowed without gesture");
				}
				stop() {}
				abort() {}
			}
			let wsCtx: { state: string; onstatechange: (() => void) | null } | undefined;
			class WsSuspendedCtx extends ClockAudioCtx {
				constructor() {
					super();
					this.state = "suspended";
					wsCtx = this;
				}
				override async resume() {
					await new Promise((r) => setTimeout(r, 10));
					this.state = "running";
					this.onstatechange?.();
				}
			}
			if (curCtx !== undefined) curCtx.state = "closed";
			globalObj.window = {
				AudioContext: WsSuspendedCtx,
				webkitSpeechRecognition: FlakyRec,
				speechSynthesis: { getVoices: () => [], speak: () => {}, cancel: () => {} },
			};
			const wsEngine = new ComposerVoiceEngine(
				() => makeChat([], { count: 0 }),
				() => makePrefs(),
				() => makeStatus(false, false),
				() => {},
				{
					now: () => 500_000,
					onExplicitStop: () => {
						explicitStopsWs += 1;
					},
				},
			);
			wsEngine.resumeRealtime({
				key: "sessWs#main",
				muted: false,
				lastCommittedId: 1,
				spokenLiveOffset: 0,
				savedAt: 498_000,
			});
			await new Promise((r) => setTimeout(r, 35));
			assert.equal(recStarts, 1, "must NOT double-start Web Speech via #maybeRestartWebSpeech when audioBlocked");
			assert.equal(wsEngine.mode, "realtime", "Web Speech gesture failure on auto-resume must keep call alive");
			assert.equal(wsEngine.audioBlocked, true);
			assert.equal(explicitStopsWs, 0, "must NOT wipe kept storage on Web Speech auto-resume gesture failure");

			// Passive scroll touch when playback is already running & rec.start() still throws synchronously:
			// must call rec.start() at most ONCE and keep audioBlocked=true (never clear it via #checkContexts)!
			wsEngine.unblock({ passive: true });
			await new Promise((r) => setTimeout(r, 20));
			assert.equal(recStarts, 2, "passive unblock must not double-invoke Web Speech rec.start()");
			assert.equal(wsEngine.audioBlocked, true, "synchronous Web Speech failure on passive tap must preserve audioBlocked");
			assert.equal(explicitStopsWs, 0, "passive tap failure must not wipe kept storage");

			// Explicit user tap succeeds
			allowRecStart = true;
			wsEngine.unblock();
			await new Promise((r) => setTimeout(r, 20));
			assert.equal(recStarts, 3);
			assert.equal(wsEngine.audioBlocked, false);
			wsEngine.stop();
			if (wsCtx !== undefined) wsCtx.state = "closed";
		} finally {
			if (curCtx !== undefined) curCtx.state = "closed";
			if (prevWindow === undefined) delete globalObj.window;
			else globalObj.window = prevWindow;
			if (prevUtor === undefined) delete globalObj.SpeechSynthesisUtterance;
			else globalObj.SpeechSynthesisUtterance = prevUtor;
		}
	});
});
