import { createHash } from 'node:crypto';
import { crc32 } from 'node:zlib';
import { compressBlock, compressBound, decompressBlock } from 'lz4js';
import { AsyncSerialPort } from '#src/AsyncSerialPort.js';
import { Flasher89ErrorCode } from '#src/flasher89/Flasher89.js';
import { Preloader89Feature } from '#src/preloader89/Preloader89.js';
import { xxh32 } from '#src/xxh32.js';
import { openDevicePort, SerialDevice } from '#tests/obex/phones/fakePhone.js';

const BSL_CPU_PMB8876 = 0xC0;
const BSL_ACK = 0xC1;
const PRELOADER_SYNC = 0x89;
const PRELOADER_PROTOCOL_VERSION = 2;
const PRELOADER_HEADER_SIZE = 24;
const PRELOADER_MAX_PAYLOAD_SIZE = 0x1000;
const FLASHER_MAGIC = 0x8956;
const FLASHER_HEADER_SIZE = 8;
const FLASHER_PROTOCOL_VERSION = 5;
const FLASHER_MAX_SEARCH_MATCHES = 64;
const FLASHER_MAX_CHUNK_SIZE = 0x10000;

export const FAKE_RAM_ADDRESS = 0xB0000000;
export const FAKE_FLASH_ADDRESS = 0xA0000000;
export const FAKE_FLASH_BLOCK_SIZE = 0x10000;
export const FAKE_FLASH_BLOCK_COUNT = 4;
export const FAKE_CHIP_ID = 0x00001B10;

export enum PreloaderCommand {
	GO			= 0x47, // G
	HELLO		= 0x48, // H
	SET_SPEED	= 0x53, // S
	WRITE		= 0x57, // W
}

enum PreloaderStatus {
	NAK	= 0x1C,
	OK	= 0xC1,
}

export enum FlasherFrameType {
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

enum Encoding {
	RAW	= 0,
	LZ4	= 1,
}

enum FlashSpace {
	MAIN	= 0,
	EFA		= 1,
	OTP		= 2,
}

type Stage = 'bsl' | 'preloader' | 'flasher';

type WriteSession = {
	offset: number;
	md5: Buffer;
	buffer: Buffer;
};

function encodeUInt32(value: number) {
	const buffer = Buffer.alloc(4);
	buffer.writeUInt32LE(value);
	return buffer;
}

function compress(data: Buffer) {
	const output = Buffer.alloc(compressBound(data.length));
	const size = compressBlock(data, output, 0, data.length, new Uint32Array(1 << 16));
	return output.subarray(0, size);
}

export class FakeLoaderPhone implements SerialDevice {
	output: (data: Buffer) => void = () => {};
	baudRate: number | undefined;
	stage: Stage = 'bsl';
	bootCode?: Buffer;
	entryAddress?: number;
	requestedBaudRates: number[] = [];
	isExited = false;
	readonly ram = Buffer.alloc(0x10000);
	readonly flash = Buffer.alloc(FAKE_FLASH_BLOCK_SIZE * FAKE_FLASH_BLOCK_COUNT, 0xFF);
	readonly requests: number[] = [];
	readonly writtenSizes: number[] = [];
	readonly faults: Array<'drop' | 'nak' | 'busy' | 'lose-session' | 'bad-read-hash'> = [];
	private isCpuReported = false;
	private isReadHashBroken = false;
	private rx = Buffer.alloc(0);
	private writeSession?: WriteSession;

	receive(data: Buffer): void {
		this.rx = Buffer.concat([this.rx, data]);
		while (this.handleInput());
	}

	private send(data: Buffer): void {
		this.output(data);
	}

	private handleInput(): boolean {
		switch (this.stage) {
			case 'bsl':
				return this.handleBsl();
			case 'preloader':
				return this.handlePreloaderRequest();
			case 'flasher':
				return this.handleFlasherFrame();
		}
	}

	private handleBsl(): boolean {
		if (this.rx.toString('latin1') == 'AT') {
			this.rx = Buffer.alloc(0);
			if (!this.isCpuReported)
				this.send(Buffer.from([BSL_CPU_PMB8876]));
			this.isCpuReported = true;
			return false;
		}
		if (this.rx.length < 3 || this.rx.length < this.rx.readUInt16LE(1) + 4)
			return false;

		this.bootCode = this.rx.subarray(3, 3 + this.rx.readUInt16LE(1));
		this.rx = Buffer.alloc(0);
		this.stage = 'preloader';
		this.send(Buffer.from([BSL_ACK]));
		this.sendPreloaderInfo();
		return false;
	}

	private sendPreloaderInfo(): void {
		const info = Buffer.alloc(8);
		info.writeUInt8(PRELOADER_PROTOCOL_VERSION, 0);
		info.writeUInt8(Preloader89Feature.LZ4 | Preloader89Feature.SET_SPEED, 1);
		info.writeUInt16LE(PRELOADER_MAX_PAYLOAD_SIZE, 2);
		info.writeUInt32LE(crc32(info.subarray(0, 4)), 4);
		this.send(info);
	}

	private handlePreloaderRequest(): boolean {
		if (this.rx.length < 1 + PRELOADER_HEADER_SIZE)
			return false;
		const header = this.rx.subarray(1, 1 + PRELOADER_HEADER_SIZE);
		const payloadSize = header.readUInt16LE(2);
		if (this.rx.length < 1 + PRELOADER_HEADER_SIZE + payloadSize)
			return false;
		const payload = this.rx.subarray(1 + PRELOADER_HEADER_SIZE, 1 + PRELOADER_HEADER_SIZE + payloadSize);
		const isValid = this.rx[0] == PRELOADER_SYNC && header.readUInt32LE(20) == crc32(header.subarray(0, 20));
		this.rx = this.rx.subarray(1 + PRELOADER_HEADER_SIZE + payloadSize);
		if (!isValid)
			return true;

		const command: PreloaderCommand = header.readUInt8(0);
		const memory = this.ram.subarray(header.readUInt32LE(4) - FAKE_RAM_ADDRESS).subarray(0, header.readUInt32LE(8));
		const isMemoryValid = () => crc32(memory) == header.readUInt32LE(12);
		this.requests.push(command);

		switch (command) {
			case PreloaderCommand.HELLO:
				this.sendPreloaderInfo();
				break;
			case PreloaderCommand.WRITE:
				if (header.readUInt8(1) == Encoding.LZ4) {
					decompressBlock(payload, memory, 0, payload.length, 0);
				} else {
					payload.copy(memory);
				}
				this.send(Buffer.from([isMemoryValid() ? PreloaderStatus.OK : PreloaderStatus.NAK]));
				break;
			case PreloaderCommand.SET_SPEED:
				this.requestedBaudRates.push(header.readUInt32LE(16));
				break;
			case PreloaderCommand.GO:
				if (isMemoryValid()) {
					this.entryAddress = header.readUInt32LE(16);
					this.stage = 'flasher';
					this.send(Buffer.from([PreloaderStatus.OK]));
					this.sendFlasherFrame(FlasherFrameType.OK, 0, Buffer.alloc(0));
				} else {
					this.send(Buffer.from([PreloaderStatus.NAK]));
				}
				break;
			default:
				this.send(Buffer.from([PreloaderStatus.NAK]));
				break;
		}
		return true;
	}

	private sendFlasherFrame(type: FlasherFrameType, seq: number, payload: Buffer): void {
		const header = Buffer.alloc(FLASHER_HEADER_SIZE);
		header.writeUInt16LE(FLASHER_MAGIC, 0);
		header.writeUInt8(type, 2);
		header.writeUInt8(seq, 3);
		header.writeUInt32LE(payload.length, 4);
		this.send(Buffer.concat([header, payload, encodeUInt32(xxh32(payload, xxh32(header)))]));
	}

	private sendFlasherError(seq: number, code: Flasher89ErrorCode, address = 0): void {
		const error = Buffer.alloc(12);
		error.writeUInt32LE(code, 0);
		error.writeUInt32LE(address, 8);
		this.sendFlasherFrame(FlasherFrameType.ERROR, seq, error);
	}

	private handleFlasherFrame(): boolean {
		if (this.rx.length < FLASHER_HEADER_SIZE)
			return false;
		const size = this.rx.readUInt32LE(4);
		const frameSize = FLASHER_HEADER_SIZE + size + 4;
		if (this.rx.length < frameSize)
			return false;

		const frame = this.rx.subarray(0, frameSize);
		this.rx = this.rx.subarray(frameSize);
		const header = frame.subarray(0, FLASHER_HEADER_SIZE);
		const payload = frame.subarray(FLASHER_HEADER_SIZE, FLASHER_HEADER_SIZE + size);
		const isValid = frame.readUInt16LE(0) == FLASHER_MAGIC &&
			frame.readUInt32LE(frameSize - 4) == xxh32(payload, xxh32(header));
		if (!isValid) {
			this.sendFlasherFrame(FlasherFrameType.NAK, 0, Buffer.alloc(0));
			return true;
		}

		const type: FlasherFrameType = frame.readUInt8(2);
		const seq = frame.readUInt8(3);
		this.requests.push(type);

		const fault = this.faults.shift();
		if (fault == 'drop')
			return true;
		if (fault == 'nak') {
			this.sendFlasherFrame(FlasherFrameType.NAK, 0, Buffer.alloc(0));
			return true;
		}
		if (fault == 'busy')
			this.sendFlasherFrame(FlasherFrameType.BUSY, seq, Buffer.alloc(0));
		if (fault == 'lose-session')
			this.writeSession = undefined;
		if (fault == 'bad-read-hash')
			this.isReadHashBroken = true;

		this.handleFlasherCommand(type, seq, payload);
		return true;
	}

	private handleFlasherCommand(type: FlasherFrameType, seq: number, payload: Buffer): void {
		const ok = (result: Buffer = Buffer.alloc(0)) => this.sendFlasherFrame(FlasherFrameType.OK, seq, result);
		const getRange = () => {
			const offset = payload.readUInt32LE(0) - FAKE_FLASH_ADDRESS;
			return this.flash.subarray(offset, offset + payload.readUInt32LE(4));
		};

		const isRangeCommand = type == FlasherFrameType.READ || type == FlasherFrameType.HASH ||
			type == FlasherFrameType.BLANK_CHECK || type == FlasherFrameType.SEARCH;
		if (isRangeCommand && payload.readUInt32LE(0) - FAKE_FLASH_ADDRESS + payload.readUInt32LE(4) > this.flash.length) {
			this.sendFlasherError(seq, Flasher89ErrorCode.INVALID_ARGUMENT);
			return;
		}

		switch (type) {
			case FlasherFrameType.HELLO:
				ok(Buffer.concat([
					encodeUInt32(FLASHER_PROTOCOL_VERSION), encodeUInt32(FAKE_CHIP_ID), encodeUInt32(FLASHER_MAX_CHUNK_SIZE),
				]));
				break;
			case FlasherFrameType.PING:
				ok(payload);
				break;
			case FlasherFrameType.SET_SPEED:
				this.requestedBaudRates.push(payload.readUInt32LE(0));
				ok();
				break;
			case FlasherFrameType.EXIT:
				this.isExited = true;
				ok();
				break;
			case FlasherFrameType.FLASH_INFO: {
				const chip = Buffer.alloc(4 + 36 + 8);
				chip.writeUInt32LE(1, 0);
				chip.writeUInt32LE(FAKE_FLASH_ADDRESS, 4);
				chip.writeUInt32LE(this.flash.length, 8);
				chip.writeUInt8(0, 12);
				chip.writeUInt8(1, 13);
				chip.writeUInt16LE(0x0001, 14);
				chip.writeUInt16LE(0x0089, 16);
				chip.writeUInt16LE(0x887E, 18);
				chip.writeUInt32LE(64, 24);
				chip.writeUInt32LE(0x8000, 28);
				chip.writeUInt32LE(0x2000, 32);
				chip.writeUInt32LE(0x100, 36);
				chip.writeUInt32LE(FAKE_FLASH_BLOCK_COUNT, 40);
				chip.writeUInt32LE(FAKE_FLASH_BLOCK_SIZE, 44);
				ok(chip);
				break;
			}
			case FlasherFrameType.DUMP_CFI:
				ok(Buffer.from([0x89, 0x00, 0x7E, 0x88]));
				break;
			case FlasherFrameType.READ: {
				const data = getRange();
				const compressed = compress(data);
				const dataHash = encodeUInt32(this.isReadHashBroken ? 0 : xxh32(data));
				this.isReadHashBroken = false;
				if (compressed.length != 0 && compressed.length < data.length) {
					ok(Buffer.concat([encodeUInt32(Encoding.LZ4), dataHash, compressed]));
				} else {
					ok(Buffer.concat([encodeUInt32(Encoding.RAW), dataHash, data]));
				}
				break;
			}
			case FlasherFrameType.HASH:
				ok(createHash('md5').update(getRange()).digest());
				break;
			case FlasherFrameType.BLANK_CHECK:
				ok(encodeUInt32(getRange().every((byte) => byte == 0xFF) ? 1 : 0));
				break;
			case FlasherFrameType.SEARCH: {
				const data = getRange();
				const patternSize = payload.readUInt16LE(12);
				const alignment = payload.readUInt16LE(14);
				const pattern = payload.subarray(16, 16 + patternSize);
				const mask = payload.subarray(16 + patternSize);
				const matches: number[] = [];
				for (let offset = 0; offset + patternSize <= data.length; offset++) {
					const address = payload.readUInt32LE(0) + offset;
					const isMatch = address % alignment == 0 &&
						pattern.every((byte, i) => ((data[offset + i] ^ byte) & mask[i]) == 0);
					if (isMatch)
						matches.push(address);
				}
				ok(Buffer.concat([matches.length, ...matches.slice(0, FLASHER_MAX_SEARCH_MATCHES)].map(encodeUInt32)));
				break;
			}
			case FlasherFrameType.WRITE_BEGIN: {
				if (payload.readUInt8(8) != FlashSpace.MAIN) {
					this.sendFlasherError(seq, Flasher89ErrorCode.INVALID_ARGUMENT);
					break;
				}
				const offset = payload.readUInt32LE(0) - FAKE_FLASH_ADDRESS;
				const buffer = Buffer.from(this.flash.subarray(offset, offset + payload.readUInt32LE(4)));
				const md5 = payload.subarray(12, 28);
				const isUnchanged = createHash('md5').update(buffer).digest().equals(md5);
				this.writeSession = isUnchanged ? undefined : { offset, md5, buffer };
				ok(encodeUInt32(isUnchanged ? 1 : 0));
				break;
			}
			case FlasherFrameType.WRITE_DATA: {
				if (!this.writeSession) {
					this.sendFlasherError(seq, Flasher89ErrorCode.NO_WRITE_SESSION);
					break;
				}
				const data = payload.subarray(12);
				this.writtenSizes.push(payload.readUInt32LE(8));
				const target = this.writeSession.buffer.subarray(payload.readUInt32LE(4)).subarray(0, payload.readUInt32LE(8));
				if (payload.readUInt8(0) == Encoding.LZ4) {
					decompressBlock(data, target, 0, data.length, 0);
				} else {
					data.copy(target);
				}
				ok();
				break;
			}
			case FlasherFrameType.WRITE_END: {
				if (!this.writeSession) {
					this.sendFlasherError(seq, Flasher89ErrorCode.NO_WRITE_SESSION);
					break;
				}
				const { offset, md5, buffer } = this.writeSession;
				this.writeSession = undefined;
				if (!createHash('md5').update(buffer).digest().equals(md5)) {
					this.sendFlasherError(seq, Flasher89ErrorCode.HASH);
					break;
				}
				buffer.copy(this.flash, offset);
				ok();
				break;
			}
			default:
				this.sendFlasherError(seq, Flasher89ErrorCode.UNKNOWN_COMMAND);
				break;
		}
	}
}

export async function openFakeLoaderPhone(): Promise<{ port: AsyncSerialPort; phone: FakeLoaderPhone }> {
	const phone = new FakeLoaderPhone();
	return { port: await openDevicePort(phone, 'loader89'), phone };
}
