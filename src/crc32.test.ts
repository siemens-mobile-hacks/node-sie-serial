import { randomBytes } from 'node:crypto';
import { crc32 as zlibCrc32 } from 'node:zlib';
import { expect, test } from 'vitest';
import { crc32 } from './crc32.js';

test('crc32 matches zlib', () => {
	const data = randomBytes(1000);
	expect(crc32(data)).toBe(zlibCrc32(data));
	expect(crc32(Buffer.alloc(0))).toBe(0);
});
