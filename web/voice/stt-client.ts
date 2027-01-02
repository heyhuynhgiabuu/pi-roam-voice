import { VOICE_STT_PATH } from "../../contract.ts";
import { resolveSttLang, tailChunks, type VoiceLang } from "../../voice-helpers.ts";
import { resampleToWav16k } from "./resampler.ts";

export const PARTIAL_TIMEOUT_MS = 8_000;
export const PARTIAL_WINDOW_SEC = 10;
export const FINAL_TIMEOUT_MS = 45_000;

export type PartialSttResult =
	| { readonly kind: "text"; readonly text: string }
	| { readonly kind: "skipped" }
	| { readonly kind: "aborted" }
	| { readonly kind: "error" };

export type FinalSttResult =
	| { readonly kind: "text"; readonly text: string }
	| { readonly kind: "aborted" }
	| { readonly kind: "timeout" }
	| { readonly kind: "error"; readonly message: string };

/** Encodes the trailing audio window with `Pcm16kResampler` and fires one bounded `?partial=1` STT fetch. */
export async function requestPartialStt(opts: {
	readonly chunks: readonly Float32Array[];
	readonly sampleRate: number;
	readonly lang: VoiceLang;
	readonly controller: AbortController;
	readonly fetchFn: typeof fetch;
	readonly headers: Record<string, string>;
	readonly timeoutMs?: number;
	readonly windowSec?: number;
}): Promise<PartialSttResult> {
	const {
		chunks,
		sampleRate,
		lang,
		controller,
		fetchFn,
		headers,
		timeoutMs = PARTIAL_TIMEOUT_MS,
		windowSec = PARTIAL_WINDOW_SEC,
	} = opts;
	const clipped = tailChunks(chunks, sampleRate, windowSec);
	const wav = resampleToWav16k(clipped, sampleRate);
	const langCode = resolveSttLang(lang);
	const timeout = setTimeout(() => controller.abort(), timeoutMs);

	try {
		const res = await fetchFn(`${VOICE_STT_PATH}?lang=${encodeURIComponent(langCode)}&partial=1`, {
			method: "POST",
			headers: { ...headers, "Content-Type": "audio/wav" },
			body: wav.slice(),
			signal: controller.signal,
		});
		if (controller.signal.aborted) return { kind: "aborted" };
		if (!res.ok) return { kind: "error" };
		const data = (await res.json()) as { readonly text?: unknown; readonly skipped?: unknown };
		if (controller.signal.aborted) return { kind: "aborted" };
		if (data.skipped === true) return { kind: "skipped" };
		return { kind: "text", text: typeof data.text === "string" ? data.text.trim() : "" };
	} catch {
		return controller.signal.aborted ? { kind: "aborted" } : { kind: "error" };
	} finally {
		clearTimeout(timeout);
	}
}

/** Sends a pre-encoded 16 kHz mono WAV buffer as an authoritative final STT request. */
export async function requestFinalSttWav(opts: {
	readonly wav: Uint8Array;
	readonly lang: VoiceLang;
	readonly controller: AbortController;
	readonly fetchFn: typeof fetch;
	readonly headers: Record<string, string>;
	readonly timeoutMs?: number;
}): Promise<FinalSttResult> {
	const { wav, lang, controller, fetchFn, headers, timeoutMs = FINAL_TIMEOUT_MS } = opts;
	const langCode = resolveSttLang(lang);
	let timedOut = false;
	const timeout = setTimeout(() => {
		timedOut = true;
		controller.abort();
	}, timeoutMs);

	try {
		if (timedOut) return { kind: "timeout" };
		if (controller.signal.aborted) return { kind: "aborted" };

		const res = await fetchFn(`${VOICE_STT_PATH}?lang=${encodeURIComponent(langCode)}`, {
			method: "POST",
			headers: { ...headers, "Content-Type": "audio/wav" },
			body: wav.slice(),
			signal: controller.signal,
		});
		if (timedOut) return { kind: "timeout" };
		if (controller.signal.aborted) return { kind: "aborted" };
		if (!res.ok) return { kind: "error", message: `Local STT failed (${res.status})` };

		const data = (await res.json()) as { readonly text?: unknown };
		if (timedOut) return { kind: "timeout" };
		if (controller.signal.aborted) return { kind: "aborted" };
		return { kind: "text", text: typeof data.text === "string" ? data.text.trim() : "" };
	} catch (err) {
		if (timedOut) return { kind: "timeout" };
		if (controller.signal.aborted || (err as { readonly name?: string })?.name === "AbortError") {
			return { kind: "aborted" };
		}
		return { kind: "error", message: err instanceof Error ? err.message : "Local STT failed" };
	} finally {
		clearTimeout(timeout);
	}
}

/** Encodes a full utterance with `Pcm16kResampler` and sends an authoritative final STT request. */
export async function requestFinalStt(opts: {
	readonly chunks: readonly Float32Array[];
	readonly sampleRate: number;
	readonly lang: VoiceLang;
	readonly controller: AbortController;
	readonly fetchFn: typeof fetch;
	readonly headers: Record<string, string>;
	readonly timeoutMs?: number;
}): Promise<FinalSttResult> {
	const { chunks, sampleRate, lang, controller, fetchFn, headers, timeoutMs = FINAL_TIMEOUT_MS } = opts;
	if (controller.signal.aborted) return { kind: "aborted" };
	const wav = resampleToWav16k(chunks, sampleRate);
	return requestFinalSttWav({ wav, lang, controller, fetchFn, headers, timeoutMs });
}
