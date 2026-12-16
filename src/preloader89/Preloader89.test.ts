import { randomBytes } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, test } from 'vitest';
import { openPort } from '../../examples/utils.js';
import { AsyncSerialPort } from '#src/AsyncSerialPort.js';
import { FAKE_RAM_ADDRESS, openFakeLoaderPhone, PreloaderCommand } from '#tests/loaders89/fakeLoaderPhone.js';
import { Preloader89, Preloader89Feature, Preloader89Platform } from './Preloader89.js';
import { PRELOADER89_SIEMENS_PMB8876 } from './preloader89.bin.js';

const PORT_PATH = process.env.PRELOADER89_PORT ?? '/dev/ttyUSB0';
const PLATFORM = (process.env.PRELOADER89_PLATFORM ?? 'siemens') as Preloader89Platform;
const BAUD_RATE = Number(process.env.PRELOADER89_BAUDRATE ?? 921600);
const RAM_ADDRESS = Number(process.env.PRELOADER89_RAM_ADDRESS ?? 0xB0000000);

const BOOT_KEY = Buffer.from('00112233445566778899aabbccddeeff', 'hex');

const describeHardware = process.env.PRELOADER89_HARDWARE == '1' ? describe : describe.skip;

test('loads the preloader for the detected CPU', async () => {
	const { port, phone } = await openFakeLoaderPhone();
	const preloader = new Preloader89(port);
	await preloader.connect({ platform: 'siemens' });

	expect(phone.bootCode).toEqual(PRELOADER89_SIEMENS_PMB8876);
	expect(preloader.getCpu()).toBe('pmb8876');
	expect(preloader.getPlatform()).toBe('siemens');
	expect(preloader.getBootLoader()).toBe('bsl');
	expect(preloader.getBootLoaderInfo()).toBeUndefined();
	expect(preloader.getInfo()).toEqual({
		features: Preloader89Feature.LZ4 | Preloader89Feature.SET_SPEED,
		maxPayloadSize: 0x1000,
	});
	await port.close();
});

test('loads the boot code of the caller', async () => {
	const { port, phone } = await openFakeLoaderPhone();
	const preloader = new Preloader89(port);
	const code = Buffer.from('custom preloader');
	const infos: object[] = [];
	await preloader.connect({
		platform: 'apoxi',
		preloaderCode: (info) => {
			infos.push(info);
			return code;
		},
	});

	expect(phone.bootCode).toEqual(code);
	expect(infos).toEqual([{ platform: 'apoxi', cpu: 'pmb8876', bootLoader: 'bsl' }]);
	await port.close();
});

test('writes the boot key to the Siemens boot header', async () => {
	const { port, phone } = await openFakeLoaderPhone();
	const preloader = new Preloader89(port);
	const original = Buffer.from(PRELOADER89_SIEMENS_PMB8876);
	await preloader.connect({ platform: 'siemens', bootKey: BOOT_KEY });

	expect(phone.bootCode).toEqual(Buffer.concat([original.subarray(0, 0x40), BOOT_KEY, original.subarray(0x50)]));
	expect(PRELOADER89_SIEMENS_PMB8876).toEqual(original);
	await port.close();
});

test('rejects an invalid boot key and a preloader without the Siemens boot header', async () => {
	const { port, phone } = await openFakeLoaderPhone();
	const preloader = new Preloader89(port);

	await expect(preloader.connect({ platform: 'siemens', bootKey: BOOT_KEY.subarray(1) })).rejects.toThrow('Invalid boot key length: 15');
	await expect(preloader.connect({ platform: 'apoxi', bootKey: BOOT_KEY })).rejects.toThrow('Siemens boot header');
	expect(phone.bootCode).toBeUndefined();
	await port.close();
});

test('writes compressible and random memory and runs it', async () => {
	const { port, phone } = await openFakeLoaderPhone();
	const preloader = new Preloader89(port);
	await preloader.connect({ platform: 'siemens' });

	const image = Buffer.concat([Buffer.alloc(0x1000, 0x55), randomBytes(0x1000), Buffer.from('tail')]);
	await preloader.writeMemory(FAKE_RAM_ADDRESS + 0x100, image);
	expect(phone.ram.subarray(0x100, 0x100 + image.length)).toEqual(image);
	expect(phone.requests).toEqual([PreloaderCommand.WRITE, PreloaderCommand.WRITE, PreloaderCommand.WRITE]);

	await preloader.execute(FAKE_RAM_ADDRESS + 0x120, FAKE_RAM_ADDRESS + 0x100, image);
	expect(phone.entryAddress).toBe(FAKE_RAM_ADDRESS + 0x120);
	expect(phone.requests.at(-1)).toBe(PreloaderCommand.GO);
	await port.close();
});

test('refuses to run an image that is not in memory', async () => {
	const { port } = await openFakeLoaderPhone();
	const preloader = new Preloader89(port);
	await preloader.connect({ platform: 'siemens' });

	await expect(preloader.execute(FAKE_RAM_ADDRESS, FAKE_RAM_ADDRESS, Buffer.from('missing'))).rejects.toThrow('execute(): invalid response 0x1C');
	await port.close();
});

test('switches the baud rate and confirms it with HELLO', async () => {
	const { port, phone } = await openFakeLoaderPhone();
	const preloader = new Preloader89(port);
	await preloader.connect({ platform: 'siemens' });

	await preloader.setSpeed(921600);
	expect(port.baudRate).toBe(921600);
	expect(phone.requestedBaudRates).toEqual([921600]);
	expect(phone.requests).toEqual([PreloaderCommand.SET_SPEED, PreloaderCommand.HELLO]);
	await port.close();
});

describeHardware('Preloader89 hardware', () => {
	let port: AsyncSerialPort;
	let preloader: Preloader89;

	beforeAll(async () => {
		port = await openPort(PORT_PATH, 115200);
		preloader = new Preloader89(port);
		await port.open();
		await preloader.connect({ platform: PLATFORM });
	}, 30000);

	afterAll(async () => {
		if (port?.isOpen)
			await port.close();
	});

	test('connects and reports the preloader info', () => {
		expect(preloader.getCpu()).toMatch(/^pmb887[56x]$/);
		expect(preloader.getInfo().maxPayloadSize).toBeGreaterThan(0);
	});

	test('switches baudrate', async () => {
		await preloader.setSpeed(BAUD_RATE);
		expect(port.baudRate).toBe(BAUD_RATE);
	});

	test('writes compressible and random RAM', async () => {
		const data = Buffer.concat([Buffer.alloc(0x4000, 0x55), randomBytes(0x4000)]);
		const result = await preloader.writeMemory(RAM_ADDRESS, data);
		expect(result).toEqual({ written: data.length, canceled: false, errors: 0 });
	});
});
