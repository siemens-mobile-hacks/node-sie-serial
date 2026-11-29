const CRC_TABLE = new Uint32Array(256);
for (let i = 0; i < CRC_TABLE.length; i++) {
	let crc = i;
	for (let bit = 0; bit < 8; bit++)
		crc = (crc & 1) != 0 ? (crc >>> 1) ^ 0xEDB88320 : crc >>> 1;
	CRC_TABLE[i] = crc;
}

export function crc32(buffer: Buffer) {
	let crc = 0xFFFFFFFF;
	for (const byte of buffer)
		crc = (crc >>> 8) ^ CRC_TABLE[(crc ^ byte) & 0xFF];
	return (crc ^ 0xFFFFFFFF) >>> 0;
}
