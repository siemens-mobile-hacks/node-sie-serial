import fs from 'node:fs';
import { parseArgs } from 'node:util';
import { Preloader89, Preloader89Platform } from '@sie-js/serial';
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
		file: {
			type: 'string'
		},
		address: {
			type: 'string',
			default: '0xB0000000'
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

if (argv.values.help || argv.values.usage || !argv.values.file) {
	console.log(`USAGE: preloader89.js --port /dev/ttyUSB0 --platform siemens|apoxi [--boot-key HEX] --file app.bin --address 0xB0000000`);
	process.exit(0);
}

const image = fs.readFileSync(argv.values.file);
const address = Number(argv.values.address);

const bootKey = argv.values['boot-key'] != undefined ? parseBootKey(argv.values['boot-key']) : undefined;

const port = await openPort(argv.values.port, 115200);
await port.open();

const preloader = new Preloader89(port);
await preloader.connect({
	platform: argv.values.platform as Preloader89Platform,
	bootKey,
});
console.log(`CPU: ${preloader.getCpu()}`);

await preloader.setSpeed(parseInt(argv.values.baudrate));
await preloader.writeMemory(address, image);
await preloader.execute(address, address, image);

await port.close();
