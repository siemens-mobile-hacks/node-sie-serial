import { createHash, randomBytes } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, test } from 'vitest';
import { openPort } from '../../examples/utils.js';
import { AsyncSerialPort } from '#src/AsyncSerialPort.js';
import { Preloader89Platform } from '#src/preloader89/Preloader89.js';
import {
	FAKE_CHIP_ID,
	FAKE_FLASH_ADDRESS,
	FAKE_FLASH_BLOCK_COUNT,
	FAKE_FLASH_BLOCK_SIZE,
	FAKE_RAM_ADDRESS,
	FlasherFrameType,
	openFakeLoaderPhone,
} from '#tests/loaders89/fakeLoaderPhone.js';
import { Flasher89, Flasher89DeviceError, Flasher89ErrorCode, Flasher89Space } from './Flasher89.js';
import { FLASHER89_SIEMENS } from './flasher89.bin.js';

const FLASH_SIZE = FAKE_FLASH_BLOCK_SIZE * FAKE_FLASH_BLOCK_COUNT;

const PORT_PATH = process.env.FLASHER89_PORT ?? '/dev/ttyUSB0';
const PLATFORM = (process.env.FLASHER89_PLATFORM ?? 'siemens') as Preloader89Platform;
const BAUD_RATE = Number(process.env.FLASHER89_BAUDRATE ?? 921600);
const READ_SIZE = 0x40000;

const WRITE_SIZE = 0x100;

const describeHardware = process.env.FLASHER89_HARDWARE == '1' ? describe : describe.skip;
const testDestructiveAction = (action: string) => {
	return process.env.FLASHER89_DESTRUCTIVE_HARDWARE == action ? test : test.skip;
};

async function connectFlasher() {
	const { port, phone } = await openFakeLoaderPhone();
	const flasher = new Flasher89(port);
	await flasher.connect({ platform: 'siemens' });
	phone.requests.length = 0;
	return { port, phone, flasher };
}

test('loads the flasher through the preloader', async () => {
	const { port, phone } = await openFakeLoaderPhone();
	const flasher = new Flasher89(port);
	await flasher.connect({ platform: 'siemens' });

	expect(phone.ram.subarray(0, FLASHER89_SIEMENS.length)).toEqual(FLASHER89_SIEMENS);
	expect(phone.entryAddress).toBe(FAKE_RAM_ADDRESS);
	expect(flasher.getInfo()).toEqual({ chipId: FAKE_CHIP_ID, maxChunkSize: 0x10000 });
	await port.close();
});

test('loads the flasher of the caller', async () => {
	const { port, phone } = await openFakeLoaderPhone();
	const flasher = new Flasher89(port);
	const code = Buffer.alloc(0x40, 0xAA);
	code.writeUInt32LE(FAKE_RAM_ADDRESS + 0x200, 12);
	const infos: object[] = [];
	await flasher.connect({
		platform: 'siemens',
		flasherCode: async (info) => {
			infos.push(info);
			return code;
		},
	});

	expect(phone.ram.subarray(0x200, 0x200 + code.length)).toEqual(code);
	expect(phone.entryAddress).toBe(FAKE_RAM_ADDRESS + 0x200);
	expect(infos).toEqual([{ platform: 'siemens', cpu: 'pmb8876', bootLoader: 'bsl' }]);
	await port.close();
});

test('runs the simple commands', async () => {
	const { port, phone, flasher } = await connectFlasher();

	expect(await flasher.ping()).toBe(true);
	await flasher.setSpeed(921600);
	expect(port.baudRate).toBe(921600);
	expect(phone.requestedBaudRates).toEqual([921600]);
	expect(await flasher.dumpCfi(FAKE_FLASH_ADDRESS)).toEqual([0x0089, 0x887E]);
	expect(await flasher.getFlashInfo()).toEqual([{
		address: FAKE_FLASH_ADDRESS,
		size: FLASH_SIZE,
		cs: 0,
		commandSet: 0x0001,
		vid: 0x0089,
		pid: [0x887E, 0, 0],
		writeBufferSize: 64,
		efaSize: 0x8000,
		efaBlockSize: 0x2000,
		otpSize: 0x100,
		regions: [{ addr: FAKE_FLASH_ADDRESS, size: FLASH_SIZE, eraseSize: FAKE_FLASH_BLOCK_SIZE }],
	}]);

	await flasher.disconnect();
	expect(phone.isExited).toBe(true);
	await port.close();
});

test('reads compressed and raw chunks', async () => {
	const { port, phone, flasher } = await connectFlasher();
	randomBytes(FAKE_FLASH_BLOCK_SIZE).copy(phone.flash, FAKE_FLASH_BLOCK_SIZE);

	const result = await flasher.readFlash(Flasher89Space.MAIN, FAKE_FLASH_ADDRESS, FLASH_SIZE);
	expect(result.buffer).toEqual(phone.flash);
	expect(await flasher.hash(Flasher89Space.MAIN, FAKE_FLASH_ADDRESS, FLASH_SIZE)).toEqual(createHash('md5').update(phone.flash).digest());
	expect(await flasher.isBlank(Flasher89Space.MAIN, FAKE_FLASH_ADDRESS, FAKE_FLASH_BLOCK_SIZE)).toBe(true);
	expect(await flasher.isBlank(Flasher89Space.MAIN, FAKE_FLASH_ADDRESS, FLASH_SIZE)).toBe(false);
	await port.close();
});

test('searches a masked pattern at aligned addresses', async () => {
	const { port, phone, flasher } = await connectFlasher();
	phone.flash.fill(0);
	Buffer.from('1E FF 2F E1'.replaceAll(' ', ''), 'hex').copy(phone.flash, 0x100);
	Buffer.from('1E FF 3F E1'.replaceAll(' ', ''), 'hex').copy(phone.flash, 0x202);
	Buffer.from('1E FF 2F E1'.replaceAll(' ', ''), 'hex').copy(phone.flash, 0x20000);

	const pattern = Buffer.from([0x1E, 0xFF, 0x2F, 0xE1]);
	expect(await flasher.search(Flasher89Space.MAIN, FAKE_FLASH_ADDRESS, FLASH_SIZE, pattern)).toEqual({
		matchCount: 2,
		addresses: [FAKE_FLASH_ADDRESS + 0x100, FAKE_FLASH_ADDRESS + 0x20000],
	});

	const mask = Buffer.from([0xFF, 0xFF, 0x0F, 0xFF]);
	expect((await flasher.search(Flasher89Space.MAIN, FAKE_FLASH_ADDRESS, FLASH_SIZE, pattern, mask)).addresses)
		.toEqual([FAKE_FLASH_ADDRESS + 0x100, FAKE_FLASH_ADDRESS + 0x202, FAKE_FLASH_ADDRESS + 0x20000]);
	expect((await flasher.search(Flasher89Space.MAIN, FAKE_FLASH_ADDRESS, FLASH_SIZE, pattern, mask, 4)).addresses)
		.toEqual([FAKE_FLASH_ADDRESS + 0x100, FAKE_FLASH_ADDRESS + 0x20000]);
	await port.close();
});

test('reports the count of all matches with the first 64 addresses', async () => {
	const { port, phone, flasher } = await connectFlasher();
	phone.flash.fill(0);
	phone.flash.fill(0xAB, 0, 100);

	const result = await flasher.search(Flasher89Space.MAIN, FAKE_FLASH_ADDRESS, FLASH_SIZE, Buffer.from([0xAB]));
	expect(result.matchCount).toBe(100);
	expect(result.addresses).toHaveLength(64);
	await port.close();
});

test('writes whole blocks and keeps the rest of a partly covered block', async () => {
	const { port, phone, flasher } = await connectFlasher();
	randomBytes(FLASH_SIZE).copy(phone.flash);
	const expected = Buffer.from(phone.flash);

	const data = randomBytes(FAKE_FLASH_BLOCK_SIZE + 0x300);
	const offset = FAKE_FLASH_BLOCK_SIZE - 0x100;
	data.copy(expected, offset);

	const result = await flasher.writeFlash(Flasher89Space.MAIN, FAKE_FLASH_ADDRESS + offset, data);
	expect(result).toEqual({ written: data.length, canceled: false, errors: 0 });
	expect(phone.flash).toEqual(expected);
	expect(phone.requests).toEqual([
		FlasherFrameType.FLASH_INFO,
		FlasherFrameType.READ, FlasherFrameType.WRITE_BEGIN, FlasherFrameType.WRITE_DATA, FlasherFrameType.WRITE_END,
		FlasherFrameType.WRITE_BEGIN, FlasherFrameType.WRITE_DATA, FlasherFrameType.WRITE_END,
		FlasherFrameType.READ, FlasherFrameType.WRITE_BEGIN, FlasherFrameType.WRITE_DATA, FlasherFrameType.WRITE_END,
	]);
	expect(phone.writtenSizes).toEqual([0x100, FAKE_FLASH_BLOCK_SIZE, 0x200]);
	await port.close();
});

test('skips a block that already has the content', async () => {
	const { port, phone, flasher } = await connectFlasher();
	const block = Buffer.alloc(FAKE_FLASH_BLOCK_SIZE, 0xFF);

	await flasher.writeFlash(Flasher89Space.MAIN, FAKE_FLASH_ADDRESS, block);
	expect(phone.requests).toEqual([FlasherFrameType.FLASH_INFO, FlasherFrameType.WRITE_BEGIN]);
	await port.close();
});

test('rejects a range outside the flash', async () => {
	const { port, flasher } = await connectFlasher();

	await expect(flasher.writeFlash(Flasher89Space.MAIN, FAKE_FLASH_ADDRESS + FLASH_SIZE - 1, Buffer.alloc(2)))
		.rejects.toThrow('out of bounds');
	await port.close();
});

test('repeats a request after NAK and skips BUSY', async () => {
	const { port, phone, flasher } = await connectFlasher();

	phone.faults.push('nak', 'busy');
	expect(await flasher.ping()).toBe(true);
	expect(phone.requests).toHaveLength(2);
	await port.close();
});

test('reads a chunk again when its data hash does not match', async () => {
	const { port, phone, flasher } = await connectFlasher();
	randomBytes(0x100).copy(phone.flash);

	phone.faults.push('bad-read-hash');
	const result = await flasher.readFlash(Flasher89Space.MAIN, FAKE_FLASH_ADDRESS, 0x100);
	expect(result.buffer).toEqual(phone.flash.subarray(0, 0x100));
	expect(result.errors).toBe(1);
	expect(phone.requests).toHaveLength(2);
	await port.close();
});

test('restarts a block when the write session is lost', async () => {
	const { port, phone, flasher } = await connectFlasher();
	const block = randomBytes(FAKE_FLASH_BLOCK_SIZE);

	phone.faults.push('busy', 'busy', 'lose-session');
	await flasher.writeFlash(Flasher89Space.MAIN, FAKE_FLASH_ADDRESS, block);
	expect(phone.flash.subarray(0, FAKE_FLASH_BLOCK_SIZE)).toEqual(block);
	expect(phone.requests).toEqual([
		FlasherFrameType.FLASH_INFO,
		FlasherFrameType.WRITE_BEGIN, FlasherFrameType.WRITE_DATA,
		FlasherFrameType.WRITE_BEGIN, FlasherFrameType.WRITE_DATA, FlasherFrameType.WRITE_END,
	]);
	await port.close();
});

test('reports device errors with their code', async () => {
	const { port, flasher } = await connectFlasher();

	const error = await flasher.hash(Flasher89Space.MAIN, FAKE_FLASH_ADDRESS, FLASH_SIZE + 1).catch((error) => error);
	expect(error).toBeInstanceOf(Flasher89DeviceError);
	expect(error.code).toBe(Flasher89ErrorCode.INVALID_ARGUMENT);
	expect(error.message).toBe('HASH failed: INVALID_ARGUMENT');
	await port.close();
});

describeHardware('Flasher89 hardware', () => {
	let port: AsyncSerialPort;
	let flasher: Flasher89;

	beforeAll(async () => {
		port = await openPort(PORT_PATH, 115200);
		flasher = new Flasher89(port);
		await port.open();
		await flasher.connect({ platform: PLATFORM });
	}, 30000);

	afterAll(async () => {
		if (port?.isOpen) {
			await flasher.disconnect();
			await port.close();
		}
	});

	test('connects and responds to ping', async () => {
		expect(flasher.getInfo().maxChunkSize).toBeGreaterThan(0);
		expect(await flasher.ping()).toBe(true);
	});

	test('switches baudrate', async () => {
		await flasher.setSpeed(BAUD_RATE);
		expect(port.baudRate).toBe(BAUD_RATE);
		expect(await flasher.ping()).toBe(true);
	});

	test('reports flash chips whose regions cover them', async () => {
		const chips = await flasher.getFlashInfo();
		expect(chips.length).toBeGreaterThan(0);
		for (const chip of chips) {
			expect(chip.regions.reduce((size, region) => size + region.size, 0)).toBe(chip.size);
			expect((await flasher.dumpCfi(chip.address)).length).toBeGreaterThan(0);
		}
	});

	test('reads flash that matches the MD5 computed by the phone', async () => {
		const [chip] = await flasher.getFlashInfo();
		const result = await flasher.readFlash(Flasher89Space.MAIN, chip.address, READ_SIZE);
		expect(result.canceled).toBe(false);
		expect(await flasher.hash(Flasher89Space.MAIN, chip.address, READ_SIZE)).toEqual(createHash('md5').update(result.buffer).digest());
		expect(await flasher.isBlank(Flasher89Space.MAIN, chip.address, READ_SIZE)).toBe(result.buffer.every((byte) => byte == 0xFF));

		const pattern = result.buffer.subarray(0x1000, 0x1010);
		const found = await flasher.search(Flasher89Space.MAIN, chip.address, READ_SIZE, pattern);
		expect(found.matchCount).toBeGreaterThan(0);
		expect(found.addresses).toContain(chip.address + result.buffer.indexOf(pattern));
		expect(await flasher.ping()).toBe(true);
	}, 60000);

	testDestructiveAction('write')('writes a part of a flash block and restores it', async () => {
		const address = Number(process.env.FLASHER89_WRITE_ADDRESS);
		const original = (await flasher.readFlash(Flasher89Space.MAIN, address, WRITE_SIZE)).buffer;
		const data = Buffer.from(original.map((byte) => byte ^ 0xFF));
		try {
			await flasher.writeFlash(Flasher89Space.MAIN, address, data);
			expect((await flasher.readFlash(Flasher89Space.MAIN, address, WRITE_SIZE)).buffer).toEqual(data);
		} finally {
			await flasher.writeFlash(Flasher89Space.MAIN, address, original);
			expect((await flasher.readFlash(Flasher89Space.MAIN, address, WRITE_SIZE)).buffer).toEqual(original);
			expect(await flasher.ping()).toBe(true);
		}
	}, 120000);
});
