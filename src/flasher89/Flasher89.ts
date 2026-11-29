import createDebug from 'debug';
import { createHash } from 'node:crypto';
import { sprintf } from 'sprintf-js';
import { BaseSerialProtocol } from '#src/BaseSerialProtocol.js';
import {
	alignToFlashRegions,
	IoAdaptivePageSizeConfig,
	IoFlashRegion,
	ioProgressTracker,
	ioReadMemory,
	IoReadResult,
	IoReadWriteOptions,
	ioWriteMemory,
	IoWriteResult,
} from '#src/io.js';
import { compressLz4Block, createLz4HashTable, decompressLz4Block } from '#src/lz4.js';
import { Preloader89, Preloader89CodeProvider, Preloader89ConnectOptions } from '#src/preloader89/Preloader89.js';
import { hexdump } from '#src/utils.js';
import { xxh32 } from '#src/xxh32.js';

const debug = createDebug('flasher89');
const debugTrx = createDebug('flasher89:trx');

const MAGIC						= 0x8956;
const HEADER_SIZE				= 8;
const HASH_SIZE					= 4;
const MAX_PAYLOAD_SIZE			= 0x10100;
const UART_FRAME_BITS			= 10;
const PROTOCOL_VERSION			= 5;
const LOAD_ADDRESS_OFFSET		= 12;

const READY_TIMEOUT				= 5000;
const RESPONSE_TIMEOUT			= 2000;
const PROBE_TIMEOUT				= 500;
const RESYNC_IDLE				= 50;
const MAX_RETRIES				= 100;
const MAX_BLOCK_RESTARTS		= 3;
const RECOVERY_FAILURES			= 3;

const NO_DATA					= Buffer.alloc(0);

const ADAPTIVE_PAGE_SIZE: IoAdaptivePageSizeConfig = {
	smallPageSize: 0x80, // 128
	smallPageRetryCount: 5,
	bigPageSize: 0x4000, // 16k
	bigPageRetryCount: 2,
};

enum FrameType {
	HELLO		= 0x01,
	PING		= 0x02,
	SET_SPEED	= 0x03,
	EXIT		= 0x04,
	FLASH_INFO	= 0x05,
	DUMP_CFI	= 0x06,
	READ		= 0x10,
	HASH		= 0x11,
	BLANK_CHECK	= 0x12,
	SEARCH		= 0x13,
	WRITE_BEGIN	= 0x21,
	WRITE_DATA	= 0x22,
	WRITE_END	= 0x23,
	OK			= 0x80,
	ERROR		= 0x81,
	NAK			= 0x82,
	BUSY		= 0x83,
}

enum ENCODING {
	RAW	= 0,
	LZ4	= 1,
}

export enum Flasher89ErrorCode {
	UNKNOWN_COMMAND		= 1,
	INVALID_ARGUMENT	= 2,
	FLASH				= 3,
	TIMEOUT				= 4,
	VERIFY				= 5,
	PROTECTED			= 6,
	NOT_BLANK			= 7,
	NO_WRITE_SESSION	= 8,
	HASH				= 9,
}

export enum Flasher89Space {
	MAIN	= 0,
	EFA		= 1,
	OTP		= 2,
}

type Frame = {
	type: FrameType;
	seq: number;
	payload: Buffer;
};

export type Flasher89ConnectOptions = Preloader89ConnectOptions & {
	flasherCode?: Preloader89CodeProvider;
};

export type Flasher89Info = {
	chipId: number;
	maxChunkSize: number;
};

export type Flasher89Chip = {
	address: number;
	size: number;
	cs: number;
	commandSet: number;
	vid: number;
	pid: number[];
	writeBufferSize: number;
	efaSize: number;
	efaBlockSize: number;
	otpSize: number;
	regions: IoFlashRegion[];
};

export type Flasher89SearchResult = {
	matchCount: number;
	addresses: number[];
};

export type Flasher89WritableSpace = Flasher89Space.MAIN | Flasher89Space.EFA;

export class Flasher89Error extends Error {
	constructor(message: string, ...args: any[]) {
		const errorMessage = sprintf(message, ...args);
		debug(errorMessage);
		super(errorMessage);
	}
}

export class Flasher89DeviceError extends Flasher89Error {
	readonly code: Flasher89ErrorCode;

	constructor(code: Flasher89ErrorCode, message: string, ...args: any[]) {
		super(message, ...args);
		this.code = code;
	}
}

class LinkError extends Error {}

async function loadFlasherCode(): Promise<Preloader89CodeProvider> {
	const codes = await import('./flasher89.bin.js');
	return ({ platform }) => {
		switch (platform) {
			case 'siemens':
				return codes.FLASHER89_SIEMENS;
			case 'apoxi':
				return codes.FLASHER89_APOXI;
		}
	};
}

function getFrameHash(header: Buffer, payload: Buffer) {
	return xxh32(payload, xxh32(header));
}

function encodeFrame(type: FrameType, seq: number, payload: Buffer) {
	const header = Buffer.alloc(HEADER_SIZE);
	header.writeUInt16LE(MAGIC, 0);
	header.writeUInt8(type, 2);
	header.writeUInt8(seq, 3);
	header.writeUInt32LE(payload.length, 4);

	const hash = Buffer.alloc(HASH_SIZE);
	hash.writeUInt32LE(getFrameHash(header, payload));
	return Buffer.concat([header, payload, hash]);
}

function decodeError(cmd: string, payload: Buffer) {
	const code: Flasher89ErrorCode = payload.readUInt32LE(0);
	const status = payload.readUInt32LE(4);
	const address = payload.readUInt32LE(8);
	switch (code) {
		case Flasher89ErrorCode.FLASH:
			return new Flasher89DeviceError(code, '%s failed at %08X: flash status 0x%X', cmd, address, status);
		case Flasher89ErrorCode.TIMEOUT:
			return new Flasher89DeviceError(code, '%s timed out at %08X', cmd, address);
		case Flasher89ErrorCode.VERIFY:
			return new Flasher89DeviceError(code, '%s failed: data mismatch at %08X', cmd, address);
		case Flasher89ErrorCode.PROTECTED:
			return new Flasher89DeviceError(code, '%s failed: block %08X is protected', cmd, address);
		case Flasher89ErrorCode.NOT_BLANK:
			return new Flasher89DeviceError(code, '%s failed: block %08X is not blank after erase', cmd, address);
		default:
			return new Flasher89DeviceError(code, '%s failed: %s', cmd, Flasher89ErrorCode[code]);
	}
}

function encodeUInt32(value: number) {
	const payload = Buffer.alloc(4);
	payload.writeUInt32LE(value);
	return payload;
}

function encodeRange(space: Flasher89Space, address: number, size: number) {
	const payload = Buffer.alloc(12);
	payload.writeUInt32LE(address, 0);
	payload.writeUInt32LE(size, 4);
	payload.writeUInt8(space, 8);
	return payload;
}

export class Flasher89 extends BaseSerialProtocol {
	private info?: Flasher89Info;
	private failures = 0;
	private seq = 0;
	private readonly lz4HashTable = createLz4HashTable();

	async connect(options: Flasher89ConnectOptions): Promise<void> {
		const { flasherCode, ...preloaderOptions } = options;
		const getFlasherCode = flasherCode ?? await loadFlasherCode();

		const preloader = new Preloader89(this.port);
		await preloader.connect(preloaderOptions);

		const code = await getFlasherCode({
			platform: preloader.getPlatform(),
			cpu: preloader.getCpu(),
			bootLoader: preloader.getBootLoader(),
		});
		const address = code.readUInt32LE(LOAD_ADDRESS_OFFSET);
		await preloader.writeMemory(address, code);
		await preloader.execute(address, address, code);

		debug('Waiting response from flasher...');
		const ready = await this.recvFrame(READY_TIMEOUT);
		if (ready?.type != FrameType.OK)
			throw new Flasher89Error('Flasher did not report ready');
		if (!await this.probe())
			throw new Flasher89Error('Flasher does not answer HELLO');
		debug(sprintf('Flasher is OK (chip ID: %08X)', this.getInfo().chipId));
	}

	getInfo() {
		if (!this.info)
			throw new Flasher89Error('Not connected!');
		return this.info;
	}

	async ping(): Promise<boolean> {
		const payload = Buffer.from('PING');
		const response = await this.sendCommand(FrameType.PING, payload);
		if (response.equals(payload))
			return true;
		debug(sprintf('ERROR: invalid ping response: %s', hexdump(response)));
		return false;
	}

	async setSpeed(baudRate: number): Promise<void> {
		if (baudRate == this.port.baudRate)
			return;
		debug(`Setting new baudrate: ${baudRate}`);
		await this.sendCommand(FrameType.SET_SPEED, encodeUInt32(baudRate));
		await this.port.update({ baudRate });
		if (!await this.ping())
			throw new Flasher89Error('setSpeed(%d): invalid ping response! (new speed)', baudRate);
	}

	async disconnect(): Promise<void> {
		await this.sendCommand(FrameType.EXIT, NO_DATA);
	}

	async getFlashInfo(): Promise<Flasher89Chip[]> {
		const response = await this.sendCommand(FrameType.FLASH_INFO, NO_DATA);
		const chips: Flasher89Chip[] = [];
		let offset = 4;
		for (let index = 0; index < response.readUInt32LE(0); index++) {
			const regionCount = response.readUInt8(offset + 9);
			const chip: Flasher89Chip = {
				address: response.readUInt32LE(offset),
				size: response.readUInt32LE(offset + 4),
				cs: response.readUInt8(offset + 8),
				commandSet: response.readUInt16LE(offset + 10),
				vid: response.readUInt16LE(offset + 12),
				pid: [14, 16, 18].map((field) => response.readUInt16LE(offset + field)),
				writeBufferSize: response.readUInt32LE(offset + 20),
				efaSize: response.readUInt32LE(offset + 24),
				efaBlockSize: response.readUInt32LE(offset + 28),
				otpSize: response.readUInt32LE(offset + 32),
				regions: [],
			};
			offset += 36;

			let regionAddr = chip.address;
			for (let i = 0; i < regionCount; i++) {
				const count = response.readUInt32LE(offset);
				const size = response.readUInt32LE(offset + 4);
				offset += 8;

				chip.regions.push({ addr: regionAddr, size: count * size, eraseSize: size });
				regionAddr += count * size;
			}

			debug(sprintf('Flash: %04X:%04X (%dM)', chip.vid, chip.pid[0], chip.size / 1024 / 1024));
			for (const [i, region] of chip.regions.entries()) {
				debug(sprintf('  REGION #%d: %08X-%08X [%d x %dk]', i, region.addr, region.addr + region.size,
					region.size / region.eraseSize, region.eraseSize / 1024));
			}

			chips.push(chip);
		}
		return chips;
	}

	async dumpCfi(address: number): Promise<number[]> {
		const response = await this.sendCommand(FrameType.DUMP_CFI, encodeUInt32(address));
		return Array.from({ length: response.length / 2 }, (_, index) => response.readUInt16LE(index * 2));
	}

	async readFlash(space: Flasher89Space, address: number, length: number, options: IoReadWriteOptions = {}): Promise<IoReadResult> {
		debug(sprintf('Reading flash: %08X-%08X', address, address + length - 1));

		return await ioReadMemory({
			debug,
			maxRetries: MAX_RETRIES,
			read: (address, size, buffer, bufferOffset) => this.readFlashChunk(space, address, size, buffer, bufferOffset),
			onError: this.onReadWriteError.bind(this),
			align: 1,
			pageSize: this.getInfo().maxChunkSize,
			adaptivePageSize: ADAPTIVE_PAGE_SIZE,
		}, address, length, options);
	}

	private async readFlashChunk(space: Flasher89Space, address: number, size: number, buffer: Buffer, bufferOffset: number): Promise<void> {
		const response = await this.execCommand(FrameType.READ, encodeRange(space, address, size));
		const encoding: ENCODING = response.readUInt32LE(0);
		const data = encoding == ENCODING.LZ4 ?
			decompressLz4Block(response.subarray(8), size) :
			response.subarray(8);
		if (data.length != size)
			throw new Flasher89Error('Invalid flash read response length: %d, expected: %d', data.length, size);
		if (xxh32(data) != response.readUInt32LE(4))
			throw new LinkError(sprintf('READ: data hash mismatch at %08X', address));
		data.copy(buffer, bufferOffset);
	}

	async hash(space: Flasher89Space, address: number, length: number): Promise<Buffer> {
		return await this.sendCommand(FrameType.HASH, encodeRange(space, address, length));
	}

	async isBlank(space: Flasher89Space, address: number, length: number): Promise<boolean> {
		const response = await this.sendCommand(FrameType.BLANK_CHECK, encodeRange(space, address, length));
		return response.readUInt32LE(0) != 0;
	}

	async search(
		space: Flasher89Space,
		address: number,
		length: number,
		pattern: Buffer,
		mask: Buffer = Buffer.alloc(pattern.length, 0xFF),
		alignment = 1,
	): Promise<Flasher89SearchResult> {
		const header = Buffer.alloc(4);
		header.writeUInt16LE(pattern.length, 0);
		header.writeUInt16LE(alignment, 2);
		const request = Buffer.concat([encodeRange(space, address, length), header, pattern, mask]);
		const response = await this.sendCommand(FrameType.SEARCH, request);

		const addresses: number[] = [];
		for (let offset = 4; offset < response.length; offset += 4)
			addresses.push(response.readUInt32LE(offset));
		return { matchCount: response.readUInt32LE(0), addresses };
	}

	async writeFlash(space: Flasher89WritableSpace, address: number, buffer: Buffer, options: IoReadWriteOptions = {}): Promise<IoWriteResult> {
		debug(sprintf('Writing flash: %08X-%08X', address, address + buffer.length - 1));

		const blocks = alignToFlashRegions(address, buffer.length, await this.getFlashBlocks(space, address, buffer.length));
		const progress = ioProgressTracker({
			total: buffer.length,
			baseAddr: address,
			progressInterval: options.progressInterval ?? 100,
			onProgress: options.onProgress,
		});
		let cursor = 0;
		let canceled = false;
		let errors = 0;

		for (const block of blocks) {
			if (options.signal?.aborted) {
				canceled = true;
				debug('Writing canceled by user.');
				break;
			}

			progress.report(cursor, errors, block.bufferSize);
			const data = buffer.subarray(cursor, cursor + block.bufferSize);
			let blockData = data;
			if (block.isPartial) {
				blockData = (await this.readFlash(space, block.addr, block.size)).buffer;
				data.copy(blockData, block.bufferOffset);
			}
			errors += await this.writeBlock(space, block.addr, blockData, block.bufferOffset, block.bufferSize);
			cursor += block.bufferSize;
		}

		progress.report(cursor, errors, 0);
		progress.stop();

		return { written: cursor, canceled, errors };
	}

	private async getFlashBlocks(space: Flasher89WritableSpace, address: number, length: number): Promise<IoFlashRegion[]> {
		const blocks: IoFlashRegion[] = [];
		for (const chip of await this.getFlashInfo()) {
			const regions = space == Flasher89Space.EFA ?
				[{ addr: chip.address, size: chip.efaSize, eraseSize: chip.efaBlockSize }] :
				chip.regions;
			for (const region of regions) {
				for (let addr = region.addr; addr < region.addr + region.size; addr += region.eraseSize) {
					if (addr < address + length && addr + region.eraseSize > address)
						blocks.push({ addr, size: region.eraseSize, eraseSize: region.eraseSize });
				}
			}
		}
		return blocks;
	}

	private async writeBlock(space: Flasher89WritableSpace, address: number, data: Buffer, changedOffset: number, changedSize: number): Promise<number> {
		const begin = Buffer.alloc(12);
		begin.writeUInt32LE(address, 0);
		begin.writeUInt32LE(data.length, 4);
		begin.writeUInt8(space, 8);
		const request = Buffer.concat([begin, createHash('md5').update(data).digest()]);
		let errors = 0;

		for (let restart = 0; restart < MAX_BLOCK_RESTARTS; restart++) {
			const isUnchanged = (await this.sendCommand(FrameType.WRITE_BEGIN, request)).readUInt32LE(0) != 0;
			if (isUnchanged)
				return errors;

			try {
				const result = await ioWriteMemory({
					debug,
					maxRetries: MAX_RETRIES,
					write: this.writeBlockChunk.bind(this),
					onError: this.onReadWriteError.bind(this),
					align: 1,
					pageSize: this.getInfo().maxChunkSize,
					adaptivePageSize: ADAPTIVE_PAGE_SIZE,
				}, changedOffset, data.subarray(changedOffset, changedOffset + changedSize));
				errors += result.errors;
				await this.sendCommand(FrameType.WRITE_END, NO_DATA);
				return errors;
			} catch (error) {
				if (!(error instanceof Flasher89DeviceError) || error.code != Flasher89ErrorCode.NO_WRITE_SESSION)
					throw error;
			}
		}
		throw new Flasher89Error('Write session lost %d times at %08X', MAX_BLOCK_RESTARTS, address);
	}

	private async writeBlockChunk(offset: number, chunk: Buffer): Promise<void> {
		const compressed = compressLz4Block(chunk, this.lz4HashTable);
		const isCompressed = compressed.length != 0 && compressed.length < chunk.length;
		const header = Buffer.alloc(12);
		header.writeUInt8(isCompressed ? ENCODING.LZ4 : ENCODING.RAW, 0);
		header.writeUInt32LE(offset, 4);
		header.writeUInt32LE(chunk.length, 8);
		await this.execCommand(FrameType.WRITE_DATA, Buffer.concat([header, isCompressed ? compressed : chunk]));
	}

	private async sendCommand(type: FrameType, payload: Buffer): Promise<Buffer> {
		for (let retry = 0; retry < MAX_RETRIES; retry++) {
			try {
				return await this.execCommand(type, payload);
			} catch (error) {
				await this.onReadWriteError(error);
			}
		}
		throw new Flasher89Error('%s: no response after %d attempts', FrameType[type], MAX_RETRIES);
	}

	private async execCommand(type: FrameType, payload: Buffer): Promise<Buffer> {
		const seq = this.nextSeq();
		await this.sendFrame(type, seq, payload);

		while (true) {
			const frame = await this.recvFrame(RESPONSE_TIMEOUT);
			if (!frame || frame.type == FrameType.NAK)
				throw new LinkError(`${FrameType[type]}: no response`);
			if (frame.seq != seq || frame.type == FrameType.BUSY)
				continue;
			if (frame.type == FrameType.ERROR)
				throw decodeError(FrameType[type], frame.payload);
			this.failures = 0;
			return frame.payload;
		}
	}

	private async onReadWriteError(error: unknown): Promise<void> {
		if (!(error instanceof LinkError))
			throw error;
		debug(error.message);
		await this.port.discardUntilIdle(RESYNC_IDLE, RESPONSE_TIMEOUT);
		this.failures++;
		if (this.failures < RECOVERY_FAILURES)
			return;

		this.failures = 0;
		if (!await this.probe())
			throw new Flasher89Error('Flasher connection is lost!');
	}

	private async probe(): Promise<boolean> {
		const seq = this.nextSeq();
		await this.port.discardUntilIdle(RESYNC_IDLE, PROBE_TIMEOUT);
		await this.sendFrame(FrameType.HELLO, seq, encodeUInt32(PROTOCOL_VERSION));

		let frame = await this.recvFrame(PROBE_TIMEOUT);
		while (frame && (frame.seq != seq || frame.type != FrameType.OK))
			frame = await this.recvFrame(PROBE_TIMEOUT);
		if (!frame)
			return false;

		const version = frame.payload.readUInt32LE(0);
		if (version != PROTOCOL_VERSION)
			throw new Flasher89Error('Unsupported flasher protocol version: %d', version);
		this.info = {
			chipId: frame.payload.readUInt32LE(4),
			maxChunkSize: frame.payload.readUInt32LE(8),
		};
		return true;
	}

	private async sendFrame(type: FrameType, seq: number, payload: Buffer): Promise<void> {
		debugTrx.enabled && debugTrx(sprintf('TX %s seq=%02X %s', FrameType[type], seq, payload.toString('hex')));
		await this.port.write(encodeFrame(type, seq, payload));
	}

	private async recvFrame(timeout: number): Promise<Frame | undefined> {
		let magic = 0;
		while (magic != MAGIC) {
			const byte = await this.port.readByte(timeout);
			if (byte < 0)
				return undefined;
			magic = (magic >> 8) | (byte << 8);
		}

		const header = Buffer.alloc(HEADER_SIZE);
		header.writeUInt16LE(MAGIC, 0);
		const headerRest = await this.port.read(HEADER_SIZE - 2, timeout);
		if (headerRest?.length != HEADER_SIZE - 2)
			return undefined;
		headerRest.copy(header, 2);

		const type: FrameType = header.readUInt8(2);
		const seq = header.readUInt8(3);
		const size = header.readUInt32LE(4);
		if (size > MAX_PAYLOAD_SIZE)
			return undefined;

		const transferTime = (size + HASH_SIZE) * UART_FRAME_BITS * 1000 / this.port.baudRate;
		const body = await this.port.read(size + HASH_SIZE, timeout + transferTime);
		if (body?.length != size + HASH_SIZE)
			return undefined;
		const payload = body.subarray(0, size);
		if (body.readUInt32LE(size) != getFrameHash(header, payload))
			return undefined;

		debugTrx.enabled && debugTrx(sprintf('RX %s seq=%02X %s', FrameType[type], seq, payload.toString('hex')));
		return { type, seq, payload };
	}

	private nextSeq() {
		this.seq = (this.seq + 1) & 0xFF;
		return this.seq;
	}
}
