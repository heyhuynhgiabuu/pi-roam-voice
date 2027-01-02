/**
 * Pure DOM helpers for Google-style continuous Dictate:
 * - Escape cancellation guard (ignoring hovered/focused Base UI Tooltips while yielding to real popups/dialogs)
 * - Scoped composer Send auto-stop (Send click, SendMenu items, and keyboard Send shortcuts without false stops on undo/chip-delete)
 * - Non-intrusive desktop focus return guard
 */

export const ESCAPE_TARGET_GUARD_SELECTOR =
	'[role="dialog"], [role="menu"], [role="listbox"], [data-popup-open]:not([data-base-ui-tooltip-trigger])';

export const ESCAPE_DOC_GUARD_SELECTOR =
	'[role="dialog"]:not([hidden]), [aria-modal="true"]:not([hidden]), [role="menu"]:not([hidden]), [role="listbox"]:not([hidden]), [data-popup-open]:not([data-base-ui-tooltip-trigger])';

const NON_SUBMIT_KEYS = new Set([
	"Backspace",
	"Delete",
	"Escape",
	"ArrowLeft",
	"ArrowRight",
	"ArrowUp",
	"ArrowDown",
	"Home",
	"End",
	"PageUp",
	"PageDown",
	"Tab",
	"Shift",
	"Control",
	"Alt",
	"Meta",
]);

const NON_SUBMIT_MOD_KEY_RE = /^(a|z|y|x|w|u|k)$/i;

export type EscapeKeyEventLike = {
	readonly key: string;
	readonly isComposing?: boolean;
	readonly keyCode?: number;
	readonly metaKey?: boolean;
	readonly ctrlKey?: boolean;
	readonly altKey?: boolean;
	readonly shiftKey?: boolean;
	readonly target?: unknown;
};

export type QueryableDocLike = {
	readonly querySelector: (selector: string) => unknown;
};

function closestOf(target: unknown, selector: string): unknown {
	if (target === null || target === undefined || typeof target !== "object" || !("closest" in target)) {
		return null;
	}
	const closest = (target as { readonly closest?: unknown }).closest;
	return typeof closest === "function" ? closest.call(target, selector) : null;
}

/** Returns true when a bare Escape keydown should cancel active Dictate without stealing from IME or open menus/dialogs. */
export function shouldCancelDictateOnEscape(
	event: EscapeKeyEventLike,
	doc: QueryableDocLike | undefined,
): boolean {
	if (
		event.key !== "Escape" ||
		event.isComposing === true ||
		event.keyCode === 229 ||
		event.metaKey === true ||
		event.ctrlKey === true ||
		event.altKey === true ||
		event.shiftKey === true
	) {
		return false;
	}
	if (closestOf(event.target, ESCAPE_TARGET_GUARD_SELECTOR) !== null) {
		return false;
	}
	if (doc !== undefined && doc.querySelector(ESCAPE_DOC_GUARD_SELECTOR) !== null) {
		return false;
	}
	return true;
}

export type FocusPanelLike<TNode> = {
	readonly contains: (node: TNode) => boolean;
};

/** Returns true when auto-inserted desktop dictation may return focus to the composer without stealing focus from outside. */
export function shouldFocusComposer<TNode>(
	panel: FocusPanelLike<TNode> | null | undefined,
	activeElement: TNode,
	body: unknown,
): boolean {
	if (activeElement === null || activeElement === undefined || activeElement === body) {
		return true;
	}
	return panel !== null && panel !== undefined && panel.contains(activeElement);
}

export type PanelDomLike = {
	readonly hasAttribute: (name: string) => boolean;
	readonly addEventListener: (type: string, listener: (event: unknown) => void, options?: { capture?: boolean }) => void;
	readonly removeEventListener: (
		type: string,
		listener: (event: unknown) => void,
		options?: { capture?: boolean },
	) => void;
};

export type DocumentDomLike = {
	readonly querySelector: (selector: string) => unknown;
	readonly addEventListener: (type: string, listener: (event: unknown) => void, options?: { capture?: boolean }) => void;
	readonly removeEventListener: (
		type: string,
		listener: (event: unknown) => void,
		options?: { capture?: boolean },
	) => void;
};

export type AutoStopOnSendOptions = {
	readonly panel: PanelDomLike;
	readonly doc: DocumentDomLike;
	readonly onCancel: () => void;
	readonly pendingWindowMs?: number;
	readonly observeEmptyChange?: (onEmptyChange: () => void) => () => void;
};

/**
 * Watches a single `[data-composer]` panel and cancels active continuous Dictate when *this* composer submits
 * (Send button click, portaled SendMenu item click, or keyboard Send shortcut), while ignoring navigation,
 * selection, Backspace/Delete, Undo/Redo/Cut, and normal text edits.
 */
export function attachDictateAutoStopOnSend(opts: AutoStopOnSendOptions): () => void {
	const { panel, doc, onCancel, pendingWindowMs = 250 } = opts;
	let pendingTimer: ReturnType<typeof setTimeout> | undefined;
	let armedNonEmpty = false;

	const disarm = () => {
		armedNonEmpty = false;
		if (pendingTimer !== undefined) {
			clearTimeout(pendingTimer);
			pendingTimer = undefined;
		}
	};

	const arm = () => {
		if (panel.hasAttribute("data-empty")) return;
		disarm();
		armedNonEmpty = true;
		pendingTimer = setTimeout(() => {
			pendingTimer = undefined;
			armedNonEmpty = false;
		}, pendingWindowMs);
		(pendingTimer as { readonly unref?: () => void }).unref?.();
	};

	const onPanelClick = (raw: unknown) => {
		const target = (raw as { readonly target?: unknown } | null)?.target;
		if (
			closestOf(target, "[data-composer-send]:not(:disabled)") !== null &&
			doc.querySelector("[data-composer-send-menu]") === null
		) {
			disarm();
			onCancel();
		}
	};

	const onDocClick = (raw: unknown) => {
		const target = (raw as { readonly target?: unknown } | null)?.target;
		if (closestOf(target, "[data-composer-send-as], [data-composer-send-to]") !== null) {
			arm();
		}
	};

	const onPanelKeyDown = (raw: unknown) => {
		const event = raw as {
			readonly key?: string;
			readonly isComposing?: boolean;
			readonly keyCode?: number;
			readonly metaKey?: boolean;
			readonly ctrlKey?: boolean;
		};
		if (event.isComposing === true || event.keyCode === 229) {
			disarm();
			return;
		}
		const key = event.key ?? "";
		if (NON_SUBMIT_KEYS.has(key) || ((event.metaKey === true || event.ctrlKey === true) && NON_SUBMIT_MOD_KEY_RE.test(key))) {
			disarm();
			return;
		}
		arm();
	};

	// Typing, Shift+Enter newlines, paste, cut, and text deletions fire beforeinput; Send shortcuts call preventDefault() instead.
	const onPanelBeforeInput = () => {
		disarm();
	};

	const onEmptyMutation = () => {
		if (armedNonEmpty && panel.hasAttribute("data-empty")) {
			disarm();
			onCancel();
		}
	};

	let stopObserver: (() => void) | undefined;
	if (opts.observeEmptyChange !== undefined) {
		stopObserver = opts.observeEmptyChange(onEmptyMutation);
	} else if (typeof MutationObserver === "function" && typeof Node !== "undefined" && panel instanceof Node) {
		const observer = new MutationObserver(onEmptyMutation);
		observer.observe(panel, { attributes: true, attributeFilter: ["data-empty"] });
		stopObserver = () => observer.disconnect();
	}

	panel.addEventListener("click", onPanelClick, { capture: true });
	panel.addEventListener("keydown", onPanelKeyDown, { capture: true });
	panel.addEventListener("beforeinput", onPanelBeforeInput, { capture: true });
	doc.addEventListener("click", onDocClick, { capture: true });

	return () => {
		disarm();
		stopObserver?.();
		panel.removeEventListener("click", onPanelClick, { capture: true });
		panel.removeEventListener("keydown", onPanelKeyDown, { capture: true });
		panel.removeEventListener("beforeinput", onPanelBeforeInput, { capture: true });
		doc.removeEventListener("click", onDocClick, { capture: true });
	};
}
