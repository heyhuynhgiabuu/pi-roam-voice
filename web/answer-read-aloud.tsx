import { IconButton, Tooltip } from "@earendil-works/elanor-react";
import { useMessages } from "@earendil-works/pi-roam/v1/web";
import type { AnswerFootProps } from "@earendil-works/pi-roam/v1/web/transcript";
import { useEffect, useMemo, useReducer, useRef } from "react";
import { messages } from "../messages.ts";
import { AnswerReadAloudPlayer, resolveSessionIdFromElement } from "./voice/read-aloud.ts";
import styles from "./voice.module.css";
import { StopSquareGlyph, VolumeGlyph } from "./voice-icons.tsx";
import { readVoicePreferencesSync, useVoiceStatus } from "./voice-prefs.ts";

export {
	type AnswerReadAloudDeps,
	AnswerReadAloudPlayer,
	type AnswerReadAloudRequest,
	resolveSessionIdFromElement,
} from "./voice/read-aloud.ts";

/**
 * Replaces `AnswerFoot` via `componentOf(AnswerFoot, VoiceAnswerFoot, { replaces: true })`,
 * placing a Read-Aloud `IconButton` directly beside `props.copy` (with no wrapper `<span>`,
 * so touch-target pseudo-elements in `.answerActions` never intercept taps) and delegating layout to `<BuiltIn />`.
 */
export function VoiceAnswerFoot(props: AnswerFootProps) {
	const { BuiltIn, answer, copy } = props;
	const { t } = useMessages(messages);
	const status = useVoiceStatus();
	const [, rerender] = useReducer((n: number) => n + 1, 0);
	const btnRef = useRef<HTMLButtonElement>(null);

	const player = useMemo(() => new AnswerReadAloudPlayer(rerender), []);
	useEffect(() => () => player.stop(), [player]);

	const playing = player.playing;
	const label = playing ? t("voiceStopReading") : t("voiceReadAloud");

	const keepFocus = (event: { preventDefault(): void }) => {
		event.preventDefault();
	};

	const readAloudBtn = (
		<Tooltip.Root>
			<Tooltip.Trigger
				render={
					<IconButton
						aria-label={label}
						aria-pressed={playing}
						className={styles.readAloudBtn}
						data-voice-read-aloud={playing ? "playing" : "idle"}
						density="compact"
						hierarchy="tertiary"
						onClick={(event) => {
							const session = resolveSessionIdFromElement(btnRef.current ?? event.currentTarget);
							const prefs = readVoicePreferencesSync(session);
							player.toggle({ markdown: answer.markdown, prefs, status });
						}}
						onMouseDown={keepFocus}
						onPointerDown={keepFocus}
						ref={btnRef}
					/>
				}
			>
				{playing ? <StopSquareGlyph /> : <VolumeGlyph />}
			</Tooltip.Trigger>
			<Tooltip.Portal>
				<Tooltip.Positioner side="top">
					<Tooltip.Popup>{label}</Tooltip.Popup>
				</Tooltip.Positioner>
			</Tooltip.Portal>
		</Tooltip.Root>
	);

	return (
		<BuiltIn
			{...props}
			copy={
				<>
					{copy}
					{readAloudBtn}
				</>
			}
		/>
	);
}
