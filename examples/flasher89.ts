import fs from 'node:fs';
import { parseArgs } from 'node:util';
import { sprintf } from 'sprintf-js';
import { Flasher89, Flasher89Space, Preloader89Platform } from '@sie-js/serial';
import { openPort, parseBootKey } from './utils.js';

const argv = parseArgs({
	options: {
		port: {
			type: 'string',
			default: '/dev/ttyUSB0'
		},
		baudrate: {
			type: 'string',
			default: '1625000'
		},
		platform: {
			type: 'string',
			default: 'siemens'
		},
		'boot-key': {
			type: 'string'
		},
		help: {
			type: 'boolean',
			short: 'h',
			default: false
		},
		usage: {
			type: 'boolean',
			default: false
		}
	}
});

if (argv.values.help || argv.values.usage) {
	console.log(`USAGE: flasher89.js --port /dev/ttyUSB0 --platform siemens|apoxi [--boot-key HEX]`);
	process.exit(0);
}

const bootKey = argv.values['boot-key'] != undefined ? parseBootKey(argv.values['boot-key']) : undefined;

const port = await openPort(argv.values.port, 115200);
await port.open();

const flasher = new Flasher89(port);
await flasher.connect({
	platform: argv.values.platform as Preloader89Platform,
	bootKey,
});
await flasher.setSpeed(parseInt(argv.values.baudrate));
console.log(sprintf('Chip ID: %08X', flasher.getInfo().chipId));

const chips = await flasher.getFlashInfo();
for (const chip of chips) {
	console.log(sprintf('Flash: %08X, %dM, %04X:%04X', chip.address, chip.size / 1024 / 1024, chip.vid, chip.pid[0]));
	for (const region of chip.regions)
		console.log(sprintf('  %08X: %d x %dk', region.addr, region.size / region.eraseSize, region.eraseSize / 1024));
}

const { address, size } = chips[0];
console.time('readFlash');
const result = await flasher.readFlash(Flasher89Space.MAIN, address, size, {
	onProgress({ percent, speed, remaining }) {
		console.log(`Progress: ${percent.toFixed(2)}% | Speed: ${(speed / 1024).toFixed(2)} kB/s | ETA: ${remaining.toFixed(2)}s`);
	}
});
console.timeEnd('readFlash');
console.log(`MD5: ${(await flasher.hash(Flasher89Space.MAIN, address, size)).toString('hex')}`);

fs.writeFileSync('ff.bin', result.buffer);

await flasher.disconnect();
await port.close();
