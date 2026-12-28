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
import { SessionVoice } from "../contract.ts";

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
});
