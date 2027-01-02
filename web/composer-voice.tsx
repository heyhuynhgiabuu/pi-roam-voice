import { IconButton, Tooltip } from "@earendil-works/elanor-react";
import { reportError, type SessionId } from "@earendil-works/pi-roam/v1";
import type { ConversationKey } from "@earendil-works/pi-roam/v1/harness";
import { AgentConversation } from "@earendil-works/pi-roam/v1/sessions";
import { type Action, type Held, useAction, useHeld, useMessages } from "@earendil-works/pi-roam/v1/web";
import type { ComposerButtonProps } from "@earendil-works/pi-roam/v1/web/transcript";
import { type RefObject, useEffect, useLayoutEffect, useMemo, useReducer, useRef, useSyncExternalStore } from "react";
import { VoiceMode } from "../contract.ts";
import { messages } from "../messages.ts";
import { extractTrailingCaption } from "../voice-helpers.ts";
import {
	attachDictateAutoStopOnSend,
	shouldCancelDictateOnEscape,
	shouldFocusComposer,
} from "./voice/dictate-dom.ts";
import {
	callVoiceAction,
	ComposerVoiceEngine,
	type ComposerVoicePhase,
	isCoarsePointerDevice,
	type VoiceChatTarget,
} from "./voice/engine.ts";
import { clearKeptRealtime, readKeptRealtime, writeKeptRealtime } from "./voice/kept.ts";
import { composerVoiceKey, voiceEngineRegistry } from "./voice/registry.ts";
import styles from "./voice.module.css";
import { DictateGlyph, MicGlyph, MicOffGlyph } from "./voice-icons.tsx";
import { useVoicePreferences, useVoiceStatus } from "./voice-prefs.ts";

const NO_READ = [] as const;

function chatTargetOf(
	feed: Held<typeof AgentConversation> | undefined,
	run: Action["overlap"],
): VoiceChatTarget | undefined {
	const view = feed?.can.read?.view;
	const send = feed?.can.send?.submit;
	const stop = feed?.can.stop?.abort;
	if (view === undefined || send === undefined) return undefined;
	return {
		view,
		run,
		send: (text, requestId) =>
			callVoiceAction(run, (ctx) => send({ parts: [text], whenBusy: "steer", requestId }, ctx)),
		stop: async () => {
			if (stop !== undefined) await callVoiceAction(run, (ctx) => stop(ctx));
		},
	};
}

type PhaseMessageKey =
	| "voiceHearing"
	| "voiceTranscribing"
	| "voiceThinking"
	| "voiceWorking"
	| "voiceSpeaking"
	| "voiceListening";

function phaseTooltip(phase: ComposerVoicePhase, t: (key: PhaseMessageKey) => string): string {
	switch (phase) {
		case "hearing":
			return t("voiceHearing");
		case "transcribing":
			return t("voiceTranscribing");
		case "thinking":
			return t("voiceThinking");
		case "working":
			return t("voiceWorking");
		case "speaking":
			return t("voiceSpeaking");
		default:
			return t("voiceListening");
	}
}

function blurKeyboardOnTouch(): void {
	if (!isCoarsePointerDevice()) return;
	const active = document.activeElement;
	if (active instanceof HTMLElement) active.blur();
}

/** Cancels active Dictate recording on desktop Escape without interfering with IME or open popups/dialogs. */
function useDictateEscape(engine: ComposerVoiceEngine, dictating: boolean): void {
	useEffect(() => {
		if (!dictating) return;
		const onKeyDown = (event: KeyboardEvent) => {
			const doc = typeof document === "undefined" ? undefined : document;
			if (!shouldCancelDictateOnEscape(event, doc)) return;
			event.preventDefault();
			event.stopImmediatePropagation();
			engine.cancelDictate();
		};
		window.addEventListener("keydown", onKeyDown, { capture: true });
		return () => window.removeEventListener("keydown", onKeyDown, { capture: true });
	}, [engine, dictating]);
}

function focusComposerIfInPanel(controlRef: RefObject<HTMLElement | null>, focus: () => void): void {
	if (typeof document === "undefined") {
		focus();
		return;
	}
	const panel = controlRef.current?.closest("[data-composer]");
	if (shouldFocusComposer(panel, document.activeElement, document.body)) {
		focus();
	}
}

/**
 * Stops active continuous Dictate immediately when *this* composer submits (via Send click,
 * SendMenu Steer/Queue item, or keyboard Send shortcut) while ignoring Backspace/Cut/Undo clears.
 */
function useDictateAutoStopOnSend(
	engine: ComposerVoiceEngine,
	dictating: boolean,
	controlRef: RefObject<HTMLElement | null>,
): void {
	useEffect(() => {
		if (!dictating || typeof document === "undefined") return;
		const panel = controlRef.current?.closest<HTMLElement>("[data-composer]");
		if (panel === null || panel === undefined) return;
		return attachDictateAutoStopOnSend({
			panel,
			doc: document,
			onCancel: () => engine.cancelDictate(),
		});
	}, [engine, dictating, controlRef]);
}

/**
 * Single composer `controls` entry beside Send (`↑`):
 * - Session conversation: `[Dictate, Orb]` when idle -> `[Mute, Pulsing Orb]` when realtime is active.
 *   Orb is a clean symmetric start/stop toggle; speaking over the bot or tapping Stop interrupts speech.
 * - New-session start screen (`where.session === undefined`): `[Dictate]` only.
 */
export function ComposerVoiceControls({ where, insert, focus }: ComposerButtonProps) {
	if (where.session === undefined || where.conversation === undefined) {
		return <DraftDictateControl focus={focus} insert={insert} />;
	}
	return (
		<SessionComposerVoiceControl
			conversation={where.conversation}
			focus={focus}
			insert={insert}
			key={`${where.session}#${where.conversation}`}
			session={where.session}
		/>
	);
}

function DraftDictateControl({
	insert,
	focus,
}: {
	readonly insert: ComposerButtonProps["insert"];
	readonly focus: ComposerButtonProps["focus"];
}) {
	const { t } = useMessages(messages);
	const { prefs } = useVoicePreferences(undefined);
	const status = useVoiceStatus();
	const [, rerender] = useReducer((n: number) => n + 1, 0);
	const controlRef = useRef<HTMLSpanElement>(null);

	const nowRef = useRef({ prefs, status, insert, focus });
	useLayoutEffect(() => {
		nowRef.current = { prefs, status, insert, focus };
	});

	const engine = useMemo(
		() =>
			new ComposerVoiceEngine(
				() => undefined,
				() => nowRef.current.prefs,
				() => nowRef.current.status,
				() => {
					rerender();
					voiceEngineRegistry.notify();
				},
			),
		[],
	);

	const key = composerVoiceKey(undefined, undefined);
	useEffect(() => voiceEngineRegistry.register(key, engine), [engine, key]);

	const dictating = engine.dictating;
	const dictateAttr = dictating ? (engine.dictateDraining ? "draining" : "on") : "off";
	useDictateEscape(engine, dictating);
	useDictateAutoStopOnSend(engine, dictating, controlRef);
	const label = dictating ? t("stopDictating") : t("dictateMessage");
	const hasError = engine.error !== undefined;

	return (
		<span className={styles.composerVoiceControl} data-voice-controls="" data-voice-mode={engine.mode} ref={controlRef}>
			<Tooltip.Root>
				<Tooltip.Trigger
					render={
						<IconButton
							aria-label={label}
							aria-pressed={dictating}
							className={dictating ? styles.composerVoiceDictateActive : styles.composerVoiceBtn}
							data-voice-dictate={dictateAttr}
							density="default"
							hierarchy="tertiary"
							onClick={() => {
								clearKeptRealtime();
								voiceEngineRegistry.stopAllExcept(engine);
								engine.toggleDictate({
									insert: (text) => nowRef.current.insert(text),
									focus: () => focusComposerIfInPanel(controlRef, () => nowRef.current.focus()),
								});
							}}
						/>
					}
				>
					<DictateGlyph />
					{hasError && <span aria-hidden="true" className={styles.composerVoiceDot} />}
				</Tooltip.Trigger>
				<Tooltip.Portal>
					<Tooltip.Positioner side="top">
						<Tooltip.Popup>{hasError ? engine.error : label}</Tooltip.Popup>
					</Tooltip.Positioner>
				</Tooltip.Portal>
			</Tooltip.Root>
		</span>
	);
}

function SessionComposerVoiceControl({
	session,
	conversation,
	insert,
	focus,
}: {
	readonly session: SessionId;
	readonly conversation: ConversationKey;
	readonly insert: ComposerButtonProps["insert"];
	readonly focus: ComposerButtonProps["focus"];
}) {
	const { t } = useMessages(messages);
	const params = useMemo(() => ({ session, conversation }), [session, conversation]);
	const feedHold = useHeld(AgentConversation, params, NO_READ);
	const feed = feedHold.kind === "ready" ? feedHold.held : undefined;

	const { prefs } = useVoicePreferences(session);
	const status = useVoiceStatus();
	const [, rerender] = useReducer((n: number) => n + 1, 0);

	const { overlap: chatRun } = useAction(feed);
	const controlRef = useRef<HTMLSpanElement>(null);

	const nowRef = useRef({ feed, chatRun, prefs, status, insert, focus });
	useLayoutEffect(() => {
		nowRef.current = { feed, chatRun, prefs, status, insert, focus };
	});

	const key = composerVoiceKey(session, conversation);

	const engine = useMemo(
		() =>
			new ComposerVoiceEngine(
				() => chatTargetOf(nowRef.current.feed, nowRef.current.chatRun),
				() => nowRef.current.prefs,
				() => nowRef.current.status,
				() => {
					rerender();
					voiceEngineRegistry.notify();
				},
				{
					onExplicitStop: () => clearKeptRealtime(key),
				},
			),
		[key],
	);

	// Hold worker VoiceMode strictly while Realtime Voice Mode is running (zero idle worker overhead,
	// and dropping the hold on stop/unmount automatically releases VOICE_PROMPT on the worker).
	const running = engine.running;
	const modeHold = useHeld(VoiceMode, running ? params : undefined, NO_READ);
	const modeHandle = modeHold.kind === "ready" ? modeHold.held.can.send : undefined;
	const { overlap: modeRun } = useAction(modeHandle);

	useEffect(() => {
		const unregister = voiceEngineRegistry.register(key, engine, {
			onUnmount: (eng) => {
				const snap = eng.suspendForUnmount();
				if (snap !== undefined) {
					writeKeptRealtime({ key, ...snap, savedAt: Date.now() });
				}
			},
		});

		const onPageHide = () => {
			const snap = engine.suspendForUnmount();
			if (snap !== undefined) {
				writeKeptRealtime({ key, ...snap, savedAt: Date.now() });
			}
		};
		const onPageShow = (event: PageTransitionEvent) => {
			if (!event.persisted || nowRef.current.status === undefined || engine.mode !== "off") return;
			const saved = readKeptRealtime(key);
			if (saved === undefined || voiceEngineRegistry.get(key)?.mode === "realtime") return;
			voiceEngineRegistry.stopAllExcept(engine);
			engine.resumeRealtime(saved);
		};
		if (typeof window !== "undefined" && typeof window.addEventListener === "function") {
			window.addEventListener("pagehide", onPageHide);
			window.addEventListener("pageshow", onPageShow);
		}

		return () => {
			if (typeof window !== "undefined" && typeof window.removeEventListener === "function") {
				window.removeEventListener("pagehide", onPageHide);
				window.removeEventListener("pageshow", onPageShow);
			}
			unregister();
		};
	}, [engine, key]);

	// Wait for /voice/status before auto-resuming so local STT is selected instead of falling back to Web Speech.
	useEffect(() => {
		if (status === undefined || engine.mode !== "off") return;
		const saved = readKeptRealtime(key);
		if (saved === undefined) return;
		if (voiceEngineRegistry.get(key)?.mode === "realtime") return;
		voiceEngineRegistry.stopAllExcept(engine);
		engine.resumeRealtime(saved);
	}, [engine, key, status]);

	// biome-ignore lint/correctness/useExhaustiveDependencies: engine reads latest feed via nowRef.
	useEffect(() => engine.rebind(), [engine, feed]);
	useEffect(() => engine.syncVolume(prefs.volume), [engine, prefs.volume]);
	useEffect(() => engine.syncMicDevice(prefs.micDeviceId), [engine, prefs.micDeviceId]);

	const activeLang = running ? prefs.lang : undefined;
	useEffect(() => {
		if (!running || modeHandle === undefined) return;
		void modeRun((ctx) =>
			modeHandle.set({ on: true, ...(activeLang === undefined ? {} : { language: activeLang }) }, ctx),
		).then((done) => {
			if (done.kind === "failed") reportError("work.voice: voice-mode switch", done.error);
		});
	}, [modeHandle, running, activeLang, modeRun]);

	// Drive Orb --level smoothly at 60fps outside React.
	const orbRef = useRef<HTMLSpanElement>(null);
	useEffect(() => {
		if (!running) {
			orbRef.current?.style.setProperty("--level", "0");
			return;
		}
		let frame = requestAnimationFrame(function draw() {
			const reactive =
				engine.phase === "hearing" || engine.phase === "speaking" || engine.phase === "listening";
			orbRef.current?.style.setProperty("--level", (reactive ? engine.level : 0).toFixed(3));
			frame = requestAnimationFrame(draw);
		});
		return () => cancelAnimationFrame(frame);
	}, [running, engine]);

	// If browser suspended audio (e.g. phone unlock), next tap anywhere outside the voice controls resumes playback.
	const blocked = engine.audioBlocked;
	useEffect(() => {
		if (!blocked) return;
		const onTouch = (event: PointerEvent) => {
			const target = event.target;
			if (target instanceof Element && target.closest("[data-voice-controls], [data-voice-below]") !== null) {
				return;
			}
			engine.unblock({ passive: true });
		};
		addEventListener("pointerdown", onTouch, { capture: true });
		return () => removeEventListener("pointerdown", onTouch, { capture: true });
	}, [blocked, engine]);

	const dictating = engine.dictating;
	const dictateAttr = !running && dictating ? (engine.dictateDraining ? "draining" : "on") : "off";
	useDictateEscape(engine, dictating);
	useDictateAutoStopOnSend(engine, dictating, controlRef);
	const muted = engine.muted;
	const phase = engine.phase;
	const hasError = engine.error !== undefined || phase === "error";

	const micLabel = running
		? muted
			? t("voiceUnmuteMic")
			: t("voiceMuteMic")
		: dictating
			? t("stopDictating")
			: t("dictateMessage");

	const orbLabel = !running ? t("startVoiceCall") : blocked ? t("enableAudio") : t("stopVoiceCall");

	const orbTitle = !running
		? hasError
			? engine.error!
			: t("startVoiceCall")
		: blocked
			? t("enableAudio")
			: muted && phase === "listening"
				? `${t("voiceMicMuted")} · ${t("stopVoiceCall")}`
				: `${phaseTooltip(phase, t)} · ${t("stopVoiceCall")}`;

	const handleMicClick = () => {
		if (running) {
			engine.setMuted(!muted);
			const snap = engine.snapshotKeptState();
			if (snap !== undefined) {
				writeKeptRealtime({ key, ...snap, savedAt: Date.now() });
			}
			return;
		}
		clearKeptRealtime();
		voiceEngineRegistry.stopAllExcept(engine);
		engine.toggleDictate({
			insert: (text) => nowRef.current.insert(text),
			focus: () => focusComposerIfInPanel(controlRef, () => nowRef.current.focus()),
		});
	};

	const handleOrbClick = () => {
		const starting = !running;
		if (starting) {
			blurKeyboardOnTouch();
			voiceEngineRegistry.stopAllExcept(engine);
		}
		engine.toggleRealtime();
		if (starting) {
			const snap = engine.snapshotKeptState();
			if (snap !== undefined) {
				writeKeptRealtime({ key, ...snap, savedAt: Date.now() });
			}
		}
	};

	return (
		<span
			className={styles.composerVoiceControl}
			data-voice-controls=""
			data-voice-mode={engine.mode}
			data-voice-phase={phase}
			ref={controlRef}
		>
			<Tooltip.Root>
				<Tooltip.Trigger
					render={
						<IconButton
							aria-label={micLabel}
							aria-pressed={running ? muted : dictating}
							className={
								running
									? styles.composerVoiceMute
									: dictating
										? styles.composerVoiceDictateActive
										: styles.composerVoiceBtn
							}
							data-voice-dictate={dictateAttr}
							data-voice-mute={running && muted ? "on" : "off"}
							density="default"
							hierarchy="tertiary"
							onClick={handleMicClick}
						/>
					}
				>
					{running ? muted ? <MicOffGlyph /> : <MicGlyph /> : <DictateGlyph />}
				</Tooltip.Trigger>
				<Tooltip.Portal>
					<Tooltip.Positioner side="top">
						<Tooltip.Popup>{micLabel}</Tooltip.Popup>
					</Tooltip.Positioner>
				</Tooltip.Portal>
			</Tooltip.Root>

			{(!dictating || running) && (
				<Tooltip.Root>
					<Tooltip.Trigger
						render={
							<IconButton
								aria-label={orbLabel}
								aria-pressed={running}
								className={styles.composerVoiceBtn}
								data-voice-orb-btn={running ? "on" : "off"}
								density="default"
								hierarchy="tertiary"
								onClick={handleOrbClick}
							/>
						}
					>
						<span
							aria-hidden="true"
							className={styles.composerVoiceOrb}
							data-active={running ? "1" : "0"}
							data-phase={running ? phase : "off"}
							ref={orbRef}
						/>
						{hasError && <span aria-hidden="true" className={styles.composerVoiceDot} />}
					</Tooltip.Trigger>
					<Tooltip.Portal>
						<Tooltip.Positioner side="top">
							<Tooltip.Popup>{orbTitle}</Tooltip.Popup>
						</Tooltip.Positioner>
					</Tooltip.Portal>
				</Tooltip.Root>
			)}
		</span>
	);
}

/**
 * Composer `slot: "below"` view:
 * - Returns `null` when idle so `.below` takes zero height.
 * - Shows a borderless single-line live caption during Dictate or Realtime Voice
 *   (with quiet inline Stop / End text actions during Realtime), and concise error/retry notices.
 */
export function ComposerVoiceStatus({ where }: ComposerButtonProps) {
	const { t } = useMessages(messages);
	useSyncExternalStore(voiceEngineRegistry.subscribe, () => voiceEngineRegistry.version);
	const { prefs } = useVoicePreferences(where.session);

	const key = composerVoiceKey(where.session, where.conversation);
	const engine = voiceEngineRegistry.get(key);
	if (engine === undefined) return null;

	if (engine.running) {
		const toolActivity = engine.toolActivityFor(prefs.lang);
		const rawCaption = engine.caption.length > 0 ? engine.caption : engine.spokenCaption;
		const trailingCaption = extractTrailingCaption(rawCaption, 96);
		const displayCaption =
			engine.holding && trailingCaption.length > 0 && !trailingCaption.endsWith("…")
				? `${trailingCaption}…`
				: trailingCaption;

		const primaryText =
			toolActivity !== undefined && (engine.phase === "working" || engine.speakingFiller)
				? toolActivity.label
				: engine.muted && engine.phase === "listening"
					? t("voiceMicMuted")
					: displayCaption.length > 0
						? displayCaption
						: phaseTooltip(engine.phase, t);

		return (
			<div
				className={styles.composerVoiceStripWrap}
				data-voice-below={engine.audioBlocked ? "blocked" : engine.error !== undefined ? "error" : engine.phase}
				data-voice-strip=""
			>
				{engine.audioBlocked ? (
					<div className={styles.composerVoiceBelowError} data-voice-alert="blocked" role="alert">
						<span className={styles.composerVoiceBelowText}>{engine.error ?? t("enableAudio")}</span>
						<button
							className={styles.composerVoiceBelowAction}
							onClick={() => engine.unblock()}
							type="button"
						>
							{t("enableAudio")}
						</button>
					</div>
				) : engine.error !== undefined ? (
					<div className={styles.composerVoiceBelowError} data-voice-alert="error" role="alert">
						<span className={styles.composerVoiceBelowText}>{engine.error}</span>
						<button
							aria-label={t("voiceDismiss")}
							className={styles.composerVoiceBelowAction}
							onClick={() => engine.clearError()}
							type="button"
						>
							×
						</button>
					</div>
				) : null}

				<div className={styles.composerVoiceRealtimeLine}>
					<span aria-hidden="true" className={styles.composerVoiceBelowDot} data-phase={engine.phase} />
					<span className={styles.composerVoiceBelowText} data-voice-caption="">
						{primaryText}
					</span>

					{engine.reading && (
						<>
							<span aria-hidden="true" className={styles.composerVoiceRealtimeSep}>
								·
							</span>
							<button
								aria-label={t("interruptSpeech")}
								className={styles.composerVoiceLinkBtn}
								data-voice-interrupt=""
								onClick={() => engine.interrupt()}
								type="button"
							>
								{t("voiceInterruptShort")}
							</button>
						</>
					)}

					<span aria-hidden="true" className={styles.composerVoiceRealtimeSep}>
						·
					</span>
					<button
						aria-label={t("stopVoiceCall")}
						className={styles.composerVoiceLinkEndBtn}
						data-voice-end=""
						onClick={() => engine.stop()}
						type="button"
					>
						{t("voiceEndShort")}
					</button>
				</div>
			</div>
		);
	}

	if (engine.dictating) {
		const liveText = extractTrailingCaption(engine.caption, 96);
		const text =
			liveText.length > 0
				? liveText
				: engine.phase === "transcribing"
					? t("voiceTranscribing")
					: t("voiceListening");

		return (
			<div className={styles.composerVoiceBelow} data-voice-below={engine.phase}>
				<span aria-hidden="true" className={styles.composerVoiceBelowDot} data-phase={engine.phase} />
				<span className={styles.composerVoiceBelowText} data-voice-caption="">
					{text}
				</span>
			</div>
		);
	}

	if (engine.error !== undefined && (engine.mode !== "off" || engine.phase === "error" || engine.canRetryDictate)) {
		return (
			<div
				className={styles.composerVoiceBelowError}
				data-voice-below={engine.canRetryDictate ? "retry" : "error"}
				role="alert"
			>
				<span className={styles.composerVoiceBelowText}>{engine.error}</span>
				{engine.canRetryDictate && (
					<button
						className={styles.composerVoiceRetryBtn}
						data-voice-dictate-retry=""
						onClick={() => engine.retryDictate()}
						type="button"
					>
						{t("voiceRetry")}
					</button>
				)}
				<button
					aria-label={t("voiceDismiss")}
					className={styles.composerVoiceBelowAction}
					data-voice-dismiss=""
					onClick={() => (engine.canRetryDictate ? engine.dismissRetry() : engine.clearError())}
					type="button"
				>
					×
				</button>
			</div>
		);
	}

	return null;
}
