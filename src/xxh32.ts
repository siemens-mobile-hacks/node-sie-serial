const PRIME1 = 2654435761;
const PRIME2 = 2246822519;
const PRIME3 = 3266489917;
const PRIME4 = 668265263;
const PRIME5 = 374761393;
const STRIPE_SIZE = 16;

function rotateLeft(value: number, bits: number) {
	return (value << bits) | (value >>> (32 - bits));
}

function round(accumulator: number, word: number) {
	return Math.imul(rotateLeft(accumulator + Math.imul(word, PRIME2), 13), PRIME1);
}

export function xxh32(buffer: Buffer, seed = 0) {
	let offset = 0;
	let hash = seed + PRIME5;

	if (buffer.length >= STRIPE_SIZE) {
		const accumulators = [seed + PRIME1 + PRIME2, seed + PRIME2, seed, seed - PRIME1];
		for (; offset + STRIPE_SIZE <= buffer.length; offset += STRIPE_SIZE) {
			for (let i = 0; i < 4; i++)
				accumulators[i] = round(accumulators[i], buffer.readInt32LE(offset + i * 4));
		}
		hash = rotateLeft(accumulators[0], 1) + rotateLeft(accumulators[1], 7) +
			rotateLeft(accumulators[2], 12) + rotateLeft(accumulators[3], 18);
	}

	hash += buffer.length;
	for (; offset + 4 <= buffer.length; offset += 4)
		hash = Math.imul(rotateLeft(hash + Math.imul(buffer.readInt32LE(offset), PRIME3), 17), PRIME4);
	for (; offset < buffer.length; offset++)
		hash = Math.imul(rotateLeft(hash + Math.imul(buffer[offset], PRIME5), 11), PRIME1);

	hash ^= hash >>> 15;
	hash = Math.imul(hash, PRIME2);
	hash ^= hash >>> 13;
	hash = Math.imul(hash, PRIME3);
	hash ^= hash >>> 16;
	return hash >>> 0;
}
