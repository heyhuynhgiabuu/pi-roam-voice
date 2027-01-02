import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
	AdaptiveVad,
	applyVoiceGlossary,
	BARGE_IN_ECHO_CORR_THRESHOLD,
	BARGE_IN_MAX_RMS,
	BARGE_IN_MIN_RMS_HEADSET,
	BARGE_IN_MIN_RMS_SPEAKER,
	bargeInRmsThreshold,
	chunkSpeechText,
	classifyToolActivity,
	deriveSttEngineLabel,
	echoCancellationFor,
	encodeWav16kMono,
	extractLiveAssistantSnapshot,
	extractReadySentences,
	extractTrailingCaption,
	formatCallDuration,
	isConfirmedBargeInTranscript,
	isEcho,
	isStopVoiceCommand,
	isWhisperHallucination,
	isWornHeadsetDevice,
	latestFinalAssistantReply,
	MAX_GLOSSARY_ENTRIES,
	meaningfulTranscript,
	MicEnvelopeAccumulator,
	microphoneErrorMessage,
	parseVoiceGlossaryJson,
	PlaybackEnvelopeRef,
	pcm16ToFloat32,
	resolveSpeechLang,
	resolveSttLang,
	serializeVoiceGlossary,
	speechOpenThreshold,
	splitEvenPcmBytes,
	stripMarkdownForSpeech,
	summarizeTranscript,
	tailChunks,
	toolProgressPhrase,
	VAD_MAX_LEVEL,
	VAD_MIN_LEVEL,
	validateVoiceGlossary,
} from "../voice-helpers.ts";

describe("voice-helpers", () => {
	it("extracts newest completed assistant text reply while skipping thinking, tool calls, and aborted runs", () => {
		const items = [
			{
				kind: "pi.assistant",
				model: [
					{
						role: "assistant",
						stopReason: "stop",
						timestamp: 1000,
						content: [{ type: "text", text: "Older answer." }],
					},
				],
			},
			{
				kind: "pi.assistant",
				model: [
					{
						role: "assistant",
						stopReason: "stop",
						timestamp: 2000,
						content: [
							{ type: "thinking", thinking: "secret reasoning" },
							{ type: "text", text: "Newest final answer." },
						],
					},
				],
			},
			{
				kind: "pi.assistant",
				model: [
					{
						role: "assistant",
						stopReason: "toolUse",
						timestamp: 3000,
						content: [{ type: "text", text: "Running a tool..." }],
					},
				],
			},
			{
				kind: "pi.assistant",
				model: [
					{
						role: "assistant",
						stopReason: "aborted",
						timestamp: 4000,
						content: [{ type: "text", text: "Partial aborted text" }],
					},
				],
			},
		];

		const reply = latestFinalAssistantReply(items);
		assert.deepEqual(reply, { text: "Newest final answer.", at: 2000 });
		assert.equal(latestFinalAssistantReply([]), undefined);
	});

	it("strips markdown syntax, code fences, and URLs cleanly for speech synthesis", () => {
		const md = [
			"## Summary",
			"- Check [Pi Roam](https://example.com/pi-roam) and https://example.com/raw",
			"Run `pi-roam apply` now.",
			"```ts",
			"const x = 1;",
			"```",
			"**Done!**",
		].join("\n");

		const clean = stripMarkdownForSpeech(md);
		assert.ok(clean.includes("Summary"));
		assert.ok(clean.includes("Check Pi Roam"));
		assert.ok(clean.includes("Run pi-roam apply now."));
		assert.ok(clean.includes("Code block omitted."));
		assert.ok(clean.includes("Done!"));
		assert.equal(clean.includes("https://"), false);
		assert.equal(clean.includes("const x = 1"), false);
		assert.equal(clean.includes("**"), false);
	});

	it("chunks long prose along sentence boundaries without dropping trailing text", () => {
		const text =
			"First sentence is clear and concise. Second sentence adds important details about the assistant. Third sentence finishes the thought cleanly without being lost.";
		const chunks = chunkSpeechText(text, 80);
		assert.ok(chunks.length >= 2);
		for (const chunk of chunks) {
			assert.ok(chunk.length <= 80, `chunk too long: ${chunk.length}`);
		}
		assert.equal(chunks.join(" "), text);
		assert.deepEqual(chunkSpeechText("   "), []);
	});

	it("converts s16le PCM bytes to normalized Float32 samples and clamps odd trailing bytes", () => {
		const raw = new Uint8Array([0x00, 0x00, 0xff, 0x7f, 0x00, 0x80, 0xaa]); // 0, 32767, -32768, plus odd byte
		const samples = pcm16ToFloat32(raw);
		assert.equal(samples.length, 3);
		assert.equal(samples[0], 0);
		assert.ok(Math.abs(samples[1]! - 32767 / 32768) < 1e-6);
		assert.equal(samples[2], -1);
	});

	it("encodes 48kHz Float32 chunks into a valid 16kHz mono RIFF WAVE buffer", () => {
		const chunk = new Float32Array(4800); // 0.1s at 48kHz -> 1600 samples at 16kHz
		chunk.fill(0.5);
		const wav = encodeWav16kMono([chunk], 48_000);
		assert.equal(wav.byteLength, 44 + 1600 * 2);
		assert.equal(String.fromCharCode(wav[0]!, wav[1]!, wav[2]!, wav[3]!), "RIFF");
		assert.equal(String.fromCharCode(wav[8]!, wav[9]!, wav[10]!, wav[11]!), "WAVE");
		const view = new DataView(wav.buffer, wav.byteOffset, wav.byteLength);
		assert.equal(view.getUint32(24, true), 16_000); // sample rate
		assert.equal(view.getUint16(22, true), 1); // mono
		assert.equal(view.getUint16(34, true), 16); // 16-bit
	});

	it("preserves odd trailing PCM byte across streaming HTTP chunks", () => {
		const c1 = new Uint8Array([0x00, 0x00, 0xff]);
		const r1 = splitEvenPcmBytes(c1, null);
		assert.deepEqual([...r1.even], [0x00, 0x00]);
		assert.deepEqual([...(r1.pendingByte ?? [])], [0xff]);

		const c2 = new Uint8Array([0x7f, 0x00, 0x80]);
		const r2 = splitEvenPcmBytes(c2, r1.pendingByte);
		assert.deepEqual([...r2.even], [0xff, 0x7f, 0x00, 0x80]);
		assert.equal(r2.pendingByte, null);
	});

	it("extracts committed and live streaming assistant text while skipping thinking/tools", () => {
		const snap = extractLiveAssistantSnapshot({
			entries: [
				{
					id: 10,
					model: [
						{
							role: "assistant",
							stopReason: "stop",
							content: [
								{ type: "thinking", thinking: "hidden" },
								{ type: "text", text: "First reply." },
							],
						},
					],
				},
			],
			docs: {
				"pi.live": {
					run: { taskId: 101 },
					tools: [{ status: "done" }, { status: "running" }],
					generation: {
						attempt: 2,
						message: {
							role: "assistant",
							content: [
								{ type: "text", text: "Streaming sentence one. Streaming two" },
								{ type: "toolCall", name: "bash" },
							],
						},
					},
				},
			},
		});
		assert.deepEqual(snap.committed, [{ id: 10, text: "First reply.", stopReason: "stop" }]);
		assert.deepEqual(snap.live, {
			key: "101:2",
			attempt: 2,
			text: "Streaming sentence one. Streaming two",
			closed: true,
		});
		assert.equal(snap.busy, true);
		assert.equal(snap.working, true);

		const doneToolsSnap = extractLiveAssistantSnapshot({
			entries: [],
			docs: { "pi.live": { run: { taskId: 101 }, tools: [{ status: "done" }] } },
		});
		assert.equal(doneToolsSnap.busy, true);
		assert.equal(doneToolsSnap.working, false);
	});

	it("splits streaming markdown incrementally without shifting raw offsets or breaking code/decimals", () => {
		const r1 = extractReadySentences("Version v0.5 is ready. Now checking ```ts\nconst x = 1.2;\n``` done", 0, false);
		assert.deepEqual(r1.sentences, ["Version v0.5 is ready."]);

		const r2 = extractReadySentences(
			"Version v0.5 is ready. Now checking ```ts\nconst x = 1.2;\n``` done!",
			r1.nextOffset,
			true,
		);
		assert.equal(r2.sentences.length, 1);
		assert.ok(r2.sentences[0]!.includes("Code block omitted."));
		assert.ok(r2.sentences[0]!.includes("done!"));
	});

	it("filters common Whisper silence hallucinations while keeping real replies", () => {
		assert.equal(isWhisperHallucination(""), true);
		assert.equal(isWhisperHallucination("..."), true);
		assert.equal(isWhisperHallucination("Cảm ơn các bạn đã xem."), true);
		assert.equal(isWhisperHallucination("Thank you."), true);
		assert.equal(isWhisperHallucination("Chào Jarvis, kiểm tra giúp tao."), false);
	});

	it("formats call durations, derives STT engine labels, and summarizes transcripts", () => {
		assert.equal(formatCallDuration(-5), "0:00");
		assert.equal(formatCallDuration(6), "0:06");
		assert.equal(formatCallDuration(125), "2:05");

		assert.equal(deriveSttEngineLabel("mlx-community/cohere-transcribe-2.0-nano-bf16", true), "Cohere MLX");
		assert.equal(deriveSttEngineLabel("Systran/faster-whisper-small", true), "Whisper");
		assert.equal(deriveSttEngineLabel("custom-model", true), "Local STT");
		assert.equal(deriveSttEngineLabel("mlx-community/cohere-transcribe-2.0-nano-bf16", false), "Browser");

		assert.equal(summarizeTranscript([]), "");
		assert.equal(
			summarizeTranscript([
				{ role: "user", text: "Kiểm tra server" },
				{ role: "assistant", text: "Tất cả đều ổn hết rồi ạ." },
			]),
			"Tất cả đều ổn hết rồi ạ.",
		);
		assert.equal(summarizeTranscript([{ role: "assistant", text: "a".repeat(50) }], 10), "aaaaaaaaa…");
	});

	it("box-averages WAV downsampling at 48kHz, 44.1kHz, and 16kHz and coalesces short newline lines", () => {
		for (const sr of [48_000, 44_100, 16_000]) {
			const c = new Float32Array(Math.floor(sr * 0.1));
			c.fill(0.5);
			const wav = encodeWav16kMono([c], sr);
			assert.ok(wav.byteLength > 44);
			const view = new DataView(wav.buffer, wav.byteOffset, wav.byteLength);
			assert.equal(view.getUint32(24, true), 16_000);
		}

		// Short newline line (< 28 chars) coalesces into next sentence as a single space-joined TTS chunk
		const r1 = extractReadySentences("Rồi, hiểu.\nTao kiểm tra ngay đây cho mày.", 0, true);
		assert.equal(r1.sentences.length, 1);
		assert.equal(r1.sentences[0], "Rồi, hiểu. Tao kiểm tra ngay đây cho mày.");
		assert.equal(chunkSpeechText(r1.sentences[0]!, 140).length, 1);

		// maxEntryId covers all roles and user entries strip harness sender headers via saidParts
		const snap = extractLiveAssistantSnapshot({
			entries: [
				{
					id: 5,
					kind: "pi.harness.input",
					data: { author: { kind: "person", name: "Admin" }, digest: false, mentionCount: 0 },
					model: [
						{
							role: "user",
							content: [
								{ type: "text", text: "Admin:" },
								{ type: "text", text: "Hello Jarvis" },
							],
						},
					],
				},
				{ id: 9, kind: "other", model: [{ role: "toolResult", content: [] }] },
			],
		});
		assert.equal(snap.maxEntryId, 9);
		assert.deepEqual(snap.committedUsers, [{ id: 5, text: "Hello Jarvis" }]);
	});

	it("asymmetric AdaptiveVad drops floor fast, resists floor poisoning, flushes echo preRoll, and detects quiet speech", () => {
		const vad = new AdaptiveVad({ onsetMs: 60, minVoicedMs: 120, silenceMs: 240, prerollMs: 120 });
		const sr = 16_000;
		const makeFrame = (amp: number) => new Float32Array(320).fill(amp); // 20ms per frame
		let now = 1_000;

		// 1. Start loud (0.04), then drop to room silence (0.0005) — floor must fall fast to room silence within 2s
		vad.observe(makeFrame(0.04), sr, now);
		for (let i = 0; i < 100; i++) {
			now += 20;
			vad.observe(makeFrame(0.0005), sr, now);
		}
		assert.ok(vad.floor < 0.0007, `floor should fall fast in silence, got ${vad.floor}`);
		assert.equal(speechOpenThreshold(vad.floor), VAD_MIN_LEVEL);
		assert.equal(speechOpenThreshold(0.5), VAD_MAX_LEVEL);

		// 2. Quiet MacBook speech (0.005 RMS, un-AGC'd) triggers speech_start and does NOT poison floor
		let started = false;
		const floorBefore = vad.floor;
		for (let i = 0; i < 10; i++) {
			now += 20;
			const obs = vad.observe(makeFrame(0.005), sr, now);
			if (obs.kind === "speech_start") started = true;
		}
		assert.equal(started, true, "0.005 RMS speech must trigger speech_start");
		assert.ok(vad.floor < floorBefore + 0.0005, "speaking must not poison ambient floor");

		// 3. Silence ends the utterance and returns captured chunks
		let endedChunks: readonly Float32Array[] | undefined;
		for (let i = 0; i < 20; i++) {
			now += 20;
			const obs = vad.observe(makeFrame(0.0004), sr, now);
			if (obs.kind === "speech_end") endedChunks = obs.chunks;
		}
		assert.ok(endedChunks !== undefined && endedChunks.length > 0, "silence after voiced speech must emit speech_end");

		// 4. Echo-tail gating drops loud TTS audio and flushes preRoll cleanly
		vad.setGatedUntil(now + 500);
		for (let i = 0; i < 20; i++) {
			now += 20;
			const obs = vad.observe(makeFrame(0.2), sr, now);
			assert.equal(obs.kind, "gated");
		}
		assert.equal(vad.speechActive, false);
		assert.ok(vad.floor < 0.002, "gated echo frames must not raise floor");
	});

	it("echoCancellationFor disables AEC on headphones/AirPods and enables it on speakers", () => {
		assert.equal(
			echoCancellationFor([{ kind: "audiooutput", deviceId: "default", label: "Default - AirPods Pro" }]),
			false,
		);
		assert.equal(
			echoCancellationFor([{ kind: "audiooutput", deviceId: "default", label: "External Headphones" }]),
			false,
		);
		assert.equal(
			echoCancellationFor([{ kind: "audiooutput", deviceId: "default", label: "MacBook Pro Speakers" }]),
			true,
		);
		assert.equal(echoCancellationFor([]), true);
	});

	it("matches whole-utterance VI/EN stop commands only and rejects echo/fillers cleanly", () => {
		assert.equal(isStopVoiceCommand("stop"), true);
		assert.equal(isStopVoiceCommand("Dừng lại!"), true);
		assert.equal(isStopVoiceCommand("thôi."), true);
		assert.equal(isStopVoiceCommand("im đi"), true);
		assert.equal(isStopVoiceCommand("Đừng dừng ở đây nhé"), false);
		assert.equal(isStopVoiceCommand("Please don't stop the server"), false);
		assert.equal(isStopVoiceCommand(""), false);

		assert.equal(meaningfulTranscript("um hm à"), false);
		assert.equal(meaningfulTranscript("Có"), true);
		assert.equal(meaningfulTranscript("2"), true);

		assert.equal(
			isEcho("Tất cả các dịch vụ đều đang chạy ổn định", ["Tất cả các dịch vụ đều đang chạy ổn định rồi ạ."]),
			true,
		);
		assert.equal(isEcho("Cảm ơn", ["Ok cảm ơn bạn nhiều lắm"]), false, "short <3-word reply is never echo");
		assert.equal(isEcho("Kiểm tra log lỗi server giúp tao", ["Tất cả dịch vụ đang chạy bình thường"]), false);
	});

	it("slices trailing PCM chunks, formats trailing captions, and produces helpful mic errors", () => {
		const chunks = [
			new Float32Array(16_000).fill(1),
			new Float32Array(16_000).fill(2),
			new Float32Array(16_000).fill(3),
		];
		const tail = tailChunks(chunks, 16_000, 1.5);
		const total = tail.reduce((acc, c) => acc + c.length, 0);
		assert.equal(total, 24_000);
		assert.equal(tail[0]![0], 2);
		assert.equal(tail[1]![0], 3);

		assert.equal(extractTrailingCaption("Xin chào Jarvis", 40), "Xin chào Jarvis");
		const long = "Một câu rất dài đang được nói liên tục để kiểm tra hiển thị chữ mới nhất ở cuối dòng";
		const trimmed = extractTrailingCaption(long, 32);
		assert.ok(trimmed.startsWith("…"));
		assert.ok(trimmed.endsWith("cuối dòng"));
		assert.ok(trimmed.length <= 32);

		const denied = new Error("denied");
		denied.name = "NotAllowedError";
		assert.ok(microphoneErrorMessage(denied).includes("blocked"));
	});

	it("positively identifies worn headsets without matching speakerphones or falling back when outputs exist", () => {
		// Desktop: inspects active audiooutput only
		assert.equal(
			isWornHeadsetDevice([{ kind: "audiooutput", deviceId: "default", label: "Default - AirPods Pro" }]),
			true,
		);
		assert.equal(
			isWornHeadsetDevice(
				[
					{ kind: "audiooutput", deviceId: "default", label: "MacBook Pro Speakers" },
					{ kind: "audioinput", deviceId: "mic1", label: "AirPods Pro" },
				],
				"AirPods Pro",
			),
			false,
			"must not fall back to mic label when audiooutput exists and points to speakers",
		);

		// iOS Safari (audiooutput list empty): inspects active mic track label only
		assert.equal(isWornHeadsetDevice([], "AirPods Pro"), true);
		assert.equal(isWornHeadsetDevice([], "Beats Fit Pro"), true);
		assert.equal(isWornHeadsetDevice([], "iPhone Microphone"), false);
		assert.equal(isWornHeadsetDevice([], undefined), false);

		// Never match bare Bluetooth / Hands-Free (car kits & speakerphones report those)
		assert.equal(isWornHeadsetDevice([], "Bluetooth Speaker"), false);
		assert.equal(isWornHeadsetDevice([], "Hands-Free AG Audio"), false);
		assert.equal(
			isWornHeadsetDevice([{ kind: "audiooutput", deviceId: "default", label: "Bluetooth Speaker" }]),
			false,
		);
		assert.equal(
			echoCancellationFor([{ kind: "audiooutput", deviceId: "default", label: "Bluetooth Speaker" }]),
			true,
		);
	});

	it("computes barge-in thresholds and AdaptiveVad.beginSpeechFrom preserves ambient floor", () => {
		assert.equal(bargeInRmsThreshold(0.0005, true), BARGE_IN_MIN_RMS_HEADSET);
		assert.equal(bargeInRmsThreshold(0.0005, false), BARGE_IN_MIN_RMS_SPEAKER);
		assert.equal(bargeInRmsThreshold(0.05, true), BARGE_IN_MAX_RMS);

		const vad = new AdaptiveVad({ onsetMs: 60, minVoicedMs: 200, silenceMs: 120, prerollMs: 100 });
		const sr = 16_000;
		let now = 1_000;
		for (let i = 0; i < 40; i++) {
			now += 20;
			vad.observe(new Float32Array(320).fill(0.001), sr, now);
		}
		const learnedFloor = vad.floor;
		assert.ok(learnedFloor > 0.0008 && learnedFloor < 0.0012);

		// Seed from barge-in while gated: must clear gate, enter speechActive, and preserve floor
		vad.setGatedUntil(now + 5_000);
		vad.beginSpeechFrom([new Float32Array(320).fill(0.02)], 200);
		assert.equal(vad.speechActive, true);
		assert.equal(vad.floor, learnedFloor);

		// Silence emits speech_end because voicedMs >= minVoicedMs
		let ended = false;
		for (let i = 0; i < 10; i++) {
			now += 20;
			const obs = vad.observe(new Float32Array(320).fill(0.0003), sr, now);
			if (obs.kind === "speech_end") ended = true;
		}
		assert.equal(ended, true);
		assert.equal(vad.speechActive, false);

		// When #floor is still undefined (fresh VAD or after resetAll), continuous un-AGC'd speech
		// at 0.008 RMS after beginSpeechFrom MUST stay speaking (not counted as silence) and
		// ensureMinVoiced() promotes confirmed crisp utterances past minVoicedMs.
		const freshVad = new AdaptiveVad({ onsetMs: 60, minVoicedMs: 200, silenceMs: 200, prerollMs: 100 });
		freshVad.beginSpeechFrom([new Float32Array(320).fill(0.008)], 160);
		for (let i = 0; i < 20; i++) {
			now += 20;
			const obs = freshVad.observe(new Float32Array(320).fill(0.008), sr, now);
			assert.equal(obs.kind, "speaking", "0.008 RMS speech with undefined #floor must remain speaking");
		}
		const crispVad = new AdaptiveVad({ onsetMs: 60, minVoicedMs: 200, silenceMs: 120, prerollMs: 100 });
		crispVad.beginSpeechFrom([new Float32Array(320).fill(0.008)], 160);
		crispVad.ensureMinVoiced();
		let crispEnded = false;
		for (let i = 0; i < 10; i++) {
			now += 20;
			if (crispVad.observe(new Float32Array(320).fill(0.0003), sr, now).kind === "speech_end") crispEnded = true;
		}
		assert.equal(crispEnded, true, "ensureMinVoiced() must let confirmed crisp 160ms utterances emit speech_end");
	});

	it("PlaybackEnvelopeRef detects delayed speaker echo, handles >10s queued audio without wraparound, and truncates cleanly", () => {
		const env = new PlaybackEnvelopeRef();
		const sr = 16_000;
		const modulated = new Float32Array(sr);
		for (let bin = 0; bin < 100; bin++) {
			const amp = bin % 5 === 0 ? 0.25 : bin % 3 === 0 ? 0.03 : 0.14;
			modulated.fill(amp, bin * 160, (bin + 1) * 160);
		}

		env.pushPcm(modulated, sr, 1.0, 1.0);
		env.pushPcm(new Float32Array(sr * 10).fill(0.05), sr, 12.0, 1.0);

		assert.ok(env.readBin(100) > 0.2, `bin 100 should remain intact, got ${env.readBin(100)}`);
		assert.equal(env.hasRecentPlayback(1.6), true);

		const echoMic: number[] = [];
		for (let b = 118; b < 148; b++) {
			echoMic.push(env.readBin(b) * 0.35);
		}
		const echoCorr = env.maxCorrelationWithMic(echoMic, 1.6);
		assert.ok(echoCorr >= BARGE_IN_ECHO_CORR_THRESHOLD, `expected high echo corr, got ${echoCorr}`);

		const userStepMic = Array.from({ length: 30 }, (_, i) => (i < 15 ? 0.01 : 0.3));
		const userCorr = env.maxCorrelationWithMic(userStepMic, 1.6);
		assert.ok(userCorr < BARGE_IN_ECHO_CORR_THRESHOLD, `expected user speech corr below threshold, got ${userCorr}`);
		const edgeCorr = env.maxCorrelationWithMic(userStepMic, 1.2);
		assert.ok(edgeCorr < BARGE_IN_ECHO_CORR_THRESHOLD, `expected edge user onset corr below threshold, got ${edgeCorr}`);

		for (const micRate of [48_000, 44_100, 16_000]) {
			const playEnv = new PlaybackEnvelopeRef();
			const ttsRate = 24_000;
			const ttsPcm = new Float32Array(ttsRate * 2);
			for (let bin = 0; bin < 200; bin++) {
				const amp = bin % 5 === 0 ? 0.25 : bin % 3 === 0 ? 0.03 : 0.14;
				ttsPcm.fill(amp, bin * 240, (bin + 1) * 240);
			}
			playEnv.pushPcm(ttsPcm, ttsRate, 1.0, 1.0);

			const delaySec = 0.12;
			const totalMicSamples = Math.floor(micRate * 1.2);
			const micPcm = new Float32Array(totalMicSamples);
			for (let i = 0; i < totalMicSamples; i++) {
				const srcTime = i / micRate;
				const srcBin = Math.floor(srcTime / 0.01);
				const amp = (srcBin % 5 === 0 ? 0.25 : srcBin % 3 === 0 ? 0.03 : 0.14) * 0.22;
				micPcm[i] = amp;
			}
			const acc = new MicEnvelopeAccumulator(20);
			let checked = 0;
			let blocked = 0;
			for (let off = 0; off + 1024 <= micPcm.length; off += 1024) {
				const bins = acc.pushFrame(micPcm.subarray(off, off + 1024), micRate);
				const nowSec = 1.0 + delaySec + (off + 1024) / micRate;
				if (bins.length >= 20) {
					checked += 1;
					const corr = playEnv.maxCorrelationWithMic(bins, nowSec);
					if (corr >= BARGE_IN_ECHO_CORR_THRESHOLD) blocked += 1;
				}
			}
			assert.ok(checked >= 15, `expected >=15 frames checked at ${micRate}Hz, got ${checked}`);
			assert.equal(blocked, checked, `100% of 1024-sample echo frames must block at ${micRate}Hz (${blocked}/${checked})`);
		}

		const switchAcc = new MicEnvelopeAccumulator(20);
		switchAcc.pushFrame(new Float32Array(1024).fill(0.1), Number.NaN);
		assert.equal(switchAcc.bins.length, 0);
		switchAcc.pushFrame(new Float32Array(1024).fill(0.1), 48_000);
		assert.equal(switchAcc.bins.length, 2);
		switchAcc.pushFrame(new Float32Array(320).fill(0.4), 16_000);
		assert.equal(switchAcc.bins.length, 2);
		assert.ok(Math.abs(switchAcc.bins[0]! - 0.4) < 1e-5);
		env.pushPcm(new Float32Array(160).fill(0.2), Number.NaN, 1.0, 1.0);

		env.truncateFrom(1.5);
		assert.ok(env.readBin(140) > 0);
		assert.equal(env.readBin(150), 0);
		assert.equal(env.readBin(1200), 0);
		env.prune(10.0);
		assert.equal(env.segmentCount, 0, "prune() must drop expired segments even without hasRecentPlayback()");

		env.reset();
		env.pushPcm(modulated, sr, 2.0, 0);
		assert.equal(env.hasRecentPlayback(2.6), false);
		assert.equal(env.maxCorrelationWithMic(echoMic, 2.6), 0);
	});

	it("isConfirmedBargeInTranscript allows stop commands and new user words while rejecting speaker echo leaks", () => {
		const recent = ["Tất cả các dịch vụ đều đang chạy bình thường rồi ạ."];

		assert.equal(isConfirmedBargeInTranscript("Dừng", ["Hệ thống đã dừng rồi"], false), true);
		assert.equal(isConfirmedBargeInTranscript("Stop!", ["Don't stop now"], false), true);

		assert.equal(isConfirmedBargeInTranscript("bình thường", recent, false), false);
		assert.equal(isConfirmedBargeInTranscript("dịch vụ", recent, false), false);
		assert.equal(isConfirmedBargeInTranscript("bình thường", recent, true), true);

		assert.equal(isConfirmedBargeInTranscript("Khoan", recent, false), true);
		assert.equal(isConfirmedBargeInTranscript("Xem log", recent, false), true);

		assert.equal(isConfirmedBargeInTranscript("đều đang chạy bình thường", recent, false), false);
		assert.equal(isConfirmedBargeInTranscript("bình thường kiểm tra lại log đi", recent, false), true);

		assert.equal(isConfirmedBargeInTranscript("ừm", recent, true), false);
		assert.equal(isConfirmedBargeInTranscript("Thank you.", recent, true), false);
	});

	it("classifies active/nested/waiting tools, resolves bilingual auto language, and supports safe earlyFirstClause flushing", () => {
		assert.equal(resolveSttLang("auto"), "auto");
		assert.equal(resolveSttLang("vi-VN"), "vi");
		assert.equal(resolveSttLang("en-US"), "en");
		assert.equal(resolveSpeechLang("auto"), "vi-VN");
		assert.equal(resolveSpeechLang("en-US"), "en-US");

		const snap = extractLiveAssistantSnapshot({
			entries: [],
			docs: {
				"pi.live": {
					run: { taskId: 777, first: 42, turns: 2 },
					tools: [
						null,
						{ callId: "c0", name: "read_file", status: "done" },
						{ callId: "c1", name: "missing_tool", status: "running", unoffered: true },
						{ callId: "c2", name: "invoke_subagent", status: "running" },
					],
					nestedTools: [null, { callId: "c2/n1", name: "search_web", status: "running" }],
				},
			},
		});
		assert.equal(snap.runTaskId, "777");
		assert.equal(snap.runFirst, 42);
		assert.equal(snap.runTurns, 2);
		assert.equal(snap.runKey, "first:42");
		assert.equal(snap.activeTools.length, 2);
		const summary = classifyToolActivity(snap.activeTools, "auto");
		assert.equal(summary?.category, "search", "nested leaf search_web must win over parent subagent");
		assert.equal(summary?.shouldNarrate, true);
		assert.equal(
			classifyToolActivity([{ callId: "r-deep", name: "deep_research", status: "running", nested: false }], "auto")
				?.category,
			"research",
			"research tool names must not be shadowed by search regex",
		);
		assert.equal(
			classifyToolActivity([{ callId: "r-grep", name: "grep_search", status: "running", nested: false }], "auto")
				?.category,
			"read",
			"local file/code search tools must classify as read rather than web search",
		);
		assert.ok(toolProgressPhrase("search", "auto", 0).includes("tìm"));
		assert.ok(toolProgressPhrase("search", "en-US", 1).includes("Still"));

		const waitSummary = classifyToolActivity(
			[{ callId: "w1", name: "search_web", status: "waiting", nested: false }],
			"vi-VN",
		);
		assert.equal(waitSummary?.category, "waiting");
		assert.equal(waitSummary?.shouldNarrate, false);

		const longClause = "Tao đã kiểm tra toàn bộ log của hệ thống mới nhất, mọi dịch vụ đều đang ổn định";
		const noEarly = extractReadySentences(longClause, 0, false);
		assert.deepEqual(noEarly.sentences, [], "default mode must wait for sentence punctuation");
		const withEarly = extractReadySentences(longClause, 0, false, { earlyFirstClause: true });
		assert.deepEqual(withEarly.sentences, ["Tao đã kiểm tra toàn bộ log của hệ thống mới nhất,"]);

		const inlineBacktickComma = "Kiểm tra nhanh hàm `run(alpha, beta, gamma, delta, epsilon)` đang chạy tốt lắm rồi";
		assert.deepEqual(
			extractReadySentences(inlineBacktickComma, 0, false, { earlyFirstClause: true }).sentences,
			[],
			"earlyFirstClause must not split inside inline backticks",
		);
		const numericComma = "Tổng số request trong ngày hôm nay đạt mốc 1, 200, 500 lượt truy cập rất ổn";
		assert.deepEqual(
			extractReadySentences(numericComma, 0, false, { earlyFirstClause: true }).sentences,
			[],
			"earlyFirstClause must not split numeric thousands commas",
		);

		const fencedChunk1 = "```sh\n# don't break `odd tick\n``` First sentence after fence. ";
		const f1 = extractReadySentences(fencedChunk1, 0, false);
		assert.equal(f1.sentences.length, 1);
		assert.ok(f1.sentences[0]!.includes("First sentence after fence."));
		const fencedChunk2 = `${fencedChunk1}Second sentence streams cleanly. `;
		const f2 = extractReadySentences(fencedChunk2, f1.nextOffset, false);
		assert.deepEqual(
			f2.sentences,
			["Second sentence streams cleanly."],
			"odd backtick inside closed fence in prefix must not stall subsequent streamed sentences",
		);
	});

	it("applies personal voice glossary with Unicode boundaries, longest-match priority, non-chaining, and validation", () => {
		const entries = validateVoiceGlossary([
			{ from: "  bibrom  ", to: "pi-roam" },
			{ from: "bibrom browser", to: "pi-roam-browser" },
			{ from: "Play Drive", to: "Playwright" },
			{ from: "clo", to: "Claude" },
			{ from: "di ra", to: "Jira" },
			{ from: ".pi", to: ".pi/config" },
		]);
		assert.equal(entries.length, 6);

		// Real bilingual utterance: longest match wins ("bibrom browser" before "bibrom")
		assert.equal(
			applyVoiceGlossary(
				"Kiểm tra hộ tao cái Play Drive trong bibrom browser rồi báo trên di ra nhé",
				entries,
			),
			"Kiểm tra hộ tao cái Playwright trong pi-roam-browser rồi báo trên Jira nhé",
		);

		// Unicode word boundaries protect substrings and Vietnamese diacritics (NFC & NFD)
		assert.equal(
			applyVoiceGlossary("cloning không phải clo, và đi ra ngoài không phải di ra", entries),
			"cloning không phải Claude, và đi ra ngoài không phải Jira",
		);
		const nfdText = "đi ra ngoài".normalize("NFD");
		assert.equal(applyVoiceGlossary(nfdText, [{ from: "di ra", to: "Jira" }]), nfdText);
		// Cross-form NFC/NFD Vietnamese match succeeds (e.g. NFD transcript + NFC glossary entry)
		assert.equal(
			applyVoiceGlossary("đến sài gòn nhé".normalize("NFD"), [{ from: "sài gòn", to: "Sài Gòn" }]),
			"đến Sài Gòn nhé",
		);

		// Non-chaining single pass: A -> B and B -> C must not turn A into C
		assert.equal(
			applyVoiceGlossary("alpha beta", [
				{ from: "alpha", to: "beta" },
				{ from: "beta", to: "gamma" },
			]),
			"beta gamma",
		);

		// Punctuation-leading & symbol-ending terms match before sentence punctuation without eating adjacent words
		assert.equal(applyVoiceGlossary("mở .pi ngay", entries), "mở .pi/config ngay");
		assert.equal(
			applyVoiceGlossary("Mình dùng c++, rất nhanh. Viết c#. Không đổi c++foo.", [
				{ from: "c++", to: "C++" },
				{ from: "c#", to: "C#" },
			]),
			"Mình dùng C++, rất nhanh. Viết C#. Không đổi c++foo.",
		);

		// Serialization round-trip + lenient parsing skips malformed items
		const rawJson = serializeVoiceGlossary(entries);
		assert.deepEqual(parseVoiceGlossaryJson(rawJson), entries);
		assert.deepEqual(parseVoiceGlossaryJson("not-json"), []);
		assert.deepEqual(
			parseVoiceGlossaryJson(JSON.stringify([{ from: "", to: "x" }, { from: "ok", to: "OK" }, null])),
			[{ from: "ok", to: "OK" }],
		);

		// Validation rejects empty, oversized, and >100 entries
		assert.throws(() => validateVoiceGlossary([{ from: "   ", to: "x" }]), /non-empty/i);
		assert.throws(() => validateVoiceGlossary([{ from: "a".repeat(81), to: "x" }]), /at most 80/i);
		assert.throws(
			() =>
				validateVoiceGlossary(
					Array.from({ length: MAX_GLOSSARY_ENTRIES + 1 }, (_, i) => ({ from: `w${i}`, to: `W${i}` })),
				),
			/at most 100/i,
		);
	});
});
