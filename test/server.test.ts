import assert from "node:assert/strict";
import { afterEach, describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import {
	BACKGROUND_CONTEXT as context,
	type Ctx,
	type PiRoamPrincipal,
	type SessionId,
	sessionOf,
	until,
} from "@earendil-works/pi-roam/v1";
import { makeWorkspace, Things } from "@earendil-works/pi-roam/v1/server";
import { SessionWorkspace } from "@earendil-works/pi-roam/v1/sessions";
import {
	owner as machineOwner,
	type PagePerson,
	person as invitedPerson,
	type TestServer,
	testServer,
	within,
} from "@earendil-works/pi-roam/v1/testing";
import { SessionVoice, VoiceGlossary } from "../contract.ts";

const ROOT = fileURLToPath(new URL("../", import.meta.url));

let server: TestServer | undefined;

async function as<T>(who: PagePerson, fn: (ctx: Ctx<PiRoamPrincipal>) => Promise<T>): Promise<T> {
	return (await server!.client(who, context)).root(fn, context);
}

async function createSession(owner: PagePerson, name: string): Promise<SessionId> {
	return server!.host.root(async (ctx) => {
		const things = await ctx.get(Things, {});
		const pi = await things.pi({}, ctx);
		const made = await makeWorkspace(
			things,
			SessionWorkspace,
			{
				workspace: pi,
				name,
				input: {},
				by: { kind: "person", person: owner.person },
			},
			ctx,
		);
		return sessionOf(made.workspace);
	}, context);
}

afterEach(async () => {
	await server?.close(context);
	server = undefined;
});

describe("work.voice server SessionVoice", () => {
	it("enforces RBAC, syncs per-session voiceId & lang independently, and validates inputs", async () => {
		server = await testServer({ plugins: [ROOT] }, context);
		const owner = await machineOwner(server, context);
		const outsider = await invitedPerson(server, { name: "Outsider", in: [], role: "viewer" }, context);

		const englishSession = await createSession(owner, "Tiếng Anh Giao Tiếp");
		const kitchenSession = await createSession(owner, "Bếp Nhà");
		const viewer = await invitedPerson(server, { name: "Viewer", in: [englishSession], role: "viewer" }, context);

		// 1. Outsider is denied access
		await assert.rejects(
			() => as(outsider, (ctx) => ctx.get(SessionVoice, { session: englishSession })),
			/no access|denied|forbidden/i,
		);

		// 2. Owner sets voiceId and lang independently on englishSession without affecting kitchenSession
		await as(owner, async (ctx) => {
			const vEng = await ctx.get(SessionVoice, { session: englishSession });
			assert.equal(await until(vEng.canEdit, (v) => v === true, within("owner canEdit", ctx)), true);
			assert.equal(await until(vEng.voiceId, (v) => v === "", within("initial voiceId", ctx)), "");
			assert.equal(await until(vEng.lang, (v) => v === "", within("initial lang", ctx)), "");

			await vEng.set({ voiceId: "en-US-JennyNeural", lang: "en-US" }, ctx);
			assert.equal(
				await until(vEng.voiceId, (v) => v === "en-US-JennyNeural", within("updated voiceId", ctx)),
				"en-US-JennyNeural",
			);
			assert.equal(await until(vEng.lang, (v) => v === "en-US", within("updated lang", ctx)), "en-US");

			// Partial update of lang preserves voiceId
			await vEng.set({ lang: "auto" }, ctx);
			assert.equal(await until(vEng.lang, (v) => v === "auto", within("partial lang", ctx)), "auto");
			assert.equal(vEng.voiceId.value, "en-US-JennyNeural");

			// Restore en-US and verify partial update of voiceId preserves lang
			await vEng.set({ lang: "en-US" }, ctx);
			await vEng.set({ voiceId: "Hải Đăng" }, ctx);
			assert.equal(await until(vEng.voiceId, (v) => v === "Hải Đăng", within("partial voiceId", ctx)), "Hải Đăng");
			assert.equal(vEng.lang.value, "en-US");

			// Clearing voiceId to "" works cleanly while preserving lang
			await vEng.set({ voiceId: "" }, ctx);
			assert.equal(await until(vEng.voiceId, (v) => v === "", within("cleared voiceId", ctx)), "");
			assert.equal(vEng.lang.value, "en-US");
		});

		// 3. kitchenSession remains completely isolated from englishSession
		await as(owner, async (ctx) => {
			const vKitchen = await ctx.get(SessionVoice, { session: kitchenSession });
			assert.equal(await until(vKitchen.lang, (v) => v === "", within("kitchen lang untouched", ctx)), "");
			await vKitchen.set({ lang: "vi-VN", voiceId: "Hải Đăng" }, ctx);
			assert.equal(await until(vKitchen.lang, (v) => v === "vi-VN", within("kitchen vi-VN", ctx)), "vi-VN");

			const vEng = await ctx.get(SessionVoice, { session: englishSession });
			assert.equal(await until(vEng.lang, (v) => v === "en-US", within("english still en-US", ctx)), "en-US");
		});

		// 4. Viewer sees synced state with canEdit=false and cannot mutate
		await as(viewer, async (ctx) => {
			const vViewer = await ctx.get(SessionVoice, { session: englishSession });
			assert.equal(await until(vViewer.canEdit, (v) => v === false, within("viewer canEdit", ctx)), false);
			assert.equal(await until(vViewer.lang, (v) => v === "en-US", within("viewer reads lang", ctx)), "en-US");
			await assert.rejects(() => vViewer.set({ lang: "vi-VN" }, ctx), /not allowed|forbidden/i);
			await assert.rejects(() => vViewer.set({ voiceId: "Hải Đăng" }, ctx), /not allowed|forbidden/i);
		});

		// 5. Validation rejects unsafe voice names and malformed language tags
		await as(owner, async (ctx) => {
			const vEng = await ctx.get(SessionVoice, { session: englishSession });
			await assert.rejects(() => vEng.set({ voiceId: "../etc/passwd" }, ctx), /invalid|args/i);
			await assert.rejects(() => vEng.set({ voiceId: "; rm -rf /" }, ctx), /invalid|args/i);
			await assert.rejects(() => vEng.set({ lang: "not a valid tag!" }, ctx), /invalid|args|pattern/i);
			await assert.rejects(() => vEng.set({ lang: "x" }, ctx), /invalid|args|min/i);
		});
	});

	it("isolates per-person VoiceGlossary strictly between users and validates entries", async () => {
		server = await testServer({ plugins: [ROOT] }, context);
		const owner = await machineOwner(server, context);
		const spouse = await invitedPerson(server, { name: "Boorin", in: [], role: "viewer" }, context);

		await as(owner, async (ctx) => {
			const g = await ctx.get(VoiceGlossary, {});
			assert.deepEqual(await until(g.entries, (v) => Array.isArray(v), within("initial owner glossary", ctx)), []);
			await g.set(
				{
					entries: [
						{ from: "bibrom", to: "pi-roam" },
						{ from: "Play Drive", to: "Playwright" },
					],
				},
				ctx,
			);
			const saved = await until(g.entries, (v) => v.length === 2, within("owner saved glossary", ctx));
			assert.deepEqual(saved, [
				{ from: "bibrom", to: "pi-roam" },
				{ from: "Play Drive", to: "Playwright" },
			]);

			// Rejects whitespace-only terms, >80-char terms, and >100 entries
			await assert.rejects(() => g.set({ entries: [{ from: "   ", to: "x" }] }, ctx), /invalid|non-empty|args/i);
			await assert.rejects(
				() => g.set({ entries: [{ from: "a".repeat(81), to: "x" }] }, ctx),
				/invalid|at most 80|max|args/i,
			);
			await assert.rejects(
				() =>
					g.set(
						{
							entries: Array.from({ length: 101 }, (_, i) => ({ from: `a${i}`, to: `b${i}` })),
						},
						ctx,
					),
				/invalid|at most 100|args/i,
			);
		});

		// Second person sees her own completely separate glossary (zero leakage from owner's dev aliases)
		await as(spouse, async (ctx) => {
			const g = await ctx.get(VoiceGlossary, {});
			assert.deepEqual(await until(g.entries, (v) => Array.isArray(v), within("spouse starts empty", ctx)), []);
			await g.set({ entries: [{ from: "bu rin", to: "Boorin" }] }, ctx);
			assert.deepEqual(
				await until(g.entries, (v) => v.length === 1, within("spouse saved", ctx)),
				[{ from: "bu rin", to: "Boorin" }],
			);
		});

		// Owner's glossary remains untouched by spouse's write
		await as(owner, async (ctx) => {
			const g = await ctx.get(VoiceGlossary, {});
			assert.deepEqual(
				await until(g.entries, (v) => v.length === 2, within("owner intact", ctx)),
				[
					{ from: "bibrom", to: "pi-roam" },
					{ from: "Play Drive", to: "Playwright" },
				],
			);
		});
	});
});
