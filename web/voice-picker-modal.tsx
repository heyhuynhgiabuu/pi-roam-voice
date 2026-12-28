import { Button, Text } from "@earendil-works/elanor-react";
import { CloseIcon, useMessages } from "@earendil-works/pi-roam/v1/web";
import { useCallback, useEffect, useId, useRef, useState } from "react";
import { VOICE_TTS_PATH } from "../contract.ts";
import { messages } from "../messages.ts";
import { pcm16ToFloat32, resolveSpeechLang, splitEvenPcmBytes, type VoiceLang } from "../voice-helpers.ts";
import { pickBrowserVoice, sharedPlayback } from "./voice/playback.ts";
import styles from "./voice.module.css";
import { ChevronLeftGlyph, ChevronRightGlyph, VolumeGlyph } from "./voice-icons.tsx";
import { clampVolume, signedInHeaders, type VoiceChoice, type VoiceStatus } from "./voice-prefs.ts";

type CachedPreview = {
	readonly samples: Float32Array;
	readonly sampleRate: number;
};

const MAX_PREVIEW_CACHE = 24;
const PREVIEW_PREBUFFER_SEC = 0.28;
const previewCache = new Map<string, CachedPreview>();

function savePreviewCache(key: string, value: CachedPreview): void {
	if (previewCache.has(key)) previewCache.delete(key);
	previewCache.set(key, value);
	if (previewCache.size > MAX_PREVIEW_CACHE) {
		const oldest = previewCache.keys().next().value;
		if (oldest !== undefined) previewCache.delete(oldest);
	}
}

const DOT_RING_POINTS: readonly { readonly cx: number; readonly cy: number; readonly r: number }[] = (() => {
	const pts: { cx: number; cy: number; r: number }[] = [];
	const rings = [
		{ radius: 0, count: 1, dot: 2.2 },
		{ radius: 11, count: 8, dot: 2.0 },
		{ radius: 22, count: 16, dot: 1.75 },
		{ radius: 33, count: 22, dot: 1.45 },
		{ radius: 43, count: 26, dot: 1.15 },
	];
	for (const ring of rings) {
		for (let i = 0; i < ring.count; i++) {
			const angle = (i / ring.count) * Math.PI * 2;
			pts.push({
				cx: Math.round((50 + Math.cos(angle) * ring.radius) * 10) / 10,
				cy: Math.round((50 + Math.sin(angle) * ring.radius) * 10) / 10,
				r: ring.dot,
			});
		}
	}
	return pts;
})();

function VoiceOrb({
	paletteIndex,
	previewing,
}: {
	readonly paletteIndex: number;
	readonly previewing: boolean;
}) {
	const clipId = useId();
	return (
		<span
			className={styles.voiceOrb}
			data-palette={String(paletteIndex % 8)}
			data-previewing={previewing ? "1" : "0"}
			data-voice-orb=""
		>
			<span aria-hidden="true" className={styles.voiceOrbHalo} />
			<span aria-hidden="true" className={styles.voiceOrbCore}>
				<span className={styles.voiceOrbLobeA} />
				<span className={styles.voiceOrbLobeB} />
				<svg aria-hidden="true" className={styles.voiceOrbDots} viewBox="0 0 100 100">
					<defs>
						<clipPath id={clipId}>
							<circle cx="50" cy="50" r="46" />
						</clipPath>
					</defs>
					<g clipPath={`url(#${clipId})`}>
						{DOT_RING_POINTS.map((p) => (
							<circle cx={p.cx} cy={p.cy} fill="currentColor" key={`${p.cx}-${p.cy}`} r={p.r} />
						))}
					</g>
				</svg>
			</span>
		</span>
	);
}

export function VoicePickerModal({
	botName,
	status,
	currentVoice,
	lang,
	volume,
	simpleStatus = false,
	onSelect,
	onClose,
}: {
	readonly botName: string;
	readonly status: VoiceStatus | undefined;
	readonly currentVoice: string;
	readonly lang: VoiceLang;
	readonly volume: number;
	readonly simpleStatus?: boolean;
	readonly onSelect: (voiceId: string) => void;
	readonly onClose: () => void;
}) {
	const { t } = useMessages(messages);
	const choices: readonly VoiceChoice[] =
		status?.tts.available === true && status.tts.voices.length > 0
			? status.tts.voices
			: [{ id: status?.tts.defaultVoice || "", name: status?.tts.defaultVoice || "Browser voice" }];

	const initialIdx = Math.max(
		0,
		choices.findIndex((c) => c.id === (currentVoice || status?.tts.defaultVoice)),
	);
	const [index, setIndex] = useState(initialIdx);
	const [previewing, setPreviewing] = useState(false);

	const abortRef = useRef<AbortController | null>(null);
	const ownerRef = useRef(Symbol("voice-picker-preview"));
	const runRef = useRef(0);
	const browserSpeechActiveRef = useRef(false);

	const activeChoice = choices[index] ?? choices[0]!;

	const stopPreview = useCallback(() => {
		runRef.current += 1;
		if (abortRef.current !== null) {
			abortRef.current.abort();
			abortRef.current = null;
		}
		sharedPlayback.releaseOwner(ownerRef.current);
		if (browserSpeechActiveRef.current) {
			browserSpeechActiveRef.current = false;
			if (typeof window !== "undefined" && "speechSynthesis" in window) {
				window.speechSynthesis.cancel();
			}
		}
		setPreviewing(false);
	}, []);

	const playPreview = useCallback(
		(voice: VoiceChoice) => {
			stopPreview();
			const runId = runRef.current;
			const owner = ownerRef.current;
			const sampleText = lang === "en-US" ? `Hi, I'm ${voice.name}.` : `Xin chào, tôi là ${voice.name}.`;

			if (status?.tts.available !== true) {
				if (typeof window === "undefined" || !("speechSynthesis" in window)) return;
				// Claim sharedPlayback BEFORE cancelling speechSynthesis so any active Read-Aloud/Voice engine
				// bumps its generation via onPreempted instead of advancing on a synchronous cancel onerror.
				sharedPlayback.claim(owner, {
					onPreempted: () => {
						if (runRef.current === runId) {
							runRef.current += 1;
							if (browserSpeechActiveRef.current) {
								browserSpeechActiveRef.current = false;
								if ("speechSynthesis" in window) window.speechSynthesis.cancel();
							}
							setPreviewing(false);
						}
					},
				});
				window.speechSynthesis.cancel();
				const utt = new SpeechSynthesisUtterance(sampleText);
				utt.lang = resolveSpeechLang(lang);
				utt.volume = clampVolume(volume);
				const v = pickBrowserVoice(lang);
				if (v !== undefined) utt.voice = v;
				browserSpeechActiveRef.current = true;
				setPreviewing(true);
				utt.onend = () => {
					if (runRef.current === runId) {
						browserSpeechActiveRef.current = false;
						setPreviewing(false);
					}
				};
				utt.onerror = () => {
					if (runRef.current === runId) {
						browserSpeechActiveRef.current = false;
						setPreviewing(false);
					}
				};
				window.speechSynthesis.speak(utt);
				return;
			}

			const ctx = sharedPlayback.unlockSync(volume);
			if (ctx === undefined) return;
			sharedPlayback.claim(owner, {
				onPreempted: () => {
					if (runRef.current === runId) {
						runRef.current += 1;
						if (abortRef.current !== null) {
							abortRef.current.abort();
							abortRef.current = null;
						}
						setPreviewing(false);
					}
				},
				onDrained: () => {
					if (runRef.current === runId) setPreviewing(false);
				},
				onStalled: () => {
					if (runRef.current === runId) setPreviewing(false);
				},
			});

			// Instant 0ms replay from bounded in-memory preview cache
			const cacheKey = `${lang}:${voice.id}`;
			const cached = previewCache.get(cacheKey);
			if (cached !== undefined) {
				const audioBuffer = ctx.createBuffer(1, Math.max(1, cached.samples.length), cached.sampleRate);
				audioBuffer.copyToChannel(new Float32Array(cached.samples), 0);
				setPreviewing(true);
				sharedPlayback.scheduleBuffer(owner, audioBuffer, () => {
					if (runRef.current === runId && sharedPlayback.activeSourceCount === 0) setPreviewing(false);
				});
				return;
			}

			const controller = new AbortController();
			abortRef.current = controller;
			setPreviewing(true);

			void (async () => {
				try {
					const running = await sharedPlayback.ensureRunning();
					if (!running || runRef.current !== runId) {
						if (runRef.current === runId) setPreviewing(false);
						return;
					}
					const res = await fetch(VOICE_TTS_PATH, {
						method: "POST",
						headers: { ...signedInHeaders(), "Content-Type": "application/json" },
						body: JSON.stringify({ text: sampleText, voice: voice.id }),
						signal: controller.signal,
					});
					if (!res.ok || runRef.current !== runId) {
						if (runRef.current === runId) setPreviewing(false);
						return;
					}

					const format = res.headers.get("X-Audio-Format");
					if (format === "pcm_s16le" && res.body !== null) {
						const sr = Number(res.headers.get("X-Sample-Rate") ?? "24000") || 24000;
						const reader = res.body.getReader();
						let pendingByte: Uint8Array | null = null;
						let streamDone = false;

						const allParts: Float32Array[] = [];
						let allCount = 0;
						const preParts: Float32Array[] = [];
						let preCount = 0;
						const preTarget = Math.floor(sr * PREVIEW_PREBUFFER_SEC);
						let flushedPre = false;

						const scheduleSamples = (samples: Float32Array) => {
							if (samples.length === 0 || runRef.current !== runId) return;
							const audioBuffer = ctx.createBuffer(1, samples.length, sr);
							audioBuffer.copyToChannel(new Float32Array(samples), 0);
							sharedPlayback.scheduleBuffer(owner, audioBuffer, () => {
								if (runRef.current === runId && streamDone && sharedPlayback.activeSourceCount === 0) {
									setPreviewing(false);
								}
							});
						};

						const flushPre = () => {
							if (preCount === 0) return;
							const merged = new Float32Array(preCount);
							let off = 0;
							for (const p of preParts) {
								merged.set(p, off);
								off += p.length;
							}
							preParts.length = 0;
							preCount = 0;
							scheduleSamples(merged);
						};

						while (true) {
							const { done, value } = await reader.read();
							if (runRef.current !== runId) {
								void reader.cancel().catch(() => {});
								return;
							}
							if (done) {
								streamDone = true;
								break;
							}
							if (value === undefined || value.byteLength === 0) continue;
							const split = splitEvenPcmBytes(value, pendingByte);
							pendingByte = split.pendingByte;
							if (split.even.byteLength === 0) continue;
							const samples = pcm16ToFloat32(split.even);
							allParts.push(samples);
							allCount += samples.length;

							if (!flushedPre) {
								preParts.push(samples);
								preCount += samples.length;
								if (preCount >= preTarget) {
									flushedPre = true;
									flushPre();
								}
							} else {
								scheduleSamples(samples);
							}
						}

						if (runRef.current === runId && streamDone && !flushedPre && preCount > 0) {
							flushedPre = true;
							flushPre();
						}

						if (runRef.current === runId && streamDone && allCount > 0) {
							const full = new Float32Array(allCount);
							let off = 0;
							for (const p of allParts) {
								full.set(p, off);
								off += p.length;
							}
							savePreviewCache(cacheKey, { samples: full, sampleRate: sr });
						}
						if (runRef.current === runId && sharedPlayback.activeSourceCount === 0) {
							setPreviewing(false);
						}
					} else {
						const raw = await res.arrayBuffer();
						if (runRef.current !== runId) return;
						const audioBuffer = await ctx.decodeAudioData(raw.slice(0));
						if (runRef.current !== runId) return;
						sharedPlayback.scheduleBuffer(owner, audioBuffer, () => {
							if (runRef.current === runId && sharedPlayback.activeSourceCount === 0) setPreviewing(false);
						});
					}
				} catch {
					if (runRef.current === runId) {
						sharedPlayback.stopSources(owner);
						setPreviewing(false);
					}
				}
			})();
		},
		[lang, status?.tts.available, stopPreview, volume],
	);

	const onCloseRef = useRef(onClose);
	onCloseRef.current = onClose;

	useEffect(() => {
		const onKey = (e: KeyboardEvent) => {
			if (e.key === "Escape") onCloseRef.current();
		};
		window.addEventListener("keydown", onKey);
		return () => window.removeEventListener("keydown", onKey);
	}, []);

	useEffect(() => stopPreview, [stopPreview]);

	const step = (delta: number) => {
		if (choices.length <= 1) return;
		const nextIdx = (index + delta + choices.length) % choices.length;
		setIndex(nextIdx);
		const nextVoice = choices[nextIdx];
		if (nextVoice !== undefined) playPreview(nextVoice);
	};

	return (
		<div className={styles.voicePickerBackdrop} data-voice-picker="">
			<button
				aria-label={t("close")}
				className={styles.voicePickerScrim}
				onClick={onClose}
				tabIndex={-1}
				type="button"
			/>
			<div aria-label={t("voiceChooseTitle")} className={styles.voicePickerCard} role="dialog">
				<div className={styles.voicePickerHead}>
					<div className={styles.voicePickerTitles}>
						<h3 className={styles.voicePickerTitle}>{`${t("voiceChooseTitle")} · ${botName}`}</h3>
						<Text className={styles.voicePickerSub}>
							{simpleStatus ? t("voiceChooseSubtitleSimple") : t("voiceChooseSubtitle")}
						</Text>
					</div>
					<button aria-label={t("close")} className={styles.iconBtn} onClick={onClose} type="button">
						<CloseIcon />
					</button>
				</div>

				<div className={styles.voicePickerStage}>
					<button
						aria-label="Previous voice"
						className={styles.voicePickerArrow}
						disabled={choices.length <= 1}
						onClick={() => step(-1)}
						type="button"
					>
						<ChevronLeftGlyph />
					</button>

					<button
						aria-label={t("voicePreview")}
						className={styles.voicePickerOrbBtn}
						onClick={() => playPreview(activeChoice)}
						type="button"
					>
						<VoiceOrb paletteIndex={index} previewing={previewing} />
					</button>

					<button
						aria-label="Next voice"
						className={styles.voicePickerArrow}
						disabled={choices.length <= 1}
						onClick={() => step(1)}
						type="button"
					>
						<ChevronRightGlyph />
					</button>
				</div>

				<div className={styles.voicePickerMeta}>
					<div className={styles.voicePickerName}>{activeChoice.name}</div>
					{activeChoice.description !== undefined && activeChoice.description.length > 0 && (
						<Text className={styles.voicePickerDesc}>{activeChoice.description}</Text>
					)}
					<button
						className={styles.voicePreviewLink}
						onClick={() => playPreview(activeChoice)}
						type="button"
					>
						<VolumeGlyph />
						<span>{t("voicePreview")}</span>
					</button>
				</div>

				{choices.length > 1 && (
					<div className={styles.voicePickerDots} role="tablist">
						{choices.slice(0, 12).map((c, idx) => (
							<button
								aria-label={c.name}
								aria-selected={idx === index}
								className={idx === index ? styles.voicePickerDotActive : styles.voicePickerDot}
								key={c.id}
								onClick={() => {
									setIndex(idx);
									playPreview(c);
								}}
								role="tab"
								type="button"
							/>
						))}
					</div>
				)}

				<div className={styles.voicePickerFoot}>
					<Button
						hierarchy="primary"
						onClick={() => {
							stopPreview();
							onSelect(activeChoice.id);
							onClose();
						}}
					>
						{`${t("voiceUseChoice")} ${activeChoice.name}`}
					</Button>
				</div>
			</div>
		</div>
	);
}
