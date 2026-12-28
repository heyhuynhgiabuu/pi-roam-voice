export const PCM_16K_RATE = 16_000;

function floatToInt16(sample: number): number {
	const clamped = Math.max(-1, Math.min(1, sample));
	return clamped < 0 ? Math.round(clamped * 32768) : Math.round(clamped * 32767);
}

/**
 * Stateful streaming PCM resampler to 16 kHz signed 16-bit mono.
 * Carries both fractional sample offset and leftover boundary samples across frames so
 * 48 kHz / 44.1 kHz power-of-2 Web Audio buffers (e.g. 1024 samples = 21.3 ms) resample
 * continuously with zero frame-boundary clicks or phase drift.
 */
export class Pcm16kResampler {
	readonly #targetRate: number;
	#inputRate: number;
	#ratio: number;
	#pos = 0;
	#carry: Float32Array = new Float32Array(0);

	constructor(inputSampleRate: number, targetSampleRate = PCM_16K_RATE) {
		this.#targetRate = Number.isFinite(targetSampleRate) && targetSampleRate > 0 ? targetSampleRate : PCM_16K_RATE;
		this.#inputRate = Number.isFinite(inputSampleRate) && inputSampleRate > 0 ? inputSampleRate : this.#targetRate;
		this.#ratio = this.#inputRate / this.#targetRate;
	}

	get inputSampleRate(): number {
		return this.#inputRate;
	}

	get targetSampleRate(): number {
		return this.#targetRate;
	}

	reset(inputSampleRate?: number): void {
		if (inputSampleRate !== undefined && Number.isFinite(inputSampleRate) && inputSampleRate > 0) {
			this.#inputRate = inputSampleRate;
			this.#ratio = this.#inputRate / this.#targetRate;
		}
		this.#pos = 0;
		this.#carry = new Float32Array(0);
	}

	push(frame: Float32Array): Int16Array {
		if (frame.length === 0) return new Int16Array(0);

		const ratio = this.#ratio;
		if (ratio === 1 && this.#carry.length === 0 && this.#pos === 0) {
			const out = new Int16Array(frame.length);
			for (let i = 0; i < frame.length; i++) out[i] = floatToInt16(frame[i]!);
			return out;
		}

		let combined: Float32Array;
		if (this.#carry.length > 0) {
			combined = new Float32Array(this.#carry.length + frame.length);
			combined.set(this.#carry, 0);
			combined.set(frame, this.#carry.length);
		} else {
			combined = frame;
		}

		const len = combined.length;
		let pos = this.#pos;

		if (ratio >= 1) {
			const maxOut = Math.max(0, Math.floor((len - pos) / ratio));
			if (maxOut === 0) {
				this.#carry = combined.slice();
				return new Int16Array(0);
			}
			const out = new Int16Array(maxOut);
			let count = 0;
			while (pos + ratio <= len && count < maxOut) {
				const end = pos + ratio;
				const i0 = Math.floor(pos);
				const i1 = Math.floor(end);
				let sum = 0;
				if (i0 === i1) {
					sum = combined[i0]! * ratio;
				} else {
					sum = combined[i0]! * (i0 + 1 - pos);
					for (let i = i0 + 1; i < i1; i++) sum += combined[i]!;
					const rem = end - i1;
					if (rem > 0 && i1 < len) sum += combined[i1]! * rem;
				}
				out[count++] = floatToInt16(sum / ratio);
				pos = end;
			}
			const keepFrom = Math.min(len, Math.floor(pos));
			this.#carry = keepFrom < len ? combined.slice(keepFrom) : new Float32Array(0);
			this.#pos = pos - keepFrom;
			return count === out.length ? out : out.subarray(0, count);
		}

		// Upsampling path (ratio < 1): continuous linear interpolation across boundaries.
		const maxOut = Math.max(0, Math.ceil((len - 1 - pos) / ratio) + 1);
		if (len < 2 || pos + 1 >= len) {
			this.#carry = combined.slice();
			return new Int16Array(0);
		}
		const out = new Int16Array(maxOut);
		let count = 0;
		while (pos + 1 < len && count < maxOut) {
			const idx = Math.floor(pos);
			const frac = pos - idx;
			const sample = combined[idx]! * (1 - frac) + combined[idx + 1]! * frac;
			out[count++] = floatToInt16(sample);
			pos += ratio;
		}
		const keepFrom = Math.min(len, Math.floor(pos));
		this.#carry = keepFrom < len ? combined.slice(keepFrom) : new Float32Array(0);
		this.#pos = pos - keepFrom;
		return count === out.length ? out : out.subarray(0, count);
	}

	/** Flushes any substantial trailing leftover into a final sample and clears carryover state. */
	flush(): Int16Array {
		const carry = this.#carry;
		const pos = this.#pos;
		const ratio = this.#ratio;
		this.#carry = new Float32Array(0);
		this.#pos = 0;

		const available = carry.length - pos;
		if (carry.length === 0 || available <= 0) return new Int16Array(0);

		if (ratio >= 1) {
			if (available < ratio * 0.5) return new Int16Array(0);
			const i0 = Math.floor(pos);
			let sum = carry[i0]! * (i0 + 1 - pos);
			for (let i = i0 + 1; i < carry.length; i++) sum += carry[i]!;
			const out = new Int16Array(1);
			out[0] = floatToInt16(sum / available);
			return out;
		}

		const idx = Math.min(carry.length - 1, Math.floor(pos));
		const out = new Int16Array(1);
		out[0] = floatToInt16(carry[idx]!);
		return out;
	}
}

/** Wraps signed 16-bit mono PCM chunks in a valid 44-byte RIFF/WAVE header. */
export function encodePcm16ChunksToWav(
	chunks: readonly Int16Array[],
	sampleRate = PCM_16K_RATE,
): Uint8Array {
	let totalSamples = 0;
	for (const chunk of chunks) totalSamples += chunk.length;
	const dataBytes = totalSamples * 2;
	const buffer = new ArrayBuffer(44 + dataBytes);
	const view = new DataView(buffer);

	// RIFF header
	view.setUint32(0, 0x52494646, false); // "RIFF"
	view.setUint32(4, 36 + dataBytes, true);
	view.setUint32(8, 0x57415645, false); // "WAVE"
	// fmt chunk
	view.setUint32(12, 0x666d7420, false); // "fmt "
	view.setUint32(16, 16, true);
	view.setUint16(20, 1, true); // PCM
	view.setUint16(22, 1, true); // mono
	view.setUint32(24, sampleRate, true);
	view.setUint32(28, sampleRate * 2, true);
	view.setUint16(32, 2, true);
	view.setUint16(34, 16, true);
	// data chunk
	view.setUint32(36, 0x64617461, false); // "data"
	view.setUint32(40, dataBytes, true);

	let offset = 44;
	for (const chunk of chunks) {
		for (let i = 0; i < chunk.length; i++) {
			view.setInt16(offset, chunk[i]!, true);
			offset += 2;
		}
	}
	return new Uint8Array(buffer);
}

/** Streams Float32 capture chunks through `Pcm16kResampler` and produces a 16 kHz mono WAV buffer. */
export function resampleToWav16k(chunks: readonly Float32Array[], inputSampleRate: number): Uint8Array {
	const resampler = new Pcm16kResampler(inputSampleRate, PCM_16K_RATE);
	const pcmChunks: Int16Array[] = [];
	for (const frame of chunks) {
		const out = resampler.push(frame);
		if (out.length > 0) pcmChunks.push(out);
	}
	const tail = resampler.flush();
	if (tail.length > 0) pcmChunks.push(tail);
	return encodePcm16ChunksToWav(pcmChunks, PCM_16K_RATE);
}
