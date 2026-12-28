import { bool, method, nul, obj, opt, Server, Session, SessionId, str } from "@earendil-works/pi-roam/v1";
import { ConversationKey } from "@earendil-works/pi-roam/v1/harness";
import { voicePlugin } from "./plugin.ts";

export { messages } from "./messages.ts";

export const VOICE_LANGUAGE_PATTERN = "^(auto|[A-Za-z]{2,3}(-[A-Za-z0-9]{2,8}){0,3})$";
export const VoiceLanguage = str({ min: 2, max: 20, pattern: VOICE_LANGUAGE_PATTERN });

/** Cross-device synced voice & spoken language choice per session. */
export const SessionVoice = voicePlugin.remote("session-voice", {
	version: 1,
	params: { session: SessionId },
	hostAddress: () => Server(),
	admission: obj({ canEdit: bool() }),
	state: {
		voiceId: str(),
		lang: str(),
		canEdit: bool(),
	},
	methods: {
		set: method(
			obj({
				voiceId: opt(str({ max: 80 })),
				lang: opt(VoiceLanguage),
			}),
			nul(),
		),
	},
});

/**
 * Per-hold voice mode switch on a session's worker: while at least one caller holds it ON,
 * the conversation prompt includes concise spoken-style instructions. Automatically clears
 * on disconnect or tab close when the Chord hold ends.
 */
export const VoiceMode = voicePlugin.remote(
	"voice-mode",
	{
		version: 1,
		params: { session: SessionId, conversation: ConversationKey },
		hostAddress: ({ session }) => Session({ session }),
		admission: obj({}),
		state: { on: bool() },
		methods: {
			set: method(obj({ on: bool(), language: opt(VoiceLanguage) }), nul()),
		},
		ticks: {
			read: { gives: ["on"] },
			send: { gives: ["on", "set"] },
		},
	},
	// Never linger page holds (default 30s) so stopping Realtime Voice clears VOICE_PROMPT immediately.
	{ linger: false },
);

export const VOICE_STATUS_PATH = voicePlugin.route("voice/status");
export const VOICE_TTS_PATH = voicePlugin.route("voice/tts");
export const VOICE_STT_PATH = voicePlugin.route("voice/stt");
