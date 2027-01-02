import { drawnInput, inputAuthor, saidParts } from "@earendil-works/pi-roam/v1/harness";

export type VoicePhase = "idle" | "listening" | "thinking" | "speaking";
export type VoiceLang = "auto" | "vi-VN" | "en-US";

/** Resolves a `VoiceLang` preference to the STT query code (`"auto"` passes through to multilingual models like Cohere 2.0). */
export function resolveSttLang(lang: VoiceLang): "auto" | "vi" | "en" {
	if (lang === "en-US") return "en";
	if (lang === "vi-VN") return "vi";
	return "auto";
}

/** Resolves a `VoiceLang` preference to a valid BCP-47 tag for browser Web Speech & speechSynthesis. */
export function resolveSpeechLang(lang: VoiceLang): "vi-VN" | "en-US" {
	return lang === "en-US" ? "en-US" : "vi-VN";
}

type AssistantContentPart = {
	readonly type?: unknown;
	readonly text?: unknown;
};

type AssistantModelMessage = {
	readonly role?: unknown;
	readonly stopReason?: unknown;
	readonly timestamp?: unknown;
	readonly content?: readonly AssistantContentPart[];
};

type ConversationEntryLike = {
	readonly kind?: unknown;
	readonly model?: readonly AssistantModelMessage[];
};

/**
 * Extracts the newest completed assistant text reply from an `AgentConversation.entries` page.
 * Mirrors `plugins/sessions/session-control.ts:finalAnswer` and scans from the end because
 * `entries({ order: "descending" })` returns items oldest-first.
 */
export function latestFinalAssistantReply(
	items: readonly unknown[],
): { readonly text: string; readonly at: number } | undefined {
	for (let i = items.length - 1; i >= 0; i--) {
		const raw = items[i];
		if (raw === null || typeof raw !== "object") continue;
		const entry = raw as ConversationEntryLike;
		if (entry.kind !== "pi.assistant") continue;
		const message = entry.model?.[0];
		if (message?.role !== "assistant" || message.stopReason !== "stop") continue;
		if (!Array.isArray(message.content)) continue;
		const text = message.content
			.flatMap((part) => (part?.type === "text" && typeof part.text === "string" ? [part.text] : []))
			.join("")
			.trim();
		if (text.length === 0) continue;
		const at = typeof message.timestamp === "number" && Number.isFinite(message.timestamp) ? message.timestamp : 0;
		return { text, at };
	}
	return undefined;
}

/**
 * Converts a markdown assistant reply into clean spoken prose for TTS / `speechSynthesis`.
 */
export function stripMarkdownForSpeech(markdown: string): string {
	return markdown
		.replace(/```[\s\S]*?```/g, " Code block omitted. ")
		.replace(/`([^`]+)`/g, "$1")
		.replace(/!\[([^\]]*)\]\([^)]+\)/g, "$1")
		.replace(/\[([^\]]+)\]\([^)]+\)/g, "$1")
		.replace(/https?:\/\/\S+/g, "")
		.replace(/^\s{0,3}#{1,6}\s+/gm, "")
		.replace(/^\s*>\s?/gm, "")
		.replace(/^\s*[-*+]\s+/gm, "")
		.replace(/^\s*\d+\.\s+/gm, "")
		.replace(/^\s*\|?[-:\s|]+\|?\s*$/gm, " ")
		.replace(/\|/g, ", ")
		.replace(/(\*\*|__|\*|_|~~)/g, "")
		.replace(/[ \t]+/g, " ")
		.replace(/\n{2,}/g, "\n")
		.trim();
}

/**
 * Splits clean spoken text into short chunks (`<= maxLen`) along sentence/paragraph boundaries
 * to prevent Safari/Chrome `speechSynthesis` stalls on long utterances.
 */
export function chunkSpeechText(text: string, maxLen = 200): readonly string[] {
	const clean = text.trim();
	if (clean.length === 0) return [];
	if (clean.length <= maxLen) return [clean];

	const chunks: string[] = [];
	const paragraphs = clean
		.split(/\n+/)
		.map((p) => p.trim())
		.filter((p) => p.length > 0);

	for (const para of paragraphs) {
		if (para.length <= maxLen) {
			chunks.push(para);
			continue;
		}
		let rest = para;
		while (rest.length > maxLen) {
			const slice = rest.slice(0, maxLen + 1);
			let splitAt = -1;
			for (const sep of [". ", "! ", "? ", "; ", ", "]) {
				const idx = slice.lastIndexOf(sep);
				if (idx >= Math.floor(maxLen * 0.4)) {
					splitAt = Math.max(splitAt, idx + 1);
				}
			}
			if (splitAt === -1) {
				const spaceIdx = slice.lastIndexOf(" ");
				splitAt = spaceIdx >= Math.floor(maxLen * 0.4) ? spaceIdx : maxLen;
			}
			const head = rest.slice(0, splitAt).trim();
			if (head.length > 0) chunks.push(head);
			rest = rest.slice(splitAt).trim();
		}
		if (rest.length > 0) chunks.push(rest);
	}

	return chunks;
}

/**
 * Converts little-endian signed 16-bit PCM bytes into normalized Float32 audio samples `[-1, 1]`.
 * Clamps odd trailing byte lengths safely.
 */
export function pcm16ToFloat32(bytes: Uint8Array): Float32Array {
	const count = Math.floor(bytes.byteLength / 2);
	const out = new Float32Array(count);
	const view = new DataView(bytes.buffer, bytes.byteOffset, count * 2);
	for (let i = 0; i < count; i++) {
		out[i] = view.getInt16(i * 2, true) / 32768;
	}
	return out;
}

/**
 * Downsamples mono Float32 PCM chunks from `inputSampleRate` to 16 kHz mono s16le WAV
 * with a valid 44-byte RIFF/WAVE header.
 */
export function encodeWav16kMono(chunks: readonly Float32Array[], inputSampleRate: number): Uint8Array {
	const targetRate = 16_000;
	let totalInput = 0;
	for (const c of chunks) totalInput += c.length;
	const merged = new Float32Array(totalInput);
	let pos = 0;
	for (const c of chunks) {
		merged.set(c, pos);
		pos += c.length;
	}

	const ratio = inputSampleRate > 0 ? inputSampleRate / targetRate : 1;
	const outLen = Math.max(0, Math.floor(totalInput / ratio));
	const dataBytes = outLen * 2;
	const buffer = new ArrayBuffer(44 + dataBytes);
	const view = new DataView(buffer);

	// RIFF header
	view.setUint32(0, 0x52494646, false); // "RIFF"
	view.setUint32(4, 36 + dataBytes, true);
	view.setUint32(8, 0x57415645, false); // "WAVE"
	// fmt chunk
	view.setUint32(12, 0x666d7420, false); // "fmt "
	view.setUint32(16, 16, true);
	view.setUint16(20, 1, true); // PCM
	view.setUint16(22, 1, true); // mono
	view.setUint32(24, targetRate, true);
	view.setUint32(28, targetRate * 2, true);
	view.setUint16(32, 2, true);
	view.setUint16(34, 16, true);
	// data chunk
	view.setUint32(36, 0x64617461, false); // "data"
	view.setUint32(40, dataBytes, true);

	for (let i = 0; i < outLen; i++) {
		let sample = 0;
		if (totalInput > 0) {
			const start = Math.floor(i * ratio);
			const end = Math.min(totalInput, Math.max(start + 1, Math.ceil((i + 1) * ratio)));
			let sum = 0;
			for (let j = start; j < end; j++) sum += merged[j]!;
			sample = sum / (end - start);
		}
		const clamped = Math.max(-1, Math.min(1, sample));
		view.setInt16(44 + i * 2, clamped < 0 ? Math.round(clamped * 32768) : Math.round(clamped * 32767), true);
	}
	return new Uint8Array(buffer);
}

/**
 * Splits incoming PCM s16le bytes into an even-length chunk plus an optional 1-byte carryover
 * so TCP/HTTP chunk boundaries splitting a 16-bit sample never corrupt audio into static.
 */
export function splitEvenPcmBytes(
	chunk: Uint8Array,
	pendingByte: Uint8Array | null,
): { readonly even: Uint8Array; readonly pendingByte: Uint8Array | null } {
	const merged =
		pendingByte !== null && pendingByte.byteLength > 0
			? (() => {
					const out = new Uint8Array(pendingByte.byteLength + chunk.byteLength);
					out.set(pendingByte, 0);
					out.set(chunk, pendingByte.byteLength);
					return out;
				})()
			: chunk;

	if (merged.byteLength < 2) {
		return { even: new Uint8Array(0), pendingByte: merged.byteLength === 1 ? merged.slice() : null };
	}
	if (merged.byteLength % 2 === 1) {
		return {
			even: merged.subarray(0, merged.byteLength - 1),
			pendingByte: merged.slice(merged.byteLength - 1),
		};
	}
	return { even: merged, pendingByte: null };
}

export type CommittedAssistantEntry = {
	readonly id: number;
	readonly text: string;
	readonly stopReason: string;
};

export type CommittedUserEntry = {
	readonly id: number;
	readonly text: string;
};

export type LiveAssistantGeneration = {
	readonly key: string;
	readonly attempt: number;
	readonly text: string;
	readonly closed: boolean;
};

export type ActiveToolSlot = {
	readonly callId: string;
	readonly name: string;
	readonly status: "pending" | "running" | "sleeping" | "waiting";
	readonly nested: boolean;
};

export type LiveAssistantSnapshot = {
	readonly committed: readonly CommittedAssistantEntry[];
	readonly committedUsers: readonly CommittedUserEntry[];
	readonly maxEntryId: number;
	readonly runTaskId: string | undefined;
	readonly runFirst: number | undefined;
	readonly runTurns: number | undefined;
	readonly runKey: string | undefined;
	readonly live: LiveAssistantGeneration | undefined;
	readonly busy: boolean;
	readonly working: boolean;
	readonly activeTools: readonly ActiveToolSlot[];
};

function extractAssistantText(message: AssistantModelMessage | undefined): {
	readonly text: string;
	readonly closed: boolean;
} {
	if (message?.role !== "assistant" || !Array.isArray(message.content)) {
		return { text: "", closed: false };
	}
	const textParts = message.content.flatMap((part) =>
		part?.type === "text" && typeof part.text === "string" ? [part.text] : [],
	);
	const lastType = message.content.at(-1)?.type;
	return {
		text: textParts.join("\n"),
		closed: textParts.length > 0 && lastType !== "text",
	};
}

/**
 * Extracts committed assistant & human-user entries and the currently streaming generation from
 * an `AgentConversation.can.read.view` snapshot.
 */
export function extractLiveAssistantSnapshot(view: unknown): LiveAssistantSnapshot {
	if (view === null || typeof view !== "object") {
		return {
			committed: [],
			committedUsers: [],
			maxEntryId: -1,
			runTaskId: undefined,
			runFirst: undefined,
			runTurns: undefined,
			runKey: undefined,
			live: undefined,
			busy: false,
			working: false,
			activeTools: [],
		};
	}
	const v = view as {
		readonly entries?: readonly {
			readonly id?: unknown;
			readonly kind?: unknown;
			readonly data?: unknown;
			readonly model?: readonly AssistantModelMessage[];
		}[];
		readonly docs?: Readonly<
			Record<
				string,
				{
					readonly run?: { readonly taskId?: unknown; readonly first?: unknown; readonly turns?: unknown } | unknown;
					readonly tools?: readonly (
						| {
								readonly callId?: unknown;
								readonly name?: unknown;
								readonly status?: unknown;
								readonly unoffered?: unknown;
						  }
						| null
						| undefined
					)[];
					readonly nestedTools?: readonly (
						| {
								readonly callId?: unknown;
								readonly name?: unknown;
								readonly status?: unknown;
						  }
						| null
						| undefined
					)[];
					readonly generation?: {
						readonly attempt?: unknown;
						readonly message?: AssistantModelMessage;
					};
				}
			>
		>;
	};

	const committed: CommittedAssistantEntry[] = [];
	const committedUsers: CommittedUserEntry[] = [];
	let maxEntryId = -1;

	if (Array.isArray(v.entries)) {
		for (const entry of v.entries) {
			if (typeof entry?.id === "number") {
				maxEntryId = Math.max(maxEntryId, entry.id);
			}
			const msg = entry?.model?.[0];
			if (typeof entry?.id !== "number") continue;

			if (msg?.role === "assistant") {
				const { text } = extractAssistantText(msg);
				const stopReason = typeof msg.stopReason === "string" ? msg.stopReason : "";
				committed.push({ id: entry.id, text, stopReason });
				continue;
			}

			if (msg?.role === "user" && Array.isArray(msg.content) && typeof entry.kind === "string") {
				const harnessEntry = { kind: entry.kind, data: entry.data };
				if (inputAuthor(harnessEntry)?.kind === "person" && drawnInput(harnessEntry) === undefined) {
					const userParts = saidParts(
						msg.content as readonly { readonly type?: unknown; readonly text?: unknown }[],
						harnessEntry,
					);
					const text = userParts
						.flatMap((part) => (part?.type === "text" && typeof part.text === "string" ? [part.text] : []))
						.join("\n")
						.trim();
					if (text.length > 0) {
						committedUsers.push({ id: entry.id, text });
					}
				}
			}
		}
	}

	let live: LiveAssistantGeneration | undefined;
	const liveDoc = v.docs?.["pi.live"];
	const runObj =
		liveDoc?.run !== null && typeof liveDoc?.run === "object"
			? (liveDoc.run as { readonly taskId?: unknown; readonly first?: unknown; readonly turns?: unknown })
			: undefined;
	const rawTaskId = runObj?.taskId;
	const taskId =
		typeof rawTaskId === "number" && Number.isFinite(rawTaskId)
			? String(rawTaskId)
			: typeof rawTaskId === "string" && rawTaskId.length > 0
				? rawTaskId
				: "run";
	const gen = liveDoc?.generation;
	if (gen?.message?.role === "assistant") {
		const { text, closed } = extractAssistantText(gen.message);
		const attempt = typeof gen.attempt === "number" ? gen.attempt : 0;
		live = { key: `${taskId}:${attempt}`, attempt, text, closed };
	}
	const busy = Boolean(liveDoc?.run);
	const runTaskId = busy ? taskId : undefined;
	const runFirst =
		busy && typeof runObj?.first === "number" && Number.isFinite(runObj.first) ? runObj.first : undefined;
	const runTurns =
		busy && typeof runObj?.turns === "number" && Number.isFinite(runObj.turns) ? runObj.turns : undefined;
	const runKey = !busy ? undefined : runFirst !== undefined ? `first:${runFirst}` : `task:${taskId}`;

	const activeTools: ActiveToolSlot[] = [];
	const pushSlot = (
		slot:
			| { readonly callId?: unknown; readonly name?: unknown; readonly status?: unknown; readonly unoffered?: unknown }
			| null
			| undefined,
		nested: boolean,
	) => {
		if (slot === null || slot === undefined || typeof slot !== "object" || slot.unoffered === true) return;
		const status = slot.status;
		if (status !== "pending" && status !== "running" && status !== "sleeping" && status !== "waiting") return;
		const callId =
			typeof slot.callId === "string" && slot.callId.length > 0 ? slot.callId : `tool-${activeTools.length}`;
		const name = typeof slot.name === "string" ? slot.name : "";
		activeTools.push({ callId, name, status, nested });
	};
	if (Array.isArray(liveDoc?.tools)) {
		for (const slot of liveDoc.tools) pushSlot(slot, false);
	}
	if (Array.isArray(liveDoc?.nestedTools)) {
		for (const slot of liveDoc.nestedTools) pushSlot(slot, true);
	}
	const working = activeTools.length > 0;
	return {
		committed,
		committedUsers,
		maxEntryId,
		runTaskId,
		runFirst,
		runTurns,
		runKey,
		live,
		busy,
		working,
		activeTools,
	};
}

export type ToolActivityCategory = "search" | "read" | "run" | "research" | "waiting" | "general";

export type ToolActivitySummary = {
	readonly category: ToolActivityCategory;
	readonly label: string;
	readonly count: number;
	readonly shouldNarrate: boolean;
};

function toolCategoryForName(name: string): Exclude<ToolActivityCategory, "waiting"> {
	if (/subagent|research|explore|agent|plan|delegate|swarm/i.test(name)) return "research";
	if (/web|fetch|browse|http|curl|url|google/i.test(name)) return "search";
	if (/read|grep|find|glob|ls|list|file|view|diff|git|inspect/i.test(name)) return "read";
	if (/search|query/i.test(name)) return "search";
	if (/bash|exec|shell|term|run|test|build|cmd|command/i.test(name)) return "run";
	return "general";
}

/**
 * Classifies live tool slots into a compact human-readable label and whether spoken progress
 * narration is appropriate (never narrates parked `"waiting"`/`"sleeping"` slots as searching).
 */
export function classifyToolActivity(
	tools: readonly ActiveToolSlot[],
	lang: VoiceLang,
): ToolActivitySummary | undefined {
	if (tools.length === 0) return undefined;
	const en = lang === "en-US";
	const running = tools.filter((t) => t.status === "running" || t.status === "pending");
	if (running.length === 0) {
		return {
			category: "waiting",
			label: en ? "Waiting for input…" : "Đang chờ xác nhận…",
			count: tools.length,
			shouldNarrate: false,
		};
	}

	// Prefer the newest active nested leaf tool for the visible label.
	const leaf = [...running].reverse().find((t) => t.nested) ?? running.at(-1)!;
	const category = toolCategoryForName(leaf.name);
	const labels: Record<Exclude<ToolActivityCategory, "waiting">, readonly [string, string]> = {
		search: ["Đang tìm kiếm web…", "Searching the web…"],
		research: ["Đang nghiên cứu sâu…", "Researching…"],
		run: ["Đang chạy lệnh kiểm tra…", "Running checks…"],
		read: ["Đang xem mã nguồn…", "Checking files…"],
		general: ["Đang xử lý…", "Working…"],
	};
	return {
		category,
		label: labels[category][en ? 1 : 0],
		count: running.length,
		shouldNarrate: true,
	};
}

/** Varied, short spoken filler phrases while the agent executes tools/research silently. */
export function toolProgressPhrase(
	category: Exclude<ToolActivityCategory, "waiting">,
	lang: VoiceLang,
	checkInIndex: number,
): string {
	const en = lang === "en-US";
	if (checkInIndex <= 0) {
		switch (category) {
			case "search":
				return en ? "One sec, searching for that now." : "Đợi xíu nhé, đang tìm thông tin này.";
			case "research":
				return en ? "Give me a moment, digging into this." : "Đợi một chút nhé, đang nghiên cứu sâu phần này.";
			case "run":
				return en ? "One sec, running that check." : "Đợi xíu nhé, đang chạy kiểm tra.";
			case "read":
				return en ? "One moment, checking the files." : "Đợi xíu, đang xem qua mã nguồn.";
			default:
				return en ? "One moment, working on it." : "Đợi xíu nhé, đang xử lý.";
		}
	}
	const followUps = en
		? ["Still looking into this, almost there.", "Still wrapping up the details, hang on."]
		: ["Vẫn đang tìm thêm chi tiết, sắp xong rồi.", "Vẫn đang xử lý tiếp, đợi thêm chút nhé."];
	return followUps[(checkInIndex - 1) % followUps.length]!;
}

/**
 * Incrementally extracts completed sentences from raw markdown text starting at `spokenOffset`.
 * Operates on raw offsets so closing markdown delimiters never shift earlier cursors,
 * and avoids splitting inside fenced code blocks, unclosed links, decimals, or list numbers.
 */
export function extractReadySentences(
	rawText: string,
	spokenOffset: number,
	flushRemainder: boolean,
	opts?: { readonly earlyFirstClause?: boolean },
): { readonly sentences: readonly string[]; readonly nextOffset: number } {
	const safeStart = Math.max(0, Math.min(spokenOffset, rawText.length));
	const tail = rawText.slice(safeStart);
	if (tail.length === 0) return { sentences: [], nextOffset: safeStart };

	const sentences: string[] = [];
	let cursor = 0;

	// Track whether we are inside a fenced code block or inline backticks starting from rawText[0].
	// Strip already-closed fenced blocks first so single backticks inside code blocks never poison inline-code state.
	const prefix = rawText.slice(0, safeStart);
	const prefixFences = (prefix.match(/```/g) ?? []).length;
	let inCodeFence = prefixFences % 2 === 1;
	const prefixOutsideFences = prefix.replace(/```[\s\S]*?```/g, "").replace(/```/g, "");
	const prefixNonFenceTicks = (prefixOutsideFences.match(/`/g) ?? []).length;
	let inInlineCode = !inCodeFence && prefixNonFenceTicks % 2 === 1;
	let openBrackets = 0;
	const allowEarlyClause = opts?.earlyFirstClause === true && safeStart === 0;

	for (let i = 0; i < tail.length; i++) {
		if (tail.startsWith("```", i)) {
			inCodeFence = !inCodeFence;
			if (inCodeFence) inInlineCode = false;
			i += 2;
			continue;
		}
		if (inCodeFence) continue;

		const ch = tail[i]!;
		if (ch === "`") {
			inInlineCode = !inInlineCode;
			continue;
		}
		if (inInlineCode) continue;

		if (ch === "[") {
			openBrackets += 1;
			continue;
		}
		if (ch === "]" && openBrackets > 0) {
			openBrackets -= 1;
			continue;
		}
		if (openBrackets > 0) continue;

		const next = tail[i + 1];
		const prev = i > 0 ? tail[i - 1] : "";
		const isNewlineBreak = ch === "\n";
		const isSentencePunct =
			(ch === "." || ch === "!" || ch === "?") &&
			(next === " " || next === "\n" || next === "\t" || (flushRemainder && next === undefined));
		const isEarlyClausePunct =
			allowEarlyClause &&
			sentences.length === 0 &&
			(ch === "," || ch === ";" || ch === ":") &&
			(next === " " || next === "\t") &&
			!(ch === "," && /\d/.test(prev) && next !== undefined && /\d/.test(tail[i + 2] ?? ""));

		if (!isNewlineBreak && !isSentencePunct && !isEarlyClausePunct) continue;

		// Skip decimals / version numbers like "3.14" or "v0.5" and numbered lists like "1. "
		if (ch === ".") {
			if (/\d/.test(prev) && (next === " " || next === "\t") && i - cursor <= 4) continue;
			if (/\d/.test(prev) && next !== undefined && /\d/.test(next)) continue;
		}

		const candidate = tail.slice(cursor, i + 1);
		const trimmedLen = candidate.trim().length;
		const minLen = isEarlyClausePunct ? 42 : isNewlineBreak ? 28 : 18;
		if (trimmedLen < minLen) continue;

		const clean = stripMarkdownForSpeech(candidate).replace(/\s+/g, " ").trim();
		if (clean.length > 0) sentences.push(clean);
		cursor = i + 1;
	}

	if (flushRemainder && cursor < tail.length) {
		const rest = stripMarkdownForSpeech(tail.slice(cursor)).replace(/\s+/g, " ").trim();
		if (rest.length > 0) sentences.push(rest);
		cursor = tail.length;
	}

	return { sentences, nextOffset: safeStart + cursor };
}

const HALLUCINATION_PATTERNS: readonly RegExp[] = [
	/^[\s.,!?;:\-–—…'"()[\]]*$/,
	/^(cảm ơn (các bạn )?đã (xem|theo dõi|lắng nghe)[\s.!]*)$/i,
	/^(hẹn gặp lại[\s.!]*)$/i,
	/^(thank you( for watching)?[\s.!]*)$/i,
	/^(thanks for watching[\s.!]*)$/i,
	/^(subscribe[\s.!]*)$/i,
	/^(you[\s.!]*)$/i,
];

/** Filters empty strings and common Whisper silence/noise hallucinations before auto-sending. */
export function isWhisperHallucination(text: string): boolean {
	const trimmed = text.trim();
	if (trimmed.length === 0) return true;
	return HALLUCINATION_PATTERNS.some((re) => re.test(trimmed));
}

/** Formats elapsed call duration in `m:ss` (clamping invalid/negative values to `0:00`). */
export function formatCallDuration(seconds: number): string {
	const safe = Number.isFinite(seconds) && seconds > 0 ? Math.floor(seconds) : 0;
	const mins = Math.floor(safe / 60);
	const secs = safe % 60;
	return `${mins}:${secs.toString().padStart(2, "0")}`;
}

/** Derives a compact display label for the active STT backend. */
export function deriveSttEngineLabel(model: string, available: boolean): string {
	if (!available) return "Browser";
	if (/cohere/i.test(model)) return "Cohere MLX";
	if (/whisper/i.test(model)) return "Whisper";
	return "Local STT";
}

/** Produces a concise single-line summary from recorded call transcript entries. */
export function summarizeTranscript(
	entries: readonly { readonly role: "user" | "assistant"; readonly text: string }[],
	maxChars = 110,
): string {
	for (let i = entries.length - 1; i >= 0; i--) {
		const cleaned = entries[i]!.text.replace(/\s+/g, " ").trim();
		if (cleaned.length === 0) continue;
		if (cleaned.length <= maxChars) return cleaned;
		return `${cleaned.slice(0, Math.max(1, maxChars - 1)).trimEnd()}…`;
	}
	return "";
}

// ---------------------------------------------------------------------------
// Asymmetric Noise-Floor VAD, Echo Rejection, Stop Commands & Audio Policy
// (distilled from badlogic/pi-roam-voice for local un-AGC'd laptop/phone mics)
// ---------------------------------------------------------------------------

export const VAD_FLOOR_FALL_S = 0.3;
export const VAD_FLOOR_RISE_S = 8.0;
export const VAD_MIN_LEVEL = 0.0022;
export const VAD_MAX_LEVEL = 0.018;
export const VAD_MARGIN = 3.0;
export const VAD_CLOSE_RATIO = 0.65;
export const VAD_ONSET_MS = 90;
export const VAD_MIN_VOICED_MS = 200;
export const VAD_SILENCE_MS = 800;
export const VAD_DICTATE_SILENCE_MS = 1_250;
export const DICTATE_IDLE_TIMEOUT_MS = 12_000;
export const VAD_PREROLL_MS = 500;
export const VAD_MAX_UTTERANCE_MS = 60_000;
export const MAX_DICTATE_SECONDS = 120;
export const VAD_PIECE_MIN_MS = 10_000;
export const VAD_PIECE_MAX_MS = 24_000;
export const VAD_PIECE_PAUSE_MS = 260;
export const VAD_PIECE_QUIET_SEARCH_MS = 6_000;
export const UNFINISHED_HOLD_MS = 6_000;
export const ECHO_TAIL_MS = 3000;
export const ECHO_GUARD_MS = 500;

export const BARGE_IN_PRE_ROLL_MS_HEADSET = 500;
export const BARGE_IN_PRE_ROLL_MS_SPEAKER = 300;
export const BARGE_IN_ONSET_MS_HEADSET = 180;
export const BARGE_IN_ONSET_MS_SPEAKER = 150;
export const BARGE_IN_MIN_RMS_HEADSET = 0.004;
export const BARGE_IN_MIN_RMS_SPEAKER = 0.006;
export const BARGE_IN_MAX_RMS = 0.035;
export const BARGE_IN_MARGIN = 3.5;
export const BARGE_IN_DUCK_FACTOR = 0.12;
export const BARGE_IN_DUCK_PARTIAL_MS = 450;
export const BARGE_IN_DUCK_CONFIRM_TIMEOUT_MS = 2500;
export const BARGE_IN_ECHO_CORR_THRESHOLD = 0.88;

/** Speech open threshold from the current ambient floor, capped at `VAD_MAX_LEVEL`. */
export function speechOpenThreshold(floor: number): number {
	return Math.min(VAD_MAX_LEVEL, Math.max(VAD_MIN_LEVEL, floor * VAD_MARGIN));
}

export type VadObservation =
	| { readonly kind: "gated"; readonly rms: number; readonly level: number }
	| { readonly kind: "quiet"; readonly rms: number; readonly level: number }
	| { readonly kind: "speech_start"; readonly rms: number; readonly level: number }
	| { readonly kind: "speaking"; readonly rms: number; readonly level: number }
	| {
			readonly kind: "speech_piece";
			readonly chunks: readonly Float32Array[];
			readonly rms: number;
			readonly level: number;
	  }
	| { readonly kind: "speech_end"; readonly chunks: readonly Float32Array[]; readonly rms: number; readonly level: number };

export type AdaptiveVadOptions = {
	readonly silenceMs?: number;
	readonly minVoicedMs?: number;
	readonly onsetMs?: number;
	readonly prerollMs?: number;
	readonly maxUtteranceMs?: number;
	/** Minimum piece duration before a natural micro-pause triggers a mid-utterance `speech_piece` split. */
	readonly pieceMinMs?: number;
	/** Maximum piece duration before forcing a split at the quietest frame in `pieceQuietSearchMs`. */
	readonly pieceMaxMs?: number;
	/** Minimum pause duration (ms, below `silenceMs`) required to arm a pause-aligned piece split. */
	readonly piecePauseMs?: number;
	/** Trailing search window (ms) scanned for the quietest frame on a forced `pieceMaxMs` split. */
	readonly pieceQuietSearchMs?: number;
};

/**
 * Pure asymmetric-floor voice activity detector with optional pause-aligned piece splitting.
 * Floor decays fast on silence (0.3s) and rises slowly (8s) only while not speaking,
 * evaluated before each frame updates the floor so quiet speech never locks out the mic.
 */
export class AdaptiveVad {
	readonly #silenceMs: number;
	readonly #minVoicedMs: number;
	readonly #onsetMs: number;
	readonly #prerollMs: number;
	readonly #maxUtteranceMs: number;
	readonly #pieceMinMs: number;
	readonly #pieceMaxMs: number;
	readonly #piecePauseMs: number;
	readonly #pieceQuietSearchMs: number;

	#floor: number | undefined;
	#speechActive = false;
	#onsetAccMs = 0;
	#voicedMs = 0;
	#pieceMs = 0;
	#totalUtteranceMs = 0;
	#silenceAccMs = 0;
	#piecePaused = false;
	#emittedPieceInUtterance = false;
	#gatedUntilMs = 0;
	readonly #preRoll: Float32Array[] = [];
	readonly #preRollRms: number[] = [];
	readonly #preRollDurMs: number[] = [];
	#chunks: Float32Array[] = [];
	#chunkRms: number[] = [];
	#chunkDurMs: number[] = [];

	constructor(options?: AdaptiveVadOptions) {
		this.#silenceMs = options?.silenceMs ?? VAD_SILENCE_MS;
		this.#minVoicedMs = options?.minVoicedMs ?? VAD_MIN_VOICED_MS;
		this.#onsetMs = options?.onsetMs ?? VAD_ONSET_MS;
		this.#prerollMs = options?.prerollMs ?? VAD_PREROLL_MS;
		this.#maxUtteranceMs = options?.maxUtteranceMs ?? VAD_MAX_UTTERANCE_MS;
		this.#pieceMinMs = options?.pieceMinMs ?? 0;
		this.#pieceMaxMs = options?.pieceMaxMs ?? 0;
		this.#piecePauseMs = options?.piecePauseMs ?? VAD_PIECE_PAUSE_MS;
		this.#pieceQuietSearchMs = options?.pieceQuietSearchMs ?? VAD_PIECE_QUIET_SEARCH_MS;
	}

	get floor(): number {
		return this.#floor ?? 0;
	}

	get speechActive(): boolean {
		return this.#speechActive;
	}

	get activeChunks(): readonly Float32Array[] {
		return this.#chunks;
	}

	get emittedPieceInUtterance(): boolean {
		return this.#emittedPieceInUtterance;
	}

	/** Gates incoming frames until `untilMs` and flushes any buffered pre-roll audio. */
	setGatedUntil(untilMs: number): void {
		this.#gatedUntilMs = Math.max(this.#gatedUntilMs, untilMs);
		this.flushUtterance();
	}

	/** Clears buffered pre-roll and in-progress utterance without resetting learned ambient floor. */
	flushUtterance(): void {
		this.#preRoll.length = 0;
		this.#preRollRms.length = 0;
		this.#preRollDurMs.length = 0;
		this.#chunks = [];
		this.#chunkRms = [];
		this.#chunkDurMs = [];
		this.#speechActive = false;
		this.#onsetAccMs = 0;
		this.#voicedMs = 0;
		this.#pieceMs = 0;
		this.#totalUtteranceMs = 0;
		this.#silenceAccMs = 0;
		this.#piecePaused = false;
		this.#emittedPieceInUtterance = false;
	}

	/** Resets both utterance state and ambient floor (used on mic reopen or stop). */
	resetAll(): void {
		this.flushUtterance();
		this.#floor = undefined;
		this.#gatedUntilMs = 0;
	}

	/**
	 * Enters active speech capture seeded with barge-in pre-roll/onset chunks while preserving
	 * the previously learned ambient noise floor.
	 */
	beginSpeechFrom(chunks: readonly Float32Array[], voicedMs: number): void {
		this.#preRoll.length = 0;
		this.#preRollRms.length = 0;
		this.#preRollDurMs.length = 0;
		this.#chunks = [...chunks];
		const perChunkMs = chunks.length > 0 ? voicedMs / chunks.length : 0;
		this.#chunkRms = chunks.map((chunk) => {
			if (chunk.length === 0) return 0;
			let sumSq = 0;
			for (let i = 0; i < chunk.length; i++) sumSq += chunk[i]! * chunk[i]!;
			return Math.sqrt(sumSq / chunk.length);
		});
		this.#chunkDurMs = chunks.map(() => perChunkMs);
		this.#speechActive = true;
		this.#onsetAccMs = voicedMs;
		this.#voicedMs = voicedMs;
		this.#pieceMs = voicedMs;
		this.#totalUtteranceMs = voicedMs;
		this.#silenceAccMs = 0;
		this.#piecePaused = false;
		this.#emittedPieceInUtterance = false;
		this.#gatedUntilMs = 0;
	}

	/** Promotes active utterance past `minVoicedMs` once partial STT confirms genuine user speech. */
	ensureMinVoiced(): void {
		if (this.#speechActive && this.#voicedMs < this.#minVoicedMs) {
			this.#voicedMs = this.#minVoicedMs;
		}
	}

	observe(
		frame: Float32Array,
		sampleRate: number,
		nowMs: number,
		opts?: { readonly allowPieceSplit?: boolean },
	): VadObservation {
		if (nowMs < this.#gatedUntilMs) {
			// Discard echo-tail audio completely so it neither poisons floor nor leaks into preRoll.
			if (this.#preRoll.length > 0 || this.#speechActive || this.#onsetAccMs > 0) {
				this.flushUtterance();
			}
			return { kind: "gated", rms: 0, level: 0 };
		}

		let sumSq = 0;
		for (let i = 0; i < frame.length; i++) sumSq += frame[i]! * frame[i]!;
		const rms = Math.sqrt(sumSq / Math.max(1, frame.length));
		const frameSec = frame.length / Math.max(1, sampleRate);
		const frameMs = frameSec * 1000;

		// Evaluate against floor BEFORE updating it so speech frames never raise their own threshold.
		// When entered via barge-in before any idle frame learned #floor, default refFloor to 0 so
		// normal un-AGC'd speech (0.004-0.0117 RMS) isn't compared against 1.95x itself as silence.
		const refFloor = this.#floor ?? (this.#speechActive ? 0 : rms);
		const openThreshold = speechOpenThreshold(refFloor);
		const closeThreshold = openThreshold * VAD_CLOSE_RATIO;

		if (!this.#speechActive) {
			if (this.#floor === undefined) {
				this.#floor = rms;
			} else {
				const tau = rms < this.#floor ? VAD_FLOOR_FALL_S : VAD_FLOOR_RISE_S;
				this.#floor += (rms - this.#floor) * (1 - Math.exp(-frameSec / tau));
			}
		}

		const floor = this.#floor ?? 0;
		const level = Math.min(1, Math.max(0, (rms - floor) / Math.max(openThreshold * 2.5, 0.01)));
		const preRollFrames = Math.max(2, Math.ceil(this.#prerollMs / Math.max(1, frameMs)));

		if (!this.#speechActive) {
			this.#preRoll.push(frame);
			this.#preRollRms.push(rms);
			this.#preRollDurMs.push(frameMs);
			if (this.#preRoll.length > preRollFrames) {
				this.#preRoll.shift();
				this.#preRollRms.shift();
				this.#preRollDurMs.shift();
			}

			if (rms >= openThreshold) {
				this.#onsetAccMs += frameMs;
				if (this.#onsetAccMs >= this.#onsetMs) {
					this.#speechActive = true;
					this.#voicedMs = this.#onsetAccMs;
					this.#pieceMs = this.#onsetAccMs;
					this.#totalUtteranceMs = this.#onsetAccMs;
					this.#silenceAccMs = 0;
					this.#piecePaused = false;
					this.#emittedPieceInUtterance = false;
					this.#chunks = [...this.#preRoll];
					this.#chunkRms = [...this.#preRollRms];
					this.#chunkDurMs = [...this.#preRollDurMs];
					this.#preRoll.length = 0;
					this.#preRollRms.length = 0;
					this.#preRollDurMs.length = 0;
					return { kind: "speech_start", rms, level };
				}
			} else {
				this.#onsetAccMs = 0;
			}
			return { kind: "quiet", rms, level };
		}

		this.#chunks.push(frame);
		this.#chunkRms.push(rms);
		this.#chunkDurMs.push(frameMs);
		this.#pieceMs += frameMs;
		this.#totalUtteranceMs += frameMs;

		const allowPieceSplit = opts?.allowPieceSplit !== false;
		const pieceSplitEnabled = allowPieceSplit && this.#pieceMaxMs > 0 && this.#pieceMinMs > 0;
		let pauseSplitReady = false;

		if (rms >= closeThreshold) {
			const wasPaused = this.#piecePaused;
			this.#voicedMs += frameMs;
			this.#silenceAccMs = 0;
			this.#piecePaused = false;
			if (pieceSplitEnabled && wasPaused && this.#pieceMs - frameMs >= this.#pieceMinMs && this.#chunks.length > 1) {
				pauseSplitReady = true;
			}
		} else {
			this.#silenceAccMs += frameMs;
			if (pieceSplitEnabled && this.#silenceAccMs >= this.#piecePauseMs) {
				this.#piecePaused = true;
			}
		}

		// Always check full utterance completion (silence or total-duration cap) before splitting a piece.
		if (this.#silenceAccMs >= this.#silenceMs || this.#totalUtteranceMs >= this.#maxUtteranceMs) {
			const captured = this.#chunks;
			const shouldEmit = (this.#voicedMs >= this.#minVoicedMs || this.#emittedPieceInUtterance) && captured.length > 0;
			this.flushUtterance();
			if (shouldEmit) {
				return { kind: "speech_end", chunks: captured, rms, level };
			}
			return { kind: "quiet", rms, level };
		}

		if (pauseSplitReady) {
			// Retain one preceding quiet frame as lead-in so voiceless plosives (p/t/k/ch/tr) aren't clipped.
			const splitIdx = this.#chunks.length > 2 ? this.#chunks.length - 2 : this.#chunks.length - 1;
			const piece = this.#chunks.slice(0, splitIdx);
			this.#chunks = this.#chunks.slice(splitIdx);
			this.#chunkRms = this.#chunkRms.slice(splitIdx);
			this.#chunkDurMs = this.#chunkDurMs.slice(splitIdx);
			let remainingMs = 0;
			for (const d of this.#chunkDurMs) remainingMs += d;
			this.#pieceMs = remainingMs;
			this.#voicedMs = frameMs;
			this.#emittedPieceInUtterance = true;
			return { kind: "speech_piece", chunks: piece, rms, level };
		}

		if (pieceSplitEnabled && this.#pieceMs >= this.#pieceMaxMs && this.#chunks.length > 1) {
			let scannedMs = 0;
			let searchStart = this.#chunks.length - 1;
			while (searchStart > 1 && scannedMs < this.#pieceQuietSearchMs) {
				scannedMs += this.#chunkDurMs[searchStart] ?? frameMs;
				searchStart -= 1;
			}
			let quietIdx = searchStart;
			let quietRms = this.#chunkRms[quietIdx] ?? Number.POSITIVE_INFINITY;
			for (let i = searchStart + 1; i < this.#chunks.length; i++) {
				const candidate = this.#chunkRms[i] ?? Number.POSITIVE_INFINITY;
				if (candidate < quietRms) {
					quietRms = candidate;
					quietIdx = i;
				}
			}
			// Keep at least 1 chunk in piece 1 and 1 chunk in piece 2.
			const splitIdx = Math.max(1, Math.min(this.#chunks.length - 1, quietIdx));
			const piece = this.#chunks.slice(0, splitIdx);
			this.#chunks = this.#chunks.slice(splitIdx);
			this.#chunkRms = this.#chunkRms.slice(splitIdx);
			this.#chunkDurMs = this.#chunkDurMs.slice(splitIdx);
			let remainingMs = 0;
			let remainingVoicedMs = 0;
			for (let i = 0; i < this.#chunkDurMs.length; i++) {
				const d = this.#chunkDurMs[i]!;
				remainingMs += d;
				if ((this.#chunkRms[i] ?? 0) >= closeThreshold) remainingVoicedMs += d;
			}
			this.#pieceMs = remainingMs;
			this.#voicedMs = remainingVoicedMs;
			this.#piecePaused = false;
			this.#emittedPieceInUtterance = true;
			return { kind: "speech_piece", chunks: piece, rms, level };
		}

		return { kind: "speaking", rms, level };
	}
}

/** Slices the trailing `maxSeconds` of PCM chunks for bounded rolling partial transcription. */
export function tailChunks(
	chunks: readonly Float32Array[],
	sampleRate: number,
	maxSeconds = 10,
): readonly Float32Array[] {
	if (chunks.length === 0 || sampleRate <= 0 || maxSeconds <= 0) return [];
	const maxSamples = Math.floor(sampleRate * maxSeconds);
	let remaining = maxSamples;
	const selected: Float32Array[] = [];
	for (let i = chunks.length - 1; i >= 0 && remaining > 0; i--) {
		const chunk = chunks[i]!;
		if (chunk.length <= remaining) {
			selected.push(chunk);
			remaining -= chunk.length;
		} else {
			selected.push(chunk.subarray(chunk.length - remaining));
			remaining = 0;
		}
	}
	selected.reverse();
	return selected;
}

export type AudioDeviceLike = {
	readonly kind: string;
	readonly deviceId: string;
	readonly label: string;
};

const WORN_OUTPUT_RE = /head ?phones?|ear ?phones?|headset|ear ?buds?|airpods|in-ear|beats|kopfh[oö]rer/i;

/**
 * Disables browser echo cancellation when output is worn (AirPods/headphones) because desktop AEC
 * suppresses the speaker's own voice; keeps AEC enabled for speakers or unknown output labels.
 */
export function echoCancellationFor(devices: readonly AudioDeviceLike[]): boolean {
	const outputs = devices.filter((d) => d.kind === "audiooutput");
	const used = outputs.find((d) => d.deviceId === "default") ?? outputs[0];
	return !(used !== undefined && WORN_OUTPUT_RE.test(used.label));
}

/**
 * Positively identifies a worn headset/AirPods for instant barge-in:
 * - When `audiooutput` devices exist (desktop Chrome/Safari/Electron), inspects ONLY the active output.
 * - Only when `audiooutput` is absent (iOS Safari), inspects ONLY the active mic track label.
 * Never matches bare "bluetooth" or "hands-free" (speakerphones/car kits report those).
 */
export function isWornHeadsetDevice(devices: readonly AudioDeviceLike[], activeTrackLabel?: string): boolean {
	const outputs = devices.filter((d) => d.kind === "audiooutput");
	if (outputs.length > 0) {
		const used = outputs.find((d) => d.deviceId === "default") ?? outputs[0];
		return used !== undefined && WORN_OUTPUT_RE.test(used.label);
	}
	return typeof activeTrackLabel === "string" && WORN_OUTPUT_RE.test(activeTrackLabel);
}

/** Threshold a mic frame must reach during TTS to count toward barge-in onset. */
export function bargeInRmsThreshold(floor: number, isWornHeadset: boolean): number {
	const minRms = isWornHeadset ? BARGE_IN_MIN_RMS_HEADSET : BARGE_IN_MIN_RMS_SPEAKER;
	return Math.min(BARGE_IN_MAX_RMS, Math.max(minRms, floor * BARGE_IN_MARGIN));
}

type EnvelopeSegment = {
	readonly startBin: number;
	bins: Float32Array;
};

/**
 * Lightweight 100 Hz (10 ms bin) RMS envelope timeline anchored to the playback AudioContext clock.
 * Fed directly from `scheduleBuffer()` (zero extra ScriptProcessorNode on iOS Safari) and backed by
 * auto-pruned segments so long queued TTS replies never wrap around and clobber active bins.
 */
export class PlaybackEnvelopeRef {
	static readonly BIN_SEC = 0.01;
	static readonly #PRUNE_KEEP_BINS = 150; // 1.5 s history past current playback clock

	readonly #segments: EnvelopeSegment[] = [];
	#scratch = new Float32Array(96);

	reset(): void {
		this.#segments.length = 0;
	}

	/** Records 10 ms RMS bins for `samples` scheduled at `startAtSec` scaled by `gain`. */
	pushPcm(samples: Float32Array, sampleRate: number, startAtSec: number, gain = 1): void {
		if (samples.length === 0 || !Number.isFinite(sampleRate) || sampleRate <= 0 || !Number.isFinite(startAtSec)) return;
		const binSamples = Math.max(1, Math.round(sampleRate * PlaybackEnvelopeRef.BIN_SEC));
		const startBin = Math.floor(startAtSec / PlaybackEnvelopeRef.BIN_SEC);
		if (startBin < 0) return;
		const scale = Math.max(0, gain);
		const binCount = Math.ceil(samples.length / binSamples);
		const bins = new Float32Array(binCount);

		for (let offset = 0, step = 0; offset < samples.length; offset += binSamples, step += 1) {
			const end = Math.min(samples.length, offset + binSamples);
			let sumSq = 0;
			for (let i = offset; i < end; i++) {
				const s = samples[i]! * scale;
				sumSq += s * s;
			}
			bins[step] = Math.sqrt(sumSq / Math.max(1, end - offset));
		}
		this.#segments.push({ startBin, bins });
	}

	/** Clears all future scheduled bins at or after `currentTimeSec` and prunes expired history. */
	truncateFrom(currentTimeSec: number): void {
		const cutBin = Math.floor(currentTimeSec / PlaybackEnvelopeRef.BIN_SEC);
		for (let i = this.#segments.length - 1; i >= 0; i--) {
			const seg = this.#segments[i]!;
			if (seg.startBin >= cutBin) {
				this.#segments.splice(i, 1);
			} else if (seg.startBin + seg.bins.length > cutBin) {
				seg.bins = seg.bins.subarray(0, cutBin - seg.startBin);
			}
		}
		this.prune(currentTimeSec);
	}

	/** Drops played segments older than the correlation history window (safe to call on headset/muted sessions). */
	prune(nowSec: number): void {
		const nowBin = Math.floor(nowSec / PlaybackEnvelopeRef.BIN_SEC);
		this.#pruneBefore(nowBin - PlaybackEnvelopeRef.#PRUNE_KEEP_BINS);
	}

	get segmentCount(): number {
		return this.#segments.length;
	}

	#pruneBefore(minBin: number): void {
		while (this.#segments.length > 0) {
			const first = this.#segments[0]!;
			if (first.startBin + first.bins.length < minBin) {
				this.#segments.shift();
			} else {
				break;
			}
		}
	}

	readBin(binId: number): number {
		if (binId < 0) return 0;
		let peak = 0;
		for (let i = 0; i < this.#segments.length; i++) {
			const seg = this.#segments[i]!;
			const idx = binId - seg.startBin;
			if (idx >= 0 && idx < seg.bins.length) {
				const v = seg.bins[idx]!;
				if (v > peak) peak = v;
			}
		}
		return peak;
	}

	hasRecentPlayback(nowSec: number, lookbackSec = 0.35): boolean {
		const nowBin = Math.floor(nowSec / PlaybackEnvelopeRef.BIN_SEC);
		const lookbackBins = Math.max(1, Math.ceil(lookbackSec / PlaybackEnvelopeRef.BIN_SEC));
		const fromBin = nowBin - lookbackBins;
		this.#pruneBefore(nowBin - PlaybackEnvelopeRef.#PRUNE_KEEP_BINS);
		for (let i = 0; i < this.#segments.length; i++) {
			const seg = this.#segments[i]!;
			const segEnd = seg.startBin + seg.bins.length - 1;
			if (segEnd < fromBin || seg.startBin > nowBin) continue;
			const lo = Math.max(fromBin, seg.startBin) - seg.startBin;
			const hi = Math.min(nowBin, segEnd) - seg.startBin;
			for (let j = lo; j <= hi; j++) {
				if (seg.bins[j]! >= 0.002) return true;
			}
		}
		return false;
	}

	/**
	 * Mean-centered Pearson correlation between recent mic 10 ms RMS bins and playback bins across
	 * `0..maxLagBins` (default 0..250 ms). Returns 0 when playback is silent or variance is negligible.
	 */
	maxCorrelationWithMic(micBins: readonly number[], nowSec: number, maxLagBins = 25): number {
		const n = micBins.length;
		if (n < 8 || !this.hasRecentPlayback(nowSec)) return 0;

		let micMean = 0;
		for (let i = 0; i < n; i++) micMean += micBins[i]!;
		micMean /= n;

		let micVar = 0;
		for (let i = 0; i < n; i++) {
			const d = micBins[i]! - micMean;
			micVar += d * d;
		}
		if (micVar < 1e-10) return 0;

		const nowBin = Math.floor(nowSec / PlaybackEnvelopeRef.BIN_SEC);
		const windowLen = n + maxLagBins;
		const windowStart = nowBin - windowLen + 1;
		if (this.#scratch.length < windowLen) {
			this.#scratch = new Float32Array(windowLen);
		}
		const ref = this.#scratch;
		ref.fill(0, 0, windowLen);

		for (let i = 0; i < this.#segments.length; i++) {
			const seg = this.#segments[i]!;
			const segEnd = seg.startBin + seg.bins.length - 1;
			if (segEnd < windowStart || seg.startBin > nowBin) continue;
			const overlapStart = Math.max(windowStart, seg.startBin);
			const overlapEnd = Math.min(nowBin, segEnd);
			for (let b = overlapStart; b <= overlapEnd; b++) {
				const v = seg.bins[b - seg.startBin]!;
				const dst = b - windowStart;
				if (v > ref[dst]!) ref[dst] = v;
			}
		}

		let best = 0;
		for (let lag = 0; lag <= maxLagBins; lag++) {
			const offset = maxLagBins - lag;
			let refMean = 0;
			for (let i = 0; i < n; i++) refMean += ref[offset + i]!;
			refMean /= n;

			let refVar = 0;
			let cov = 0;
			for (let i = 0; i < n; i++) {
				const rm = micBins[i]! - micMean;
				const rr = ref[offset + i]! - refMean;
				refVar += rr * rr;
				cov += rm * rr;
			}
			if (refVar < 1e-10) continue;
			const corr = cov / Math.sqrt(micVar * refVar);
			if (corr > best) best = corr;
		}
		return best;
	}
}

/**
 * Rate-independent 10 ms RMS envelope accumulator with cross-frame sample carryover so
 * power-of-2 Web Audio capture buffers (e.g. 1024 samples @ 48 kHz / 44.1 kHz) never drift
 * out of phase with `PlaybackEnvelopeRef`.
 */
export class MicEnvelopeAccumulator {
	readonly #maxBins: number;
	readonly #bins: number[] = [];
	#sampleRate = 0;
	#binSamples = 0;
	#sumSq = 0;
	#count = 0;

	constructor(maxBins = 20) {
		this.#maxBins = maxBins;
	}

	get bins(): readonly number[] {
		return this.#bins;
	}

	reset(): void {
		this.#bins.length = 0;
		this.#sampleRate = 0;
		this.#binSamples = 0;
		this.#sumSq = 0;
		this.#count = 0;
	}

	pushFrame(frame: Float32Array, sampleRate: number): readonly number[] {
		if (frame.length === 0 || !Number.isFinite(sampleRate) || sampleRate <= 0) return this.#bins;
		if (sampleRate !== this.#sampleRate) {
			this.reset();
			this.#sampleRate = sampleRate;
			this.#binSamples = Math.max(1, Math.round(sampleRate * PlaybackEnvelopeRef.BIN_SEC));
		}
		const target = this.#binSamples;
		let i = 0;
		while (i < frame.length) {
			const take = Math.min(frame.length - i, target - this.#count);
			const end = i + take;
			for (; i < end; i++) {
				const s = frame[i]!;
				this.#sumSq += s * s;
			}
			this.#count += take;
			if (this.#count >= target) {
				this.#bins.push(Math.sqrt(this.#sumSq / this.#count));
				this.#sumSq = 0;
				this.#count = 0;
			}
		}
		if (this.#bins.length > this.#maxBins) {
			this.#bins.splice(0, this.#bins.length - this.#maxBins);
		}
		return this.#bins;
	}
}

const VOICE_FILLERS = new Set([
	"uh",
	"uhm",
	"um",
	"umm",
	"hm",
	"hmm",
	"mm",
	"mmm",
	"mhm",
	"ah",
	"oh",
	"eh",
	"er",
	"erm",
	"huh",
	"ha",
	"à",
	"ờ",
	"ừm",
	"hừm",
]);

function normalizedVoiceWords(text: string): string[] {
	return (text.toLowerCase().match(/[\p{L}\p{N}][\p{L}\p{N}'’-]*/gu) ?? []).filter((w) => !VOICE_FILLERS.has(w));
}

const stemWord = (word: string): string => word.replace(/['’]s$/, "").replace(/(?<=\p{L}{3})s$/u, "");

/** Whether a transcript holds real non-filler words (at least one multi-letter word or digit). */
export function meaningfulTranscript(text: string): boolean {
	return normalizedVoiceWords(text).some((word) => word.length > 1 || /\p{N}/u.test(word));
}

/**
 * Detects whether a transcript is the agent's own TTS speech picked up from speakers:
 * 3+ words with >= 70% overlap against recently spoken sentences.
 */
export function isEcho(text: string, recentSpoken: readonly string[]): boolean {
	const words = normalizedVoiceWords(text).map(stemWord);
	if (words.length < 3) return false;
	const known = new Set(recentSpoken.flatMap(normalizedVoiceWords).map(stemWord));
	if (known.size === 0) return false;
	const matched = new Set<number>();
	for (let i = 0; i < words.length; i++) {
		const word = words[i]!;
		if (known.has(word)) matched.add(i);
		const next = words[i + 1];
		if (next !== undefined && known.has(stemWord(`${word}${next}`))) {
			matched.add(i);
			matched.add(i + 1);
		}
	}
	return matched.size >= Math.ceil(words.length * 0.7);
}

const STOP_VOICE_COMMAND_RE =
	/^(?:stop|be quiet|never mind|shut up|dừng|dừng lại|thôi|im đi|tắt tiếng|ngừng lại)[.!?,…\s]*$/iu;

/** Whole-utterance stop command detector (never matches substrings like "Đừng dừng ở đây"). */
export function isStopVoiceCommand(text: string): boolean {
	const trimmed = text.trim();
	if (trimmed.length === 0) return false;
	return STOP_VOICE_COMMAND_RE.test(trimmed);
}

// ---------------------------------------------------------------------------
// Mid-thought / Unfinished Utterance Detector (Vietnamese + English)
// Distilled from badlogic/pi-roam-voice cues.rs, tuned against Vietnamese sentence-final particles.
// ---------------------------------------------------------------------------

const UNFINISHED_HESITATIONS = new Set([
	"uh",
	"um",
	"uhm",
	"umm",
	"er",
	"erm",
	"hm",
	"hmm",
	"mm",
	"mmm",
	"ờ",
	"ừm",
	"hừm",
	"ơ",
]);

const UNFINISHED_EN_WORDS = new Set([
	"and",
	"but",
	"or",
	"because",
	"the",
	"to",
	"my",
	"your",
	"our",
	"their",
	"i",
	"we",
	"they",
	"he",
	"she",
	"if",
	"of",
	"at",
	"for",
	"with",
	"so",
	"it's",
	"i'm",
	"i've",
	"i'd",
	"there's",
	"we're",
	"they're",
	"when",
	"while",
	"although",
	"about",
	"into",
]);

const EN_COMPLETE_BEFORE_SO = new Set(["think", "hope", "guess", "suppose", "not", "just", "do", "does", "did"]);

const UNFINISHED_VI_WORDS = new Set([
	"và",
	"nhưng",
	"vì",
	"nếu",
	"thì",
	"để",
	"của",
	"hoặc",
	"những",
	"các",
	"đang",
	"sẽ",
	"rằng",
	"bởi",
	"cũng",
]);

const UNFINISHED_VI_BIGRAMS = new Set([
	"nhưng mà",
	"tại vì",
	"bởi vì",
	"kiểu như",
	"ví dụ",
	"như là",
	"nghĩa là",
	"tức là",
	"tuy nhiên",
	"mặc dù",
	"hay là",
	"hoặc là",
	"cho nên",
	"vậy thì",
	"thế thì",
]);

const VI_QUANTIFIERS_BEFORE_NOUN = new Set([
	"một",
	"hai",
	"ba",
	"bốn",
	"năm",
	"sáu",
	"bảy",
	"tám",
	"chín",
	"mười",
	"trăm",
	"nghìn",
	"ngàn",
	"mấy",
	"vài",
	"nhiều",
	"mỗi",
	"ít",
	"từng",
	"cả",
	"mọi",
	"đôi",
	"chục",
]);

const VI_COMPLETE_BEFORE_NEN = new Set(["không", "rất", "cũng", "chưa", "chẳng", "khó", "đều"]);
const UNFINISHED_OPENERS = new Set(["then", "now", "well", "maybe", "rồi", "xong"]);
const UNFINISHED_ANSWERS = new Set(["okay", "ok", "yeah", "yes", "oh", "ừ", "vâng", "dạ", "à"]);
const VIETNAMESE_DIACRITIC_RE =
	/[ăâđêôơưàáảãạằắẳẵặầấẩẫậèéẻẽẹềếểễệìíỉĩịòóỏõọồốổỗộờớởỡợùúủũụừứửữựỳýỷỹỵ]/i;

/**
 * Whether a realtime voice transcript clearly broke off mid-thought (ending in a hesitation,
 * dangling conjunction/article/classifier, or opener-only phrase) so the engine should wait
 * briefly for continuation instead of firing `chat.send()` immediately.
 * Deliberately excludes bare Vietnamese sentence-final particles (`mà`, `với`, `à`) and
 * quantified nouns (`lấy hai cái`, `không nên`, `bình an`, `I think so`).
 */
export function isUnfinishedUtterance(text: string): boolean {
	const trimmed = text.trim();
	if (trimmed.length === 0) return false;
	if (isStopVoiceCommand(trimmed)) return false;
	if (/[?!]$/.test(trimmed)) return false;

	const stripped = trimmed.replace(/[.,…—–\-;:]+$/g, "").trim();
	if (stripped.length === 0) return false;

	const rawWords = stripped
		.normalize("NFC")
		.toLowerCase()
		.match(/[\p{L}\p{N}][\p{L}\p{N}'’-]*/gu);
	if (rawWords === null || rawWords.length === 0) return false;
	const words = rawWords.map((w) => w.replace(/’/g, "'"));

	const last = words.at(-1)!;
	const prev = words.length >= 2 ? words.at(-2) : undefined;
	const bigram = prev !== undefined ? `${prev} ${last}` : "";

	if (UNFINISHED_HESITATIONS.has(last)) return true;
	if (bigram.length > 0 && UNFINISHED_VI_BIGRAMS.has(bigram)) return true;
	if (UNFINISHED_VI_WORDS.has(last)) return true;

	if (last === "là") {
		return prev !== "bàn";
	}
	if (last === "nên") {
		return prev === undefined || !VI_COMPLETE_BEFORE_NEN.has(prev);
	}
	if (last === "cái" || last === "kiểu") {
		if (prev !== undefined && (VI_QUANTIFIERS_BEFORE_NOUN.has(prev) || /^\d+$/.test(prev))) {
			return false;
		}
		return true;
	}
	if (last === "so") {
		return prev === undefined || !EN_COMPLETE_BEFORE_SO.has(prev);
	}
	if (last === "a" || last === "an") {
		// Avoid false positives on Vietnamese phrases like "phương án A", "bình an", "công an".
		return !VIETNAMESE_DIACRITIC_RE.test(stripped) && words.length >= 2;
	}
	if (UNFINISHED_EN_WORDS.has(last)) return true;

	// Opener-only utterances like "And then" or "Ừm rồi" (excluding complete replies ending in an answer like "I'm okay" / "Thì ok").
	if (!UNFINISHED_ANSWERS.has(last)) {
		const nonAnswers = words.filter((w) => !UNFINISHED_ANSWERS.has(w));
		if (nonAnswers.length > 0) {
			const hasWantsMore = nonAnswers.some(
				(w) => UNFINISHED_HESITATIONS.has(w) || UNFINISHED_EN_WORDS.has(w) || UNFINISHED_VI_WORDS.has(w),
			);
			if (
				hasWantsMore &&
				nonAnswers.every(
					(w) =>
						UNFINISHED_HESITATIONS.has(w) ||
						UNFINISHED_EN_WORDS.has(w) ||
						UNFINISHED_VI_WORDS.has(w) ||
						UNFINISHED_OPENERS.has(w),
				)
			) {
				return true;
			}
		}
	}

	return false;
}

/**
 * Confirms whether a transcript heard during a ducked barge-in represents genuine user speech.
 * Whole-utterance stop commands always confirm; on speakers/unknown output, 1-2 word snippets
 * whose words all appeared in recent bot speech are rejected as speaker leak.
 */
export function isConfirmedBargeInTranscript(
	text: string,
	recentSpoken: readonly string[],
	isWornHeadset: boolean,
): boolean {
	const trimmed = text.trim();
	if (trimmed.length === 0 || isWhisperHallucination(trimmed)) return false;
	if (isStopVoiceCommand(trimmed)) return true;
	if (!meaningfulTranscript(trimmed)) return false;
	if (isWornHeadset) return true;
	if (isEcho(trimmed, recentSpoken)) return false;

	const words = normalizedVoiceWords(trimmed).map(stemWord);
	if (words.length > 0 && words.length <= 2) {
		const known = new Set(recentSpoken.flatMap(normalizedVoiceWords).map(stemWord));
		if (known.size > 0 && words.every((w) => known.has(w))) return false;
	}
	return true;
}

/** Human-readable microphone setup error message. */
export function microphoneErrorMessage(error: unknown): string {
	const name =
		error instanceof Error || (typeof DOMException !== "undefined" && error instanceof DOMException) ? error.name : "";
	if (name === "NotAllowedError" || name === "SecurityError") {
		return "Microphone access is blocked — allow it in browser settings, then try again.";
	}
	if (name === "NotFoundError" || name === "OverconstrainedError") {
		return "No microphone found.";
	}
	if (name === "NotReadableError") {
		return "Microphone is busy in another app.";
	}
	if (typeof navigator !== "undefined" && navigator.mediaDevices === undefined) {
		return "Microphone requires HTTPS.";
	}
	return error instanceof Error ? error.message : String(error);
}

/** Keeps the newest trailing words of live interim speech on a single compact line. */
export function extractTrailingCaption(text: string, maxChars = 96): string {
	const single = text.replace(/\s+/g, " ").trim();
	if (single.length <= maxChars) return single;
	const slice = single.slice(single.length - (maxChars - 1));
	const firstSpace = slice.indexOf(" ");
	const clean = firstSpace > 0 && firstSpace < Math.floor(maxChars * 0.35) ? slice.slice(firstSpace + 1) : slice;
	return `…${clean.trimStart()}`;
}

// ---------------------------------------------------------------------------
// Per-Person Personal Voice Vocabulary (0ms Unicode-boundary replacement)
// ---------------------------------------------------------------------------

export type VoiceGlossaryEntry = {
	readonly from: string;
	readonly to: string;
};

export const MAX_GLOSSARY_ENTRIES = 100;
export const MAX_GLOSSARY_TERM_CHARS = 80;

const WORD_CHAR_START_RE = /^[\p{L}\p{M}\p{N}]/u;
const WORD_CHAR_END_RE = /[\p{L}\p{M}\p{N}]$/u;

function escapeRegexLiteral(raw: string): string {
	return raw.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function collapseWhitespace(raw: string): string {
	return raw.normalize("NFC").replace(/\s+/g, " ").trim();
}

/** Validates and normalizes personal voice glossary entries (throws on oversized or malformed inputs). */
export function validateVoiceGlossary(entries: readonly VoiceGlossaryEntry[]): readonly VoiceGlossaryEntry[] {
	if (entries.length > MAX_GLOSSARY_ENTRIES) {
		throw new Error(`work.voice: vocabulary supports at most ${MAX_GLOSSARY_ENTRIES} entries`);
	}
	const deduped = new Map<string, VoiceGlossaryEntry>();
	for (const entry of entries) {
		const from = collapseWhitespace(entry.from);
		const to = collapseWhitespace(entry.to);
		if (from.length === 0 || to.length === 0) {
			throw new Error("work.voice: vocabulary entries must have non-empty 'from' and 'to' values");
		}
		if (from.length > MAX_GLOSSARY_TERM_CHARS || to.length > MAX_GLOSSARY_TERM_CHARS) {
			throw new Error(`work.voice: vocabulary terms must be at most ${MAX_GLOSSARY_TERM_CHARS} characters`);
		}
		deduped.set(from.toLowerCase(), { from, to });
	}
	return [...deduped.values()];
}

/** Leniently parses persisted JSON glossary payloads, skipping invalid entries instead of crashing STT. */
export function parseVoiceGlossaryJson(raw: string | undefined): readonly VoiceGlossaryEntry[] {
	if (raw === undefined || raw.trim().length === 0) return [];
	let parsed: unknown;
	try {
		parsed = JSON.parse(raw);
	} catch {
		return [];
	}
	if (!Array.isArray(parsed)) return [];
	const deduped = new Map<string, VoiceGlossaryEntry>();
	for (const item of parsed) {
		if (deduped.size >= MAX_GLOSSARY_ENTRIES) break;
		if (item === null || typeof item !== "object") continue;
		const rec = item as { readonly from?: unknown; readonly to?: unknown };
		if (typeof rec.from !== "string" || typeof rec.to !== "string") continue;
		const from = collapseWhitespace(rec.from);
		const to = collapseWhitespace(rec.to);
		if (
			from.length === 0 ||
			to.length === 0 ||
			from.length > MAX_GLOSSARY_TERM_CHARS ||
			to.length > MAX_GLOSSARY_TERM_CHARS
		) {
			continue;
		}
		deduped.set(from.toLowerCase(), { from, to });
	}
	return [...deduped.values()];
}

export function serializeVoiceGlossary(entries: readonly VoiceGlossaryEntry[]): string {
	return JSON.stringify(entries.map(({ from, to }) => ({ from, to })));
}

/**
 * Applies single-pass, Unicode-boundary-safe deterministic replacements to an STT transcript.
 * Longest `from` phrases match first; replacements never chain into one another.
 */
export function applyVoiceGlossary(text: string, entries: readonly VoiceGlossaryEntry[]): string {
	if (text.length === 0 || entries.length === 0) return text;

	const deduped = new Map<string, VoiceGlossaryEntry>();
	for (const entry of entries) {
		if (deduped.size >= MAX_GLOSSARY_ENTRIES) break;
		const from = collapseWhitespace(entry.from);
		const to = collapseWhitespace(entry.to);
		if (from.length === 0 || to.length === 0) continue;
		if (from.length > MAX_GLOSSARY_TERM_CHARS || to.length > MAX_GLOSSARY_TERM_CHARS) continue;
		deduped.set(from.toLowerCase(), { from, to });
	}
	if (deduped.size === 0) return text;

	const sorted = [...deduped.values()].sort((a, b) => b.from.length - a.from.length);
	const lookup = new Map<string, string>();
	const branches: string[] = [];

	for (const { from, to } of sorted) {
		lookup.set(from.toLowerCase(), to);
		const escaped = from.split(" ").map(escapeRegexLiteral).join("\\s+");
		const lead = WORD_CHAR_START_RE.test(from) ? "(?<![\\p{L}\\p{M}\\p{N}])" : "(?<!\\S)";
		const trail = WORD_CHAR_END_RE.test(from)
			? "(?![\\p{L}\\p{M}\\p{N}])"
			: '(?=$|[\\s.,!?;:)"\'\\]\\u3001\\u3002])';
		branches.push(`${lead}${escaped}${trail}`);
	}

	const pattern = new RegExp(branches.join("|"), "giu");
	const normalized = text.normalize("NFC");
	let changed = false;
	const replaced = normalized.replace(pattern, (matched) => {
		const replacement = lookup.get(collapseWhitespace(matched).toLowerCase());
		if (replacement === undefined) return matched;
		changed = true;
		return replacement;
	});
	return changed ? replaced : text;
}
