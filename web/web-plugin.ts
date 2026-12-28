import type { SessionId } from "@earendil-works/pi-roam/v1";
import { plugin } from "@earendil-works/pi-roam/v1/web";

/** The web plugin helper for declaring component tokens (`work.voice.<short>`). */
export const voiceWeb = plugin("work.voice");

export type SessionVoiceSettingsProps = {
	readonly session: SessionId;
	readonly label?: string;
	readonly simpleStatus?: boolean;
};

/**
 * Component token (`work.voice.session-settings`) contributed to `Components` so companion apps
 * (such as `work.bots`) can embed per-session voice & language controls with zero cross-plugin import.
 */
export const SessionVoiceSettings = voiceWeb.component<SessionVoiceSettingsProps>("session-settings");
