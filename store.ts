import {
	eq,
	type FacetHost,
	method,
	obj,
	opt,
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
}
