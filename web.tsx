import { defineFacet, Translations } from "@earendil-works/pi-roam/v1";
import { Components, componentOf } from "@earendil-works/pi-roam/v1/web";
import { preferenceSection } from "@earendil-works/pi-roam/v1/web/preferences";
import { AnswerFoot, composerPart } from "@earendil-works/pi-roam/v1/web/transcript";
import { messages } from "./messages.ts";
import { voicePlugin } from "./plugin.ts";
import { VoiceAnswerFoot } from "./web/answer-read-aloud.tsx";
import { ComposerVoiceControls, ComposerVoiceStatus } from "./web/composer-voice.tsx";
import { MicGlyph } from "./web/voice-icons.tsx";
import { SessionVoiceSettings, SessionVoiceSettingsImpl, VoiceSettingsSection } from "./web/voice-settings.tsx";

export default defineFacet((_host, self) => {
	self.contribute(Translations, messages.translations);
	self.contribute(Components, [
		componentOf(SessionVoiceSettings, SessionVoiceSettingsImpl),
		componentOf(AnswerFoot, VoiceAnswerFoot, { replaces: true }),
	]);
	composerPart(self, {
		slot: "controls",
		part: voicePlugin.id("voice-controls"),
		component: ComposerVoiceControls,
	});
	composerPart(self, {
		slot: "below",
		part: voicePlugin.id("voice-status"),
		component: ComposerVoiceStatus,
	});
	preferenceSection(self, {
		name: "voice",
		title: messages.message("voiceMode"),
		icon: MicGlyph,
		component: VoiceSettingsSection,
	});
});
