import { existsSync, readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import type { Ctx, FacetSelf, PiRoamPrincipal } from "@earendil-works/pi-roam/v1";
import { Http, type HttpRequest, type HttpResponse } from "@earendil-works/pi-roam/v1/server";
import { VOICE_STT_PATH, VOICE_STATUS_PATH, VOICE_TTS_PATH } from "./contract.ts";
import { VoiceGlossaryStore } from "./store.ts";
import { applyVoiceGlossary, parseVoiceGlossaryJson } from "./voice-helpers.ts";

export type TtsProvider = "vieneu" | "openai";

export type VoiceServerConfig = {
	readonly tts?: {
		readonly provider: TtsProvider;
		readonly url: string;
		readonly model: string;
		readonly defaultVoice: string;
		readonly sampleRate: number;
	};
	readonly stt?: {
		readonly url: string;
		readonly model: string;
	};
};

const MAX_TTS_TEXT_CHARS = 1_000;
const MAX_TTS_RESPONSE_BYTES = 4 * 1024 * 1024;
const MAX_STT_UPLOAD_BYTES = 6 * 1024 * 1024;
const MAX_CONCURRENT_TTS = 2;
const MAX_CONCURRENT_STT = 2;
const VOICE_NAME_RE = /^[\p{L}\p{N} ._()-]{1,80}$/u;
const LOOPBACK_HOSTS = new Set(["127.0.0.1", "localhost", "::1", "[::1]"]);

/**
 * Strictly validates that an upstream voice service URL is loopback-only HTTP
 * with no embedded credentials or path/query smuggling (prevents SSRF).
 */
export function validateLoopbackBaseUrl(raw: string): string | undefined {
	let parsed: URL;
	try {
		parsed = new URL(raw.trim());
	} catch {
		return undefined;
	}
	if (parsed.protocol !== "http:") return undefined;
	if (parsed.username !== "" || parsed.password !== "") return undefined;
	if (!LOOPBACK_HOSTS.has(parsed.hostname.toLowerCase())) return undefined;
	if (parsed.search !== "" || parsed.hash !== "") return undefined;
	if (parsed.pathname !== "/" && parsed.pathname !== "") return undefined;
	return parsed.origin;
}

export function isSafeVoiceName(voice: string): boolean {
	return VOICE_NAME_RE.test(voice) && voice !== "." && !voice.includes("..");
}

type CachedConfig = {
	readonly path: string;
	readonly mtimeMs: number;
	readonly size: number;
	readonly config: VoiceServerConfig;
};

let cachedFileConfig: CachedConfig | undefined;

/**
 * Resolves the local voice config file path in priority order:
 * 1. `WORK_VOICE_CONFIG`
 * 2. `WORK_BOTS_VOICE_CONFIG`
 * 3. `~/.pi/work-voice.json` (when present)
 * 4. `~/.pi/work-bots-voice.json`
 */
export function resolveVoiceConfigPath(
	env: NodeJS.ProcessEnv = process.env,
	home: string = homedir(),
): string {
	const primaryEnv = env.WORK_VOICE_CONFIG?.trim();
	if (primaryEnv) return primaryEnv;
	const legacyEnv = env.WORK_BOTS_VOICE_CONFIG?.trim();
	if (legacyEnv) return legacyEnv;
	const primaryFile = join(home, ".pi", "work-voice.json");
	if (existsSync(primaryFile)) return primaryFile;
	return join(home, ".pi", "work-bots-voice.json");
}

function readConfigFile(filePath: string): VoiceServerConfig {
	try {
		const stat = statSync(filePath);
		if (
			cachedFileConfig?.path === filePath &&
			cachedFileConfig.mtimeMs === stat.mtimeMs &&
			cachedFileConfig.size === stat.size
		) {
			return cachedFileConfig.config;
		}
		const raw = JSON.parse(readFileSync(filePath, "utf8")) as Record<string, unknown>;
		const parsed = parseVoiceConfig(raw);
		cachedFileConfig = { path: filePath, mtimeMs: stat.mtimeMs, size: stat.size, config: parsed };
		return parsed;
	} catch {
		return {};
	}
}

function parseVoiceConfig(raw: Record<string, unknown>): VoiceServerConfig {
	let tts: VoiceServerConfig["tts"];
	if (raw.tts !== null && typeof raw.tts === "object") {
		const t = raw.tts as Record<string, unknown>;
		const origin = typeof t.url === "string" ? validateLoopbackBaseUrl(t.url) : undefined;
		const provider: TtsProvider = t.provider === "openai" ? "openai" : "vieneu";
		const model = typeof t.model === "string" && t.model.trim().length > 0 ? t.model.trim() : "vieneu-v3-turbo";
		const defaultVoice =
			typeof t.defaultVoice === "string" && isSafeVoiceName(t.defaultVoice.trim())
				? t.defaultVoice.trim()
				: "Hải Đăng";
		const sr =
			typeof t.sampleRate === "number" && [8000, 16000, 24000, 48000].includes(t.sampleRate) ? t.sampleRate : 24000;
		if (origin !== undefined) {
			tts = { provider, url: origin, model, defaultVoice, sampleRate: sr };
		}
	}

	let stt: VoiceServerConfig["stt"];
	if (raw.stt !== null && typeof raw.stt === "object") {
		const s = raw.stt as Record<string, unknown>;
		const origin = typeof s.url === "string" ? validateLoopbackBaseUrl(s.url) : undefined;
		const model =
			typeof s.model === "string" && s.model.trim().length > 0
				? s.model.trim()
				: "Systran/faster-whisper-small";
		if (origin !== undefined) {
			stt = { url: origin, model };
		}
	}

	return { ...(tts === undefined ? {} : { tts }), ...(stt === undefined ? {} : { stt }) };
}

export function loadVoiceConfig(
	env: NodeJS.ProcessEnv = process.env,
	home: string = homedir(),
): VoiceServerConfig {
	const filePath = resolveVoiceConfigPath(env, home);
	const fromFile = readConfigFile(filePath);

	const envTtsUrl = env.WORK_VOICE_TTS_URL ?? env.WORK_BOTS_TTS_URL;
	const envSttUrl = env.WORK_VOICE_STT_URL ?? env.WORK_BOTS_STT_URL;

	let tts = fromFile.tts;
	if (envTtsUrl !== undefined) {
		const origin = validateLoopbackBaseUrl(envTtsUrl);
		if (origin !== undefined) {
			const rawProvider = env.WORK_VOICE_TTS_PROVIDER ?? env.WORK_BOTS_TTS_PROVIDER;
			const provider: TtsProvider = rawProvider === "openai" ? "openai" : "vieneu";
			const rawModel = (env.WORK_VOICE_TTS_MODEL ?? env.WORK_BOTS_TTS_MODEL)?.trim();
			const model = rawModel || (provider === "vieneu" ? "vieneu-v3-turbo" : "tts-1");
			const rawVoice = (env.WORK_VOICE_TTS_VOICE ?? env.WORK_BOTS_TTS_VOICE)?.trim() || "Hải Đăng";
			const defaultVoice = isSafeVoiceName(rawVoice) ? rawVoice : "Hải Đăng";
			const parsedSr = Number(env.WORK_VOICE_TTS_SAMPLE_RATE ?? env.WORK_BOTS_TTS_SAMPLE_RATE ?? "24000");
			const sampleRate = [8000, 16000, 24000, 48000].includes(parsedSr) ? parsedSr : 24000;
			tts = { provider, url: origin, model, defaultVoice, sampleRate };
		} else {
			tts = undefined;
		}
	}

	let stt = fromFile.stt;
	if (envSttUrl !== undefined) {
		const origin = validateLoopbackBaseUrl(envSttUrl);
		if (origin !== undefined) {
			const model = (env.WORK_VOICE_STT_MODEL ?? env.WORK_BOTS_STT_MODEL)?.trim() || "Systran/faster-whisper-small";
			stt = { url: origin, model };
		} else {
			stt = undefined;
		}
	}

	return { ...(tts === undefined ? {} : { tts }), ...(stt === undefined ? {} : { stt }) };
}

function combinedSignal(ctx: Ctx, timeoutMs: number): AbortSignal {
	const signals: AbortSignal[] = [AbortSignal.timeout(timeoutMs)];
	const ctxSignal =
		(ctx as { readonly signal?: AbortSignal; readonly abortSignal?: AbortSignal }).signal ??
		(ctx as { readonly abortSignal?: AbortSignal }).abortSignal;
	if (ctxSignal !== undefined) signals.push(ctxSignal);
	return AbortSignal.any(signals);
}

async function readBoundedBytes(response: Response, maxBytes: number): Promise<Uint8Array | undefined> {
	const reader = response.body?.getReader();
	if (reader === undefined) return new Uint8Array(0);
	const chunks: Uint8Array[] = [];
	let total = 0;
	try {
		while (true) {
			const { done, value } = await reader.read();
			if (done) break;
			total += value.byteLength;
			if (total > maxBytes) {
				await reader.cancel();
				return undefined;
			}
			chunks.push(value);
		}
	} catch (error) {
		await reader.cancel().catch(() => {});
		throw error;
	}
	const out = new Uint8Array(total);
	let offset = 0;
	for (const chunk of chunks) {
		out.set(chunk, offset);
		offset += chunk.byteLength;
	}
	return out;
}

async function collectRequestBody(request: HttpRequest, limit: number): Promise<Uint8Array> {
	const chunks: Uint8Array[] = [];
	let total = 0;
	for await (const chunk of request.body(limit)) {
		chunks.push(chunk);
		total += chunk.byteLength;
	}
	const out = new Uint8Array(total);
	let offset = 0;
	for (const chunk of chunks) {
		out.set(chunk, offset);
		offset += chunk.byteLength;
	}
	return out;
}

function isRiffWave(bytes: Uint8Array): boolean {
	if (bytes.byteLength < 44) return false;
	return (
		bytes[0] === 0x52 &&
		bytes[1] === 0x49 &&
		bytes[2] === 0x46 &&
		bytes[3] === 0x46 &&
		bytes[8] === 0x57 &&
		bytes[9] === 0x41 &&
		bytes[10] === 0x56 &&
		bytes[11] === 0x45
	);
}

type VoiceInfo = { readonly id: string; readonly name: string; readonly description?: string };

function normalizeVoices(payload: unknown): readonly VoiceInfo[] {
	const list = Array.isArray(payload)
		? payload
		: payload !== null && typeof payload === "object"
			? ((payload as { data?: unknown; voices?: unknown }).data ??
				(payload as { voices?: unknown }).voices)
			: undefined;
	if (!Array.isArray(list)) return [];
	const out: VoiceInfo[] = [];
	for (const item of list) {
		if (typeof item === "string" && isSafeVoiceName(item)) {
			out.push({ id: item, name: item });
			continue;
		}
		if (item !== null && typeof item === "object") {
			const obj = item as Record<string, unknown>;
			const id = typeof obj.id === "string" ? obj.id : typeof obj.name === "string" ? obj.name : "";
			const name = typeof obj.name === "string" ? obj.name : id;
			if (!isSafeVoiceName(id)) continue;
			const description = typeof obj.description === "string" ? obj.description : undefined;
			out.push({ id, name, ...(description === undefined ? {} : { description }) });
		}
	}
	return out;
}

export function serveVoiceRoutes(self: FacetSelf): void {
	let inFlightTts = 0;
	let inFlightStt = 0;

	const handleStatus = async (_request: HttpRequest, ctx: Ctx): Promise<HttpResponse> => {
		if ((ctx.principal as PiRoamPrincipal | undefined)?.kind !== "person") {
			return { kind: "error", status: 403 };
		}
		const cfg = loadVoiceConfig();

		let ttsAvailable = false;
		let voices: readonly VoiceInfo[] = [];
		if (cfg.tts !== undefined) {
			try {
				const health = await fetch(`${cfg.tts.url}/health`, {
					redirect: "error",
					signal: combinedSignal(ctx, 3_000),
				});
				if (health.ok) {
					ttsAvailable = true;
					const vRes = await fetch(`${cfg.tts.url}/v1/voices`, {
						redirect: "error",
						signal: combinedSignal(ctx, 3_000),
					}).catch(() => undefined);
					if (vRes?.ok) {
						voices = normalizeVoices(await vRes.json().catch(() => []));
					}
				}
			} catch {
				ttsAvailable = false;
			}
		}

		let sttAvailable = false;
		if (cfg.stt !== undefined) {
			try {
				const health = await fetch(`${cfg.stt.url}/health`, {
					redirect: "error",
					signal: combinedSignal(ctx, 3_000),
				});
				sttAvailable = health.ok;
			} catch {
				sttAvailable = false;
			}
		}

		return {
			kind: "json",
			headers: { "Cache-Control": "no-store" },
			value: {
				tts: {
					available: ttsAvailable,
					provider: cfg.tts?.provider ?? null,
					defaultVoice: cfg.tts?.defaultVoice ?? "",
					voices: voices.map((v) => ({
						id: v.id,
						name: v.name,
						...(v.description === undefined ? {} : { description: v.description }),
					})),
				},
				stt: {
					available: sttAvailable,
					model: cfg.stt?.model ?? "",
				},
			},
		};
	};

	const handleTts = async (request: HttpRequest, ctx: Ctx): Promise<HttpResponse> => {
		if ((ctx.principal as PiRoamPrincipal | undefined)?.kind !== "person") {
			return { kind: "error", status: 403 };
		}
		const cfg = loadVoiceConfig().tts;
		if (cfg === undefined) {
			return { kind: "error", status: 503, message: "Local TTS is not configured" };
		}

		let body: unknown;
		try {
			body = await request.json(32 * 1024);
		} catch {
			return { kind: "error", status: 400, message: "Invalid JSON body" };
		}
		if (body === null || typeof body !== "object") {
			return { kind: "error", status: 400, message: "Invalid TTS payload" };
		}
		const rawText = (body as Record<string, unknown>).text;
		const rawVoice = (body as Record<string, unknown>).voice;
		const text = typeof rawText === "string" ? rawText.trim() : "";
		if (text.length === 0 || text.length > MAX_TTS_TEXT_CHARS) {
			return { kind: "error", status: 400, message: `text must be 1..${MAX_TTS_TEXT_CHARS} characters` };
		}
		const voice = typeof rawVoice === "string" && rawVoice.trim().length > 0 ? rawVoice.trim() : cfg.defaultVoice;
		if (!isSafeVoiceName(voice)) {
			return { kind: "error", status: 400, message: "Invalid voice name" };
		}

		if (inFlightTts >= MAX_CONCURRENT_TTS) {
			return { kind: "error", status: 429, message: "TTS queue busy" };
		}
		inFlightTts += 1;
		const upstreamAbort = new AbortController();
		const timeoutSignal = AbortSignal.timeout(30_000);
		const signals: AbortSignal[] = [upstreamAbort.signal, timeoutSignal];
		const ctxSignal =
			(ctx as { readonly signal?: AbortSignal; readonly abortSignal?: AbortSignal }).signal ??
			(ctx as { readonly abortSignal?: AbortSignal }).abortSignal;
		if (ctxSignal !== undefined) signals.push(ctxSignal);
		const combined = AbortSignal.any(signals);

		let cleaned = false;
		let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
		const cleanup = () => {
			if (cleaned) return;
			cleaned = true;
			combined.removeEventListener("abort", cleanup);
			const activeReader = reader;
			reader = undefined;
			if (activeReader !== undefined) {
				void activeReader.cancel().catch(() => {});
			}
			upstreamAbort.abort();
			inFlightTts = Math.max(0, inFlightTts - 1);
		};
		combined.addEventListener("abort", cleanup, { once: true });

		try {
			const payload =
				cfg.provider === "vieneu"
					? {
							model: cfg.model,
							voice,
							input: text,
							response_format: "pcm",
							sample_rate: cfg.sampleRate,
						}
					: {
							model: cfg.model,
							voice,
							input: text,
							response_format: "mp3",
						};

			const upstream = await fetch(`${cfg.url}/v1/audio/speech`, {
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify(payload),
				redirect: "error",
				signal: combined,
			});
			if (!upstream.ok) {
				cleanup();
				return { kind: "error", status: 502, message: `Upstream TTS failed (${upstream.status})` };
			}
			if (combined.aborted) {
				cleanup();
				return { kind: "error", status: 499, message: "TTS request aborted" };
			}
			if (cfg.provider === "vieneu") {
				const baseMime = (upstream.headers.get("content-type") ?? "").split(";")[0]?.trim().toLowerCase() ?? "";

				// Dual-engine loopback server returns audio/mpeg for Edge Neural voices
				if (baseMime === "audio/mpeg") {
					const audio = await readBoundedBytes(upstream, MAX_TTS_RESPONSE_BYTES);
					cleanup();
					if (audio === undefined || audio.byteLength === 0) {
						return { kind: "error", status: 502, message: "Upstream TTS returned empty or oversized audio" };
					}
					return {
						kind: "bytes",
						mime: "audio/mpeg",
						headers: {
							"X-Audio-Format": "encoded",
							"Cache-Control": "no-store",
						},
						size: audio.byteLength,
						read: async (offset, length) => audio.slice(offset, offset + length),
					};
				}

				if (baseMime !== "audio/pcm" && baseMime !== "application/octet-stream") {
					cleanup();
					return { kind: "error", status: 502, message: "Unexpected upstream TTS content type" };
				}
				if (upstream.body === null) {
					cleanup();
					return { kind: "error", status: 502, message: "Upstream TTS returned empty stream" };
				}

				const upstreamSr = Number(upstream.headers.get("x-sample-rate") ?? "");
				const outSampleRate = [8000, 16000, 24000, 48000].includes(upstreamSr) ? upstreamSr : cfg.sampleRate;
				reader = upstream.body.getReader();
				let totalBytes = 0;
				return {
					kind: "bytes",
					mime: "application/octet-stream",
					headers: {
						"X-Audio-Format": "pcm_s16le",
						"X-Sample-Rate": String(outSampleRate),
						"Cache-Control": "no-store, no-transform",
						"X-Accel-Buffering": "no",
					},
					read: async () => {
						if (cleaned || reader === undefined) return new Uint8Array(0);
						try {
							while (true) {
								const { done, value } = await reader.read();
								if (done) {
									cleanup();
									return new Uint8Array(0);
								}
								if (value === undefined || value.byteLength === 0) continue;
								totalBytes += value.byteLength;
								if (totalBytes > MAX_TTS_RESPONSE_BYTES) {
									cleanup();
									throw new Error("Upstream TTS response exceeded limit");
								}
								return value;
							}
						} catch (error) {
							cleanup();
							throw error;
						}
					},
				};
			}

			const audio = await readBoundedBytes(upstream, MAX_TTS_RESPONSE_BYTES);
			cleanup();
			if (audio === undefined || audio.byteLength === 0) {
				return { kind: "error", status: 502, message: "Upstream TTS returned empty or oversized audio" };
			}
			return {
				kind: "bytes",
				mime: "audio/mpeg",
				headers: {
					"X-Audio-Format": "encoded",
					"Cache-Control": "no-store",
				},
				size: audio.byteLength,
				read: async (offset, length) => audio.slice(offset, offset + length),
			};
		} catch {
			cleanup();
			return { kind: "error", status: 502, message: "Local TTS unreachable" };
		}
	};

	const handleStt = async (request: HttpRequest, ctx: Ctx): Promise<HttpResponse> => {
		const principal = ctx.principal as PiRoamPrincipal | undefined;
		if (principal?.kind !== "person") {
			return { kind: "error", status: 403 };
		}
		const cfg = loadVoiceConfig().stt;
		if (cfg === undefined) {
			return { kind: "error", status: 503, message: "Local STT is not configured" };
		}

		let wav: Uint8Array;
		try {
			wav = await collectRequestBody(request, MAX_STT_UPLOAD_BYTES);
		} catch {
			return { kind: "error", status: 413, message: "Audio upload too large or malformed" };
		}
		if (!isRiffWave(wav)) {
			return { kind: "error", status: 400, message: "Expected RIFF WAVE audio" };
		}

		const langParam = request.query.get("lang")?.trim().toLowerCase();
		const language = langParam === "auto" || langParam === "en" || langParam === "vi" ? langParam : undefined;
		const isPartial = request.query.get("partial") === "1";

		// Reserve slot 2 exclusively for final transcriptions so rolling partials never 429 a final turn.
		if (isPartial && inFlightStt > 0) {
			return {
				kind: "json",
				headers: { "Cache-Control": "no-store" },
				value: { text: "", skipped: true },
			};
		}
		if (inFlightStt >= MAX_CONCURRENT_STT) {
			return { kind: "error", status: 429, message: "STT queue busy" };
		}
		inFlightStt += 1;
		try {
			const form = new FormData();
			form.append("file", new Blob([wav.slice()], { type: "audio/wav" }), "audio.wav");
			form.append("model", cfg.model);
			form.append("vad_filter", "true");
			form.append("temperature", "0");
			// Cohere Transcribe 2.0 expects explicit language="auto"; Whisper upstreams auto-detect when language is omitted.
			if (language !== undefined && (language !== "auto" || /cohere/i.test(cfg.model))) {
				form.append("language", language);
			}
			if (isPartial) form.append("partial", "1");

			const upstream = await fetch(`${cfg.url}/v1/audio/transcriptions`, {
				method: "POST",
				body: form,
				redirect: "error",
				signal: combinedSignal(ctx, isPartial ? 10_000 : 45_000),
			});
			if (!upstream.ok) {
				return { kind: "error", status: 502, message: `Upstream STT failed (${upstream.status})` };
			}
			const parsed = (await upstream.json()) as { readonly text?: unknown; readonly skipped?: unknown };
			if (parsed.skipped === true) {
				return {
					kind: "json",
					headers: { "Cache-Control": "no-store" },
					value: { text: "", skipped: true },
				};
			}
			let text = typeof parsed.text === "string" ? parsed.text.trim() : "";
			if (text.length > 0) {
				try {
					const glossaryStore = await ctx.get(VoiceGlossaryStore, {});
					const rawGlossary = await glossaryStore.read({ person: principal.person }, ctx);
					const entries = parseVoiceGlossaryJson(rawGlossary);
					if (entries.length > 0) {
						text = applyVoiceGlossary(text, entries);
					}
				} catch {
					// Keep raw transcription if personal glossary read fails.
				}
			}
			return {
				kind: "json",
				headers: { "Cache-Control": "no-store" },
				value: { text },
			};
		} catch {
			return { kind: "error", status: 502, message: "Local STT unreachable" };
		} finally {
			inFlightStt = Math.max(0, inFlightStt - 1);
		}
	};

	self.contribute(Http, {
		routes: {
			[`GET ${VOICE_STATUS_PATH}`]: { handler: handleStatus },
			[`POST ${VOICE_TTS_PATH}`]: { handler: handleTts },
			[`POST ${VOICE_STT_PATH}`]: { handler: handleStt },
		},
	});
}
