import createDebug from 'debug';
import { sprintf } from 'sprintf-js';
import { loadBootCode, BSLCpu, BSLOptions, BSLStatus } from '#src/boot/BSL.js';
import { EBL, EBLInfo } from '#src/ebl/EBL.js';
import { BaseSerialProtocol } from '#src/BaseSerialProtocol.js';
import { crc32 } from '#src/crc32.js';
import { IoReadWriteOptions, ioWriteMemory, IoWriteResult } from '#src/io.js';
import { compressLz4Block, createLz4HashTable } from '#src/lz4.js';
import { retryAsync } from '#src/utils.js';

const debug = createDebug('preloader89');
const debugTrx = createDebug('preloader89:trx');

const PROTOCOL_VERSION			= 2;
const REQUEST_SYNC				= 0x89;
const REQUEST_HEADER_SIZE		= 24;
const INFO_SIZE					= 8;
const READY_TIMEOUT				= 2000;
const RESPONSE_TIMEOUT			= 1000;
const RESYNC_IDLE				= 300;
const REQUEST_TRY_COUNT			= 5;
const UART_FRAME_BITS			= 10;
const MEMORY_CRC_BYTES_PER_MS	= 100;
const NO_DATA					= Buffer.alloc(0);

const SIEMENS_MARKER			= 'SIEMENS_BOOTCODE';
const SIEMENS_MARKER_OFFSET		= 0x28;
const SIEMENS_BOOT_KEY_OFFSET	= 0x40;
const SIEMENS_BOOT_KEY_SIZE		= 16;
const SIEMENS_HEADER_SIZE		= 0x60;

const DWD_CODE_LINK				= 0x1AE0;
const DWD_COPY_LEN				= 0x89C;
const DWD_COPY_SRC				= 0x2760;
const DWD_EBL_CMD_READ			= 0x803;

enum CMD {
	GO			= 0x47, // G
	HELLO		= 0x48, // H
	SET_SPEED	= 0x53, // S
	WRITE		= 0x57, // W
}

enum ENCODING {
	RAW	= 0,
	LZ4	= 1,
}

enum RESPONSES {
	NAK	= 0x1C,
	OK	= 0xC1,
}

type Request = {
	cmd: CMD;
	encoding: ENCODING;
	address: number;
	argument: number;
	payload: Buffer;
	memory: Buffer;
};

export enum Preloader89Feature {
	LZ4			= 1 << 0,
	SET_SPEED	= 1 << 1,
}

export type Preloader89Platform = 'siemens' | 'apoxi';

export type Preloader89BootLoader = 'bsl' | 'dwd';

export type Preloader89CodeInfo = {
	platform: Preloader89Platform;
	cpu: BSLCpu;
	bootLoader: Preloader89BootLoader;
};

export type Preloader89CodeProvider = (info: Preloader89CodeInfo) => Buffer | Promise<Buffer>;

export type Preloader89ConnectOptions = BSLOptions & {
	platform: Preloader89Platform;
	bootKey?: Buffer;
	preloaderCode?: Preloader89CodeProvider;
};

export type Preloader89Info = {
	features: number;
	maxPayloadSize: number;
};

export class Preloader89Error extends Error {
	constructor(message: string, ...args: any[]) {
		const errorMessage = sprintf(message, ...args);
		debug(errorMessage);
		super(errorMessage);
	}
}

async function loadPreloaderCode(): Promise<Preloader89CodeProvider> {
	const codes = await import('./preloader89.bin.js');
	return ({ platform, cpu, bootLoader }) => {
		if (bootLoader == 'dwd')
			return codes.PRELOADER89_DWD_USB_APOXI_PMB8876;
		switch (`${platform}-${cpu}`) {
			case 'siemens-pmb8875':
				return codes.PRELOADER89_SIEMENS_PMB8875;
			case 'siemens-pmb8876':
				return codes.PRELOADER89_SIEMENS_PMB8876;
			case 'apoxi-pmb8875':
				return codes.PRELOADER89_APOXI_PMB8875;
			case 'apoxi-pmb8876':
				return codes.PRELOADER89_APOXI_PMB8876;
		}
		throw new Preloader89Error('Preloader is not available for %s %s.', platform, cpu);
	};
}

function patchBootKey(code: Buffer, bootKey: Buffer) {
	const marker = code.toString('latin1', SIEMENS_MARKER_OFFSET, SIEMENS_MARKER_OFFSET + SIEMENS_MARKER.length);
	if (code.length < SIEMENS_HEADER_SIZE || marker != SIEMENS_MARKER)
		throw new Preloader89Error('Boot key requires a preloader with the Siemens boot header.');
	const patchedCode = Buffer.from(code);
	bootKey.copy(patchedCode, SIEMENS_BOOT_KEY_OFFSET);
	return patchedCode;
}

function encodeRequest(request: Request) {
	const header = Buffer.alloc(REQUEST_HEADER_SIZE);
	header.writeUInt8(request.cmd, 0);
	header.writeUInt8(request.encoding, 1);
	header.writeUInt16LE(request.payload.length, 2);
	header.writeUInt32LE(request.address, 4);
	header.writeUInt32LE(request.memory.length, 8);
	header.writeUInt32LE(crc32(request.memory), 12);
	header.writeUInt32LE(request.argument, 16);
	header.writeUInt32LE(crc32(header.subarray(0, 20)), 20);
	return Buffer.concat([Buffer.from([REQUEST_SYNC]), header, request.payload]);
}

function decodeInfo(data: Buffer): Preloader89Info | undefined {
	if (data.readUInt32LE(4) != crc32(data.subarray(0, 4)))
		return undefined;
	if (data.readUInt8(0) != PROTOCOL_VERSION)
		throw new Preloader89Error('Unsupported preloader protocol version: %d', data.readUInt8(0));
	return { features: data.readUInt8(1), maxPayloadSize: data.readUInt16LE(2) };
}

export class Preloader89 extends BaseSerialProtocol {
	private cpu?: BSLCpu;
	private platform?: Preloader89Platform;
	private bootLoader?: Preloader89BootLoader;
	private bootLoaderInfo?: EBLInfo;
	private info?: Preloader89Info;
	private readonly lz4HashTable = createLz4HashTable();

	async connect(options: Preloader89ConnectOptions): Promise<void> {
		const { platform, bootKey, preloaderCode, ...bslOptions } = options;
		if (bootKey && bootKey.length != SIEMENS_BOOT_KEY_SIZE)
			throw new Preloader89Error('Invalid boot key length: %d, expected: %d', bootKey.length, SIEMENS_BOOT_KEY_SIZE);

		const codeProvider = preloaderCode ?? await loadPreloaderCode();
		const getPreloaderCode = async (info: Preloader89CodeInfo) => {
			const code = await codeProvider(info);
			return bootKey ? patchBootKey(code, bootKey) : code;
		};
		const bootStatus = await loadBootCode(this.port, ({ cpu }) => {
			return getPreloaderCode({ platform, cpu, bootLoader: 'bsl' });
		}, bslOptions);
		if (!bootStatus.success)
			throw new Preloader89Error(bootStatus.error);

		this.cpu = bootStatus.cpu;
		this.platform = platform;
		this.bootLoader = 'bsl';
		this.bootLoaderInfo = undefined;
		if (bootStatus.status == BSLStatus.DWD_BOOTLOADER) {
			this.platform = 'apoxi';
			this.bootLoader = 'dwd';
			const code = await getPreloaderCode({ platform: this.platform, cpu: this.cpu, bootLoader: this.bootLoader });
			this.bootLoaderInfo = await this.loadDwdUsbPreloader(code);
		}

		debug('Waiting response from preloader...');
		this.info = await this.receiveInfo(READY_TIMEOUT) ?? await this.queryInfo();
		debug(sprintf('Preloader is OK (features: %02X, max payload: 0x%X)', this.info.features, this.info.maxPayloadSize));
	}

	getCpu() {
		if (!this.cpu)
			throw new Preloader89Error('Not connected!');
		return this.cpu;
	}

	getPlatform() {
		if (!this.platform)
			throw new Preloader89Error('Not connected!');
		return this.platform;
	}

	getBootLoader() {
		if (!this.bootLoader)
			throw new Preloader89Error('Not connected!');
		return this.bootLoader;
	}

	getBootLoaderInfo() {
		return this.bootLoaderInfo;
	}

	getInfo() {
		if (!this.info)
			throw new Preloader89Error('Not connected!');
		return this.info;
	}

	async setSpeed(baudRate: number): Promise<void> {
		if ((this.getInfo().features & Preloader89Feature.SET_SPEED) == 0 || baudRate == this.port.baudRate)
			return;
		debug(`Setting new baudrate: ${baudRate}`);
		await this.sendRequest(this.createRequest(CMD.SET_SPEED, baudRate));
		await this.port.drain();
		await this.port.update({ baudRate });
		await this.queryInfo();
	}

	async writeMemory(address: number, buffer: Buffer, options: IoReadWriteOptions = {}): Promise<IoWriteResult> {
		debug(sprintf('Writing memory: %08X-%08X', address, address + buffer.length - 1));

		return await ioWriteMemory({
			debug,
			maxRetries: REQUEST_TRY_COUNT,
			write: this.writeMemoryChunk.bind(this),
			onError: this.onWriteError.bind(this),
			align: 1,
			pageSize: this.getInfo().maxPayloadSize,
		}, address, buffer, options);
	}

	private async writeMemoryChunk(address: number, buffer: Buffer): Promise<void> {
		const request: Request = {
			cmd: CMD.WRITE,
			encoding: ENCODING.RAW,
			address,
			argument: 0,
			payload: buffer,
			memory: buffer,
		};

		if ((this.getInfo().features & Preloader89Feature.LZ4) != 0) {
			const compressed = compressLz4Block(buffer, this.lz4HashTable);
			if (compressed.length != 0 && compressed.length < buffer.length) {
				request.encoding = ENCODING.LZ4;
				request.payload = compressed;
			}
		}

		await this.sendRequest(request);

		const response = await this.recvStatus(request);
		if (response == -1) {
			throw new Preloader89Error('writeMemory(): response timeout!');
		} else if (response != RESPONSES.OK) {
			throw new Preloader89Error('writeMemory(): invalid response 0x%02X', response);
		}
	}

	private async onWriteError(): Promise<void> {
		await this.port.discardUntilIdle(RESYNC_IDLE, RESPONSE_TIMEOUT);
	}

	async execute(entryAddress: number, imageAddress: number, image: Buffer): Promise<void> {
		debug(sprintf('Executing %08X', entryAddress));
		const request: Request = {
			cmd: CMD.GO,
			encoding: ENCODING.RAW,
			address: imageAddress,
			argument: entryAddress,
			payload: NO_DATA,
			memory: image,
		};
		await this.sendRequest(request);

		const response = await this.recvStatus(request);
		if (response == -1) {
			throw new Preloader89Error('execute(): response timeout!');
		} else if (response != RESPONSES.OK) {
			throw new Preloader89Error('execute(): invalid response 0x%02X', response);
		}
	}

	private async loadDwdUsbPreloader(code: Buffer): Promise<EBLInfo> {
		const payload = Buffer.alloc(0x800);
		payload.writeUInt16LE(DWD_COPY_LEN, 0);
		code.copy(payload, 0x14);
		payload.writeUInt32LE(DWD_CODE_LINK, 0x678);

		const ebl = new EBL(this.port);
		await ebl.connect({ skipBSL: true });

		const info = ebl.getInfo();
		debug(sprintf('EBL %s %d.%d, mode %02X', info.name, info.major, info.minor, info.mode));
		if (info.mode == 0xBB) {
			await ebl.configureMemory({
				entries: [
					{
						cs: 0,
						addrsel: 0xA0000021,
						buscon: 0x00522600,
						busap: 0xC6905211,
					},
					{
						cs: 2,
						addrsel: 0xA2000021,
						buscon: 0x00522600,
						busap: 0xC6905211,
					},
				]
			});
		}
		await ebl.selectFlashDriver(await ebl.getFlashInfo());
		await ebl.setAddress(0x60000000 + DWD_COPY_SRC);
		await ebl.sendPacket(DWD_EBL_CMD_READ, payload);
		return info;
	}

	private createRequest(cmd: CMD, argument: number): Request {
		return { cmd, encoding: ENCODING.RAW, address: 0, argument, payload: NO_DATA, memory: NO_DATA };
	}

	private async queryInfo(): Promise<Preloader89Info> {
		const info = await retryAsync(async () => {
			const request = this.createRequest(CMD.HELLO, 0);
			await this.sendRequest(request);
			const info = await this.receiveInfo(this.getResponseTimeout(request));
			if (!info)
				await this.port.discardUntilIdle(RESYNC_IDLE, RESPONSE_TIMEOUT);
			return info;
		}, {
			max: REQUEST_TRY_COUNT,
			until: (info) => !info
		});
		if (!info)
			throw new Preloader89Error('Timeout, preloader is not responding.');
		return info;
	}

	private getResponseTimeout(request: Request) {
		const frameSize = 1 + REQUEST_HEADER_SIZE + request.payload.length;
		const transferTime = frameSize * UART_FRAME_BITS * 1000 / this.port.baudRate;
		const memoryCrcTime = request.memory.length / MEMORY_CRC_BYTES_PER_MS;
		return RESPONSE_TIMEOUT + transferTime + memoryCrcTime;
	}

	private async sendRequest(request: Request): Promise<void> {
		const data = encodeRequest(request);
		debugTrx.enabled && debugTrx(sprintf('TX %s %s', CMD[request.cmd], data.toString('hex')));
		await this.port.write(data);
	}

	private async recvStatus(request: Request): Promise<number> {
		const response = await this.port.readByte(this.getResponseTimeout(request));
		if (response != -1)
			debugTrx.enabled && debugTrx(sprintf('RX %02X', response));
		return response;
	}

	private async receiveInfo(timeout: number): Promise<Preloader89Info | undefined> {
		const data = await this.port.read(INFO_SIZE, timeout);
		if (data)
			debugTrx.enabled && debugTrx(sprintf('RX %s', data.toString('hex')));
		if (data?.length != INFO_SIZE)
			return undefined;
		return decodeInfo(data);
	}
}
