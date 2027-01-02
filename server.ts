// roam-test: keeps no state
import { allow, constant, defineFacet, deny, forbidden, invalid } from "@earendil-works/pi-roam/v1";
import { callerKey, Gives } from "@earendil-works/pi-roam/v1/server";
import { SessionVoice, VOICE_LANGUAGE_PATTERN, VoiceGlossary } from "./contract.ts";
import { SessionVoiceStore, serveStore, VoiceGlossaryStore } from "./store.ts";
import {
	parseVoiceGlossaryJson,
	serializeVoiceGlossary,
	validateVoiceGlossary,
} from "./voice-helpers.ts";
import { isSafeVoiceName, serveVoiceRoutes } from "./voice-server.ts";

const VOICE_LANGUAGE_RE = new RegExp(VOICE_LANGUAGE_PATTERN);
const NOT_PERSON_GLOSSARY = deny("work.voice: only people have a personal voice vocabulary");

function validateVoiceId(raw: string): string {
	const clean = raw.trim();
	if (clean.length === 0) return "";
	if (!isSafeVoiceName(clean)) {
		throw invalid("args", `work.voice: invalid voice name "${clean}"`);
	}
	return clean;
}

function validateVoiceLanguage(raw: string): string {
	const clean = raw.trim();
	if (clean.length < 2 || clean.length > 20 || !VOICE_LANGUAGE_RE.test(clean)) {
		throw invalid("args", `work.voice: invalid voice language "${clean}"`);
	}
	return clean;
}

export default defineFacet((host, self) => {
	serveStore(host);
	serveVoiceRoutes(self);

	host.serve(
		VoiceGlossary,
		(_params, _principal, { person }, objSelf) => {
			const store = objSelf.get(VoiceGlossaryStore, {});
			const read = objSelf.liveQuery(store.glossaries.one, { person }, { first: 1 });
			return {
				entries: objSelf.derive([read], ([{ rows }]) => [...parseVoiceGlossaryJson(rows[0]?.entriesJson)]),
				set: async ({ entries }, ctx) => {
					let normalized: ReturnType<typeof validateVoiceGlossary>;
					try {
						normalized = validateVoiceGlossary(entries);
					} catch (err) {
						throw invalid("args", err instanceof Error ? err.message : "work.voice: invalid vocabulary entries");
					}
					await store.set({ person, entriesJson: serializeVoiceGlossary(normalized) }, ctx);
					return null;
				},
			};
		},
		{
			admit: (_params, principal) =>
				constant(principal.kind === "person" ? allow({ person: principal.person }) : NOT_PERSON_GLOSSARY),
		},
	);

	host.serve(
		SessionVoice,
		({ session }, _principal, admitted, objSelf) => {
			const store = objSelf.get(SessionVoiceStore, {});
			const read = objSelf.liveQuery(store.voices.one, { session }, { first: 1 });
			return {
				voiceId: objSelf.derive([read], ([{ rows }]) => rows[0]?.voiceId ?? ""),
				lang: objSelf.derive([read], ([{ rows }]) => rows[0]?.lang ?? ""),
				canEdit: constant(admitted.canEdit),
				set: async ({ voiceId, lang }, ctx) => {
					if (!admitted.canEdit) {
						throw forbidden("work.voice: not allowed to change this session's voice settings");
					}
					const cleanVoiceId = voiceId === undefined ? undefined : validateVoiceId(voiceId);
					const cleanLang = lang === undefined ? undefined : validateVoiceLanguage(lang);
					if (cleanVoiceId === undefined && cleanLang === undefined) return null;
					await store.patch(
						{
							session,
							...(cleanVoiceId !== undefined ? { voiceId: cleanVoiceId } : {}),
							...(cleanLang !== undefined ? { lang: cleanLang } : {}),
						},
						ctx,
					);
					return null;
				},
			};
		},
		{
			admit: ({ session }, principal, admitSelf) => {
				if (principal.kind !== "person") {
					return constant(deny("work.voice: only people may access session voice settings"));
				}
				const gives = admitSelf.get(Gives, { workspace: session, callerKey: callerKey(principal) }).answers;
				return admitSelf.derive([gives], ([answers]) => {
					const ans = answers[session];
					if (ans === undefined) return deny("work.voice: no access to this session");
					return allow({ canEdit: ans.ticks.includes("rename") });
				});
			},
		},
	);
});
