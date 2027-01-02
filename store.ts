import {
	eq,
	type FacetHost,
	method,
	nul,
	obj,
	opt,
	PersonId,
	type PiRoamPrincipal,
	queries,
	query,
	SessionId,
	type Static,
	str,
} from "@earendil-works/pi-roam/v1";
import { voicePlugin } from "./plugin.ts";

export const StoredSessionVoice = obj({
	session: SessionId,
	voiceId: str(),
	lang: str(),
});

export type StoredSessionVoice = Static<typeof StoredSessionVoice>;

const SessionVoices = voicePlugin.table("session-voice", {
	version: 1,
	columns: {
		session: SessionId,
		voiceId: str(),
		lang: str(),
	},
	key: ["session"],
});

export const SessionVoiceStore = voicePlugin.local("store", {
	version: 1,
	params: {},
	members: {
		voices: queries(StoredSessionVoice, { one: obj({ session: SessionId }) }),
		patch: method(
			obj({
				session: SessionId,
				voiceId: opt(str()),
				lang: opt(str()),
			}),
			StoredSessionVoice,
		),
	},
});

export const StoredVoiceGlossary = obj({
	person: PersonId,
	entriesJson: str(),
});

export type StoredVoiceGlossary = Static<typeof StoredVoiceGlossary>;

const PersonVoiceGlossary = voicePlugin.table("person-voice-glossary", {
	version: 1,
	columns: {
		person: PersonId,
		entriesJson: str(),
	},
	key: ["person"],
});

export const VoiceGlossaryStore = voicePlugin.local("glossary-store", {
	version: 1,
	params: {},
	members: {
		glossaries: queries(StoredVoiceGlossary, { one: obj({ person: PersonId }) }),
		read: method(obj({ person: PersonId }), str()),
		set: method(obj({ person: PersonId, entriesJson: str() }), nul()),
	},
});

export function serveStore(host: FacetHost<PiRoamPrincipal>): void {
	host.serve(SessionVoiceStore, (_params, self) => {
		const table = self.table(SessionVoices);

		return {
			voices: self.queries(
				table,
				{
					map: ({ session, voiceId, lang }) => ({ session, voiceId, lang }),
					reads: ["session", "voiceId", "lang"],
				},
				{
					one: ({ session }: { session: SessionId }) =>
						query(SessionVoices).where((row) => eq(row.session, session)),
				},
			),
			patch: ({ session, voiceId, lang }, ctx) =>
				self.tx(async (tx) => {
					const existing = await tx.get(table, { session });
					const next: StoredSessionVoice = {
						session,
						voiceId: voiceId ?? existing?.voiceId ?? "",
						lang: lang ?? existing?.lang ?? "",
					};
					tx.put(table, next);
					return next;
				}, ctx),
		};
	});

	host.serve(VoiceGlossaryStore, (_params, self) => {
		const table = self.table(PersonVoiceGlossary);

		return {
			glossaries: self.queries(
				table,
				{
					map: ({ person, entriesJson }) => ({ person, entriesJson }),
					reads: ["person", "entriesJson"],
				},
				{
					one: ({ person }: { person: PersonId }) =>
						query(PersonVoiceGlossary).where((row) => eq(row.person, person)),
				},
			),
			read: ({ person }, ctx) =>
				self.tx(async (tx) => {
					const row = await tx.get(table, { person });
					return row?.entriesJson ?? "[]";
				}, ctx),
			set: ({ person, entriesJson }, ctx) =>
				self.tx(async (tx) => {
					tx.put(table, { person, entriesJson });
					return null;
				}, ctx),
		};
	});
}
