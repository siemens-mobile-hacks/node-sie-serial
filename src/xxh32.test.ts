import { expect, test } from 'vitest';
import { xxh32 } from './xxh32.js';

test('xxh32 matches the reference values', () => {
	const pattern = Buffer.from(Array.from({ length: 1000 }, (_, i) => i & 0xFF));
	expect(xxh32(Buffer.alloc(0))).toBe(0x02CC5D05);
	expect(xxh32(Buffer.from('abc'))).toBe(0x32D153FF);
	expect(xxh32(pattern)).toBe(0xFACC21A4);
	expect(xxh32(pattern, 0x12345678)).toBe(0xC407B63C);
});
