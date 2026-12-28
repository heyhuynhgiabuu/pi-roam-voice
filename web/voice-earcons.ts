import { clampVolume } from "./voice-prefs.ts";

export type VoiceEarconKind = "start" | "bargeIn";

type ToneSpec = {
	readonly freq: number;
	readonly startOffsetSec: number;
	readonly durationSec: number;
	readonly gain: number;
	readonly type?: OscillatorType;
};

const EARCON_TONES: Readonly<Record<VoiceEarconKind, readonly ToneSpec[]>> = {
	start: [
		{ freq: 523.25, startOffsetSec: 0, durationSec: 0.055, gain: 0.055, type: "sine" },
		{ freq: 659.25, startOffsetSec: 0.05, durationSec: 0.07, gain: 0.06, type: "sine" },
	],
	bargeIn: [{ freq: 340, startOffsetSec: 0, durationSec: 0.045, gain: 0.05, type: "triangle" }],
};

const HAPTIC_MS: Readonly<Record<VoiceEarconKind, number>> = {
	start: 10,
	bargeIn: 12,
};

/**
 * Plays a subtle synthesized earcon directly to `ctx.destination`,
 * bypassing SharedVoicePlayback's gain/analyser/envelope chain so it never poisons echo detection.
 * Completely silent (no audio and no haptics) when `volume <= 0`.
 */
export function playVoiceEarcon(ctx: AudioContext | undefined, kind: VoiceEarconKind, volume: number): void {
	const vol = clampVolume(volume);
	if (vol <= 0) return;

	if (typeof navigator !== "undefined" && typeof navigator.vibrate === "function") {
		try {
			navigator.vibrate(HAPTIC_MS[kind]);
		} catch {
			// Ignore unsupported vibration.
		}
	}
	if (ctx === undefined || ctx.state !== "running" || typeof ctx.createOscillator !== "function") return;

	const now = ctx.currentTime;
	for (const spec of EARCON_TONES[kind]) {
		try {
			const osc = ctx.createOscillator();
			const gain = ctx.createGain();
			osc.type = spec.type ?? "sine";
			osc.frequency.setValueAtTime(spec.freq, now + spec.startOffsetSec);
			const peak = Math.min(0.08, spec.gain * vol);
			const t0 = now + spec.startOffsetSec;
			const t1 = t0 + spec.durationSec;
			gain.gain.setValueAtTime(0.0001, t0);
			gain.gain.exponentialRampToValueAtTime(Math.max(0.0002, peak), t0 + 0.008);
			gain.gain.exponentialRampToValueAtTime(0.0001, t1);
			osc.connect(gain);
			gain.connect(ctx.destination);
			osc.start(t0);
			osc.stop(t1 + 0.01);
			osc.onended = () => {
				try {
					osc.disconnect();
					gain.disconnect();
				} catch {
					// Ignore already disconnected nodes.
				}
			};
		} catch {
			// Ignore restricted audio nodes.
		}
	}
}
