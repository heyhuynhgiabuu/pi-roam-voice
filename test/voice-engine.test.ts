import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { ComposerVoiceEngine, type VoiceChatTarget, voiceEngineRegistry } from "../web/voice-engine.ts";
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

describe("ComposerVoiceEngine state machine & guards", () => {
	it("never re-arms after manual stop, drops late partial STT responses, and respects coarse-pointer focus", async () => {
		let now = 10_000;
		const inserted: string[] = [];
		let focusCount = 0;
		let resolvePartial: ((res: Response) => void) | undefined;

		const fakeFetch: typeof fetch = async (input) => {
			const url = String(input);
			if (url.includes("partial=1")) {
				return new Promise<Response>((resolve) => {
					resolvePartial = resolve;
				});
			}
			return new Response(JSON.stringify({ text: "Xin chào Jarvis" }), {
				status: 200,
				headers: { "Content-Type": "application/json" },
			});
		};

		// 1. Desktop (non-coarse): Dictate inserts text, calls focus(), and returns to mode="off"
		const engine = new ComposerVoiceEngine(
			() => undefined,
			() => makePrefs(),
			() => makeStatus(true, false),
			() => {},
			{ fetchFn: fakeFetch, now: () => now, isCoarsePointer: () => false, headersFn: () => ({}), openCapture: () => {} },
		);

		engine.toggleDictate({
			insert: (text) => inserted.push(text),
			focus: () => {
				focusCount += 1;
			},
		});
		assert.equal(engine.mode, "dictate");

		// Simulate quiet silence then voiced speech frames + manual stop while partial would still be pending
		const quiet = new Float32Array(320).fill(0.0005);
		const loud = new Float32Array(320).fill(0.01);
		for (let i = 0; i < 5; i++) {
			now += 20;
			engine.processCaptureFrame(quiet, 16_000);
		}
		for (let i = 0; i < 8; i++) {
			now += 20;
			engine.processCaptureFrame(loud, 16_000);
		}

		// Manual stop finishes dictate -> final STT -> insert -> focus -> mode="off"
		engine.toggleDictate({
			insert: (text) => inserted.push(text),
			focus: () => {
				focusCount += 1;
			},
		});
		await new Promise((r) => setTimeout(r, 20));
		assert.deepEqual(inserted, ["Xin chào Jarvis"]);
		assert.equal(focusCount, 1);
		assert.equal(engine.mode, "off");
		assert.equal(engine.phase, "off");

		// If a late partial response resolves after stop, it MUST NOT resurrect caption or mode
		resolvePartial?.(
			new Response(JSON.stringify({ text: "stale partial" }), {
				status: 200,
				headers: { "Content-Type": "application/json" },
			}),
		);
		await new Promise((r) => setTimeout(r, 10));
		assert.equal(engine.caption, "");
		assert.equal(engine.mode, "off");

		// 2. Touch (coarse pointer): Dictate inserts text WITHOUT calling focus() (avoids popping phone keyboard)
		const touchInserted: string[] = [];
		let touchFocus = 0;
		const touchEngine = new ComposerVoiceEngine(
			() => undefined,
			() => makePrefs(),
			() => makeStatus(true, false),
			() => {},
			{ fetchFn: fakeFetch, now: () => now, isCoarsePointer: () => true, headersFn: () => ({}), openCapture: () => {} },
		);
		touchEngine.toggleDictate({
			insert: (text) => touchInserted.push(text),
			focus: () => {
				touchFocus += 1;
			},
		});
		for (let i = 0; i < 5; i++) {
			now += 20;
			touchEngine.processCaptureFrame(quiet, 16_000);
		}
		for (let i = 0; i < 8; i++) {
			now += 20;
			touchEngine.processCaptureFrame(loud, 16_000);
		}
		touchEngine.toggleDictate({
			insert: (text) => touchInserted.push(text),
			focus: () => {
				touchFocus += 1;
			},
		});
		await new Promise((r) => setTimeout(r, 20));
		assert.deepEqual(touchInserted, ["Xin chào Jarvis"]);
		assert.equal(touchFocus, 0);
		assert.equal(touchEngine.mode, "off");
	});

	it("discards dictate audio cleanly when switching directly to realtime and handles whole-utterance stop commands", async () => {
		const now = 20_000;
		const sent: string[] = [];
		const stops = { count: 0 };
		const inserted: string[] = [];
		const chat = makeChat(sent, stops);

		const engine = new ComposerVoiceEngine(
			() => chat,
			() => makePrefs(),
			() => makeStatus(true, false),
			() => {},
			{
				fetchFn: async () => new Response(JSON.stringify({ text: "" }), { status: 200 }),
				now: () => now,
				isCoarsePointer: () => false,
				headersFn: () => ({}),
				openCapture: () => {},
			},
		);

		engine.toggleDictate({
			insert: (text) => inserted.push(text),
			focus: () => {},
		});
		engine.processCaptureFrame(new Float32Array(320).fill(0.01), 16_000);

		// Switching straight to Realtime discards un-finalized dictate without inserting
		engine.toggleRealtime();
		assert.equal(engine.mode, "realtime");
		assert.deepEqual(inserted, []);

		// Mark bot busy with running tool -> working; when all tools are done -> thinking
		engine.handleViewSnapshot({
			entries: [],
			docs: { "pi.live": { run: { taskId: 101 }, tools: [{ status: "running" }] } },
		});
		assert.equal(engine.phase, "working");
		engine.handleViewSnapshot({
			entries: [],
			docs: { "pi.live": { run: { taskId: 101 }, tools: [{ status: "done" }] } },
		});
		assert.equal(engine.phase, "thinking");

		// Obtain current session gen indirectly by checking stop command while realtime is active
		// Trigger utterance via VAD: 5 quiet frames -> 8 loud frames -> 45 quiet frames
		let t = now;
		let nextTranscript = "Dừng lại";
		const busyChat = makeChat(sent, stops, { entries: [], docs: { "pi.live": { run: { id: "r1" } } } });
		const engine2 = new ComposerVoiceEngine(
			() => busyChat,
			() => makePrefs(),
			() => makeStatus(true, false),
			() => {},
			{
				fetchFn: async (input) => {
					if (String(input).includes("partial=1")) {
						return new Response(JSON.stringify({ text: "", skipped: true }), { status: 200 });
					}
					return new Response(JSON.stringify({ text: nextTranscript }), { status: 200 });
				},
				now: () => t,
				isCoarsePointer: () => false,
				headersFn: () => ({}),
				openCapture: () => {},
			},
		);
		engine.stop();
		engine2.toggleRealtime();
		await new Promise((r) => setTimeout(r, 10));

		const runUtterance = async (text: string) => {
			nextTranscript = text;
			for (let i = 0; i < 6; i++) {
				t += 20;
				engine2.processCaptureFrame(new Float32Array(320).fill(0.0005), 16_000);
			}
			for (let i = 0; i < 12; i++) {
				t += 20;
				engine2.processCaptureFrame(new Float32Array(320).fill(0.015), 16_000);
			}
			for (let i = 0; i < 45; i++) {
				t += 20;
				engine2.processCaptureFrame(new Float32Array(320).fill(0.0004), 16_000);
			}
			await new Promise((r) => setTimeout(r, 25));
		};

		// Whole-utterance stop command stops agent without sending message
		await runUtterance("Dừng lại.");
		assert.equal(stops.count, 1);
		assert.deepEqual(sent, []);

		// Substring "Đừng dừng ở đây nhé" MUST be sent normally (never falsely treated as stop)
		t += 600;
		await runUtterance("Đừng dừng ở đây nhé");
		assert.equal(stops.count, 1);
		assert.deepEqual(sent, ["Đừng dừng ở đây nhé"]);

		// Manual stop ends realtime completely; mute/stop never re-arms
		engine2.stop();
		assert.equal(engine2.mode, "off");
		assert.equal(engine2.phase, "off");
	});

	it("drops speaker echo within ECHO_TAIL_MS after TTS and does not re-read an interrupted streaming attempt", async () => {
		let now = 50_000;
		const sent: string[] = [];
		const stops = { count: 0 };
		const baseView = { entries: [{ id: 1, model: [] }], docs: {} };
		const chat = makeChat(sent, stops, baseView);
		const ttsRequests: string[] = [];

		const engine = new ComposerVoiceEngine(
			() => chat,
			() => makePrefs(),
			() => makeStatus(true, false),
			() => {},
			{
				fetchFn: async (input) => {
					const url = String(input);
					if (url.includes("/voice/tts")) {
						ttsRequests.push(url);
						return new Response(new Uint8Array(64), { status: 200 });
					}
					return new Response(JSON.stringify({ text: "Tất cả dịch vụ đều đang chạy bình thường" }), { status: 200 });
				},
				now: () => now,
				isCoarsePointer: () => false,
				headersFn: () => ({}),
				openCapture: () => {},
			},
		);

		engine.toggleRealtime();
		await new Promise((r) => setTimeout(r, 10));

		// Stream a bot reply (numeric Pi Durable taskId 101, attempt 1): records recentSpoken and finishes TTS
		engine.handleViewSnapshot({
			entries: [{ id: 1, model: [] }],
			docs: {
				"pi.live": {
					run: { taskId: 101 },
					generation: {
						attempt: 1,
						message: {
							role: "assistant",
							content: [{ type: "text", text: "Tất cả dịch vụ đều đang chạy bình thường rồi ạ. Tiếp tục kiểm tra" }],
						},
					},
				},
			},
		});

		// Interrupt 101:1 -> subsequent streaming tokens on 101:1 must be skipped
		engine.interrupt();
		assert.equal(engine.reading, false);
		engine.handleViewSnapshot({
			entries: [{ id: 1, model: [] }],
			docs: {
				"pi.live": {
					run: { taskId: 101 },
					generation: {
						attempt: 1,
						message: {
							role: "assistant",
							content: [
								{
									type: "text",
									text: "Tất cả dịch vụ đều đang chạy bình thường rồi ạ. Tiếp tục kiểm tra thêm phần mới nữa.",
								},
							],
						},
					},
				},
			},
		});
		assert.equal(engine.reading, false, "interrupted live attempt must not resume speaking on subsequent tokens");

		// Within 3s echo tail (600ms after interrupt -> past 500ms VAD gate, inside 3000ms echo tail):
		// bot's own sentence heard back must be dropped without sending as user message
		now += 600;
		for (let i = 0; i < 6; i++) {
			now += 20;
			engine.processCaptureFrame(new Float32Array(320).fill(0.0005), 16_000);
		}
		for (let i = 0; i < 12; i++) {
			now += 20;
			engine.processCaptureFrame(new Float32Array(320).fill(0.015), 16_000);
		}
		for (let i = 0; i < 45; i++) {
			now += 20;
			engine.processCaptureFrame(new Float32Array(320).fill(0.0004), 16_000);
		}
		await new Promise((r) => setTimeout(r, 25));
		assert.deepEqual(sent, [], "echo of recently spoken assistant sentence within 3s must be dropped");

		// A brand-new turn (numeric taskId 102, ALSO attempt 1!) must NOT be silenced by 101:1's skip entry;
		// and if an interrupted run goes idle without committing, the next short committed reply must still speak.
		const ttsSpoken: string[] = [];
		const engineNextTurn = new ComposerVoiceEngine(
			() => chat,
			() => makePrefs(),
			() => makeStatus(true, true),
			() => {},
			{
				fetchFn: async (input, init) => {
					if (String(input).includes("/voice/tts")) {
						ttsSpoken.push(String(init?.body ?? ""));
						return new Response(new Uint8Array(0), { status: 502 });
					}
					return new Response(JSON.stringify({ text: "" }), { status: 200 });
				},
				now: () => now,
				isCoarsePointer: () => false,
				headersFn: () => ({}),
				openCapture: () => {},
			},
		);
		engineNextTurn.toggleRealtime();
		await new Promise((r) => setTimeout(r, 10));
		engineNextTurn.handleViewSnapshot({
			entries: [{ id: 1, model: [] }],
			docs: {
				"pi.live": {
					run: { taskId: 101 },
					generation: {
						attempt: 1,
						message: { role: "assistant", content: [{ type: "text", text: "Câu bị cắt ngang giữa chừng." }] },
					},
				},
			},
		});
		engineNextTurn.interrupt();
		// Interrupted run ends idle WITHOUT appending a new assistant entry -> clears stale #skippedCommitKey
		engineNextTurn.handleViewSnapshot({
			entries: [{ id: 1, model: [] }],
			docs: {},
		});
		await new Promise((r) => setTimeout(r, 15));
		assert.equal(engineNextTurn.audioBlocked, false);

		// Next turn: short reply commits directly without intermediate live generation -> MUST trigger TTS
		engineNextTurn.handleViewSnapshot({
			entries: [
				{ id: 1, model: [] },
				{ id: 2, model: [{ role: "assistant", stopReason: "stop", content: [{ type: "text", text: "Xong rồi bạn nhé." }] }] },
			],
			docs: {},
		});
		await new Promise((r) => setTimeout(r, 15));
		assert.equal(engineNextTurn.audioBlocked, true, "short committed reply after aborted run must not be swallowed");

		// Reset audioBlocked via unblock, then verify numeric taskId 102 (also attempt 1) streams TTS too
		engineNextTurn.audioBlocked = false;
		engineNextTurn.handleViewSnapshot({
			entries: [{ id: 1, model: [] }, { id: 2, model: [] }],
			docs: {
				"pi.live": {
					run: { taskId: 102 },
					generation: {
						attempt: 1,
						message: { role: "assistant", content: [{ type: "text", text: "Chào bạn, lượt mới đã chạy bình thường rồi. " }] },
					},
				},
			},
		});
		await new Promise((r) => setTimeout(r, 15));
		assert.equal(engineNextTurn.audioBlocked, true, "next turn 102:1 must not be silenced by 101:1 skip key");

		// Verify unblock() immediately followed by toggleRealtime() within 250ms does NOT stop realtime
		engineNextTurn.unblock();
		engineNextTurn.toggleRealtime();
		assert.equal(engineNextTurn.mode, "realtime", "unblock tap must not immediately fall through to stop()");
		assert.equal(ttsRequests.length, 0);
		assert.equal(ttsSpoken.length, 0);
		engineNextTurn.stop();
		engine.stop();
	});

	it("preserves Dictate STT error banner via #fail and resets botBusy if chat.send rejects", async () => {
		let dt = 10_000;
		const failingDictate = new ComposerVoiceEngine(
			() => undefined,
			() => makePrefs(),
			() => makeStatus(true, false),
			() => {},
			{
				fetchFn: async () => new Response("upstream error", { status: 502 }),
				now: () => dt,
				isCoarsePointer: () => false,
				headersFn: () => ({}),
				openCapture: () => {},
			},
		);
		failingDictate.toggleDictate({ insert: () => {}, focus: () => {} });
		for (let i = 0; i < 5; i++) {
			dt += 20;
			failingDictate.processCaptureFrame(new Float32Array(320).fill(0.0004), 16_000);
		}
		for (let i = 0; i < 8; i++) {
			dt += 20;
			failingDictate.processCaptureFrame(new Float32Array(320).fill(0.015), 16_000);
		}
		failingDictate.toggleDictate({ insert: () => {}, focus: () => {} });
		await new Promise((r) => setTimeout(r, 20));
		assert.equal(failingDictate.mode, "off");
		assert.equal(failingDictate.phase, "error");
		assert.ok(failingDictate.error?.includes("502"), `Dictate error must remain visible, got: ${failingDictate.error}`);
		failingDictate.stop();

		// Rejected chat.send must clear botBusy so phase returns to listening instead of stuck thinking
		const failingChat: VoiceChatTarget = {
			...makeChat([], { count: 0 }),
			send: async () => {
				throw new Error("send rejected");
			},
		};
		let t = 90_000;
		const engine = new ComposerVoiceEngine(
			() => failingChat,
			() => makePrefs(),
			() => makeStatus(true, false),
			() => {},
			{
				fetchFn: async () => new Response(JSON.stringify({ text: "Kiểm tra hệ thống" }), { status: 200 }),
				now: () => t,
				isCoarsePointer: () => false,
				headersFn: () => ({}),
				openCapture: () => {},
			},
		);
		engine.toggleRealtime();
		await new Promise((r) => setTimeout(r, 10));
		for (let i = 0; i < 6; i++) {
			t += 20;
			engine.processCaptureFrame(new Float32Array(320).fill(0.0005), 16_000);
		}
		for (let i = 0; i < 12; i++) {
			t += 20;
			engine.processCaptureFrame(new Float32Array(320).fill(0.015), 16_000);
		}
		for (let i = 0; i < 45; i++) {
			t += 20;
			engine.processCaptureFrame(new Float32Array(320).fill(0.0004), 16_000);
		}
		await new Promise((r) => setTimeout(r, 25));
		assert.equal(engine.phase, "listening", "rejected chat.send must clear botBusy and not stay stuck thinking");
		assert.ok(engine.error?.includes("send rejected"));
		engine.stop();
	});

	it("fails cleanly on final STT timeout (never wedges Dictate) and restarts Web Speech after interrupt()", async () => {
		// 1. Final STT timeout during Dictate must surface a timeout error and leave mode="off" (not wedged "dictate")
		const timeoutFetch: typeof fetch = (_input, init) =>
			new Promise<Response>((_resolve, reject) => {
				init?.signal?.addEventListener("abort", () => {
					const err = new Error("Aborted");
					err.name = "AbortError";
					reject(err);
				});
			});
		let tt = 10_000;
		const timedOutDictate = new ComposerVoiceEngine(
			() => undefined,
			() => makePrefs(),
			() => makeStatus(true, false),
			() => {},
			{
				fetchFn: timeoutFetch,
				now: () => tt,
				isCoarsePointer: () => false,
				headersFn: () => ({}),
				openCapture: () => {},
				finalTimeoutMs: 25,
			},
		);
		timedOutDictate.toggleDictate({ insert: () => {}, focus: () => {} });
		for (let i = 0; i < 5; i++) {
			tt += 20;
			timedOutDictate.processCaptureFrame(new Float32Array(320).fill(0.0004), 16_000);
		}
		for (let i = 0; i < 8; i++) {
			tt += 20;
			timedOutDictate.processCaptureFrame(new Float32Array(320).fill(0.015), 16_000);
		}
		timedOutDictate.toggleDictate({ insert: () => {}, focus: () => {} });
		await new Promise((r) => setTimeout(r, 60));
		assert.equal(timedOutDictate.mode, "off", "timed-out Dictate must exit cleanly instead of wedging");
		assert.equal(timedOutDictate.phase, "error");
		assert.ok(timedOutDictate.error?.includes("timed out"), `expected timeout error, got: ${timedOutDictate.error}`);
		timedOutDictate.stop();

		// 2. interrupt() in Browser Web Speech fallback mode must restart SpeechRecognition
		const globalObj = globalThis as unknown as { window?: Record<string, unknown> };
		const prevWindow = globalObj.window;
		let startCount = 0;
		const spokenUtterances: { onend?: (() => void) | null }[] = [];
		class FakeSpeechRec {
			lang = "vi-VN";
			continuous = false;
			interimResults = true;
			onresult = null;
			onerror = null;
			onend = null;
			start() {
				startCount += 1;
			}
			stop() {}
			abort() {}
		}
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
			webkitSpeechRecognition: FakeSpeechRec,
			speechSynthesis: {
				getVoices: () => [],
				speak: (u: { onend?: (() => void) | null }) => {
					spokenUtterances.push(u);
				},
				cancel: () => {},
			},
		};
		const prevUtor = (globalThis as unknown as { SpeechSynthesisUtterance?: unknown }).SpeechSynthesisUtterance;
		(globalThis as unknown as { SpeechSynthesisUtterance?: unknown }).SpeechSynthesisUtterance = FakeUtterance;

		try {
			const chat = makeChat([], { count: 0 }, { entries: [{ id: 1, model: [] }], docs: {} });
			const browserEngine = new ComposerVoiceEngine(
				() => chat,
				() => makePrefs(),
				() => makeStatus(false, false),
				() => {},
				{ headersFn: () => ({}), isCoarsePointer: () => false },
			);
			browserEngine.toggleRealtime();
			await new Promise((r) => setTimeout(r, 15));
			assert.equal(startCount, 1, "realtime Web Speech starts once");

			// Assistant starts speaking -> stops Web Speech while TTS plays
			browserEngine.handleViewSnapshot({
				entries: [{ id: 1, model: [] }],
				docs: {
					"pi.live": {
						run: { taskId: 201 },
						generation: {
							attempt: 1,
							message: {
							role: "assistant",
							content: [{ type: "text", text: "Xin chào, đang đọc câu trả lời dài. Tiếp tục nói" }],
						},
						},
					},
				},
			});
			assert.equal(browserEngine.reading, true);
			assert.equal(spokenUtterances.length, 1);

			// Interrupting mid-reply MUST restart Web Speech so the call is not permanently deaf
			browserEngine.interrupt();
			assert.equal(browserEngine.reading, false);
			assert.equal(startCount, 2, "interrupt() must restart Web Speech recognition");
			browserEngine.stop();

			// 3. Even if status resolves asynchronously from undefined -> stt.available=true mid-call,
			// Web Speech captureKind stays sticky so interrupt()/onend never go permanently deaf.
			let dynamicStatus: VoiceStatus | undefined = undefined;
			let dynamicStarts = 0;
			let lastRec: { onend?: (() => void) | null } | undefined;
			class DynamicFakeRec {
				lang = "vi-VN";
				continuous = false;
				interimResults = true;
				onresult = null;
				onerror = null;
				onend: (() => void) | null = null;
				start() {
					dynamicStarts += 1;
					lastRec = this;
				}
				stop() {}
				abort() {}
			}
			globalObj.window.webkitSpeechRecognition = DynamicFakeRec;

			const dynamicEngine = new ComposerVoiceEngine(
				() => chat,
				() => makePrefs(),
				() => dynamicStatus,
				() => {},
				{ headersFn: () => ({}), isCoarsePointer: () => false },
			);
			dynamicEngine.toggleRealtime();
			await new Promise((r) => setTimeout(r, 15));
			assert.equal(dynamicStarts, 1);

			// /voice/status now resolves with stt.available = true while Web Speech session is running
			dynamicStatus = makeStatus(true, false);
			lastRec?.onend?.();
			assert.equal(dynamicStarts, 2, "rec.onend must still restart Web Speech when status flips to stt.available=true");
			dynamicEngine.stop();
		} finally {
			if (prevWindow === undefined) delete globalObj.window;
			else globalObj.window = prevWindow;
			if (prevUtor === undefined) delete (globalThis as unknown as { SpeechSynthesisUtterance?: unknown }).SpeechSynthesisUtterance;
			else (globalThis as unknown as { SpeechSynthesisUtterance?: unknown }).SpeechSynthesisUtterance = prevUtor;
		}
	});

	it("handles folded Chord snapshots (committed turn N + streaming turn N+1) without leaking interrupted turns or duplicating TTS", async () => {
		const globalObj = globalThis as unknown as { window?: Record<string, unknown> };
		const prevWindow = globalObj.window;
		const spokenTexts: string[] = [];
		class CaptureUtterance {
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
					spokenTexts.push(u.text);
					u.onend?.();
				},
				cancel: () => {},
			},
		};
		const prevUtor = (globalThis as unknown as { SpeechSynthesisUtterance?: unknown }).SpeechSynthesisUtterance;
		(globalThis as unknown as { SpeechSynthesisUtterance?: unknown }).SpeechSynthesisUtterance = CaptureUtterance;

		try {
			const chat = makeChat([], { count: 0 }, { entries: [{ id: 1, model: [] }], docs: {} });
			const engine = new ComposerVoiceEngine(
				() => chat,
				() => makePrefs(),
				() => makeStatus(true, false),
				() => {},
				{ headersFn: () => ({}), openCapture: () => {} },
			);
			engine.toggleRealtime();
			await new Promise((r) => setTimeout(r, 15));

			// Turn 101 streams first sentence, then user interrupts it
			engine.handleViewSnapshot({
				entries: [{ id: 1, model: [] }],
				docs: {
					"pi.live": {
						run: { taskId: 101 },
						generation: {
							attempt: 1,
							message: { role: "assistant", content: [{ type: "text", text: "Câu một bị cắt ngang ở đây. Phần dư" }] },
						},
					},
				},
			});
			assert.deepEqual(spokenTexts, ["Câu một bị cắt ngang ở đây."]);
			engine.interrupt();

			// Folded snapshot arrives containing BOTH committed 101 (id: 2) AND streaming 102 (attempt: 1)!
			// Interrupted 101's remainder MUST be skipped, and 102's first sentence MUST be spoken once.
			engine.handleViewSnapshot({
				entries: [
					{ id: 1, model: [] },
					{
						id: 2,
						model: [
							{
								role: "assistant",
								stopReason: "stop",
								content: [{ type: "text", text: "Câu một bị cắt ngang ở đây. Phần dư không được đọc lại." }],
							},
						],
					},
				],
				docs: {
					"pi.live": {
						run: { taskId: 102 },
						generation: {
							attempt: 1,
							message: {
								role: "assistant",
								content: [{ type: "text", text: "Đây là câu trả lời lượt mới số hai. Đang nói tiếp" }],
							},
						},
					},
				},
			});
			assert.deepEqual(spokenTexts, [
				"Câu một bị cắt ngang ở đây.",
				"Đây là câu trả lời lượt mới số hai.",
			]);

			// Subsequent token snapshot for 102:1 MUST NOT re-speak the first sentence (cursor preserved!)
			engine.handleViewSnapshot({
				entries: [
					{ id: 1, model: [] },
					{
						id: 2,
						model: [
							{
								role: "assistant",
								stopReason: "stop",
								content: [{ type: "text", text: "Câu một bị cắt ngang ở đây. Phần dư không được đọc lại." }],
							},
						],
					},
				],
				docs: {
					"pi.live": {
						run: { taskId: 102 },
						generation: {
							attempt: 1,
							message: {
								role: "assistant",
								content: [
									{
										type: "text",
										text: "Đây là câu trả lời lượt mới số hai. Đang nói tiếp phần cuối hoàn chỉnh nhé. ",
									},
								],
							},
						},
					},
				},
			});
			assert.deepEqual(spokenTexts, [
				"Câu một bị cắt ngang ở đây.",
				"Đây là câu trả lời lượt mới số hai.",
				"Đang nói tiếp phần cuối hoàn chỉnh nhé.",
			]);
			engine.stop();
		} finally {
			if (prevWindow === undefined) delete globalObj.window;
			else globalObj.window = prevWindow;
			if (prevUtor === undefined) delete (globalThis as unknown as { SpeechSynthesisUtterance?: unknown }).SpeechSynthesisUtterance;
			else (globalThis as unknown as { SpeechSynthesisUtterance?: unknown }).SpeechSynthesisUtterance = prevUtor;
		}
	});

	it("VoiceEngineRegistry resolves active engine across split panes and survives sibling unmount", () => {
		const key = "sess-split#main";
		const paneA = new ComposerVoiceEngine(
			() => undefined,
			() => makePrefs(),
			() => makeStatus(true, false),
			() => {},
			{ openCapture: () => {} },
		);
		const paneB = new ComposerVoiceEngine(
			() => undefined,
			() => makePrefs(),
			() => makeStatus(true, false),
			() => {},
			{ openCapture: () => {} },
		);
		const unregA = voiceEngineRegistry.register(key, paneA);
		const unregB = voiceEngineRegistry.register(key, paneB);

		paneA.toggleDictate({ insert: () => {}, focus: () => {} });
		assert.equal(voiceEngineRegistry.get(key), paneA, "active paneA must win over idle paneB");

		unregB();
		assert.equal(voiceEngineRegistry.get(key), paneA, "unmounting idle paneB must keep paneA registered");
		unregA();
		assert.equal(voiceEngineRegistry.get(key), undefined);
	});
});

/** Timeline-aware Web Audio mock modeling real AudioParam cancellation & ramp semantics. */
function installFakeWebAudio(): {
	readonly ctxRef: { current: { currentTime: number; state: string; blockResume: boolean } | undefined };
	readonly gainParam: {
		readonly value: number;
		readonly pendingRamp: { startTime: number; startValue: number; endTime: number; target: number } | null;
		readonly cancelCalls: number[];
	};
	readonly sources: {
		stopped: boolean;
		onended: (() => void) | null;
	}[];
	readonly earconCount: () => number;
	readonly restore: () => void;
} {
	const globalObj = globalThis as unknown as {
		window?: Record<string, unknown>;
		SpeechSynthesisUtterance?: unknown;
	};
	const prevWindow = globalObj.window;
	const prevUtor = globalObj.SpeechSynthesisUtterance;
	const createdCtxs: { currentTime: number; state: string; blockResume: boolean }[] = [];
	const ctxRef: { current: { currentTime: number; state: string; blockResume: boolean } | undefined } = {
		current: undefined,
	};

	let baseValue = 1;
	let pendingRamp: { startTime: number; startValue: number; endTime: number; target: number } | null = null;
	const cancelCalls: number[] = [];

	const currentGainValue = (): number => {
		const t = ctxRef.current?.currentTime ?? 0;
		if (pendingRamp === null) return baseValue;
		if (t >= pendingRamp.endTime) {
			return pendingRamp.target;
		}
		if (t <= pendingRamp.startTime) {
			return pendingRamp.startValue;
		}
		const ratio = (t - pendingRamp.startTime) / Math.max(1e-9, pendingRamp.endTime - pendingRamp.startTime);
		return pendingRamp.startValue + (pendingRamp.target - pendingRamp.startValue) * ratio;
	};

	const gainParam = {
		get value(): number {
			return currentGainValue();
		},
		set value(v: number) {
			baseValue = v;
		},
		get pendingRamp() {
			return pendingRamp;
		},
		cancelCalls,
		setValueAtTime(val: number, time?: number) {
			const at = time ?? ctxRef.current?.currentTime ?? 0;
			// Real Web Audio setValueAtTime supersedes ramps that already ended at/before `at`,
			// but does NOT cancel an active future linearRamp!
			if (pendingRamp !== null && pendingRamp.endTime <= at) {
				pendingRamp = null;
			}
			baseValue = val;
		},
		cancelScheduledValues(time: number) {
			cancelCalls.push(time);
			if (pendingRamp !== null && pendingRamp.endTime >= time) {
				pendingRamp = null;
			}
		},
		linearRampToValueAtTime(target: number, endTime: number) {
			const startTime = ctxRef.current?.currentTime ?? 0;
			pendingRamp = { startTime, startValue: baseValue, endTime, target };
		},
	};
	const sources: {
		stopped: boolean;
		onended: (() => void) | null;
	}[] = [];
	let oscCreated = 0;
	let mainGainBound = false;

	class FakeAudioBuffer {
		readonly sampleRate: number;
		readonly #data: Float32Array;
		constructor(length: number, sampleRate: number) {
			this.sampleRate = sampleRate;
			this.#data = new Float32Array(length);
		}
		get duration(): number {
			return this.#data.length / this.sampleRate;
		}
		getChannelData(): Float32Array {
			return this.#data;
		}
		copyToChannel(src: Float32Array): void {
			this.#data.set(src.subarray(0, this.#data.length));
		}
	}

	class FakeAudioContext {
		state = "running";
		currentTime = 1.0;
		sampleRate = 48_000;
		blockResume = false;
		destination = {};
		onstatechange: (() => void) | null = null;
		constructor() {
			createdCtxs.push(this);
			if (ctxRef.current === undefined) ctxRef.current = this;
		}
		async resume(): Promise<void> {
			if (!this.blockResume) this.state = "running";
		}
		async close(): Promise<void> {
			this.state = "closed";
		}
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
			if (!mainGainBound) {
				mainGainBound = true;
				return { gain: gainParam, connect() {}, disconnect() {} };
			}
			// Isolated local gain node (e.g., earcons) must not alias playback gainParam.
			let localVal = 1;
			return {
				gain: {
					get value() {
						return localVal;
					},
					set value(v: number) {
						localVal = v;
					},
					setValueAtTime(val: number) {
						localVal = val;
					},
					cancelScheduledValues() {},
					linearRampToValueAtTime(target: number) {
						localVal = target;
					},
					exponentialRampToValueAtTime(target: number) {
						localVal = target;
					},
				},
				connect() {},
				disconnect() {},
			};
		}
		createOscillator() {
			oscCreated += 1;
			return {
				type: "sine",
				frequency: { setValueAtTime() {} },
				onended: null as (() => void) | null,
				connect() {},
				disconnect() {},
				start() {},
				stop() {},
			};
		}
		createAnalyser() {
			return { fftSize: 512, smoothingTimeConstant: 0.55, getByteTimeDomainData() {} };
		}
		createBuffer(_channels: number, length: number, sampleRate: number) {
			return new FakeAudioBuffer(length, sampleRate);
		}
		createBufferSource() {
			const rec = {
				buffer: undefined as FakeAudioBuffer | undefined,
				stopped: false,
				onended: null as (() => void) | null,
				connect() {},
				disconnect() {},
				start() {},
				stop() {
					this.stopped = true;
				},
			};
			sources.push(rec);
			return rec;
		}
		async decodeAudioData(_raw: ArrayBuffer) {
			// Decode 2s of 24kHz modulated speech PCM (matches VieNeu/Edge output rate) so PlaybackEnvelopeRef gets real bins.
			const ttsRate = 24_000;
			const buf = new FakeAudioBuffer(ttsRate * 2, ttsRate);
			const data = buf.getChannelData();
			for (let bin = 0; bin < 200; bin++) {
				const amp = bin % 5 === 0 ? 0.25 : bin % 3 === 0 ? 0.03 : 0.14;
				data.fill(amp, bin * 240, (bin + 1) * 240);
			}
			return buf;
		}
	}

	globalObj.window = { AudioContext: FakeAudioContext };

	return {
		ctxRef,
		gainParam,
		sources,
		earconCount: () => oscCreated,
		restore: () => {
			for (const c of createdCtxs) c.state = "closed";
			if (prevWindow === undefined) delete globalObj.window;
			else globalObj.window = prevWindow;
			if (prevUtor === undefined) delete globalObj.SpeechSynthesisUtterance;
			else globalObj.SpeechSynthesisUtterance = prevUtor;
		},
	};
}

describe("ComposerVoiceEngine B1-hybrid live barge-in", () => {
	it("worn headset (AirPods) hard-cuts local TTS & browser speechSynthesis immediately, preserves utterance, and skips interrupted turn", async () => {
		const audio = installFakeWebAudio();
		try {
			let now = 100_000;
			const sent: string[] = [];
			const stops = { count: 0 };
			const chat = makeChat(sent, stops, { entries: [{ id: 1, model: [] }], docs: {} });
			const partialUrls: string[] = [];
			let finalReply = "Khoan, kiểm tra file auth trước đi";

			const engine = new ComposerVoiceEngine(
				() => chat,
				() => makePrefs(),
				() => makeStatus(true, true),
				() => {},
				{
					fetchFn: async (input) => {
						const url = String(input);
						if (url.includes("/voice/tts")) {
							return new Response(new Uint8Array(128), { status: 200 });
						}
						if (url.includes("partial=1")) {
							partialUrls.push(url);
							return new Response(JSON.stringify({ text: "Khoan, kiểm tra" }), { status: 200 });
						}
						return new Response(JSON.stringify({ text: finalReply }), { status: 200 });
					},
					now: () => now,
					isCoarsePointer: () => true,
					headersFn: () => ({}),
					openCapture: () => {},
					isWornHeadset: () => true,
				},
			);

			engine.toggleRealtime();
			await new Promise((r) => setTimeout(r, 15));

			// Establish quiet ambient floor
			for (let i = 0; i < 10; i++) {
				now += 20;
				engine.processCaptureFrame(new Float32Array(320).fill(0.0004), 16_000);
			}

			// Bot streams a sentence -> local TTS starts playing
			engine.handleViewSnapshot({
				entries: [{ id: 1, model: [] }],
				docs: {
					"pi.live": {
						run: { taskId: 301 },
						generation: {
							attempt: 1,
							message: {
								role: "assistant",
								content: [{ type: "text", text: "Đang giải thích phần cấu trúc cũ dài dòng lắm. Phần sau" }],
							},
						},
					},
				},
			});
			await new Promise((r) => setTimeout(r, 20));
			assert.equal(engine.reading, true);
			assert.equal(engine.phase, "speaking");
			const ttsSource = audio.sources.at(-1)!;
			assert.equal(ttsSource.stopped, false);

			// Bot talks for 300ms while user is quiet (fills barge-in preRoll buffer as in a live reply)
			for (let i = 0; i < 15; i++) {
				now += 20;
				engine.processCaptureFrame(new Float32Array(320).fill(0.0004), 16_000);
			}
			assert.equal(engine.reading, true);

			// User speaks 200ms (10 x 20ms frames >= 180ms onset) on AirPods -> instant hard-cut!
			for (let i = 0; i < 10; i++) {
				now += 20;
				engine.processCaptureFrame(new Float32Array(320).fill(0.015), 16_000);
			}
			assert.equal(engine.reading, false, "AirPods speech >= 180ms must immediately cut TTS");
			assert.equal(engine.ducked, false, "worn headset hard-cuts directly without ducking");
			assert.equal(ttsSource.stopped, true, "active AudioBufferSourceNode must be stopped immediately");
			assert.equal(engine.phase, "hearing");
			assert.ok(partialUrls.length >= 1, "partial STT should kick off immediately on barge-in");

			// Subsequent tokens from interrupted attempt 301:1 must NOT resume TTS while user finishes talking
			engine.handleViewSnapshot({
				entries: [{ id: 1, model: [] }],
				docs: {
					"pi.live": {
						run: { taskId: 301 },
						generation: {
							attempt: 1,
							message: {
								role: "assistant",
								content: [{ type: "text", text: "Đang giải thích phần cấu trúc cũ dài dòng lắm. Phần sau còn dài nữa." }],
							},
						},
					},
				},
			});
			assert.equal(engine.reading, false);

			// User finishes speaking (silence >= 800ms) -> final STT -> sends follow-up message
			for (let i = 0; i < 45; i++) {
				now += 20;
				engine.processCaptureFrame(new Float32Array(320).fill(0.0004), 16_000);
			}
			await new Promise((r) => setTimeout(r, 25));
			assert.deepEqual(sent, ["Khoan, kiểm tra file auth trước đi"]);

			// Crisp 180ms stop command ("Dừng") on worn headset cuts TTS and calls chat.stop() without sending
			finalReply = "Dừng";
			engine.handleViewSnapshot({
				entries: [{ id: 1, model: [] }],
				docs: {
					"pi.live": {
						run: { taskId: 302 },
						generation: {
							attempt: 1,
							message: { role: "assistant", content: [{ type: "text", text: "Đây là lượt trả lời số hai dài dòng lắm. " }] },
						},
					},
				},
			});
			await new Promise((r) => setTimeout(r, 20));
			assert.equal(engine.reading, true);
			for (let i = 0; i < 9; i++) {
				now += 20;
				engine.processCaptureFrame(new Float32Array(320).fill(0.015), 16_000);
			}
			assert.equal(engine.reading, false);
			for (let i = 0; i < 45; i++) {
				now += 20;
				engine.processCaptureFrame(new Float32Array(320).fill(0.0004), 16_000);
			}
			await new Promise((r) => setTimeout(r, 25));
			assert.equal(stops.count, 1, "crisp 180ms stop command on AirPods must call chat.stop()");
			assert.deepEqual(sent, ["Khoan, kiểm tra file auth trước đi"], "stop command must not be sent as chat text");
			engine.stop();

			// Browser speechSynthesis fallback + worn headset also supports instant cut without wiping capture
			const win = (globalThis as unknown as { window: Record<string, unknown> }).window;
			let cancelCount = 0;
			class FakeUtt {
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
			win.speechSynthesis = {
				getVoices: () => [],
				speak: () => {},
				cancel: () => {
					cancelCount += 1;
				},
			};
			(globalThis as unknown as { SpeechSynthesisUtterance?: unknown }).SpeechSynthesisUtterance = FakeUtt;

			const browserSent: string[] = [];
			const browserEngine = new ComposerVoiceEngine(
				() => makeChat(browserSent, { count: 0 }, { entries: [{ id: 1, model: [] }], docs: {} }),
				() => makePrefs(),
				() => makeStatus(true, false),
				() => {},
				{
					fetchFn: async (input) =>
						new Response(
							JSON.stringify({ text: String(input).includes("partial=1") ? "Nghe này" : "Nghe này sửa bug kia" }),
							{ status: 200 },
						),
					now: () => now,
					headersFn: () => ({}),
					openCapture: () => {},
					isWornHeadset: () => true,
				},
			);
			browserEngine.toggleRealtime();
			await new Promise((r) => setTimeout(r, 15));
			browserEngine.handleViewSnapshot({
				entries: [{ id: 1, model: [] }],
				docs: {
					"pi.live": {
						run: { taskId: 401 },
						generation: {
							attempt: 1,
							message: { role: "assistant", content: [{ type: "text", text: "Trình duyệt đang đọc câu trả lời dài. " }] },
						},
					},
				},
			});
			assert.equal(browserEngine.reading, true);
			const beforeCancel = cancelCount;
			for (let i = 0; i < 10; i++) {
				now += 20;
				browserEngine.processCaptureFrame(new Float32Array(320).fill(0.015), 16_000);
			}
			assert.equal(browserEngine.reading, false);
			assert.ok(cancelCount > beforeCancel, "speechSynthesis.cancel() must run on worn-headset barge-in");
			for (let i = 0; i < 45; i++) {
				now += 20;
				browserEngine.processCaptureFrame(new Float32Array(320).fill(0.0004), 16_000);
			}
			await new Promise((r) => setTimeout(r, 25));
			assert.deepEqual(browserSent, ["Nghe này sửa bug kia"]);
			browserEngine.stop();
		} finally {
			audio.restore();
		}
	});

	it("speaker/unknown output blocks correlated echo, ducks on onset, preserves duck across volume/skipped/echo partials, hard-cuts on confirmed words, and restores on false triggers", async () => {
		const audio = installFakeWebAudio();
		try {
			let now = 200_000;
			const sent: string[] = [];
			const stops = { count: 0 };
			const prefs = { ...makePrefs(), volume: 1 };
			const chat = makeChat(sent, stops, { entries: [{ id: 1, model: [] }], docs: {} });
			const partialQueue: ({ readonly text: string; readonly skipped?: boolean })[] = [];
			let finalReply = "Khoan kiểm tra lại log đi";
			let failFinal = false;

			const engine = new ComposerVoiceEngine(
				() => chat,
				() => prefs,
				() => makeStatus(true, true),
				() => {},
				{
					fetchFn: async (input) => {
						const url = String(input);
						if (url.includes("/voice/tts")) {
							return new Response(new Uint8Array(128), { status: 200 });
						}
						if (url.includes("partial=1")) {
							const next = partialQueue.shift() ?? { text: "" };
							return new Response(JSON.stringify(next), { status: 200 });
						}
						if (failFinal) {
							return new Response("upstream down", { status: 502 });
						}
						return new Response(JSON.stringify({ text: finalReply }), { status: 200 });
					},
					now: () => now,
					headersFn: () => ({}),
					openCapture: () => {},
					isWornHeadset: () => false,
					duckConfirmTimeoutMs: 120,
				},
			);

			engine.toggleRealtime();
			await new Promise((r) => setTimeout(r, 15));

			// Bot starts local TTS (FakeAudioContext decodes 1s modulated pattern scheduled at t=1.02s)
			engine.handleViewSnapshot({
				entries: [{ id: 1, model: [] }],
				docs: {
					"pi.live": {
						run: { taskId: 501 },
						generation: {
							attempt: 1,
							message: {
								role: "assistant",
								content: [{ type: "text", text: "Tất cả dịch vụ đều đang chạy bình thường rồi ạ. Tiếp tục" }],
							},
						},
					},
				},
			});
			await new Promise((r) => setTimeout(r, 20));
			assert.equal(engine.reading, true);
			assert.equal(audio.gainParam.value, 1);

			// 1. Real browser 1024-sample 48kHz correlated speaker echo (from 24kHz TTS delayed 100ms) must NOT trigger ducking!
			const ctx = audio.ctxRef.current!;
			const micRate = 48_000;
			const echoPcm = new Float32Array(micRate);
			for (let s = 0; s < echoPcm.length; s++) {
				const srcBin = Math.floor((s / micRate) / 0.01);
				echoPcm[s] = (srcBin % 5 === 0 ? 0.25 : srcBin % 3 === 0 ? 0.03 : 0.14) * 0.2;
			}
			for (let off = 0; off + 1024 <= 48_000 * 0.5; off += 1024) {
				const frame = echoPcm.subarray(off, off + 1024);
				ctx.currentTime = 1.02 + 0.1 + (off + 1024) / micRate;
				now += (1024 / micRate) * 1000;
				engine.processCaptureFrame(frame, micRate);
			}
			assert.equal(engine.ducked, false, "1024-sample 48kHz correlated speaker echo must not duck TTS");
			assert.equal(engine.reading, true);

			// 2. Genuine uncorrelated user speech immediately after echo -> clears 200ms echo window and ducks to 0.12
			// First partial is skipped (server busy) -> must stay ducked, NOT restore!
			partialQueue.push({ text: "", skipped: true });
			for (let i = 0; i < 12 && !engine.ducked; i++) {
				now += (1024 / micRate) * 1000;
				ctx.currentTime += 1024 / micRate;
				engine.processCaptureFrame(new Float32Array(1024).fill(0.04), micRate);
			}
			assert.equal(engine.ducked, true, "speaker speech >= 150ms must enter ducked state");
			assert.equal(engine.phase, "hearing");
			// Advance past 25ms duck ramp so timeline-aware gain settles at 0.12
			ctx.currentTime += 0.03;
			assert.ok(Math.abs(audio.gainParam.value - 0.12) < 1e-6, `expected gain 0.12, got ${audio.gainParam.value}`);
			await new Promise((r) => setTimeout(r, 15));
			assert.equal(engine.ducked, true, "{ text: '', skipped: true } partial must not prematurely un-duck");

			// Volume slider update mid-duck preserves duckFactor (0.5 * 0.12 = 0.06) and cancels pending ramps
			prefs.volume = 0.5;
			engine.syncVolume();
			assert.ok(Math.abs(audio.gainParam.value - 0.06) < 1e-6, `syncVolume must keep ducking, got ${audio.gainParam.value}`);
			prefs.volume = 1;
			engine.syncVolume();

			// 2nd streaming sentence arriving mid-duck must NOT wipe active VAD capture
			engine.handleViewSnapshot({
				entries: [{ id: 1, model: [] }],
				docs: {
					"pi.live": {
						run: { taskId: 501 },
						generation: {
							attempt: 1,
							message: {
								role: "assistant",
								content: [
									{
										type: "text",
										text: "Tất cả dịch vụ đều đang chạy bình thường rồi ạ. Tiếp tục kiểm tra thêm phần khác nữa. ",
									},
								],
							},
						},
					},
				},
			});
			assert.equal(engine.ducked, true);

			// Short 150ms cough (< 200ms minVoicedMs) followed by silence emits quiet -> immediately restores duck!
			for (let i = 0; i < 45; i++) {
				now += 20;
				engine.processCaptureFrame(new Float32Array(320).fill(0.0003), 16_000);
			}
			assert.equal(engine.ducked, false, "brief <200ms cough discarded by VAD must restore duck immediately");
			assert.equal(engine.reading, true);
			assert.equal(engine.phase, "speaking");
			// Advance past 120ms restore ramp -> gain reaches 1.0; moving volume slider mid-restore must stay cancelled
			ctx.currentTime += 0.05;
			prefs.volume = 0.6;
			engine.syncVolume();
			ctx.currentTime += 0.2;
			assert.ok(
				Math.abs(audio.gainParam.value - 0.6) < 1e-6,
				`syncVolume during 120ms restore ramp must cancel ramp, got ${audio.gainParam.value}`,
			);
			prefs.volume = 1;
			engine.syncVolume();

			// 3. Duck again with 2-word speaker echo partial ("bình thường") -> must NOT cut TTS;
			// then confirmed user partial ("Khoan kiểm tra") -> hard-cuts TTS IMMEDIATELY before speech_end!
			partialQueue.push({ text: "bình thường" });
			ctx.currentTime = 5.0; // past playback envelope so uncorrelated
			for (let i = 0; i < 15; i++) {
				now += 20;
				engine.processCaptureFrame(new Float32Array(320).fill(0.0004), 16_000);
			}
			for (let i = 0; i < 10; i++) {
				now += 20;
				engine.processCaptureFrame(new Float32Array(320).fill(0.04), 16_000);
			}
			await new Promise((r) => setTimeout(r, 20));
			assert.equal(engine.ducked, true, "2-word speaker echo partial must not cut TTS");
			assert.equal(engine.reading, true);

			// Cancel this echo attempt cleanly via silence + echo final, then test immediate partial-confirm hard-cut
			finalReply = "bình thường";
			for (let i = 0; i < 45; i++) {
				now += 20;
				engine.processCaptureFrame(new Float32Array(320).fill(0.0003), 16_000);
			}
			await new Promise((r) => setTimeout(r, 25));
			assert.equal(engine.ducked, false, "echo final transcript must restore duck without cutting TTS");
			assert.equal(engine.reading, true);
			assert.deepEqual(sent, []);

			// Now user speaks real words -> immediate ?partial=1 confirms and HARD-CUTS TTS BEFORE speech_end!
			finalReply = "Khoan kiểm tra lại log đi";
			partialQueue.push({ text: "Khoan kiểm tra" });
			for (let i = 0; i < 15; i++) {
				now += 20;
				engine.processCaptureFrame(new Float32Array(320).fill(0.0004), 16_000);
			}
			for (let i = 0; i < 10; i++) {
				now += 20;
				engine.processCaptureFrame(new Float32Array(320).fill(0.04), 16_000);
			}
			await new Promise((r) => setTimeout(r, 20));
			assert.equal(engine.reading, false, "confirmed non-echo partial must immediately hard-cut TTS before speech_end");
			assert.equal(engine.ducked, false);
			assert.equal(engine.caption, "Khoan kiểm tra");
			assert.equal(engine.phase, "hearing");

			// User finishes speaking -> speech_end sends full follow-up utterance
			for (let i = 0; i < 45; i++) {
				now += 20;
				engine.processCaptureFrame(new Float32Array(320).fill(0.0003), 16_000);
			}
			await new Promise((r) => setTimeout(r, 25));
			assert.deepEqual(sent, ["Khoan kiểm tra lại log đi"]);

			// 3b. Noisy partial mis-transcribes speaker echo and cuts TTS, then final STT decodes accurately
			// as a 2-word speaker echo ("bình thường") -> #overlappedSpeakerTts MUST still reject it!
			engine.handleViewSnapshot({
				entries: [{ id: 1, model: [] }],
				docs: {
					"pi.live": {
						run: { taskId: 5015 },
						generation: {
							attempt: 1,
							message: { role: "assistant", content: [{ type: "text", text: "Mọi thứ vẫn bình thường rồi ạ. " }] },
						},
					},
				},
			});
			await new Promise((r) => setTimeout(r, 20));
			ctx.currentTime = 9.0;
			partialQueue.push({ text: "Nói nhầm" });
			finalReply = "bình thường";
			for (let i = 0; i < 15; i++) {
				now += 20;
				engine.processCaptureFrame(new Float32Array(320).fill(0.0004), 16_000);
			}
			for (let i = 0; i < 10; i++) {
				now += 20;
				engine.processCaptureFrame(new Float32Array(320).fill(0.04), 16_000);
			}
			await new Promise((r) => setTimeout(r, 20));
			assert.equal(engine.reading, false, "noisy partial cut TTS");
			for (let i = 0; i < 45; i++) {
				now += 20;
				engine.processCaptureFrame(new Float32Array(320).fill(0.0003), 16_000);
			}
			await new Promise((r) => setTimeout(r, 25));
			assert.deepEqual(sent, ["Khoan kiểm tra lại log đi"], "2-word echo final after noisy partial cut must still be dropped");

			// 4. False trigger timeout, setMuted(true) mid-ramp, and final STT 502 must ALWAYS restore duck
			engine.handleViewSnapshot({
				entries: [{ id: 1, model: [] }],
				docs: {
					"pi.live": {
						run: { taskId: 502 },
						generation: {
							attempt: 1,
							message: { role: "assistant", content: [{ type: "text", text: "Lượt hai đang đọc bình thường rồi ạ. " }] },
						},
					},
				},
			});
			await new Promise((r) => setTimeout(r, 20));
			assert.equal(engine.reading, true);

			// 4a. Duck timeout (120ms) with empty partial restores duck cleanly
			ctx.currentTime = 13.0;
			partialQueue.push({ text: "" });
			for (let i = 0; i < 8; i++) {
				now += 20;
				engine.processCaptureFrame(new Float32Array(320).fill(0.04), 16_000);
			}
			assert.equal(engine.ducked, true);
			await new Promise((r) => setTimeout(r, 150));
			assert.equal(engine.ducked, false, "duck-confirm timeout must restore TTS gain to 1");
			ctx.currentTime += 0.2;
			assert.equal(audio.gainParam.value, 1);

			// 4b. Final STT 502 while ducked restores duck cleanly
			failFinal = true;
			partialQueue.push({ text: "" });
			for (let i = 0; i < 12; i++) {
				now += 20;
				engine.processCaptureFrame(new Float32Array(320).fill(0.04), 16_000);
			}
			assert.equal(engine.ducked, true);
			for (let i = 0; i < 45; i++) {
				now += 20;
				engine.processCaptureFrame(new Float32Array(320).fill(0.0003), 16_000);
			}
			await new Promise((r) => setTimeout(r, 25));
			assert.equal(engine.ducked, false, "final STT 502 while ducked must restore TTS gain");
			ctx.currentTime += 0.2;
			assert.equal(audio.gainParam.value, 1);
			failFinal = false;

			// 4c. setMuted(true) called 10ms into 25ms duck ramp cancels the pending ramp so gain stays 1.0!
			partialQueue.push({ text: "" });
			for (let i = 0; i < 8; i++) {
				now += 20;
				engine.processCaptureFrame(new Float32Array(320).fill(0.04), 16_000);
			}
			assert.equal(engine.ducked, true);
			ctx.currentTime += 0.01; // 10ms into the 25ms ramp down to 0.12
			engine.setMuted(true);
			assert.equal(engine.ducked, false, "setMuted(true) must clear ducking");
			ctx.currentTime += 0.05; // advance past original 25ms ramp end
			assert.equal(audio.gainParam.value, 1, "pending duck ramp must be cancelled and not pull gain back to 0.12");

			// 5. TTS finishing naturally mid-duck:
			// (5a) 2-word speaker echo is still rejected, AND
			// (5b) if final STT fails with 502 after natural TTS end, #overlappedSpeakerTts clears so next turn isn't poisoned!
			engine.setMuted(false);
			finalReply = "bình thường";
			partialQueue.push({ text: "" });
			for (let i = 0; i < 12; i++) {
				now += 20;
				engine.processCaptureFrame(new Float32Array(320).fill(0.04), 16_000);
			}
			assert.equal(engine.ducked, true);
			for (const src of audio.sources) {
				if (!src.stopped && src.onended !== null) {
					src.stopped = true;
					src.onended();
				}
			}
			assert.equal(engine.reading, false);
			assert.equal(audio.gainParam.value, 1);
			for (let i = 0; i < 45; i++) {
				now += 20;
				engine.processCaptureFrame(new Float32Array(320).fill(0.0003), 16_000);
			}
			await new Promise((r) => setTimeout(r, 25));
			assert.deepEqual(sent, ["Khoan kiểm tra lại log đi"], "2-word speaker echo must still be dropped after natural TTS end");

			// 5b: Natural TTS end mid-duck + final STT 502 -> must clear #overlappedSpeakerTts
			engine.handleViewSnapshot({
				entries: [{ id: 1, model: [] }],
				docs: {
					"pi.live": {
						run: { taskId: 503 },
						generation: {
							attempt: 1,
							message: { role: "assistant", content: [{ type: "text", text: "Xác nhận ổn định rồi nhé. " }] },
						},
					},
				},
			});
			await new Promise((r) => setTimeout(r, 20));
			ctx.currentTime = 20.0;
			failFinal = true;
			partialQueue.push({ text: "" });
			for (let i = 0; i < 12; i++) {
				now += 20;
				engine.processCaptureFrame(new Float32Array(320).fill(0.04), 16_000);
			}
			assert.equal(engine.ducked, true);
			for (const src of audio.sources) {
				if (!src.stopped && src.onended !== null) {
					src.stopped = true;
					src.onended();
				}
			}
			for (let i = 0; i < 45; i++) {
				now += 20;
				engine.processCaptureFrame(new Float32Array(320).fill(0.0003), 16_000);
			}
			await new Promise((r) => setTimeout(r, 25));
			failFinal = false;

			// 5 seconds later (well past echo tail), normal 2-word user reply "ổn định" must NOT be blocked by stale #overlappedSpeakerTts!
			now += 5_000;
			finalReply = "ổn định";
			for (let i = 0; i < 6; i++) {
				now += 20;
				engine.processCaptureFrame(new Float32Array(320).fill(0.0004), 16_000);
			}
			for (let i = 0; i < 12; i++) {
				now += 20;
				engine.processCaptureFrame(new Float32Array(320).fill(0.02), 16_000);
			}
			for (let i = 0; i < 45; i++) {
				now += 20;
				engine.processCaptureFrame(new Float32Array(320).fill(0.0004), 16_000);
			}
			await new Promise((r) => setTimeout(r, 25));
			assert.deepEqual(sent, ["Khoan kiểm tra lại log đi", "ổn định"], "stale #overlappedSpeakerTts must not poison next turn");

			engine.stop();
		} finally {
			audio.restore();
		}
	});

	it("resets worn-headset state on stop(), orders concurrent enumerateDevices refreshes, and clears duck timer on audioBlocked", async () => {
		const audio = installFakeWebAudio();
		const prevNavDesc = Object.getOwnPropertyDescriptor(globalThis, "navigator");
		try {
			const listeners = new Map<string, Set<() => void>>();
			let enumQueue: Promise<{ kind: string; deviceId: string; label: string }[]>[] = [];
			let activeTrackLabel = "AirPods Pro";

			const makeDeferred = <T,>() => {
				let resolve!: (val: T) => void;
				const promise = new Promise<T>((r) => {
					resolve = r;
				});
				return { promise, resolve };
			};

			// Extend FakeAudioContext with capture nodes so real #openCapture / #attachMicStream / #followAudioOutput run
			const win = (globalThis as unknown as { window: Record<string, unknown> }).window;
			const BaseCtx = win.AudioContext as new () => Record<string, unknown>;
			class CaptureAwareAudioContext extends BaseCtx {
				createMediaStreamSource() {
					return { connect() {}, disconnect() {} };
				}
				createScriptProcessor() {
					return { onaudioprocess: null, connect() {}, disconnect() {} };
				}
			}
			win.AudioContext = CaptureAwareAudioContext;

			Object.defineProperty(globalThis, "navigator", {
				configurable: true,
				value: {
					mediaDevices: {
						enumerateDevices: async () =>
							enumQueue.shift() ?? [{ kind: "audiooutput", deviceId: "default", label: "MacBook Pro Speakers" }],
						getUserMedia: async () => ({
							getAudioTracks: () => [{ label: activeTrackLabel, applyConstraints: async () => {}, stop() {} }],
							getTracks: () => [{ label: activeTrackLabel, stop() {} }],
						}),
						addEventListener: (ev: string, fn: () => void) => {
							const set = listeners.get(ev) ?? new Set();
							set.add(fn);
							listeners.set(ev, set);
						},
						removeEventListener: (ev: string, fn: () => void) => {
							listeners.get(ev)?.delete(fn);
						},
					},
				},
			});

			let now = 300_000;
			const sent: string[] = [];
			let sttAvailable = true;
			const chat = makeChat(sent, { count: 0 }, { entries: [{ id: 1, model: [] }], docs: {} });

			// Call 1: iOS Safari AirPods (empty audiooutput + track.label = "AirPods Pro")
			// 1) #wantedEchoCancellation -> []
			// 2) #refreshHeadsetStatus (call A, slow AirPods!) -> deferredAirPods
			// 3) devicechange -> #refreshHeadsetStatus (call B, fast Speakers!) -> deferredSpeakers
			const deferredAirPods = makeDeferred<{ kind: string; deviceId: string; label: string }[]>();
			const deferredSpeakers = makeDeferred<{ kind: string; deviceId: string; label: string }[]>();
			enumQueue = [
				Promise.resolve([]),
				deferredAirPods.promise,
				deferredSpeakers.promise,
				Promise.resolve([{ kind: "audiooutput", deviceId: "default", label: "MacBook Pro Speakers" }]),
			];

			const engine = new ComposerVoiceEngine(
				() => chat,
				() => makePrefs(),
				() => makeStatus(sttAvailable, true),
				() => {},
				{
					fetchFn: async (input) => {
						if (String(input).includes("/voice/tts")) return new Response(new Uint8Array(64), { status: 200 });
						return new Response(JSON.stringify({ text: "" }), { status: 200 });
					},
					now: () => now,
					headersFn: () => ({}),
					duckConfirmTimeoutMs: 60,
				},
			);

			engine.toggleRealtime();
			await new Promise((r) => setTimeout(r, 15));

			// Fire devicechange BEFORE call A resolves -> call B resolves first with MacBook Speakers, THEN stale call A resolves with AirPods!
			for (const fn of listeners.get("devicechange") ?? []) fn();
			deferredSpeakers.resolve([{ kind: "audiooutput", deviceId: "default", label: "MacBook Pro Speakers" }]);
			await new Promise((r) => setTimeout(r, 15));
			deferredAirPods.resolve([]); // stale AirPods response resolves OUT OF ORDER!
			await new Promise((r) => setTimeout(r, 15));

			// Start TTS -> if stale AirPods overwrote #isWornHeadset, 200ms speech would hard-cut instead of ducking!
			engine.handleViewSnapshot({
				entries: [{ id: 1, model: [] }],
				docs: {
					"pi.live": {
						run: { taskId: 601 },
						generation: {
							attempt: 1,
							message: { role: "assistant", content: [{ type: "text", text: "Đang phát qua loa máy tính bình thường. " }] },
						},
					},
				},
			});
			await new Promise((r) => setTimeout(r, 20));
			assert.equal(engine.reading, true);
			audio.ctxRef.current!.currentTime = 5.0;
			for (let i = 0; i < 10; i++) {
				now += 20;
				engine.processCaptureFrame(new Float32Array(320).fill(0.04), 16_000);
			}
			assert.equal(engine.ducked, true, "out-of-order AirPods refresh must NOT overwrite newer Speakers state");
			assert.equal(engine.reading, true);

			// Finding #5: audio context failing resume/blocking mid-duck clears engine.ducked & disarms duck timeout
			audio.ctxRef.current!.state = "suspended";
			audio.ctxRef.current!.blockResume = true;
			engine.unblock(); // runs #checkContexts() -> #markAudioBlocked() while ducked!
			await new Promise((r) => setTimeout(r, 15));
			assert.equal(engine.audioBlocked, true);
			assert.equal(engine.ducked, false, "#markAudioBlocked() mid-duck must clear ducked state");
			// Wait past duckConfirmTimeoutMs (60ms) -> disarmed timer must NOT wipe active utterance or change phase!
			await new Promise((r) => setTimeout(r, 80));
			assert.equal(engine.phase, "hearing", "disarmed duck timeout must not wipe active VAD utterance");

			engine.stop();
			audio.ctxRef.current!.blockResume = false;
			audio.ctxRef.current!.state = "running";

			// Now verify Call 1 with confirmed AirPods -> stop() -> Call 2 on Web Speech still filters speaker echo!
			enumQueue = [Promise.resolve([]), Promise.resolve([])];
			activeTrackLabel = "AirPods Pro";
			engine.toggleRealtime();
			await new Promise((r) => setTimeout(r, 20));
			engine.stop();

			// Call 2 falls back to Web Speech (no #attachMicStream) -> #isWornHeadset MUST be false, NOT stale true!
			sttAvailable = false;
			let recRef: { onresult?: ((e: unknown) => void) | null; onend?: (() => void) | null } | undefined;
			class FakeRec {
				lang = "vi-VN";
				continuous = false;
				interimResults = true;
				onresult = null;
				onerror = null;
				onend = null;
				start() {
					recRef = this;
				}
				stop() {}
				abort() {}
			}
			win.webkitSpeechRecognition = FakeRec;
			engine.toggleRealtime();
			await new Promise((r) => setTimeout(r, 15));
			engine.handleViewSnapshot({
				entries: [{ id: 1, model: [] }],
				docs: {
					"pi.live": {
						run: { taskId: 602 },
						generation: {
							attempt: 1,
							message: { role: "assistant", content: [{ type: "text", text: "Tất cả dịch vụ đều đang chạy ổn định rồi ạ. " }] },
						},
					},
				},
			});
			await new Promise((r) => setTimeout(r, 20));
			engine.interrupt();
			now += 600;
			// Deliver bot's own echo via Web Speech -> must be dropped because stop() cleared #isWornHeadset!
			recRef?.onresult?.({
				results: { length: 1, 0: { isFinal: true, 0: { transcript: "Tất cả dịch vụ đều đang chạy ổn định" } } },
			});
			recRef?.onend?.();
			await new Promise((r) => setTimeout(r, 20));
			assert.deepEqual(sent, [], "stop() must reset #isWornHeadset so next Web Speech call still filters speaker echo");
			engine.stop();
		} finally {
			if (prevNavDesc === undefined) delete (globalThis as unknown as { navigator?: unknown }).navigator;
			else Object.defineProperty(globalThis, "navigator", prevNavDesc);
			audio.restore();
		}
	});

	it("aborts pre-TTS partials on #enqueueSentences, preserves strict echo check across mid-duck interrupt(), and detaches #finalAbort before chat.send", async () => {
		const audio = installFakeWebAudio();
		try {
			let now = 400_000;
			const sent: string[] = [];
			let resolveSend: (() => void) | undefined;
			let pendingPartialAborted = false;
			let partialCount = 0;
			let resolveDeferredFinal: ((res: Response) => void) | undefined;
			let deferFinal = false;

			const chat: VoiceChatTarget = {
				...makeChat(sent, { count: 0 }, { entries: [{ id: 1, model: [] }], docs: {} }),
				send: async (text) => {
					sent.push(text);
					if (text === "Turn N slow send") {
						await new Promise<void>((r) => {
							resolveSend = r;
						});
					}
				},
			};

			const engine = new ComposerVoiceEngine(
				() => chat,
				() => makePrefs(),
				() => makeStatus(true, true),
				() => {},
				{
					fetchFn: (input, init) => {
						const url = String(input);
						if (url.includes("/voice/tts")) {
							return Promise.resolve(new Response(new Uint8Array(64), { status: 200 }));
						}
						if (url.includes("partial=1")) {
							partialCount += 1;
							if (partialCount === 1) {
								// Pre-TTS partial hangs until aborted by #enqueueSentences
								return new Promise<Response>((_res, rej) => {
									init?.signal?.addEventListener("abort", () => {
										pendingPartialAborted = true;
										const err = new Error("Aborted");
										err.name = "AbortError";
										rej(err);
									});
								});
							}
							return Promise.resolve(new Response(JSON.stringify({ text: "Khoan dừng lại nghe này" }), { status: 200 }));
						}
						if (deferFinal) {
							return new Promise<Response>((resolve) => {
								resolveDeferredFinal = resolve;
							});
						}
						return Promise.resolve(new Response(JSON.stringify({ text: "Turn N slow send" }), { status: 200 }));
					},
					now: () => now,
					headersFn: () => ({}),
					openCapture: () => {},
					isWornHeadset: () => false,
				},
			);

			engine.toggleRealtime();
			await new Promise((r) => setTimeout(r, 15));

			// 1. User starts speaking while bot is thinking -> partial #1 is in flight & caption is set
			for (let i = 0; i < 6; i++) {
				now += 20;
				engine.processCaptureFrame(new Float32Array(320).fill(0.0004), 16_000);
			}
			for (let i = 0; i < 25; i++) {
				now += 20;
				engine.processCaptureFrame(new Float32Array(320).fill(0.02), 16_000);
			}
			engine.caption = "Pre-TTS caption";
			// Wait for 650ms partial timer OR trigger via first TTS arrival while partial #1 is hanging:
			await new Promise((r) => setTimeout(r, 700));
			assert.equal(partialCount, 1, "pre-TTS partial #1 must be in flight");

			// Bot TTS sentence arrives -> #enqueueSentences MUST abort hanging partial #1 & clear stale caption
			engine.handleViewSnapshot({
				entries: [{ id: 1, model: [] }],
				docs: {
					"pi.live": {
						run: { taskId: 701 },
						generation: {
							attempt: 1,
							message: { role: "assistant", content: [{ type: "text", text: "Mọi thứ vẫn đang chạy bình thường rồi ạ. " }] },
						},
					},
				},
			});
			await new Promise((r) => setTimeout(r, 20));
			assert.equal(pendingPartialAborted, true, "#enqueueSentences must abort pre-TTS in-flight partial");
			assert.equal(engine.caption, "", "#enqueueSentences must clear stale pre-TTS caption");
			assert.equal(engine.reading, true);

			// User speaks over TTS immediately -> partial #2 MUST fire (not blocked by orphaned partial #1) and cut TTS!
			audio.ctxRef.current!.currentTime = 5.0;
			for (let i = 0; i < 15; i++) {
				now += 20;
				engine.processCaptureFrame(new Float32Array(320).fill(0.0004), 16_000);
			}
			for (let i = 0; i < 10; i++) {
				now += 20;
				engine.processCaptureFrame(new Float32Array(320).fill(0.04), 16_000);
			}
			await new Promise((r) => setTimeout(r, 20));
			assert.equal(partialCount, 2, "barge-in confirmation partial must not be blocked by pre-TTS partial");
			assert.equal(engine.reading, false, "partial #2 must confirm and cut TTS");

			// 2. Turn N emits speech_end -> final STT resolves -> awaits slow chat.send("Turn N slow send").
			// Before chat.send settles, Turn N+1 starts TTS and user enters a new ducked barge-in!
			for (let i = 0; i < 45; i++) {
				now += 20;
				engine.processCaptureFrame(new Float32Array(320).fill(0.0003), 16_000);
			}
			await new Promise((r) => setTimeout(r, 25));
			assert.deepEqual(sent, ["Turn N slow send"]);
			assert.notEqual(resolveSend, undefined, "chat.send for Turn N is still awaiting");

			// Turn N+1 starts TTS while Turn N's chat.send is still pending
			engine.handleViewSnapshot({
				entries: [{ id: 1, model: [] }],
				docs: {
					"pi.live": {
						run: { taskId: 702 },
						generation: {
							attempt: 1,
							message: { role: "assistant", content: [{ type: "text", text: "Câu trả lời mới đang chạy bình thường rồi ạ. " }] },
						},
					},
				},
			});
			await new Promise((r) => setTimeout(r, 20));
			assert.equal(engine.reading, true);

			// User ducks Turn N+1 (<400ms pre-roll so immediate partial waits, staying ducked cleanly)
			audio.ctxRef.current!.currentTime = 10.0;
			for (let i = 0; i < 8; i++) {
				now += 20;
				engine.processCaptureFrame(new Float32Array(320).fill(0.04), 16_000);
			}
			assert.equal(engine.ducked, true, "Turn N+1 is actively ducked");

			// Now Turn N's slow chat.send resolves -> Turn N's finally MUST NOT call #restoreFromDuck() on Turn N+1!
			resolveSend!();
			await new Promise((r) => setTimeout(r, 20));
			assert.equal(engine.ducked, true, "resolving Turn N's chat.send must NOT cancel Turn N+1's ducked barge-in");

			// 3. While Turn N+1 is ducked, utterance ends and enters #transcribing (deferred final STT);
			// user taps Voice Orb -> interrupt() runs mid-transcribing -> final STT resolves with 2-word speaker echo "bình thường"
			// -> MUST still be rejected by strictSpeakerCheck!
			deferFinal = true;
			for (let i = 0; i < 4; i++) {
				now += 20;
				engine.processCaptureFrame(new Float32Array(320).fill(0.04), 16_000);
			}
			for (let i = 0; i < 45; i++) {
				now += 20;
				engine.processCaptureFrame(new Float32Array(320).fill(0.0003), 16_000);
			}
			await new Promise((r) => setTimeout(r, 20));
			assert.notEqual(resolveDeferredFinal, undefined, "final STT must be in flight");
			assert.equal(engine.reading, true);

			// User taps Orb -> interrupt() while #transcribing === true
			engine.interrupt();
			assert.equal(engine.reading, false);
			assert.equal(engine.ducked, false);

			// Now deferred final STT returns 2-word speaker echo "bình thường" -> MUST NOT be sent!
			resolveDeferredFinal!(new Response(JSON.stringify({ text: "bình thường" }), { status: 200 }));
			await new Promise((r) => setTimeout(r, 25));
			assert.deepEqual(sent, ["Turn N slow send"], "interrupt() during #transcribing must keep strictSpeakerCheck for in-flight ducked utterance");

			engine.stop();
		} finally {
			audio.restore();
		}
	});

	it("keeps un-AGC'd 0.008 RMS barge-in alive when #floor is undefined, executes crisp 160ms confirmed speaker stop commands, and never wedges audioBlocked after stop()", async () => {
		const audio = installFakeWebAudio();
		try {
			let now = 500_000;
			const sent: string[] = [];
			const stops = { count: 0 };
			const chat = makeChat(sent, stops, { entries: [{ id: 1, model: [] }], docs: {} });
			let finalText = "Dừng";
			let partialText = "Dừng";

			const engine = new ComposerVoiceEngine(
				() => chat,
				() => makePrefs(),
				() => makeStatus(true, true),
				() => {},
				{
					fetchFn: async (input) => {
						const url = String(input);
						if (url.includes("/voice/tts")) return new Response(new Uint8Array(64), { status: 200 });
						if (url.includes("partial=1")) return new Response(JSON.stringify({ text: partialText }), { status: 200 });
						return new Response(JSON.stringify({ text: finalText }), { status: 200 });
					},
					now: () => now,
					headersFn: () => ({}),
					openCapture: () => {},
					isWornHeadset: () => false,
				},
			);

			engine.toggleRealtime();
			await new Promise((r) => setTimeout(r, 15));

			// Bot speaks BEFORE any idle mic frame ran (#vad.#floor is still undefined!)
			engine.handleViewSnapshot({
				entries: [{ id: 1, model: [] }],
				docs: {
					"pi.live": {
						run: { taskId: 801 },
						generation: {
							attempt: 1,
							message: { role: "assistant", content: [{ type: "text", text: "Đang giải thích dài dòng cho lượt này. " }] },
						},
					},
				},
			});
			await new Promise((r) => setTimeout(r, 20));
			assert.equal(engine.reading, true);

			// 1. Crisp 160ms un-AGC'd 0.008 RMS speaker "Dừng" -> immediate partial confirms & cuts TTS,
			// then silence MUST still emit speech_end and invoke chat.stop() (not silently drop as <200ms quiet)!
			audio.ctxRef.current!.currentTime = 5.0;
			for (let i = 0; i < 15; i++) {
				now += 20;
				engine.processCaptureFrame(new Float32Array(320).fill(0.0004), 16_000);
			}
			// Exactly 8 frames = 160ms (< 200ms minVoicedMs) at realistic 0.008 RMS!
			for (let i = 0; i < 8; i++) {
				now += 20;
				engine.processCaptureFrame(new Float32Array(320).fill(0.008), 16_000);
			}
			await new Promise((r) => setTimeout(r, 20));
			assert.equal(engine.reading, false, "confirmed partial 'Dừng' must cut TTS");
			assert.equal(engine.caption, "Dừng");

			// Silence -> MUST call chat.stop()!
			for (let i = 0; i < 45; i++) {
				now += 20;
				engine.processCaptureFrame(new Float32Array(320).fill(0.0003), 16_000);
			}
			await new Promise((r) => setTimeout(r, 25));
			assert.equal(stops.count, 1, "confirmed crisp 160ms speaker 'Dừng' must emit speech_end and call chat.stop()");
			assert.deepEqual(sent, []);

			// 2. Continuous 1000ms un-AGC'd 0.008 RMS speech on fresh engine (undefined #floor) must NOT prematurely cut off at 800ms!
			engine.stop();
			partialText = "";
			finalText = "Câu nói dài bình thường ở âm lượng nhỏ";
			engine.toggleRealtime();
			await new Promise((r) => setTimeout(r, 15));
			engine.handleViewSnapshot({
				entries: [{ id: 1, model: [] }],
				docs: {
					"pi.live": {
						run: { taskId: 802 },
						generation: {
							attempt: 1,
							message: { role: "assistant", content: [{ type: "text", text: "Một câu trả lời khác để kiểm tra âm lượng nhỏ. " }] },
						},
					},
				},
			});
			await new Promise((r) => setTimeout(r, 20));
			audio.ctxRef.current!.currentTime = 10.0;
			for (let i = 0; i < 15; i++) {
				now += 20;
				engine.processCaptureFrame(new Float32Array(320).fill(0.0004), 16_000);
			}
			// 50 frames = 1000ms (> 800ms silence timeout) of continuous 0.008 RMS speech -> MUST stay ducked, NOT restore!
			for (let i = 0; i < 50; i++) {
				now += 20;
				engine.processCaptureFrame(new Float32Array(320).fill(0.008), 16_000);
			}
			assert.equal(engine.ducked, true, "1s of continuous 0.008 RMS speech with undefined #floor must stay ducked");

			// 3. stop() while #checkContexts() is awaiting a suspended ctx.resume() must NEVER wedge audioBlocked=true!
			let resolveResume!: () => void;
			const ctx = audio.ctxRef.current! as unknown as {
				state: string;
				resume: () => Promise<void>;
			};
			ctx.state = "suspended";
			ctx.resume = () =>
				new Promise<void>((r) => {
					resolveResume = r;
				});
			engine.unblock(); // starts async #checkContexts() awaiting ctx.resume()
			engine.stop(); // user stops before resume finishes!
			resolveResume();
			await new Promise((r) => setTimeout(r, 20));
			assert.equal(engine.mode, "off");
			assert.equal(engine.audioBlocked, false, "stop() during pending #checkContexts() must never wedge audioBlocked=true");
			assert.equal(engine.phase, "off");
		} finally {
			audio.restore();
		}
	});

	it("keeps unconfirmed post-TTS overlap in pending state (re-ducks Sentence 2, promotes crisp 160ms partial stop, blocks echo captions) and ignores detached micCtx in #checkContexts()", async () => {
		const audio = installFakeWebAudio();
		const prevNavDesc = Object.getOwnPropertyDescriptor(globalThis, "navigator");
		try {
			let now = 600_000;
			const sent: string[] = [];
			const stops = { count: 0 };
			const chat = makeChat(sent, stops, { entries: [{ id: 1, model: [] }], docs: {} });
			let resolvePartial: ((res: Response) => void) | undefined;
			let deferPartial = false;
			let finalReply = "Dừng";

			const engine = new ComposerVoiceEngine(
				() => chat,
				() => makePrefs(),
				() => makeStatus(true, true),
				() => {},
				{
					fetchFn: async (input) => {
						const url = String(input);
						if (url.includes("/voice/tts")) return new Response(new Uint8Array(64), { status: 200 });
						if (url.includes("partial=1")) {
							if (deferPartial) {
								return new Promise<Response>((resolve) => {
									resolvePartial = resolve;
								});
							}
							return new Response(JSON.stringify({ text: "" }), { status: 200 });
						}
						return new Response(JSON.stringify({ text: finalReply }), { status: 200 });
					},
					now: () => now,
					headersFn: () => ({}),
					openCapture: () => {},
					isWornHeadset: () => false,
				},
			);

			engine.toggleRealtime();
			await new Promise((r) => setTimeout(r, 15));

			// 1. Unconfirmed <200ms cough ducks Sentence 1 -> Sentence 1 finishes naturally ("pending") ->
			// Sentence 2 streams in -> MUST NOT be skipped (re-ducks Sentence 2) -> cough discards -> Sentence 2 plays at 100%!
			engine.handleViewSnapshot({
				entries: [{ id: 1, model: [] }],
				docs: {
					"pi.live": {
						run: { taskId: 901 },
						generation: {
							attempt: 1,
							message: { role: "assistant", content: [{ type: "text", text: "Câu một đang chạy bình thường rồi ạ. " }] },
						},
					},
				},
			});
			await new Promise((r) => setTimeout(r, 20));
			audio.ctxRef.current!.currentTime = 5.0;
			for (let i = 0; i < 8; i++) {
				now += 20;
				engine.processCaptureFrame(new Float32Array(320).fill(0.04), 16_000);
			}
			assert.equal(engine.ducked, true);

			// Sentence 1 finishes naturally while unconfirmed cough is still active -> transitions to "pending"
			for (const src of audio.sources) {
				if (!src.stopped && src.onended !== null) {
					src.stopped = true;
					src.onended();
				}
			}
			assert.equal(engine.reading, false);
			assert.equal(engine.ducked, false);

			// Sentence 2 arrives from same live generation -> MUST re-duck and play, NOT be swallowed!
			engine.handleViewSnapshot({
				entries: [{ id: 1, model: [] }],
				docs: {
					"pi.live": {
						run: { taskId: 901 },
						generation: {
							attempt: 1,
							message: {
								role: "assistant",
								content: [
									{
										type: "text",
										text: "Câu một đang chạy bình thường rồi ạ. Câu hai tiếp tục giải thích chi tiết thêm nhé. ",
									},
								],
							},
						},
					},
				},
			});
			await new Promise((r) => setTimeout(r, 20));
			assert.equal(engine.reading, true, "unconfirmed cough must NOT silence Sentence 2");
			assert.equal(engine.ducked, true, "Sentence 2 must re-duck while unconfirmed utterance is still active");

			// Silence ends the <200ms cough -> emits quiet -> restores Sentence 2 to 100%!
			for (let i = 0; i < 45; i++) {
				now += 20;
				engine.processCaptureFrame(new Float32Array(320).fill(0.0003), 16_000);
			}
			assert.equal(engine.ducked, false);
			assert.equal(engine.reading, true);
			audio.ctxRef.current!.currentTime += 0.2;
			assert.equal(audio.gainParam.value, 1);

			// 2. Crisp 160ms speaker "Dừng" near sentence end: Sentence 2 finishes naturally ("pending") BEFORE partial resolves ->
			// (a) echo partial while "pending" must NOT flash caption,
			// (b) confirmed "Dừng" partial while "pending" MUST promote via ensureMinVoiced() so silence calls chat.stop()!
			deferPartial = true;
			audio.ctxRef.current!.currentTime = 12.0;
			for (let i = 0; i < 15; i++) {
				now += 20;
				engine.processCaptureFrame(new Float32Array(320).fill(0.0004), 16_000);
			}
			for (let i = 0; i < 8; i++) {
				now += 20;
				engine.processCaptureFrame(new Float32Array(320).fill(0.008), 16_000);
			}
			assert.equal(engine.ducked, true);
			assert.notEqual(resolvePartial, undefined);
			// Sentence 2 finishes naturally BEFORE partial resolves -> enters "pending"
			for (const src of audio.sources) {
				if (!src.stopped && src.onended !== null) {
					src.stopped = true;
					src.onended();
				}
			}
			assert.equal(engine.reading, false);
			// (a) Echo partial ("chi tiết") resolving while in "pending" must NOT flash caption or confirm
			const echoPartialResolver = resolvePartial!;
			resolvePartial = undefined;
			echoPartialResolver(new Response(JSON.stringify({ text: "chi tiết" }), { status: 200 }));
			await new Promise((r) => setTimeout(r, 20));
			assert.equal(engine.caption, "", "echo partial resolving in pending state must NOT flash caption");
			// (b) Wait for next partial interval (650ms) -> resolves with crisp confirmed "Dừng" while still in "pending"
			await new Promise((r) => setTimeout(r, 700));
			assert.notEqual(resolvePartial, undefined, "pending state must continue polling partials at 650ms");
			resolvePartial!(new Response(JSON.stringify({ text: "Dừng" }), { status: 200 }));
			await new Promise((r) => setTimeout(r, 20));
			assert.equal(engine.caption, "Dừng");
			// Silence emits speech_end (promoted past 200ms via ensureMinVoiced!) -> invokes chat.stop()
			for (let i = 0; i < 45; i++) {
				now += 20;
				engine.processCaptureFrame(new Float32Array(320).fill(0.0003), 16_000);
			}
			await new Promise((r) => setTimeout(r, 25));
			assert.equal(stops.count, 1, "crisp 160ms partial 'Dừng' resolving in pending state must call chat.stop()");

			// 2b. Final-STT confirmation directly from "pending" (no partial confirmation) MUST skip still-streaming #currentLiveKey!
			deferPartial = false;
			finalReply = "Chuyển sang kiểm tra database đi";
			engine.handleViewSnapshot({
				entries: [{ id: 1, model: [] }],
				docs: {
					"pi.live": {
						run: { taskId: 902 },
						generation: {
							attempt: 1,
							message: { role: "assistant", content: [{ type: "text", text: "Đang kiểm tra phần giao diện cũ. Phần sau" }] },
						},
					},
				},
			});
			await new Promise((r) => setTimeout(r, 20));
			assert.equal(engine.reading, true);
			audio.ctxRef.current!.currentTime = 18.0;
			// Duck on speaker (partial returns "") -> Sentence 1 drains naturally -> "pending" -> speech_end confirms via final STT
			for (let i = 0; i < 12; i++) {
				now += 20;
				engine.processCaptureFrame(new Float32Array(320).fill(0.04), 16_000);
			}
			assert.equal(engine.ducked, true);
			for (const src of audio.sources) {
				if (!src.stopped && src.onended !== null) {
					src.stopped = true;
					src.onended();
				}
			}
			assert.equal(engine.reading, false);
			for (let i = 0; i < 45; i++) {
				now += 20;
				engine.processCaptureFrame(new Float32Array(320).fill(0.0003), 16_000);
			}
			await new Promise((r) => setTimeout(r, 25));
			assert.deepEqual(sent, ["Chuyển sang kiểm tra database đi"]);
			// Remaining sentence from interrupted 902:1 arrives while steer is in flight -> MUST be skipped!
			engine.handleViewSnapshot({
				entries: [{ id: 1, model: [] }],
				docs: {
					"pi.live": {
						run: { taskId: 902 },
						generation: {
							attempt: 1,
							message: {
								role: "assistant",
								content: [{ type: "text", text: "Đang kiểm tra phần giao diện cũ. Phần sau này không được phép đọc lại nữa. " }],
							},
						},
					},
				},
			});
			await new Promise((r) => setTimeout(r, 20));
			assert.equal(engine.reading, false, "pending barge-in confirmed via final STT must skip remaining tokens of #currentLiveKey");

			// 2c. Final-STT cut of active speaker TTS gates immediate frames for ECHO_GUARD_MS (500ms)
			finalReply = "Mở file cấu hình đi";
			engine.handleViewSnapshot({
				entries: [{ id: 1, model: [] }],
				docs: {
					"pi.live": {
						run: { taskId: 903 },
						generation: {
							attempt: 1,
							message: { role: "assistant", content: [{ type: "text", text: "Đang chạy lượt mới số chín trăm lẻ ba. " }] },
						},
					},
				},
			});
			await new Promise((r) => setTimeout(r, 20));
			assert.equal(engine.reading, true);
			audio.ctxRef.current!.currentTime = 24.0;
			for (let i = 0; i < 12; i++) {
				now += 20;
				engine.processCaptureFrame(new Float32Array(320).fill(0.04), 16_000);
			}
			for (let i = 0; i < 45; i++) {
				now += 20;
				engine.processCaptureFrame(new Float32Array(320).fill(0.0003), 16_000);
			}
			await new Promise((r) => setTimeout(r, 25));
			assert.equal(engine.reading, false);
			assert.deepEqual(sent, ["Chuyển sang kiểm tra database đi", "Mở file cấu hình đi"]);
			// Loud echo frames within 200ms (< 500ms ECHO_GUARD_MS) must be gated and NOT re-trigger "hearing"!
			for (let i = 0; i < 10; i++) {
				now += 20;
				engine.processCaptureFrame(new Float32Array(320).fill(0.04), 16_000);
			}
			assert.notEqual(engine.phase, "hearing", "ECHO_GUARD_MS must gate loud frames right after speaker final-STT TTS cut");
			engine.stop();

			// 2d. #restoreFromDuck() firing between fetch() and res.json() resolution must NOT leak echo text into engine.caption!
			let resolvePendingJson!: (val: { text: string }) => void;
			const jsonRaceEngine = new ComposerVoiceEngine(
				() => chat,
				() => makePrefs(),
				() => makeStatus(true, true),
				() => {},
				{
					fetchFn: async (input) => {
						const url = String(input);
						if (url.includes("/voice/tts")) return new Response(new Uint8Array(64), { status: 200 });
						if (url.includes("partial=1")) {
							return {
								ok: true,
								status: 200,
								json: () =>
									new Promise<{ text: string }>((resolve) => {
										resolvePendingJson = resolve;
									}),
							} as unknown as Response;
						}
						return new Response(JSON.stringify({ text: "" }), { status: 200 });
					},
					now: () => now,
					headersFn: () => ({}),
					openCapture: () => {},
					isWornHeadset: () => false,
				},
			);
			jsonRaceEngine.toggleRealtime();
			await new Promise((r) => setTimeout(r, 15));
			jsonRaceEngine.handleViewSnapshot({
				entries: [{ id: 1, model: [] }],
				docs: {
					"pi.live": {
						run: { taskId: 904 },
						generation: {
							attempt: 1,
							message: { role: "assistant", content: [{ type: "text", text: "Mọi thứ vẫn đang chạy bình thường rồi ạ. " }] },
						},
					},
				},
			});
			await new Promise((r) => setTimeout(r, 20));
			audio.ctxRef.current!.currentTime = 30.0;
			for (let i = 0; i < 15; i++) {
				now += 20;
				jsonRaceEngine.processCaptureFrame(new Float32Array(320).fill(0.0004), 16_000);
			}
			for (let i = 0; i < 8; i++) {
				now += 20;
				jsonRaceEngine.processCaptureFrame(new Float32Array(320).fill(0.04), 16_000);
			}
			await new Promise((r) => setTimeout(r, 15));
			assert.equal(jsonRaceEngine.ducked, true);
			assert.notEqual(resolvePendingJson, undefined, "partial res.json() must be pending");
			// Cough ends (<200ms) -> #restoreFromDuck() runs WHILE res.json() is still awaiting!
			for (let i = 0; i < 45; i++) {
				now += 20;
				jsonRaceEngine.processCaptureFrame(new Float32Array(320).fill(0.0003), 16_000);
			}
			assert.equal(jsonRaceEngine.ducked, false);
			// Now aborted partial's res.json() resolves with speaker echo -> MUST NOT stick in caption!
			resolvePendingJson({ text: "bình thường" });
			await new Promise((r) => setTimeout(r, 20));
			assert.equal(jsonRaceEngine.caption, "", "aborted partial resolving across res.json() must never stick echo in caption");
			jsonRaceEngine.stop();

			// 3. setMuted(true) closing #micCtx while #checkContexts() is awaiting #micCtx.resume() must NOT trigger audioBlocked!
			const win = (globalThis as unknown as { window: Record<string, unknown> }).window;
			const BaseCtx = win.AudioContext as new () => Record<string, unknown>;
			let micCtxCount = 0;
			let resolveMicResume!: () => void;
			let capturedMicCtx: { state: string } | undefined;
			class MuteRaceAudioContext extends BaseCtx {
				constructor() {
					super();
					micCtxCount += 1;
					if (micCtxCount >= 1) {
						capturedMicCtx = this as unknown as { state: string };
					}
				}
				createMediaStreamSource() {
					return { connect() {}, disconnect() {} };
				}
				createScriptProcessor() {
					return { onaudioprocess: null, connect() {}, disconnect() {} };
				}
			}
			win.AudioContext = MuteRaceAudioContext;
			Object.defineProperty(globalThis, "navigator", {
				configurable: true,
				value: {
					mediaDevices: {
						enumerateDevices: async () => [{ kind: "audiooutput", deviceId: "default", label: "MacBook Pro Speakers" }],
						getUserMedia: async () => ({
							getAudioTracks: () => [{ label: "MacBook Pro Microphone", applyConstraints: async () => {}, stop() {} }],
							getTracks: () => [{ label: "MacBook Pro Microphone", stop() {} }],
						}),
						addEventListener: () => {},
						removeEventListener: () => {},
					},
				},
			});

			const muteEngine = new ComposerVoiceEngine(
				() => chat,
				() => makePrefs(),
				() => makeStatus(true, true),
				() => {},
				{
					fetchFn: async (input) => {
						if (String(input).includes("/voice/tts")) return new Response(new Uint8Array(64), { status: 200 });
						return new Response(JSON.stringify({ text: "" }), { status: 200 });
					},
					now: () => now,
					headersFn: () => ({}),
				},
			);
			muteEngine.toggleRealtime();
			await new Promise((r) => setTimeout(r, 25));
			assert.notEqual(capturedMicCtx, undefined);
			// Suspend ONLY the micCtx (playback ctx stays running), make its resume() pending, then mute while awaiting!
			capturedMicCtx!.state = "suspended";
			(capturedMicCtx as unknown as { resume: () => Promise<void> }).resume = () =>
				new Promise<void>((r) => {
					resolveMicResume = r;
				});
			muteEngine.unblock(); // starts #checkContexts() awaiting suspended micCtx.resume()
			muteEngine.setMuted(true); // closes & detaches micCtx while #checkContexts() is mid-await!
			resolveMicResume();
			await new Promise((r) => setTimeout(r, 20));
			assert.equal(muteEngine.audioBlocked, false, "detaching micCtx via setMuted(true) mid-#checkContexts must not set audioBlocked");
			muteEngine.stop();
		} finally {
			if (prevNavDesc === undefined) delete (globalThis as unknown as { navigator?: unknown }).navigator;
			else Object.defineProperty(globalThis, "navigator", prevNavDesc);
			audio.restore();
		}
	});

	it("narrates silent tool/research runs, preempts fillers without losing ducking or skipping live keys, resolves auto bilingual, emits start/bargeIn earcons only, and stops symmetrically on toggleRealtime", async () => {
		const audio = installFakeWebAudio();
		try {
			let now = 700_000;
			const sent: string[] = [];
			const ttsPayloads: string[] = [];
			const sttUrls: string[] = [];
			const prefs = { ...makePrefs(), lang: "auto" as const };
			const chat = makeChat(sent, { count: 0 }, { entries: [{ id: 1, model: [] }], docs: {} });

			const engine = new ComposerVoiceEngine(
				() => chat,
				() => prefs,
				() => makeStatus(true, true),
				() => {},
				{
					fetchFn: async (input, init) => {
						const url = String(input);
						if (url.includes("/voice/tts")) {
							ttsPayloads.push(String(init?.body ?? ""));
							return new Response(new Uint8Array(64), { status: 200 });
						}
						sttUrls.push(url);
						return new Response(JSON.stringify({ text: "Kiểm tra giúp tao" }), { status: 200 });
					},
					now: () => now,
					headersFn: () => ({}),
					openCapture: () => {},
					isWornHeadset: () => false,
					toolGraceMs: 30,
					toolCheckInMs: 55,
				},
			);

			const unreg = voiceEngineRegistry.register("sess-ux#1", engine);
			engine.toggleRealtime();
			await new Promise((r) => setTimeout(r, 15));
			assert.equal(voiceEngineRegistry.findRunningForSession("sess-ux"), engine);
			assert.equal(audio.earconCount(), 2, "start earcon (2 tones) must fire on realtime open");

			// 1. Parked waiting tool slot must NOT trigger spoken search filler or earcon
			engine.handleViewSnapshot({
				entries: [{ id: 1, model: [] }],
				docs: {
					"pi.live": {
						run: { taskId: 1001 },
						tools: [{ callId: "w1", name: "search_web", status: "waiting" }],
					},
				},
			});
			await new Promise((r) => setTimeout(r, 50));
			assert.equal(ttsPayloads.length, 0, "waiting tool must not trigger spoken search filler");

			// 2. Active silent search tool triggers spoken filler after toolGraceMs (30ms) with NO noisy toolStart earcon
			const earconsBeforeTool = audio.earconCount();
			engine.handleViewSnapshot({
				entries: [{ id: 1, model: [] }],
				docs: {
					"pi.live": {
						run: { taskId: 1002 },
						tools: [{ callId: "s1", name: "search_web", status: "running" }],
					},
				},
			});
			assert.equal(audio.earconCount(), earconsBeforeTool, "tool start must stay whisper-quiet (no toolStart earcon)");
			assert.equal(engine.toolActivityFor("auto")?.label, "Đang tìm kiếm web…");
			assert.equal(engine.toolActivityFor("en-US")?.label, "Searching the web…");
			await new Promise((r) => setTimeout(r, 55));
			assert.equal(ttsPayloads.length, 1, "silent search_web tool must trigger spoken filler");
			assert.equal(engine.speakingFiller, true);
			assert.ok(engine.spokenCaption.includes("tìm"), `expected search filler caption, got ${engine.spokenCaption}`);

			// 2a. User ducks the filler, then REAL assistant answer arrives -> MUST preempt filler AND preserve ducking (0.12)!
			audio.ctxRef.current!.currentTime = 5.0;
			for (let i = 0; i < 8; i++) {
				now += 20;
				engine.processCaptureFrame(new Float32Array(320).fill(0.04), 16_000);
			}
			assert.equal(engine.ducked, true);
			audio.ctxRef.current!.currentTime += 0.03;
			assert.ok(Math.abs(audio.gainParam.value - 0.12) < 1e-6);

			engine.handleViewSnapshot({
				entries: [{ id: 1, model: [] }],
				docs: {
					"pi.live": {
						run: { taskId: 1002 },
						generation: {
							attempt: 1,
							message: { role: "assistant", content: [{ type: "text", text: "Tìm thấy kết quả chính xác rồi nhé. " }] },
						},
					},
				},
			});
			await new Promise((r) => setTimeout(r, 20));
			assert.equal(engine.speakingFiller, false, "real answer must preempt filler");
			assert.equal(engine.ducked, true, "preempting a ducked filler must keep ducked state");
			assert.ok(
				Math.abs(audio.gainParam.value - 0.12) < 1e-6,
				`preempting ducked filler must preserve 0.12 gain, got ${audio.gainParam.value}`,
			);
			assert.equal(ttsPayloads.length, 2, "real answer must enqueue immediately");

			// Clear cough to restore duck cleanly, then finish TTS
			for (let i = 0; i < 45; i++) {
				now += 20;
				engine.processCaptureFrame(new Float32Array(320).fill(0.0003), 16_000);
			}
			for (const src of audio.sources) {
				if (!src.stopped && src.onended !== null) {
					src.stopped = true;
					src.onended();
				}
			}

			// 2b. Interrupting a filler fires 1 bargeIn earcon and must NOT add #currentLiveKey to #skippedLiveKeys
			now += 10_000;
			engine.handleViewSnapshot({
				entries: [{ id: 1, model: [] }],
				docs: {
					"pi.live": {
						run: { taskId: 1003 },
						tools: [{ callId: "r1", name: "invoke_subagent", status: "running" }],
						generation: {
							attempt: 1,
							message: { role: "assistant", content: [{ type: "text", text: "" }] },
						},
					},
				},
			});
			await new Promise((r) => setTimeout(r, 55));
			assert.equal(engine.speakingFiller, true);
			const earconsBeforeInterrupt = audio.earconCount();
			engine.interrupt();
			assert.equal(audio.earconCount(), earconsBeforeInterrupt + 1, "interrupt while speaking must emit bargeIn earcon");
			assert.equal(engine.speakingFiller, false);
			const ttsBeforeReal = ttsPayloads.length;
			engine.handleViewSnapshot({
				entries: [{ id: 1, model: [] }],
				docs: {
					"pi.live": {
						run: { taskId: 1003 },
						generation: {
							attempt: 1,
							message: { role: "assistant", content: [{ type: "text", text: "Kết quả nghiên cứu hoàn chỉnh đã về rồi. " }] },
						},
					},
				},
			});
			await new Promise((r) => setTimeout(r, 20));
			assert.equal(ttsPayloads.length, ttsBeforeReal + 1, "interrupting a filler must NOT skip subsequent real answer");

			// 3. 1x 48kHz 1024-sample speaker echo stays phase-locked and blocked
			for (const src of audio.sources) {
				if (!src.stopped && src.onended !== null) {
					src.stopped = true;
					src.onended();
				}
			}
			audio.ctxRef.current!.currentTime = 10.0;
			engine.handleViewSnapshot({
				entries: [{ id: 1, model: [] }],
				docs: {
					"pi.live": {
						run: { taskId: 1004 },
						generation: {
							attempt: 1,
							message: { role: "assistant", content: [{ type: "text", text: "Câu trả lời tốc độ chuẩn để kiểm tra echo. " }] },
						},
					},
				},
			});
			await new Promise((r) => setTimeout(r, 20));
			const micRate = 48_000;
			const echo1x = new Float32Array(micRate);
			for (let s = 0; s < echo1x.length; s++) {
				const origBin = Math.floor((s / micRate) / 0.01);
				echo1x[s] = (origBin % 5 === 0 ? 0.25 : origBin % 3 === 0 ? 0.03 : 0.14) * 0.2;
			}
			for (let off = 0; off + 1024 <= 48_000 * 0.45; off += 1024) {
				audio.ctxRef.current!.currentTime = 10.02 + 0.08 + (off + 1024) / micRate;
				now += (1024 / micRate) * 1000;
				engine.processCaptureFrame(echo1x.subarray(off, off + 1024), micRate);
			}
			assert.equal(engine.ducked, false, "1x playback echo must remain phase-locked and blocked");
			for (const src of audio.sources) {
				if (!src.stopped && src.onended !== null) {
					src.stopped = true;
					src.onended();
				}
			}

			// 4. Hands-free VAD + "auto" bilingual STT query (?lang=auto, never ?lang=au!) with NO noisy commit earcon
			engine.handleViewSnapshot({ entries: [{ id: 1, model: [] }], docs: {} });
			now += 1_500;
			const earconsBeforeSpeech = audio.earconCount();
			for (let i = 0; i < 15; i++) {
				now += 20;
				engine.processCaptureFrame(new Float32Array(320).fill(0.025), 16_000);
			}
			for (let i = 0; i < 50; i++) {
				now += 20;
				engine.processCaptureFrame(new Float32Array(320).fill(0.0003), 16_000);
			}
			await new Promise((r) => setTimeout(r, 25));
			assert.deepEqual(sent, ["Kiểm tra giúp tao"]);
			assert.equal(audio.earconCount(), earconsBeforeSpeech, "routine silence commit must emit no commit earcon");
			assert.ok(
				sttUrls.some((u) => u.includes("lang=auto")) && !sttUrls.some((u) => u.includes("lang=au&") || u.endsWith("lang=au")),
				`auto language must resolve to lang=auto, got: ${sttUrls.join(", ")}`,
			);

			// 5. Multi-round pi-durable handOver (changing taskId on every tool round with constant first & incrementing turns)
			// MUST NOT reset #fillerCountOnRun and MUST cap spoken fillers at 3 total across the whole run!
			engine.handleViewSnapshot({ entries: [{ id: 1, model: [] }], docs: {} });
			now += 15_000;
			const ttsBeforeCap = ttsPayloads.length;
			for (let round = 0; round < 6; round++) {
				engine.handleViewSnapshot({
					entries: [{ id: 1, model: [] }],
					docs: {
						"pi.live": {
							run: { taskId: 2000 + round, first: 500, turns: round },
							tools: [{ callId: `step-${round}`, name: "search_web", status: "running" }],
						},
					},
				});
				await new Promise((r) => setTimeout(r, 70));
				now += 15_000;
				for (const src of audio.sources) {
					if (!src.stopped && src.onended !== null) {
						src.stopped = true;
						src.onended();
					}
				}
			}
			assert.equal(
				ttsPayloads.length - ttsBeforeCap,
				3,
				`multi-round handOver run must cap spoken fillers at 3 total, got ${ttsPayloads.length - ttsBeforeCap}`,
			);

			// 5b. Steering an exhausted active run (same run.first=500!) via voice resets filler budget cleanly
			const ttsBeforeSteer = ttsPayloads.length;
			for (let i = 0; i < 15; i++) {
				now += 20;
				engine.processCaptureFrame(new Float32Array(320).fill(0.025), 16_000);
			}
			for (let i = 0; i < 50; i++) {
				now += 20;
				engine.processCaptureFrame(new Float32Array(320).fill(0.0003), 16_000);
			}
			await new Promise((r) => setTimeout(r, 70));
			assert.equal(
				ttsPayloads.length - ttsBeforeSteer,
				1,
				"steered voice turn on the same run.first must get a fresh narrator budget",
			);
			for (const src of audio.sources) {
				if (!src.stopped && src.onended !== null) {
					src.stopped = true;
					src.onended();
				}
			}

			// 6. Real hands-free voice follow-up cycle: Turn 1 commits & goes idle (setting #lastRealSpeechAt on commit),
			// user speaks Turn 2 within 1.2s (< 5000ms cooldown) via VAD -> handleFinalTranscript -> optimistic #botBusy = true,
			// Turn 2 arrives with runFirst + search_web while a brief <200ms VAD cough blocks the grace timer,
			// then cough settles quietly (NO new snapshot) -> #recomputePhase() re-arms narrator and filler fires at toolGraceMs!
			engine.handleViewSnapshot({
				entries: [
					{ id: 1, model: [] },
					{
						id: 50,
						kind: "pi.assistant",
						model: [{ role: "assistant", stopReason: "stop", content: [{ type: "text", text: "Câu trả lời lượt trước vừa xong" }] }],
					},
				],
				docs: {},
			});
			await new Promise((r) => setTimeout(r, 20));
			for (const src of audio.sources) {
				if (!src.stopped && src.onended !== null) {
					src.stopped = true;
					src.onended();
				}
			}
			now += 1_200; // past ECHO_GUARD_MS (600ms), well below TOOL_FILLER_SPEECH_COOLDOWN_MS (5000ms)
			for (let i = 0; i < 15; i++) {
				now += 20;
				engine.processCaptureFrame(new Float32Array(320).fill(0.025), 16_000);
			}
			for (let i = 0; i < 50; i++) {
				now += 20;
				engine.processCaptureFrame(new Float32Array(320).fill(0.0003), 16_000);
			}
			await new Promise((r) => setTimeout(r, 25));
			assert.equal(engine.phase, "thinking", "optimistic #botBusy must set phase to thinking before Turn 2 snapshot");

			// Start brief <200ms cough (6 frames = 120ms: >=100ms opens VAD speechActive, <200ms discards quietly)
			for (let i = 0; i < 6; i++) {
				now += 20;
				engine.processCaptureFrame(new Float32Array(320).fill(0.025), 16_000);
			}
			assert.equal(engine.phase, "hearing", "brief 120ms cough must open VAD speechActive before snapshot");
			const ttsBeforeFollowUp = ttsPayloads.length;
			engine.handleViewSnapshot({
				entries: [
					{ id: 1, model: [] },
					{
						id: 50,
						kind: "pi.assistant",
						model: [{ role: "assistant", stopReason: "stop", content: [{ type: "text", text: "Câu trả lời lượt trước vừa xong" }] }],
					},
				],
				docs: {
					"pi.live": {
						run: { taskId: 2200, first: 700, turns: 0 },
						tools: [{ callId: "s-followup", name: "search_web", status: "running" }],
					},
				},
			});
			await new Promise((r) => setTimeout(r, 45));
			assert.equal(ttsPayloads.length, ttsBeforeFollowUp, "filler must not speak while VAD speechActive is true");

			// Cough settles quietly (<200ms voiced -> discarded as quiet) with NO new snapshot -> re-arms narrator cleanly!
			for (let i = 0; i < 50; i++) {
				now += 20;
				engine.processCaptureFrame(new Float32Array(320).fill(0.0003), 16_000);
			}
			await new Promise((r) => setTimeout(r, 55));
			assert.equal(
				ttsPayloads.length - ttsBeforeFollowUp,
				1,
				"optimistic follow-up run must reset #lastRealSpeechAt and re-arm narrator after transient VAD cough discard",
			);

			// 7. Symmetric Option B: toggleRealtime() while reading MUST stop the call immediately (never stay stuck on)
			assert.equal(engine.reading, true);
			engine.toggleRealtime();
			assert.equal(engine.running, false, "toggleRealtime() must stop immediately even while reading");
			assert.equal(engine.mode, "off");

			// 8. Volume === 0 keeps earcons completely silent
			const earconsBeforeZeroVol = audio.earconCount();
			prefs.volume = 0;
			engine.toggleRealtime();
			assert.equal(audio.earconCount(), earconsBeforeZeroVol, "volume === 0 must suppress start earcon");
			engine.stop();

			// 9. Browser Web Speech fallback: tool narrator yields during active interim user speech
			// (never aborts speech or strands phase="hearing"), then re-arms cleanly after empty onend.
			const win = (globalThis as unknown as { window: Record<string, unknown> }).window;
			type MockRecInst = {
				lang: string;
				continuous: boolean;
				interimResults: boolean;
				onresult: ((ev: { results: { length: number; [k: number]: { isFinal: boolean; 0: { transcript: string } } } }) => void) | null;
				onerror: ((ev: { error?: string }) => void) | null;
				onend: (() => void) | null;
				aborted: boolean;
				start(): void;
				stop(): void;
				abort(): void;
			};
			let activeRec: MockRecInst | undefined;
			class FakeWebSpeechRec implements MockRecInst {
				lang = "";
				continuous = false;
				interimResults = true;
				onresult: MockRecInst["onresult"] = null;
				onerror: MockRecInst["onerror"] = null;
				onend: MockRecInst["onend"] = null;
				aborted = false;
				start() {
					activeRec = this;
				}
				stop() {}
				abort() {
					this.aborted = true;
				}
			}
			const prevRec = win.SpeechRecognition;
			const prevWebkitRec = win.webkitSpeechRecognition;
			win.SpeechRecognition = FakeWebSpeechRec;
			win.webkitSpeechRecognition = undefined;
			try {
				const wsTts: string[] = [];
				const wsStops = { count: 0 };
				const wsEngine = new ComposerVoiceEngine(
					() => makeChat([], wsStops, { entries: [{ id: 1, model: [] }], docs: {} }),
					() => ({ ...makePrefs(), lang: "auto" as const }),
					() => makeStatus(false, true),
					() => {},
					{
						fetchFn: async (_input, init) => {
							wsTts.push(String(init?.body ?? ""));
							return new Response(new Uint8Array(64), { status: 200 });
						},
						now: () => now,
						headersFn: () => ({}),
						toolGraceMs: 30,
						toolCheckInMs: 55,
					},
				);
				wsEngine.toggleRealtime();
				await new Promise((r) => setTimeout(r, 15));
				assert.ok(activeRec !== undefined, "Web Speech recognition should start when local STT is unavailable");
				const firstRec = activeRec!;

				// Start silent search tool AND simulate user speaking interim text via Web Speech
				wsEngine.handleViewSnapshot({
					entries: [{ id: 1, model: [] }],
					docs: {
						"pi.live": {
							run: { taskId: 3001, first: 900, turns: 0 },
							tools: [{ callId: "ws-s1", name: "search_web", status: "running" }],
						},
					},
				});
				firstRec.onresult?.({
					results: { length: 1, 0: { isFinal: false, 0: { transcript: "Khoan tìm thêm" } } },
				});
				assert.equal(wsEngine.phase, "hearing");
				await new Promise((r) => setTimeout(r, 50));
				assert.equal(wsTts.length, 0, "tool narrator must yield while Web Speech interim utterance is active");
				assert.equal(firstRec.aborted, false, "tool narrator must NOT abort active Web Speech recognition");

				// Empty onend clears stale interim caption, exits phase="hearing", and re-arms tool narrator
				firstRec.onend?.();
				assert.equal(wsEngine.caption, "", "empty Web Speech onend must clear stale interim caption");
				assert.equal(wsEngine.phase, "working", "empty Web Speech onend must restore working phase");
				await new Promise((r) => setTimeout(r, 55));
				assert.equal(wsTts.length, 1, "tool narrator must re-arm cleanly after empty Web Speech onend");
				for (const src of audio.sources) {
					if (!src.stopped && src.onended !== null) {
						src.stopped = true;
						src.onended();
					}
				}

				// 10. Whole-utterance "Dừng lại" while a tool is running MUST suppress tool narration
				// on the aborted run (no post-stop filler!), while subsequent new runs still narrate normally.
				wsEngine.handleViewSnapshot({
					entries: [{ id: 1, model: [] }],
					docs: {
						"pi.live": {
							run: { taskId: 3002, first: 901, turns: 0 },
							tools: [{ callId: "ws-s2", name: "search_web", status: "running" }],
						},
					},
				});
				const ttsBeforeStopCmd = wsTts.length;
				const stopRec = activeRec!;
				stopRec.onresult?.({
					results: { length: 1, 0: { isFinal: true, 0: { transcript: "Dừng lại" } } },
				});
				stopRec.onend?.();
				await new Promise((r) => setTimeout(r, 70));
				assert.equal(wsStops.count, 1, "Stop voice command must call chat.stop()");
				assert.equal(wsTts.length, ttsBeforeStopCmd, "Stop command must silence tool narrator on the aborted run");

				// Next brand-new run still narrates normally
				wsEngine.handleViewSnapshot({
					entries: [{ id: 1, model: [] }],
					docs: {
						"pi.live": {
							run: { taskId: 3003, first: 902, turns: 0 },
							tools: [{ callId: "ws-s3", name: "search_web", status: "running" }],
						},
					},
				});
				await new Promise((r) => setTimeout(r, 55));
				assert.equal(wsTts.length, ttsBeforeStopCmd + 1, "subsequent run after Stop must narrate normally");

				wsEngine.stop();
			} finally {
				win.SpeechRecognition = prevRec;
				win.webkitSpeechRecognition = prevWebkitRec;
			}

			unreg();
		} finally {
			audio.restore();
		}
	});

	it("runs Google-style continuous Dictate: auto-inserts phrases in order, captures overlaps, handles 3-tap/idle/cough, preserves ordered Retry queue, and supports Web Speech", async () => {
		let t = 50_000;
		const quietFrame = () => new Float32Array(320).fill(0.0003);
		const loudFrame = () => new Float32Array(320).fill(0.02);
		const feedQuiet = (eng: ComposerVoiceEngine, count: number) => {
			for (let i = 0; i < count; i++) {
				t += 20;
				eng.processCaptureFrame(quietFrame(), 16_000);
			}
		};
		const feedSpeech = (eng: ComposerVoiceEngine, count: number) => {
			for (let i = 0; i < count; i++) {
				t += 20;
				eng.processCaptureFrame(loudFrame(), 16_000);
			}
		};

		// 1. Overlapping Phrase 1 (in-flight STT) + Phrase 2 (captured concurrently) -> FIFO insert, mic stays open
		const inserted: string[] = [];
		const seenUrls: string[] = [];
		let releasePhrase1: ((res: Response) => void) | undefined;
		let finalIdx = 0;
		const responses = ["Câu một", "Câu hai", "", "Ok"];

		const engine = new ComposerVoiceEngine(
			() => undefined,
			() => makePrefs({ lang: "auto" }),
			() => makeStatus(true, false),
			() => {},
			{
				now: () => t,
				isCoarsePointer: () => false,
				headersFn: () => ({}),
				openCapture: () => {},
				dictateSilenceMs: 1_250,
				dictateIdleTimeoutMs: 60_000,
				fetchFn: async (input) => {
					const url = String(input);
					seenUrls.push(url);
					if (url.includes("partial=1")) {
						return new Response(JSON.stringify({ text: "đang nói…" }), { status: 200 });
					}
					const idx = finalIdx++;
					if (idx === 0) {
						return new Promise<Response>((resolve) => {
							releasePhrase1 = resolve;
						});
					}
					return new Response(JSON.stringify({ text: responses[idx] ?? "" }), { status: 200 });
				},
			},
		);

		engine.toggleDictate({ insert: (text) => inserted.push(text), focus: () => {} });
		assert.equal(engine.mode, "dictate");
		assert.equal(engine.phase, "listening");

		// Speak Phrase 1 (300ms) + 1.3s pause -> Phrase 1 queued and in-flight
		feedQuiet(engine, 5);
		feedSpeech(engine, 15);
		feedQuiet(engine, 66); // 1320ms > 1250ms silence threshold
		assert.equal(engine.mode, "dictate", "mic must stay open after Phrase 1 auto-commits");
		assert.equal(engine.phase, "transcribing");

		// While Phrase 1 is STILL in-flight, user starts Phrase 2 -> MUST NOT drop audio and phase becomes "hearing"
		feedSpeech(engine, 15);
		assert.equal(engine.phase, "hearing", "speaking Phrase 2 while Phrase 1 transcribes must show hearing");
		assert.equal(engine.caption, "", "starting Phrase 2 must clear Phrase 1 caption");
		feedQuiet(engine, 66); // Phrase 2 queued behind Phrase 1

		// Release Phrase 1 -> Phrase 1 and Phrase 2 insert strictly in FIFO order while Dictate stays open
		releasePhrase1?.(new Response(JSON.stringify({ text: "Câu một" }), { status: 200 }));
		await new Promise((r) => setTimeout(r, 30));
		assert.deepEqual(inserted, ["Câu một", "Câu hai"]);
		assert.equal(engine.mode, "dictate", "Dictate stays open ready for Phrase 3");
		assert.equal(engine.phase, "listening");
		assert.ok(seenUrls.some((u) => u.includes("lang=auto")), "final STT must forward lang=auto");

		// 2. Empty / hallucinated phrase mid-dictation keeps Dictate open cleanly
		feedSpeech(engine, 15);
		feedQuiet(engine, 66);
		await new Promise((r) => setTimeout(r, 20));
		assert.deepEqual(inserted, ["Câu một", "Câu hai"]);
		assert.equal(engine.mode, "dictate", "empty/hallucinated phrase must not kill continuous Dictate");

		// 3. Tap 2 during crisp short (<200ms) speech flushes without dropping "Ok" and stops cleanly
		feedSpeech(engine, 6); // 120ms -> opens speechActive (<200ms minVoiced)
		assert.equal(engine.phase, "hearing");
		engine.toggleDictate({ insert: (text) => inserted.push(text), focus: () => {} });
		assert.equal(engine.dictateDraining, true, "Tap 2 while speaking enters draining state immediately");
		await new Promise((r) => setTimeout(r, 25));
		assert.deepEqual(inserted, ["Câu một", "Câu hai", "Ok"]);
		assert.equal(engine.mode, "off");
		assert.equal(engine.dictateDraining, false);

		// 4. Tap 2 while quiet stops immediately; Tap 3 while draining aborts immediately without Retry
		let abortedInFlight = false;
		const slowEngine = new ComposerVoiceEngine(
			() => undefined,
			() => makePrefs(),
			() => makeStatus(true, false),
			() => {},
			{
				now: () => t,
				isCoarsePointer: () => false,
				headersFn: () => ({}),
				openCapture: () => {},
				dictateIdleTimeoutMs: 60_000,
				fetchFn: (_input, init) =>
					new Promise<Response>((_resolve, reject) => {
						init?.signal?.addEventListener("abort", () => {
							abortedInFlight = true;
							const err = new Error("Aborted");
							err.name = "AbortError";
							reject(err);
						});
					}),
			},
		);
		slowEngine.toggleDictate({ insert: () => {}, focus: () => {} });
		slowEngine.toggleDictate({ insert: () => {}, focus: () => {} });
		assert.equal(slowEngine.mode, "off", "Tap 2 while quiet stops immediately");

		slowEngine.toggleDictate({ insert: (text) => inserted.push(text), focus: () => {} });
		feedQuiet(slowEngine, 5);
		feedSpeech(slowEngine, 8);
		slowEngine.toggleDictate({ insert: (text) => inserted.push(text), focus: () => {} }); // Tap 2 -> draining
		assert.equal(slowEngine.dictateDraining, true);
		assert.equal(slowEngine.phase, "transcribing");
		slowEngine.toggleDictate({ insert: (text) => inserted.push(text), focus: () => {} }); // Tap 3 -> abort
		await new Promise((r) => setTimeout(r, 15));
		assert.equal(abortedInFlight, true, "Tap 3 while draining must abort in-flight STT");
		assert.equal(slowEngine.mode, "off");
		assert.equal(slowEngine.canRetryDictate, false);

		// 5. Ordered Zero-Loss Retry Queue: Phrase 1 fails while Phrase 2 queued & Phrase 3 active -> preserves [1, 2, 3];
		//    if retry succeeds on 1 and fails on 2 -> preserves ONLY [2, 3] with zero double-insert!
		const retryInserted: string[] = [];
		let failPhrase1 = true;
		let failPhrase2Once = true;
		let releaseFirstAttempt: ((res: Response) => void) | undefined;
		let retryCall = 0;

		const retryEngine = new ComposerVoiceEngine(
			() => undefined,
			() => makePrefs({ lang: "auto" }),
			() => makeStatus(true, false),
			() => {},
			{
				now: () => t,
				isCoarsePointer: () => false,
				headersFn: () => ({}),
				openCapture: () => {},
				dictateSilenceMs: 1_250,
				dictateIdleTimeoutMs: 60_000,
				fetchFn: async (input) => {
					if (String(input).includes("partial=1")) {
						return new Response(JSON.stringify({ text: "" }), { status: 200 });
					}
					if (failPhrase1) {
						failPhrase1 = false;
						return new Promise<Response>((resolve) => {
							releaseFirstAttempt = resolve;
						});
					}
					retryCall += 1;
					if (retryCall === 1) return new Response(JSON.stringify({ text: "Một" }), { status: 200 });
					if (retryCall === 2 && failPhrase2Once) {
						failPhrase2Once = false;
						return new Response("upstream 502", { status: 502 });
					}
					if (retryCall === 3) return new Response(JSON.stringify({ text: "Hai" }), { status: 200 });
					return new Response(JSON.stringify({ text: "Ba" }), { status: 200 });
				},
			},
		);

		retryEngine.toggleDictate({ insert: (text) => retryInserted.push(text), focus: () => {} });
		feedQuiet(retryEngine, 5);
		feedSpeech(retryEngine, 15);
		feedQuiet(retryEngine, 66); // Phrase 1 in-flight
		feedSpeech(retryEngine, 15);
		feedQuiet(retryEngine, 66); // Phrase 2 queued behind Phrase 1
		feedSpeech(retryEngine, 10); // Phrase 3 mid-speech (#vad.speechActive === true)

		// Now Phrase 1 fails with 502 -> must preserve [1, 2, 3]
		releaseFirstAttempt?.(new Response("gateway error", { status: 502 }));
		await new Promise((r) => setTimeout(r, 25));
		assert.equal(retryEngine.mode, "off");
		assert.equal(retryEngine.phase, "error");
		assert.equal(retryEngine.canRetryDictate, true);
		assert.deepEqual(retryInserted, []);

		// First retry: Phrase 1 succeeds ("Một"), Phrase 2 fails -> keeps ONLY [2, 3]
		retryEngine.retryDictate();
		await new Promise((r) => setTimeout(r, 30));
		assert.deepEqual(retryInserted, ["Một"]);
		assert.equal(retryEngine.mode, "off");
		assert.equal(retryEngine.phase, "error");
		assert.equal(retryEngine.canRetryDictate, true);

		// Split-pane registry priority: actively dictating sibling beats sticky Retry banner
		const sibling = new ComposerVoiceEngine(
			() => undefined,
			() => makePrefs(),
			() => makeStatus(true, false),
			() => {},
			{ now: () => t, isCoarsePointer: () => false, headersFn: () => ({}), openCapture: () => {}, dictateIdleTimeoutMs: 60_000 },
		);
		const sharedKey = "split-retry#1";
		const unregA = voiceEngineRegistry.register(sharedKey, retryEngine);
		const unregB = voiceEngineRegistry.register(sharedKey, sibling);
		assert.equal(voiceEngineRegistry.get(sharedKey), retryEngine);
		sibling.toggleDictate({ insert: () => {}, focus: () => {} });
		assert.equal(voiceEngineRegistry.get(sharedKey), sibling);
		sibling.cancelDictate();
		unregB();

		// Second retry while still mounted: replays ONLY [2, 3] -> inserts "Hai", "Ba" with zero double-insert of "Một"
		retryEngine.retryDictate();
		await new Promise((r) => setTimeout(r, 30));
		assert.deepEqual(retryInserted, ["Một", "Hai", "Ba"]);
		assert.equal(retryEngine.mode, "off");
		assert.equal(retryEngine.phase, "off");
		assert.equal(retryEngine.canRetryDictate, false);
		unregA();

		// Verify dismissRetry() clears preserved retry queue cleanly
		failPhrase1 = true;
		retryEngine.toggleDictate({ insert: () => {}, focus: () => {} });
		feedQuiet(retryEngine, 5);
		feedSpeech(retryEngine, 15);
		feedQuiet(retryEngine, 66);
		releaseFirstAttempt?.(new Response("gateway error", { status: 502 }));
		await new Promise((r) => setTimeout(r, 20));
		assert.equal(retryEngine.canRetryDictate, true);
		retryEngine.dismissRetry();
		assert.equal(retryEngine.canRetryDictate, false);
		assert.equal(retryEngine.phase, "off");
		assert.equal(retryEngine.error, undefined);

		// 6. Cancel + immediate restart: Session 1's async finally MUST NOT clobber Session 2
		let releaseCancelled: ((res: Response) => void) | undefined;
		let callN = 0;
		const raceInserted: string[] = [];
		const raceEngine = new ComposerVoiceEngine(
			() => undefined,
			() => makePrefs(),
			() => makeStatus(true, false),
			() => {},
			{
				now: () => t,
				isCoarsePointer: () => false,
				headersFn: () => ({}),
				openCapture: () => {},
				dictateSilenceMs: 1_250,
				dictateIdleTimeoutMs: 60_000,
				fetchFn: async () => {
					callN += 1;
					if (callN === 1) {
						return new Promise<Response>((resolve) => {
							releaseCancelled = resolve;
						});
					}
					return new Response(JSON.stringify({ text: "Phiên hai" }), { status: 200 });
				},
			},
		);
		raceEngine.toggleDictate({ insert: (text) => raceInserted.push(text), focus: () => {} });
		feedQuiet(raceEngine, 5);
		feedSpeech(raceEngine, 15);
		feedQuiet(raceEngine, 66); // Session 1 STT pending
		raceEngine.cancelDictate();
		raceEngine.toggleDictate({ insert: (text) => raceInserted.push(text), focus: () => {} }); // Session 2 starts immediately
		releaseCancelled?.(new Response(JSON.stringify({ text: "Phiên một cũ" }), { status: 200 }));
		await new Promise((r) => setTimeout(r, 20));
		assert.equal(raceEngine.mode, "dictate", "Session 1 settling must not stop Session 2");
		feedQuiet(raceEngine, 5);
		feedSpeech(raceEngine, 15);
		feedQuiet(raceEngine, 66);
		await new Promise((r) => setTimeout(r, 20));
		assert.deepEqual(raceInserted, ["Phiên hai"]);
		raceEngine.stop();

		// 7. Idle silence auto-off AND cough (<200ms) hot-mic leak guard
		const idleEngine = new ComposerVoiceEngine(
			() => undefined,
			() => makePrefs(),
			() => makeStatus(true, false),
			() => {},
			{
				now: () => t,
				isCoarsePointer: () => false,
				headersFn: () => ({}),
				openCapture: () => {},
				dictateSilenceMs: 1_250,
				dictateIdleTimeoutMs: 45,
				fetchFn: async () => new Response(JSON.stringify({ text: "" }), { status: 200 }),
			},
		);
		idleEngine.toggleDictate({ insert: () => {}, focus: () => {} });
		feedQuiet(idleEngine, 5);
		// Brief 120ms cough (<200ms minVoiced) opens speech_start then collapses back to quiet without speech_end
		feedSpeech(idleEngine, 6);
		assert.equal(idleEngine.phase, "hearing");
		feedQuiet(idleEngine, 66);
		assert.equal(idleEngine.mode, "dictate");
		assert.equal(idleEngine.phase, "listening");
		await new Promise((r) => setTimeout(r, 80));
		assert.equal(idleEngine.mode, "off", "idle timer must re-arm after <200ms cough and auto-stop Dictate");

		// 8. Web Speech fallback continuous Dictate: restarts after phrase, falls back to lastInterim on Safari manual stop, stops cleanly on no-speech
		const globalObj = globalThis as unknown as { window?: Record<string, unknown> };
		const prevWin = globalObj.window;
		let wsStartCalls = 0;
		let wsStopCalls = 0;
		let wsAbortCalls = 0;
		let activeWsRec:
			| {
					onresult: ((ev: { results: { length: number; 0: { isFinal: boolean; 0: { transcript: string } } } }) => void) | null;
					onend: (() => void) | null;
			  }
			| undefined;
		class DictateSpeechRec {
			lang = "";
			continuous = false;
			interimResults = true;
			onresult: ((ev: { results: { length: number; 0: { isFinal: boolean; 0: { transcript: string } } } }) => void) | null =
				null;
			onerror = null;
			onend: (() => void) | null = null;
			start() {
				wsStartCalls += 1;
				activeWsRec = this;
			}
			stop() {
				wsStopCalls += 1;
				this.onend?.();
			}
			abort() {
				wsAbortCalls += 1;
			}
		}
		globalObj.window = { SpeechRecognition: DictateSpeechRec };
		try {
			const wsDictate = new ComposerVoiceEngine(
				() => undefined,
				() => makePrefs(),
				() => makeStatus(false, false),
				() => {},
				{ isCoarsePointer: () => false, headersFn: () => ({}), dictateIdleTimeoutMs: 60_000 },
			);
			const wsInserted: string[] = [];
			wsDictate.toggleDictate({ insert: (text) => wsInserted.push(text), focus: () => {} });
			await new Promise((r) => setTimeout(r, 10));
			assert.equal(wsStartCalls, 1);

			// Phrase 1 finalizes naturally -> inserts AND restarts Web Speech for Phrase 2
			activeWsRec?.onresult?.({
				results: { length: 1, 0: { isFinal: true, 0: { transcript: "Xin chào câu một" } } },
			});
			activeWsRec?.onend?.();
			await new Promise((r) => setTimeout(r, 15));
			assert.deepEqual(wsInserted, ["Xin chào câu một"]);
			assert.equal(wsDictate.mode, "dictate", "Web Speech Dictate must stay open after Phrase 1");
			assert.equal(wsStartCalls, 2, "Web Speech Dictate must restart recognition for Phrase 2");

			// Safari manual stop mid-phrase with BOTH final + trailing interim text:
			// phase switches immediately to "transcribing" and flushes combined [final, interim] without dropping tail words
			let deferStopOnEnd = true;
			let pendingStopEnd: (() => void) | undefined;
			const origStop = DictateSpeechRec.prototype.stop;
			DictateSpeechRec.prototype.stop = function () {
				wsStopCalls += 1;
				if (deferStopOnEnd) {
					pendingStopEnd = () => this.onend?.();
				} else {
					this.onend?.();
				}
			};
			try {
				activeWsRec?.onresult?.({
					results: {
						length: 2,
						0: { isFinal: true, 0: { transcript: "Xin chào" } },
						1: { isFinal: false, 0: { transcript: "tạm biệt" } },
					} as unknown as { length: number; 0: { isFinal: boolean; 0: { transcript: string } } },
				});
				assert.equal(wsDictate.caption, "Xin chào tạm biệt");
				assert.equal(wsDictate.phase, "hearing");
				wsDictate.toggleDictate({ insert: (text) => wsInserted.push(text), focus: () => {} });
				assert.equal(wsDictate.dictateDraining, true);
				assert.equal(wsDictate.phase, "transcribing", "Web Speech Tap 2 must switch phase to transcribing immediately");
				pendingStopEnd?.();
				await new Promise((r) => setTimeout(r, 15));
				assert.equal(wsStopCalls, 1);
				assert.deepEqual(wsInserted, ["Xin chào câu một", "Xin chào tạm biệt"]);
				assert.equal(wsDictate.mode, "off");
				assert.equal(wsStartCalls, 2, "manual stop must not restart Web Speech");
			} finally {
				deferStopOnEnd = false;
				DictateSpeechRec.prototype.stop = origStop;
			}

			// 9. In-flight getUserMedia (e.g. from syncMicDevice) settling AFTER Tap 2 drain MUST NOT reopen mic or fail drain
			const prevNavDesc = Object.getOwnPropertyDescriptor(globalThis, "navigator");
			let resolveLateMic: ((stream: MediaStream) => void) | undefined;
			let trackStopped = false;
			let releaseDrainFetch: ((res: Response) => void) | undefined;
			const fakeStream = {
				getTracks: () => [{ stop: () => { trackStopped = true; } }],
				getAudioTracks: () => [{ label: "Built-in Mic", applyConstraints: async () => {} }],
			} as unknown as MediaStream;
			Object.defineProperty(globalThis, "navigator", {
				configurable: true,
				value: {
					mediaDevices: {
						enumerateDevices: async () => [],
						getUserMedia: () =>
							new Promise<MediaStream>((resolve) => {
								resolveLateMic = resolve;
							}),
					},
				},
			});
			try {
				const drainInserted: string[] = [];
				const drainEngine = new ComposerVoiceEngine(
					() => undefined,
					() => makePrefs(),
					() => makeStatus(true, false),
					() => {},
					{
						now: () => t,
						isCoarsePointer: () => false,
						headersFn: () => ({}),
						dictateSilenceMs: 1_250,
						dictateIdleTimeoutMs: 60_000,
						fetchFn: async () =>
							new Promise<Response>((resolve) => {
								releaseDrainFetch = resolve;
							}),
					},
				);
				drainEngine.toggleDictate({ insert: (text) => drainInserted.push(text), focus: () => {} });
				await new Promise((r) => setTimeout(r, 10));
				// Feed speech frames while getUserMedia is still pending (simulating syncMicDevice mid-dictation)
				feedQuiet(drainEngine, 5);
				feedSpeech(drainEngine, 12);
				// Tap 2 enters drain and bumps #captureGen
				drainEngine.toggleDictate({ insert: (text) => drainInserted.push(text), focus: () => {} });
				assert.equal(drainEngine.dictateDraining, true);
				assert.equal(drainEngine.phase, "transcribing");

				// Late getUserMedia resolves during drain -> tracks MUST be stopped immediately, drain stays intact
				resolveLateMic?.(fakeStream);
				await new Promise((r) => setTimeout(r, 15));
				assert.equal(trackStopped, true, "stale getUserMedia resolving during drain must immediately stop tracks");
				assert.equal(drainEngine.dictateDraining, true);
				assert.equal(drainEngine.phase, "transcribing");

				releaseDrainFetch?.(new Response(JSON.stringify({ text: "Xong sạch sẽ" }), { status: 200 }));
				await new Promise((r) => setTimeout(r, 15));
				assert.deepEqual(drainInserted, ["Xong sạch sẽ"]);
				assert.equal(drainEngine.mode, "off");
			} finally {
				if (prevNavDesc !== undefined) Object.defineProperty(globalThis, "navigator", prevNavDesc);
				else delete (globalThis as unknown as { navigator?: unknown }).navigator;
			}

			// Empty onend (browser no-speech silence cutoff) ends cleanly without restart loop
			wsDictate.toggleDictate({ insert: (text) => wsInserted.push(text), focus: () => {} });
			await new Promise((r) => setTimeout(r, 10));
			activeWsRec?.onend?.();
			await new Promise((r) => setTimeout(r, 10));
			assert.equal(wsDictate.mode, "off");

			// cancelDictate() aborts cleanly without inserting
			wsDictate.toggleDictate({ insert: (text) => wsInserted.push(text), focus: () => {} });
			await new Promise((r) => setTimeout(r, 10));
			wsDictate.cancelDictate();
			assert.equal(wsAbortCalls, 1);
			assert.equal(wsDictate.mode, "off");
		} finally {
			if (prevWin === undefined) delete globalObj.window;
			else globalObj.window = prevWin;
		}

		engine.stop();
		slowEngine.stop();
		retryEngine.stop();
		idleEngine.stop();
	});
});
