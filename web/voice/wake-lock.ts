export type WakeLockSentinelLike = {
	readonly released?: boolean;
	release(): Promise<void>;
};

export type WakeLockNavigatorLike = {
	readonly wakeLock?: {
		request(type: "screen"): Promise<WakeLockSentinelLike>;
	};
};

export type WakeLockDocumentLike = {
	readonly visibilityState: string;
	addEventListener(type: "visibilitychange", listener: () => void): void;
	removeEventListener(type: "visibilitychange", listener: () => void): void;
};

export type ScreenWakeLockDeps = {
	readonly navigator?: WakeLockNavigatorLike;
	readonly document?: WakeLockDocumentLike;
};

/**
 * Manages the Screen Wake Lock API for iOS Safari / macOS during active voice calls.
 * Acquires on start, re-acquires automatically when the page returns to visibility while active,
 * releases cleanly on stop/dispose, and silently ignores unsupported or rejected requests.
 */
export class ScreenWakeLock {
	readonly #getNav: () => WakeLockNavigatorLike | undefined;
	readonly #getDoc: () => WakeLockDocumentLike | undefined;
	#sentinel: WakeLockSentinelLike | undefined;
	#active = false;
	#inFlightGen: number | undefined;
	#gen = 0;
	#listening = false;

	readonly #onVisibility = (): void => {
		const doc = this.#getDoc();
		if (!this.#active || doc === undefined || doc.visibilityState !== "visible") return;
		void this.#requestLock(this.#gen);
	};

	constructor(deps?: ScreenWakeLockDeps) {
		this.#getNav = () =>
			deps?.navigator ??
			(typeof navigator !== "undefined" ? (navigator as unknown as WakeLockNavigatorLike) : undefined);
		this.#getDoc = () =>
			deps?.document ??
			(typeof document !== "undefined" ? (document as unknown as WakeLockDocumentLike) : undefined);
	}

	get active(): boolean {
		return this.#active;
	}

	get held(): boolean {
		return this.#sentinel !== undefined && this.#sentinel.released !== true;
	}

	async acquire(): Promise<void> {
		this.#active = true;
		this.#attachVisibility();
		await this.#requestLock(this.#gen);
	}

	release(): void {
		this.#active = false;
		this.#gen += 1;
		this.#detachVisibility();
		const sentinel = this.#sentinel;
		this.#sentinel = undefined;
		if (sentinel !== undefined) {
			void sentinel.release().catch(() => {});
		}
	}

	dispose(): void {
		this.release();
	}

	async #requestLock(gen: number): Promise<void> {
		if (!this.#active || this.#gen !== gen) return;
		if (this.#sentinel !== undefined && this.#sentinel.released !== true) return;
		if (this.#inFlightGen === gen) return;
		const wakeLock = this.#getNav()?.wakeLock;
		if (wakeLock === undefined || typeof wakeLock.request !== "function") return;

		this.#inFlightGen = gen;
		try {
			const lock = await wakeLock.request("screen");
			if (!this.#active || this.#gen !== gen) {
				void lock?.release().catch(() => {});
				return;
			}
			this.#sentinel = lock;
		} catch {
			// Silently ignore unsupported, backgrounded, or low-power rejections.
		} finally {
			if (this.#inFlightGen === gen) {
				this.#inFlightGen = undefined;
			}
		}
	}

	#attachVisibility(): void {
		if (this.#listening) return;
		const doc = this.#getDoc();
		if (doc === undefined || typeof doc.addEventListener !== "function") return;
		doc.addEventListener("visibilitychange", this.#onVisibility);
		this.#listening = true;
	}

	#detachVisibility(): void {
		if (!this.#listening) return;
		const doc = this.#getDoc();
		if (doc !== undefined && typeof doc.removeEventListener === "function") {
			doc.removeEventListener("visibilitychange", this.#onVisibility);
		}
		this.#listening = false;
	}
}
