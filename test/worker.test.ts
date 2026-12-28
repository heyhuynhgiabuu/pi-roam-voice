import assert from "node:assert/strict";
import { afterEach, describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import {
	BACKGROUND_CONTEXT as context,
	type Ctx,
	type PiRoamPrincipal,
	sessionOf,
	until,
	withTicks,
} from "@earendil-works/pi-roam/v1";
import type { ConversationKey } from "@earendil-works/pi-roam/v1/harness";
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
import { VoiceMode } from "../contract.ts";
import { createVoiceHoldStore, formatVoicePrompt, VOICE_PROMPT } from "../worker.ts";

const ROOT = fileURLToPath(new URL("../", import.meta.url));

let server: TestServer | undefined;

async function as<T>(who: PagePerson, fn: (ctx: Ctx<PiRoamPrincipal>) => Promise<T>): Promise<T> {
	return (await server!.client(who, context)).root(fn, context);
}

afterEach(async () => {
	await server?.close(context);
	server = undefined;
});

describe("work.voice worker VoiceMode", () => {
	it("activates VOICE_PROMPT only while at least one caller hold is on and isolates host stores", () => {
		const hostA = createVoiceHoldStore();
		const hostB = createVoiceHoldStore();
		assert.equal(hostA.section("1"), undefined);

		hostA.set("1", "person:p1:1", true, "vi-VN");
		const viPrompt = hostA.section("1");
		assert.ok(viPrompt?.includes(VOICE_PROMPT));
		assert.ok(viPrompt?.includes("Vietnamese"));
		assert.equal(hostB.section("1"), undefined, "isolated worker hosts must not cross-contaminate conversation 1");

		hostA.set("1", "person:p1:2", true, "en-US");
		hostA.set("1", "person:p1:1", false);
		assert.equal(hostA.section("1"), VOICE_PROMPT);

		hostA.set("1", "person:p1:2", false);
		assert.equal(hostA.section("1"), undefined);
	});

	it("formats English prompt concisely, handles auto bilingual mode, and appends spoken language directive for non-English tags", () => {
		assert.equal(formatVoicePrompt(undefined), VOICE_PROMPT);
		assert.equal(formatVoicePrompt("en-US"), VOICE_PROMPT);
		const autoPrompt = formatVoicePrompt("auto");
		assert.ok(autoPrompt.includes(VOICE_PROMPT));
		assert.ok(autoPrompt.includes("Match the language"));
		const vi = formatVoicePrompt("vi-VN");
		assert.ok(vi.includes("Speak Vietnamese"));
	});

	it("serves VoiceMode RBAC on a real session worker and clears hold on release", async () => {
		server = await testServer({ plugins: [ROOT] }, context);
		const owner = await machineOwner(server, context);
		const outsider = await invitedPerson(server, { name: "Outsider", in: [], role: "viewer" }, context);

		const session = await server.host.root(async (ctx) => {
			const things = await ctx.get(Things, {});
			const pi = await things.pi({}, ctx);
			const made = await makeWorkspace(
				things,
				SessionWorkspace,
				{
					workspace: pi,
					name: `VoiceMode Session ${Date.now()}`,
					input: {},
					by: { kind: "person", person: owner.person },
				},
				ctx,
			);
			return sessionOf(made.workspace);
		}, context);

		const sessionViewer = await invitedPerson(server, { name: "SessionViewer", in: [session], role: "viewer" }, context);
		const params = { session, conversation: "1" as ConversationKey };

		await assert.rejects(
			() => as(outsider, (ctx) => ctx.get(VoiceMode, params)),
			/access|not allowed|denied|forbidden/i,
		);

		await as(sessionViewer, async (ctx) => {
			const obj = await ctx.get(VoiceMode, params);
			const read = withTicks(obj, "read");
			const send = withTicks(obj, "send");
			assert.ok(read !== undefined, "viewer should get read tick");
			assert.equal(send, undefined, "viewer must NOT get send tick on VoiceMode");
			assert.equal(await until(read.on, (v) => v === false, within("viewer initial on", ctx)), false);
		});

		await as(owner, async (ctx) => {
			const obj = await ctx.get(VoiceMode, params);
			const send = withTicks(obj, "send");
			assert.ok(send !== undefined, "owner should get send tick");
			await send.set({ on: true, language: "auto" }, ctx);
			assert.equal(await until(send.on, (v) => v === true, within("owner set on", ctx)), true);
		});

		await as(owner, async (ctx) => {
			const obj = await ctx.get(VoiceMode, params);
			const read = withTicks(obj, "read")!;
			assert.equal(await until(read.on, (v) => v === false, within("after release", ctx)), false);
		});
	});
});
