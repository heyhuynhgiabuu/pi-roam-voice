import { Button, Text } from "@earendil-works/elanor-react";
import { useMessages } from "@earendil-works/pi-roam/v1/web";
import { useState } from "react";
import { messages } from "../messages.ts";
import { deriveSttEngineLabel } from "../voice-helpers.ts";
import styles from "./voice.module.css";
import { VoicePickerModal } from "./voice-picker-modal.tsx";
import {
	type AudioInputDevice,
	useAudioInputs,
	useVoicePreferences,
	useVoiceStatus,
	type VoicePreferences,
	type VoiceStatus,
} from "./voice-prefs.ts";
import { SessionVoiceSettings, type SessionVoiceSettingsProps } from "./web-plugin.ts";

export { SessionVoiceSettings, type SessionVoiceSettingsProps };

/**
 * Shared consumer Voice preference fields (4 clean controls: Voice, Language, Microphone, Volume)
 * used identically in Settings -> Voice and embedded `SessionVoiceSettings`.
 */
export function VoicePreferencesFields({
	prefs,
	status,
	devices,
	onUpdate,
	onOpenPicker,
	simpleStatus = false,
}: {
	readonly prefs: VoicePreferences;
	readonly status: VoiceStatus | undefined;
	readonly devices: readonly AudioInputDevice[];
	readonly onUpdate: (patch: Partial<VoicePreferences>) => void;
	readonly onOpenPicker: () => void;
	readonly simpleStatus?: boolean;
}) {
	const { t } = useMessages(messages);

	const statusText =
		status === undefined
			? t("voicePrivacyNote")
			: simpleStatus
				? status.tts.available || status.stt.available
					? t("voiceStatusReady")
					: t("voiceStatusBrowser")
				: `TTS: ${status.tts.available ? (status.tts.provider === "vieneu" ? "VieNeu-TTS" : "Local TTS") : "Browser"} · Mic: ${deriveSttEngineLabel(status.stt.model, status.stt.available)}`;

	return (
		<>
			<div className={styles.voiceSettingRow}>
				<div className={styles.voiceSettingInfo}>
					<span className={styles.fieldLabel}>{t("voiceSelectLabel")}</span>
					<Text className={styles.panelHint}>{prefs.voiceId || status?.tts.defaultVoice || "Browser"}</Text>
				</div>
				<Button density="compact" hierarchy="secondary" onClick={onOpenPicker}>
					{t("voiceChange")}
				</Button>
			</div>

			<div className={styles.voiceLangRow}>
				{(["auto", "vi-VN", "en-US"] as const).map((code) => (
					<button
						aria-pressed={prefs.lang === code}
						className={prefs.lang === code ? styles.pickerChipActive : styles.pickerChip}
						key={code}
						onClick={() => onUpdate({ lang: code })}
						type="button"
					>
						{code === "auto" ? t("voiceLangAuto") : code === "vi-VN" ? "Tiếng Việt" : "English"}
					</button>
				))}
			</div>

			<label className={styles.field}>
				<span className={styles.fieldLabel}>{t("voiceMicDevice")}</span>
				<select
					className={styles.select}
					onChange={(e) => onUpdate({ micDeviceId: e.target.value })}
					value={prefs.micDeviceId}
				>
					<option value="">{t("voiceSystemDefault")}</option>
					{devices.map((dev) => (
						<option key={dev.deviceId} value={dev.deviceId}>
							{dev.label}
						</option>
					))}
				</select>
			</label>

			<label className={styles.field}>
				<div className={styles.volumeHead}>
					<span className={styles.fieldLabel}>{t("voiceVolume")}</span>
					<span className={styles.volumeMeter}>{`${Math.round(prefs.volume * 100)}%`}</span>
				</div>
				<input
					className={styles.volumeSlider}
					max={100}
					min={0}
					onChange={(e) => onUpdate({ volume: Number(e.target.value) / 100 })}
					step={5}
					type="range"
					value={Math.round(prefs.volume * 100)}
				/>
			</label>

			<Text className={styles.panelHint} data-voice-status-line="">
				{statusText}
			</Text>
		</>
	);
}

/** Per-session Voice settings implementation registered under `SessionVoiceSettings` (`work.voice.session-settings`). */
export function SessionVoiceSettingsImpl({ session, label, simpleStatus = false }: SessionVoiceSettingsProps) {
	const { prefs, updatePrefs } = useVoicePreferences(session);
	const status = useVoiceStatus();
	const { devices } = useAudioInputs();
	const [pickerOpen, setPickerOpen] = useState(false);

	return (
		<div className={styles.sessionVoiceSettings} data-voice-session-settings={session}>
			<VoicePreferencesFields
				devices={devices}
				onOpenPicker={() => setPickerOpen(true)}
				onUpdate={updatePrefs}
				prefs={prefs}
				simpleStatus={simpleStatus}
				status={status}
			/>

			{pickerOpen && (
				<VoicePickerModal
					botName={label ?? "Pi"}
					currentVoice={prefs.voiceId}
					lang={prefs.lang}
					onClose={() => setPickerOpen(false)}
					onSelect={(voiceId) => updatePrefs({ voiceId })}
					simpleStatus={simpleStatus}
					status={status}
					volume={prefs.volume}
				/>
			)}
		</div>
	);
}

/** Global "Settings -> Voice" preference section shared across Coding sessions and companion apps. */
export function VoiceSettingsSection() {
	const { prefs, updatePrefs } = useVoicePreferences(undefined);
	const status = useVoiceStatus();
	const { devices } = useAudioInputs();
	const [pickerOpen, setPickerOpen] = useState(false);

	return (
		<div className={styles.voiceSettingsPane} data-voice-global-settings="">
			<VoicePreferencesFields
				devices={devices}
				onOpenPicker={() => setPickerOpen(true)}
				onUpdate={updatePrefs}
				prefs={prefs}
				status={status}
			/>

			{pickerOpen && (
				<VoicePickerModal
					botName="Pi"
					currentVoice={prefs.voiceId}
					lang={prefs.lang}
					onClose={() => setPickerOpen(false)}
					onSelect={(voiceId) => updatePrefs({ voiceId })}
					status={status}
					volume={prefs.volume}
				/>
			)}
		</div>
	);
}
