import { defineFacet, type PiRoamPrincipal } from "@earendil-works/pi-roam/v1";
import { admitBySessionAccess, defineExtension, section } from "@earendil-works/pi-roam/v1/worker";
import { HarnessPlugins } from "@earendil-works/pi-roam/v1/worker/harness";
import { VoiceMode } from "./contract.ts";
import { voicePlugin } from "./plugin.ts";

/** Prompt guidance active only while at least one person holds Realtime Voice Mode on. */
export const VOICE_PROMPT = [
	"The person is talking to you by voice: their messages are transcribed speech (expect minor recognition errors; read",
	"them charitably and infer what they meant smoothly — never scold them about transcription quality), and your text",
	"replies are read aloud sentence by sentence. Reply in short, plain spoken sentences: no Markdown, headings, bullet",
	"lists, tables, code blocks, URLs, or long file paths; state what matters first and offer details on request.",
	"Before calling web search, research, bash, or multi-step tools, first say one brief phrase under ten words telling",
	"the user what you are checking so silence while you work is not confusing. Direct answers and trivial single reads",
	"need no announcement.",
].join(" ");

export function voiceLanguageName(language: string): string {
	try {
		return new Intl.DisplayNames(["en"], { type: "language" }).of(language) ?? language;
	} catch {
		return language;
	}
}

export function formatVoicePrompt(language: string | undefined): string {
	if (language === undefined || language.toLowerCase().split("-")[0] === "en") return VOICE_PROMPT;
	if (language.toLowerCase() === "auto") {
		return `${VOICE_PROMPT} Match the language the person spoke: reply in natural Vietnamese (keeping English technical terms where natural) when they speak Vietnamese or mixed Vietnamese-English, and in English when they speak English.`;
	}
	const name = voiceLanguageName(language);
	return `${VOICE_PROMPT} Speak ${name}: reply in ${name}, since your replies are read aloud in ${name}.`;
}

export type VoiceHoldStore = {
	set(conversation: string, callerId: string, on: boolean, language?: string): void;
	section(conversation: string): string | undefined;
};

/** Per-worker-host hold store so co-located test workers never cross-contaminate conversation `"1"`. */
export function createVoiceHoldStore(): VoiceHoldStore {
	const active = new Map<string, Map<string, string | undefined>>();
	return {
		set(conversation, callerId, on, language) {
			const holders = active.get(conversation) ?? new Map<string, string | undefined>();
			if (on) {
				holders.set(callerId, language);
				active.set(conversation, holders);
				return;
			}
			holders.delete(callerId);
			if (holders.size === 0) active.delete(conversation);
		},
		section(conversation) {
			const holders = active.get(conversation);
			if (holders === undefined || holders.size === 0) return undefined;
			const languages = [...holders.values()];
			return formatVoicePrompt(languages.at(-1));
		},
	};
}

function principalKey(principal: PiRoamPrincipal): string {
	switch (principal.kind) {
		case "person":
			return `person:${principal.person}`;
		case "worker":
			return `worker:${principal.session}`;
		default:
			return principal.kind;
	}
}

export default defineFacet((host, self) => {
	const holds = createVoiceHoldStore();
	let callerSeq = 0;

	const voicePromptExtension = defineExtension({
		name: voicePlugin.id("voice-prompt"),
		sections: [section("voice", ({ conversationId }) => holds.section(String(conversationId)))],
	});

	self.contribute(HarnessPlugins, [voicePromptExtension]);
	host.serve(
		VoiceMode,
		({ conversation }, principal, _admitted, objSelf) => {
			// One VoiceMode object per principal (Chord keys remotes by contract+params+principal);
			// dropping the last page hold immediately fires objSelf.open cleanup (linger: false).
			const callerId = `${principalKey(principal)}:${++callerSeq}`;
			const on = objSelf.writable(false);
			objSelf.open(
				async () => callerId,
				() => holds.set(conversation, callerId, false),
			);
			return {
				on: () => objSelf.derive([on], ([value]) => value),
				set: async ({ on: next, language }) => {
					holds.set(conversation, callerId, next, language);
					on.set(next);
					return null;
				},
			};
		},
		{ admit: admitBySessionAccess(VoiceMode) },
	);
});
