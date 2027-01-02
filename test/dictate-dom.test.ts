import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
	attachDictateAutoStopOnSend,
	ESCAPE_DOC_GUARD_SELECTOR,
	ESCAPE_TARGET_GUARD_SELECTOR,
	type PanelDomLike,
	shouldCancelDictateOnEscape,
	shouldFocusComposer,
} from "../web/voice/dictate-dom.ts";

class FakeEventTarget implements PanelDomLike {
	readonly #listeners = new Map<string, Set<(event: unknown) => void>>();
	readonly #attrs = new Set<string>();
	readonly #children = new Set<unknown>();
	readonly #emptyWatchers = new Set<() => void>();

	setEmpty(empty: boolean): void {
		const had = this.#attrs.has("data-empty");
		if (empty) this.#attrs.add("data-empty");
		else this.#attrs.delete("data-empty");
		if (had !== empty) {
			for (const cb of [...this.#emptyWatchers]) cb();
		}
	}

	hasAttribute(name: string): boolean {
		return this.#attrs.has(name);
	}

	addChild(node: unknown): void {
		this.#children.add(node);
	}

	contains(node: unknown): boolean {
		return node === this || this.#children.has(node);
	}

	observeEmpty(cb: () => void): () => void {
		this.#emptyWatchers.add(cb);
		return () => this.#emptyWatchers.delete(cb);
	}

	addEventListener(type: string, listener: (event: unknown) => void): void {
		const set = this.#listeners.get(type) ?? new Set();
		set.add(listener);
		this.#listeners.set(type, set);
	}

	removeEventListener(type: string, listener: (event: unknown) => void): void {
		this.#listeners.get(type)?.delete(listener);
	}

	dispatch(type: string, event: unknown): void {
		for (const listener of [...(this.#listeners.get(type) ?? [])]) {
			listener(event);
		}
	}
}

describe("dictate-dom Escape, Send auto-stop, and focus guards", () => {
	it("cancels Dictate on Escape even when a Base UI Tooltip is open, while yielding to real popups/dialogs/IME", () => {
		const makeDoc = (openSelectors: readonly string[]) => ({
			querySelector: (selector: string) => {
				assert.equal(selector, ESCAPE_DOC_GUARD_SELECTOR);
				return openSelectors.some((sel) => selector.includes(sel)) ? {} : null;
			},
		});

		// 1. Plain Escape with hovered/focused Base UI Tooltip (data-popup-open + data-base-ui-tooltip-trigger) MUST cancel
		const tooltipTriggerTarget = {
			closest: (selector: string) => {
				assert.equal(selector, ESCAPE_TARGET_GUARD_SELECTOR);
				// Mirrors browser :not([data-base-ui-tooltip-trigger]) exclusion on Tooltip.Trigger
				return selector.includes(":not([data-base-ui-tooltip-trigger])") ? null : {};
			},
		};
		assert.equal(
			shouldCancelDictateOnEscape({ key: "Escape", target: tooltipTriggerTarget }, { querySelector: () => null }),
			true,
			"hovered/focused Base UI Tooltip trigger must not block Escape from cancelling Dictate",
		);

		// 2. Open Dialog, Menu, Listbox, or non-tooltip Popover (e.g. @ mentions / MoreButtons) MUST yield
		assert.equal(
			shouldCancelDictateOnEscape({ key: "Escape" }, makeDoc(['[role="dialog"]:not([hidden])'])),
			false,
		);
		assert.equal(
			shouldCancelDictateOnEscape({ key: "Escape" }, makeDoc(['[role="menu"]:not([hidden])'])),
			false,
		);
		assert.equal(
			shouldCancelDictateOnEscape({ key: "Escape" }, makeDoc(['[role="listbox"]:not([hidden])'])),
			false,
		);
		assert.equal(
			shouldCancelDictateOnEscape(
				{ key: "Escape", target: { closest: () => ({}) } },
				{ querySelector: () => null },
			),
			false,
		);

		// 3. IME composition and modified chords (Cmd+Esc, Shift+Esc) MUST yield
		assert.equal(
			shouldCancelDictateOnEscape({ key: "Escape", isComposing: true }, { querySelector: () => null }),
			false,
		);
		assert.equal(
			shouldCancelDictateOnEscape({ key: "Escape", keyCode: 229 }, { querySelector: () => null }),
			false,
		);
		assert.equal(
			shouldCancelDictateOnEscape({ key: "Escape", metaKey: true }, { querySelector: () => null }),
			false,
		);
		assert.equal(
			shouldCancelDictateOnEscape({ key: "Enter" }, { querySelector: () => null }),
			false,
		);
	});

	it("stops Dictate on Send click, SendMenu click, and Enter submit, while ignoring Arrow+Backspace, Cmd+A+Cmd+Z, and typing", () => {
		const panel = new FakeEventTarget();
		const docListeners = new Map<string, Set<(event: unknown) => void>>();
		let sendMenuOpen = false;
		const doc = {
			querySelector: (selector: string) => (selector === "[data-composer-send-menu]" && sendMenuOpen ? {} : null),
			addEventListener: (type: string, fn: (e: unknown) => void) => {
				const set = docListeners.get(type) ?? new Set();
				set.add(fn);
				docListeners.set(type, set);
			},
			removeEventListener: (type: string, fn: (e: unknown) => void) => {
				docListeners.get(type)?.delete(fn);
			},
			dispatch: (type: string, event: unknown) => {
				for (const fn of [...(docListeners.get(type) ?? [])]) fn(event);
			},
		};

		let cancels = 0;
		const detach = attachDictateAutoStopOnSend({
			panel,
			doc,
			onCancel: () => {
				cancels += 1;
			},
			observeEmptyChange: (cb) => panel.observeEmpty(cb),
			pendingWindowMs: 250,
		});

		// 1. ArrowLeft -> chip Backspace (no beforeinput) within 250ms MUST NOT cancel Dictate
		panel.setEmpty(false);
		panel.dispatch("keydown", { key: "ArrowLeft" });
		panel.dispatch("keydown", { key: "Backspace" });
		panel.setEmpty(true);
		assert.equal(cancels, 0, "ArrowLeft followed by chip Backspace must not stop Dictate");

		// 2. Cmd+A -> Cmd+Z (undo without beforeinput) MUST NOT cancel Dictate
		panel.setEmpty(false);
		panel.dispatch("keydown", { key: "a", metaKey: true });
		panel.dispatch("keydown", { key: "z", metaKey: true });
		panel.setEmpty(true);
		assert.equal(cancels, 0, "Cmd+A followed by Cmd+Z must not stop Dictate");

		// 3. Normal key followed by beforeinput (e.g. cut/edit) MUST disarm and not cancel
		panel.setEmpty(false);
		panel.dispatch("keydown", { key: "x" });
		panel.dispatch("beforeinput", {});
		panel.setEmpty(true);
		assert.equal(cancels, 0, "beforeinput must disarm pending submit window");

		// 4. Desktop Enter Send shortcut (preventDefault -> no beforeinput -> data-empty flips) MUST cancel
		panel.setEmpty(false);
		panel.dispatch("keydown", { key: "Enter" });
		panel.setEmpty(true);
		assert.equal(cancels, 1, "Enter submitting composer must stop Dictate");

		// 5. Clicking enabled [data-composer-send] with SendMenu closed MUST cancel immediately
		panel.setEmpty(false);
		sendMenuOpen = false;
		panel.dispatch("click", {
			target: { closest: (sel: string) => (sel === "[data-composer-send]:not(:disabled)" ? {} : null) },
		});
		assert.equal(cancels, 2, "Send button click must stop Dictate immediately");

		// 6. Clicking [data-composer-send] while SendMenu is open does NOT cancel yet;
		//    clicking [data-composer-send-as] cancels ONLY when *this* panel flips to empty (split-pane safe)
		panel.setEmpty(false);
		sendMenuOpen = true;
		panel.dispatch("click", {
			target: { closest: (sel: string) => (sel === "[data-composer-send]:not(:disabled)" ? {} : null) },
		});
		assert.equal(cancels, 2);

		// Another pane sends via SendMenu -> this panel stays non-empty -> NO cross-pane cancel!
		doc.dispatch("click", {
			target: { closest: (sel: string) => (sel.includes("[data-composer-send-as]") ? {} : null) },
		});
		assert.equal(cancels, 2);

		// This panel actually empties -> cancels!
		panel.setEmpty(true);
		assert.equal(cancels, 3, "SendMenu item emptying this panel must stop Dictate");

		detach();
		// After detach, events no longer fire
		panel.setEmpty(false);
		panel.dispatch("keydown", { key: "Enter" });
		panel.setEmpty(true);
		assert.equal(cancels, 3);
	});

	it("guards desktop focus return so background dictation never steals focus outside the composer panel", () => {
		const panel = new FakeEventTarget();
		const body = {};
		const prompt = {};
		const outsideSettingsInput = {};
		panel.addChild(prompt);

		assert.equal(shouldFocusComposer(panel, null, body), true);
		assert.equal(shouldFocusComposer(panel, body, body), true);
		assert.equal(shouldFocusComposer(panel, prompt, body), true);
		assert.equal(
			shouldFocusComposer(panel, outsideSettingsInput, body),
			false,
			"focus inside another pane or Settings must not be stolen",
		);
	});
});
