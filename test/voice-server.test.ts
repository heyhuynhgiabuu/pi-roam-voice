import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer, request as httpRequest, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { BACKGROUND_CONTEXT as context } from "@earendil-works/pi-roam/v1";
import { SignIns } from "@earendil-works/pi-roam/v1/server/sign-in";
import {
	owner as machineOwner,
	person as invitedPerson,
	type TestServer,
	testServer,
} from "@earendil-works/pi-roam/v1/testing";
import { VOICE_STT_PATH, VOICE_STATUS_PATH, VOICE_TTS_PATH, VoiceGlossary } from "../contract.ts";
import { encodeWav16kMono } from "../voice-helpers.ts";
import {
	isSafeVoiceName,
	loadVoiceConfig,
	resolveVoiceConfigPath,
	validateLoopbackBaseUrl,
} from "../voice-server.ts";

const ROOT = fileURLToPath(new URL("../", import.meta.url));

let server: TestServer | undefined;
let mockUpstream: Server | undefined;

const ENV_KEYS = [
	"WORK_VOICE_TTS_PROVIDER",
	"WORK_VOICE_TTS_URL",
	"WORK_VOICE_TTS_VOICE",
	"WORK_VOICE_TTS_SAMPLE_RATE",
	"WORK_VOICE_STT_URL",
	"WORK_VOICE_STT_MODEL",
	"WORK_BOTS_TTS_PROVIDER",
	"WORK_BOTS_TTS_URL",
	"WORK_BOTS_TTS_VOICE",
	"WORK_BOTS_TTS_SAMPLE_RATE",
	"WORK_BOTS_STT_URL",
	"WORK_BOTS_STT_MODEL",
] as const;

afterEach(async () => {
	for (const k of ENV_KEYS) delete process.env[k];
	await server?.close(context);
	server = undefined;
	if (mockUpstream !== undefined) {
		await new Promise<void>((resolve) => mockUpstream!.close(() => resolve()));
		mockUpstream = undefined;
	}
});

describe("voice-server SSRF, config fallback & HTTP proxy", () => {
	it("enforces strict loopback-only URL validation and safe voice names", () => {
		assert.equal(validateLoopbackBaseUrl("http://127.0.0.1:18420"), "http://127.0.0.1:18420");
		assert.equal(validateLoopbackBaseUrl("http://localhost:18421/"), "http://localhost:18421");
		assert.equal(validateLoopbackBaseUrl("http://[::1]:8000"), "http://[::1]:8000");

		assert.equal(validateLoopbackBaseUrl("http://169.254.169.254"), undefined);
		assert.equal(validateLoopbackBaseUrl("https://evil.example.com"), undefined);
		assert.equal(validateLoopbackBaseUrl("http://user:pass@127.0.0.1:8000"), undefined);
		assert.equal(validateLoopbackBaseUrl("http://127.0.0.1:8000/v1/audio"), undefined);
		assert.equal(validateLoopbackBaseUrl("file:///etc/passwd"), undefined);

		assert.equal(isSafeVoiceName("Hải Đăng"), true);
		assert.equal(isSafeVoiceName("vi-VN-NamMinhNeural"), true);
		assert.equal(isSafeVoiceName(".."), false);
		assert.equal(isSafeVoiceName("."), false);
		assert.equal(isSafeVoiceName("../etc/passwd"), false);
		assert.equal(isSafeVoiceName("; rm -rf /"), false);
		assert.equal(isSafeVoiceName(""), false);
	});

	it("resolves config files in exact priority: WORK_VOICE_CONFIG -> WORK_BOTS_VOICE_CONFIG -> ~/.pi/work-voice.json -> ~/.pi/work-bots-voice.json", () => {
		const fakeHome = mkdtempSync(join(tmpdir(), "work-voice-cfg-"));
		try {
			const piDir = join(fakeHome, ".pi");
			mkdirSync(piDir, { recursive: true });
			const homePrimary = join(piDir, "work-voice.json");
			const homeLegacy = join(piDir, "work-bots-voice.json");
			const envPrimary = join(fakeHome, "env-primary.json");
			const envLegacy = join(fakeHome, "env-legacy.json");

			writeFileSync(
				homeLegacy,
				JSON.stringify({ tts: { provider: "vieneu", url: "http://127.0.0.1:19004", defaultVoice: "LegacyHome" } }),
			);
			writeFileSync(
				envLegacy,
				JSON.stringify({ tts: { provider: "vieneu", url: "http://127.0.0.1:19002", defaultVoice: "LegacyEnv" } }),
			);
			writeFileSync(
				envPrimary,
				JSON.stringify({ tts: { provider: "vieneu", url: "http://127.0.0.1:19001", defaultVoice: "PrimaryEnv" } }),
			);

			// 4. Only ~/.pi/work-bots-voice.json exists
			assert.equal(resolveVoiceConfigPath({}, fakeHome), homeLegacy);
			assert.equal(loadVoiceConfig({}, fakeHome).tts?.defaultVoice, "LegacyHome");

			// 3. ~/.pi/work-voice.json wins over ~/.pi/work-bots-voice.json
			writeFileSync(
				homePrimary,
				JSON.stringify({ tts: { provider: "vieneu", url: "http://127.0.0.1:19003", defaultVoice: "PrimaryHome" } }),
			);
			assert.equal(resolveVoiceConfigPath({}, fakeHome), homePrimary);
			assert.equal(loadVoiceConfig({}, fakeHome).tts?.defaultVoice, "PrimaryHome");

			// 2. WORK_BOTS_VOICE_CONFIG wins over ~/.pi/work-voice.json
			assert.equal(resolveVoiceConfigPath({ WORK_BOTS_VOICE_CONFIG: envLegacy }, fakeHome), envLegacy);
			assert.equal(loadVoiceConfig({ WORK_BOTS_VOICE_CONFIG: envLegacy }, fakeHome).tts?.defaultVoice, "LegacyEnv");

			// 1. WORK_VOICE_CONFIG wins over WORK_BOTS_VOICE_CONFIG
			assert.equal(
				resolveVoiceConfigPath({ WORK_VOICE_CONFIG: envPrimary, WORK_BOTS_VOICE_CONFIG: envLegacy }, fakeHome),
				envPrimary,
			);
			assert.equal(
				loadVoiceConfig({ WORK_VOICE_CONFIG: envPrimary, WORK_BOTS_VOICE_CONFIG: envLegacy }, fakeHome).tts
					?.defaultVoice,
				"PrimaryEnv",
			);
		} finally {
			rmSync(fakeHome, { recursive: true, force: true });
		}
	});

	it("proxies status, >1 MiB VieNeu PCM & OpenAI MP3 TTS, >1 MiB WAV STT, and blocks unauth/redirects", async () => {
		let redirectNextTts = false;
		const bigPcm = new Uint8Array(1_200_000); // > 1 MiB (exceeds Chord WS cap)
		bigPcm.fill(0x2a);

		mockUpstream = createServer((req, res) => {
			if (req.url === "/health") {
				res.writeHead(200, { "Content-Type": "application/json" });
				res.end(JSON.stringify({ ok: true }));
				return;
			}
			if (req.url === "/v1/voices") {
				res.writeHead(200, { "Content-Type": "application/json" });
				res.end(
					JSON.stringify({ object: "list", data: [{ id: "Hải Đăng", name: "Hải Đăng", description: "Nam · Bắc" }] }),
				);
				return;
			}
			if (req.url === "/v1/audio/speech" && req.method === "POST") {
				if (redirectNextTts) {
					redirectNextTts = false;
					res.writeHead(302, { Location: "http://169.254.169.254/latest/meta-data" });
					res.end();
					return;
				}
				const chunks: Buffer[] = [];
				req.on("data", (c: Buffer) => chunks.push(c));
				req.on("end", () => {
					const parsed = JSON.parse(Buffer.concat(chunks).toString("utf8")) as {
						response_format?: string;
						voice?: string;
					};
					if (parsed.voice === "edge-vi-nam-minh") {
						res.writeHead(200, { "Content-Type": "audio/mpeg" });
						res.end(Buffer.from("EDGE_MP3_BYTES"));
						return;
					}
					if (parsed.voice === "edge-empty") {
						res.writeHead(200, { "Content-Type": "audio/mpeg" });
						res.end(Buffer.alloc(0));
						return;
					}
					if (parsed.voice === "bad-html") {
						res.writeHead(200, { "Content-Type": "text/html" });
						res.end("<html>error</html>");
						return;
					}
					if (parsed.voice === "rate-48k") {
						res.writeHead(200, { "Content-Type": "audio/pcm", "X-Sample-Rate": "48000" });
						res.end(Buffer.alloc(64));
						return;
					}
					if (parsed.response_format === "pcm") {
						res.writeHead(200, { "Content-Type": "application/octet-stream" });
						res.end(bigPcm);
					} else {
						res.writeHead(200, { "Content-Type": "audio/mpeg" });
						res.end(Buffer.from("FAKE_MP3_BYTES"));
					}
				});
				return;
			}
			if (req.url === "/v1/audio/transcriptions" && req.method === "POST") {
				const chunks: Buffer[] = [];
				req.on("data", (c: Buffer) => chunks.push(c));
				req.on("end", () => {
					const total = chunks.reduce((acc, b) => acc + b.byteLength, 0);
					res.writeHead(200, { "Content-Type": "application/json" });
					res.end(JSON.stringify({ text: `Xin chào Jarvis (${total}B)` }));
				});
				return;
			}
			res.writeHead(404);
			res.end();
		});
		await new Promise<void>((resolve) => mockUpstream!.listen(0, "127.0.0.1", () => resolve()));
		const mockPort = (mockUpstream.address() as AddressInfo).port;
		const mockBase = `http://127.0.0.1:${mockPort}`;

		process.env.WORK_VOICE_TTS_PROVIDER = "vieneu";
		process.env.WORK_VOICE_TTS_URL = mockBase;
		process.env.WORK_VOICE_TTS_VOICE = "Hải Đăng";
		process.env.WORK_VOICE_TTS_SAMPLE_RATE = "24000";
		process.env.WORK_VOICE_STT_URL = mockBase;
		process.env.WORK_VOICE_STT_MODEL = "Systran/faster-whisper-small";

		server = await testServer({ plugins: [ROOT] }, context);
		const owner = await machineOwner(server, context);
		const issued = await server.host.root(
			async (ctx) =>
				(await ctx.get(SignIns, {})).issue(
					{
						person: owner.person,
						name: owner.name,
						provider: "test",
						subject: owner.person,
						label: "voice test",
						kind: "browser",
					},
					ctx,
				),
			context,
		);
		const origin = `http://127.0.0.1:${server.port}`;
		const authHeaders = { Authorization: `Bearer ${issued.token}`, Origin: origin };

		// 1. Unauthenticated requests must be rejected with 401
		const unauth = await fetch(`${origin}${VOICE_STATUS_PATH}`);
		assert.equal(unauth.status, 401);

		// 2. Status returns voices without leaking upstream URL
		const statusRes = await fetch(`${origin}${VOICE_STATUS_PATH}`, { headers: authHeaders });
		assert.equal(statusRes.status, 200);
		const statusJson = (await statusRes.json()) as {
			tts: { available: boolean; provider: string; voices: { id: string }[] };
			stt: { available: boolean; model: string };
		};
		assert.equal(statusJson.tts.available, true);
		assert.equal(statusJson.tts.provider, "vieneu");
		assert.equal(statusJson.tts.voices[0]?.id, "Hải Đăng");
		assert.equal(statusJson.stt.available, true);
		assert.equal(JSON.stringify(statusJson).includes(mockBase), false, "status must never leak upstream URL");

		// 3. VieNeu PCM TTS > 1 MiB succeeds with pcm_s16le headers
		const ttsRes = await fetch(`${origin}${VOICE_TTS_PATH}`, {
			method: "POST",
			headers: { ...authHeaders, "Content-Type": "application/json" },
			body: JSON.stringify({ text: "Xin chào Jarvis", voice: "Hải Đăng" }),
		});
		assert.equal(ttsRes.status, 200);
		assert.equal(ttsRes.headers.get("X-Audio-Format"), "pcm_s16le");
		assert.equal(ttsRes.headers.get("X-Sample-Rate"), "24000");
		const pcmBytes = new Uint8Array(await ttsRes.arrayBuffer());
		assert.equal(pcmBytes.byteLength, bigPcm.byteLength);

		// 4. OpenAI MP3 provider profile works cleanly
		process.env.WORK_VOICE_TTS_PROVIDER = "openai";
		const mp3Res = await fetch(`${origin}${VOICE_TTS_PATH}`, {
			method: "POST",
			headers: { ...authHeaders, "Content-Type": "application/json" },
			body: JSON.stringify({ text: "Hello Jarvis", voice: "vi-VN-NamMinhNeural" }),
		});
		assert.equal(mp3Res.status, 200);
		assert.equal(mp3Res.headers.get("X-Audio-Format"), "encoded");
		assert.equal(await mp3Res.text(), "FAKE_MP3_BYTES");

		// 5. Redirect from upstream is blocked (SSRF redirect: "error")
		redirectNextTts = true;
		const redirRes = await fetch(`${origin}${VOICE_TTS_PATH}`, {
			method: "POST",
			headers: { ...authHeaders, "Content-Type": "application/json" },
			body: JSON.stringify({ text: "Redirect test" }),
		});
		assert.equal(redirRes.status, 502);

		// 6. Rejects invalid voice name and oversized text
		const badVoice = await fetch(`${origin}${VOICE_TTS_PATH}`, {
			method: "POST",
			headers: { ...authHeaders, "Content-Type": "application/json" },
			body: JSON.stringify({ text: "Hi", voice: "../bad" }),
		});
		assert.equal(badVoice.status, 400);

		const tooLong = await fetch(`${origin}${VOICE_TTS_PATH}`, {
			method: "POST",
			headers: { ...authHeaders, "Content-Type": "application/json" },
			body: JSON.stringify({ text: "a".repeat(1001) }),
		});
		assert.equal(tooLong.status, 400);

		// 7. STT handles > 1 MiB WAV upload and rejects non-WAV bytes
		const bigSamples = new Float32Array(600_000); // > 1.2 MiB WAV at 16kHz
		const bigWav = encodeWav16kMono([bigSamples], 16_000);
		assert.ok(bigWav.byteLength > 1_048_576);
		const sttRes = await fetch(`${origin}${VOICE_STT_PATH}?lang=vi`, {
			method: "POST",
			headers: { ...authHeaders, "Content-Type": "audio/wav" },
			body: bigWav.slice(),
		});
		assert.equal(sttRes.status, 200);
		const sttJson = (await sttRes.json()) as { text: string };
		assert.ok(sttJson.text.startsWith("Xin chào Jarvis"));

		const badWav = await fetch(`${origin}${VOICE_STT_PATH}`, {
			method: "POST",
			headers: { ...authHeaders, "Content-Type": "audio/wav" },
			body: "not a wav file",
		});
		assert.equal(badWav.status, 400);

		// 8. Mid-stream aborts exceeding MAX_CONCURRENT_TTS (2) free concurrency slots cleanly
		process.env.WORK_VOICE_TTS_PROVIDER = "vieneu";
		for (let i = 0; i < 3; i++) {
			const abortCtrl = new AbortController();
			await fetch(`${origin}${VOICE_TTS_PATH}`, {
				method: "POST",
				headers: { ...authHeaders, "Content-Type": "application/json" },
				body: JSON.stringify({ text: `Abort mid-stream ${i}`, voice: "Hải Đăng" }),
				signal: abortCtrl.signal,
			})
				.then(async (r) => {
					const reader = r.body?.getReader();
					if (reader !== undefined) {
						await reader.read();
						abortCtrl.abort();
						await reader.cancel().catch(() => {});
					}
				})
				.catch(() => {});
		}

		// Subsequent request must succeed (not 429 leaked slot)
		const afterAbort = await fetch(`${origin}${VOICE_TTS_PATH}`, {
			method: "POST",
			headers: { ...authHeaders, "Content-Type": "application/json" },
			body: JSON.stringify({ text: "After abort", voice: "Hải Đăng" }),
		});
		assert.equal(afterAbort.status, 200);
		assert.equal(afterAbort.headers.get("Cache-Control"), "no-store, no-transform");
		await afterAbort.arrayBuffer();

		// 9. Dual-engine Content-Type negotiation (Edge MP3, bad HTML 502, empty MP3 502, X-Sample-Rate forward)
		const edgeMp3 = await fetch(`${origin}${VOICE_TTS_PATH}`, {
			method: "POST",
			headers: { ...authHeaders, "Content-Type": "application/json" },
			body: JSON.stringify({ text: "Xin chao Edge", voice: "edge-vi-nam-minh" }),
		});
		assert.equal(edgeMp3.status, 200);
		assert.equal(edgeMp3.headers.get("X-Audio-Format"), "encoded");
		assert.equal(await edgeMp3.text(), "EDGE_MP3_BYTES");

		const badHtml = await fetch(`${origin}${VOICE_TTS_PATH}`, {
			method: "POST",
			headers: { ...authHeaders, "Content-Type": "application/json" },
			body: JSON.stringify({ text: "Bad mime", voice: "bad-html" }),
		});
		assert.equal(badHtml.status, 502);

		const emptyMp3 = await fetch(`${origin}${VOICE_TTS_PATH}`, {
			method: "POST",
			headers: { ...authHeaders, "Content-Type": "application/json" },
			body: JSON.stringify({ text: "Empty audio", voice: "edge-empty" }),
		});
		assert.equal(emptyMp3.status, 502);

		const rate48k = await fetch(`${origin}${VOICE_TTS_PATH}`, {
			method: "POST",
			headers: { ...authHeaders, "Content-Type": "application/json" },
			body: JSON.stringify({ text: "48k pcm", voice: "rate-48k" }),
		});
		assert.equal(rate48k.status, 200);
		assert.equal(rate48k.headers.get("X-Audio-Format"), "pcm_s16le");
		assert.equal(rate48k.headers.get("X-Sample-Rate"), "48000");
		await rate48k.arrayBuffer();
	});

	it("reserves STT slot 2 for final transcriptions and skips overlapping partial=1 requests", async () => {
		let releaseFirstPartial: (() => void) | undefined;
		let firstPartialArrived: (() => void) | undefined;
		const firstPartialStarted = new Promise<void>((resolve) => {
			firstPartialArrived = resolve;
		});
		const seenPartials: boolean[] = [];

		mockUpstream = createServer((req, res) => {
			if (req.url === "/v1/audio/transcriptions" && req.method === "POST") {
				const chunks: Buffer[] = [];
				req.on("data", (c: Buffer) => chunks.push(c));
				req.on("end", () => {
					const body = Buffer.concat(chunks).toString("latin1");
					const isPartial = body.includes('name="partial"\r\n\r\n1');
					seenPartials.push(isPartial);
					if (isPartial && releaseFirstPartial === undefined) {
						releaseFirstPartial = () => {
							res.writeHead(200, { "Content-Type": "application/json" });
							res.end(JSON.stringify({ text: "Xin chao" }));
						};
						firstPartialArrived?.();
						return;
					}
					res.writeHead(200, { "Content-Type": "application/json" });
					res.end(JSON.stringify({ text: isPartial ? "partial-2" : "Xin chao Jarvis final" }));
				});
				return;
			}
			res.writeHead(200, { "Content-Type": "application/json" });
			res.end(JSON.stringify({ ok: true }));
		});
		await new Promise<void>((resolve) => mockUpstream!.listen(0, "127.0.0.1", () => resolve()));
		const mockPort = (mockUpstream.address() as AddressInfo).port;
		process.env.WORK_VOICE_STT_URL = `http://127.0.0.1:${mockPort}`;
		process.env.WORK_VOICE_STT_MODEL = "nativ-community/cohere-transcribe-2.0-8bit";

		server = await testServer({ plugins: [ROOT] }, context);
		const owner = await machineOwner(server, context);
		const issued = await server.host.root(
			async (ctx) =>
				(await ctx.get(SignIns, {})).issue(
					{
						person: owner.person,
						name: owner.name,
						provider: "test",
						subject: owner.person,
						label: "stt lane test",
						kind: "browser",
					},
					ctx,
				),
			context,
		);
		const origin = `http://127.0.0.1:${server.port}`;
		const authHeaders = { Authorization: `Bearer ${issued.token}`, Origin: origin, "Content-Type": "audio/wav" };
		const wav = encodeWav16kMono([new Float32Array(1600)], 16_000);

		const p1Promise = fetch(`${origin}${VOICE_STT_PATH}?lang=vi&partial=1`, {
			method: "POST",
			headers: authHeaders,
			body: wav.slice(),
		});
		await firstPartialStarted;

		const p2Res = await fetch(`${origin}${VOICE_STT_PATH}?lang=vi&partial=1`, {
			method: "POST",
			headers: authHeaders,
			body: wav.slice(),
		});
		assert.equal(p2Res.status, 200);
		assert.deepEqual(await p2Res.json(), { text: "", skipped: true });

		const finalRes = await fetch(`${origin}${VOICE_STT_PATH}?lang=vi&partial=2`, {
			method: "POST",
			headers: authHeaders,
			body: wav.slice(),
		});
		assert.equal(finalRes.status, 200);
		assert.deepEqual(await finalRes.json(), { text: "Xin chao Jarvis final" });

		releaseFirstPartial?.();
		const p1Res = await p1Promise;
		assert.equal(p1Res.status, 200);
		assert.deepEqual(await p1Res.json(), { text: "Xin chao" });
		assert.deepEqual(seenPartials, [true, false]);
	});

	it("forwards lang=auto to upstream STT, applies per-person glossary only to its owner, and accepts WAVs up to 6MB", async () => {
		const seenLanguages: string[] = [];
		mockUpstream = createServer((req, res) => {
			if (req.url === "/v1/audio/transcriptions" && req.method === "POST") {
				const chunks: Buffer[] = [];
				req.on("data", (c: Buffer) => chunks.push(c));
				req.on("end", () => {
					const body = Buffer.concat(chunks).toString("latin1");
					const match = body.match(/name="language"\r\n\r\n([^\r\n]+)/);
					seenLanguages.push(match?.[1] ?? "<none>");
					res.writeHead(200, { "Content-Type": "application/json" });
					res.end(JSON.stringify({ text: "Kiểm tra Play Drive trong bibrom browser" }));
				});
				return;
			}
			res.writeHead(200, { "Content-Type": "application/json" });
			res.end(JSON.stringify({ ok: true }));
		});
		await new Promise<void>((resolve) => mockUpstream!.listen(0, "127.0.0.1", () => resolve()));
		const mockPort = (mockUpstream.address() as AddressInfo).port;
		process.env.WORK_VOICE_STT_URL = `http://127.0.0.1:${mockPort}`;
		process.env.WORK_VOICE_STT_MODEL = "nativ-community/cohere-transcribe-2.0-8bit";

		server = await testServer({ plugins: [ROOT] }, context);
		const owner = await machineOwner(server, context);
		const spouse = await invitedPerson(server, { name: "Boorin", in: [], role: "viewer" }, context);

		// Configure owner-only personal glossary
		await (await server.client(owner, context)).root(async (ctx) => {
			const g = await ctx.get(VoiceGlossary, {});
			await g.set(
				{
					entries: [
						{ from: "Play Drive", to: "Playwright" },
						{ from: "bibrom browser", to: "pi-roam-browser" },
					],
				},
				ctx,
			);
		}, context);

		const [ownerToken, spouseToken] = await server.host.root(async (ctx) => {
			const signIns = await ctx.get(SignIns, {});
			const a = await signIns.issue(
				{ person: owner.person, name: owner.name, provider: "test", subject: owner.person, label: "owner", kind: "browser" },
				ctx,
			);
			const b = await signIns.issue(
				{ person: spouse.person, name: spouse.name, provider: "test", subject: spouse.person, label: "spouse", kind: "browser" },
				ctx,
			);
			return [a.token, b.token] as const;
		}, context);

		const origin = `http://127.0.0.1:${server.port}`;
		const wav = encodeWav16kMono([new Float32Array(1600)], 16_000);

		// 1. Owner gets lang=auto forwarded AND personal glossary applied
		const ownerRes = await fetch(`${origin}${VOICE_STT_PATH}?lang=auto`, {
			method: "POST",
			headers: { Authorization: `Bearer ${ownerToken}`, Origin: origin, "Content-Type": "audio/wav" },
			body: wav.slice(),
		});
		assert.equal(ownerRes.status, 200);
		assert.deepEqual(await ownerRes.json(), { text: "Kiểm tra Playwright trong pi-roam-browser" });

		// 2. Spouse does NOT get owner's replacements
		const spouseRes = await fetch(`${origin}${VOICE_STT_PATH}?lang=auto`, {
			method: "POST",
			headers: { Authorization: `Bearer ${spouseToken}`, Origin: origin, "Content-Type": "audio/wav" },
			body: wav.slice(),
		});
		assert.equal(spouseRes.status, 200);
		assert.deepEqual(await spouseRes.json(), { text: "Kiểm tra Play Drive trong bibrom browser" });
		assert.deepEqual(seenLanguages, ["auto", "auto"]);

		// 2b. Non-Cohere Whisper models omit `language` field on ?lang=auto so upstream auto-detects
		process.env.WORK_VOICE_STT_MODEL = "Systran/faster-whisper-small";
		const whisperAutoRes = await fetch(`${origin}${VOICE_STT_PATH}?lang=auto`, {
			method: "POST",
			headers: { Authorization: `Bearer ${spouseToken}`, Origin: origin, "Content-Type": "audio/wav" },
			body: wav.slice(),
		});
		assert.equal(whisperAutoRes.status, 200);
		assert.equal(seenLanguages.at(-1), "<none>", "stock Whisper must omit language field when lang=auto");
		process.env.WORK_VOICE_STT_MODEL = "nativ-community/cohere-transcribe-2.0-8bit";

		// 3. 4.5 MB WAV (~140s 16 kHz mono) succeeds under 6 MB limit; 6.2 MB fails with 413
		const largeWav = encodeWav16kMono([new Float32Array(2_250_000)], 16_000);
		assert.ok(largeWav.byteLength > 4 * 1024 * 1024 && largeWav.byteLength < 6 * 1024 * 1024);
		const largeRes = await fetch(`${origin}${VOICE_STT_PATH}?lang=auto`, {
			method: "POST",
			headers: { Authorization: `Bearer ${ownerToken}`, Origin: origin, "Content-Type": "audio/wav" },
			body: largeWav.slice(),
		});
		assert.equal(largeRes.status, 200);

		// Exceeding 6 MB Content-Length is rejected immediately with 413 by request.body(MAX_STT_UPLOAD_BYTES)
		const tooLargeStatus = await new Promise<number>((resolve, reject) => {
			const req = httpRequest(
				`${origin}${VOICE_STT_PATH}?lang=auto`,
				{
					method: "POST",
					headers: {
						Authorization: `Bearer ${ownerToken}`,
						Origin: origin,
						"Content-Type": "audio/wav",
						"Content-Length": String(6 * 1024 * 1024 + 1),
					},
				},
				(res) => {
					res.resume();
					req.destroy();
					resolve(res.statusCode ?? 0);
				},
			);
			req.on("error", reject);
			req.flushHeaders();
		});
		assert.equal(tooLargeStatus, 413);
	});
});
