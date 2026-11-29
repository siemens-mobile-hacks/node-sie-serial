import fs from 'node:fs';

const LINE_LENGTH = 128;

const BINARIES = [
	{ input: 'firmware/chaos_x85.bin',							output: 'src/boot/chaos.bin.ts',				name: 'CHAOS_BOOT_CODE' },
	{ input: 'firmware/ebl_sgold1.bin',							output: 'src/ebl/ebl_sgold1.bin.ts',			name: 'EBL_SGOLD1' },
	{ input: 'firmware/ebl_sgold2.bin',							output: 'src/ebl/ebl_sgold2.bin.ts',			name: 'EBL_SGOLD2' },
	{ input: 'firmware/ebl_sgold3.bin',							output: 'src/ebl/ebl_sgold3.bin.ts',			name: 'EBL_SGOLD3' },
	{ input: 'firmware/preloader89_siemens_pmb8875.bin',		output: 'src/preloader89/preloader89.bin.ts',	name: 'PRELOADER89_SIEMENS_PMB8875' },
	{ input: 'firmware/preloader89_siemens_pmb8876.bin',		output: 'src/preloader89/preloader89.bin.ts',	name: 'PRELOADER89_SIEMENS_PMB8876' },
	{ input: 'firmware/preloader89_apoxi_pmb8875.bin',			output: 'src/preloader89/preloader89.bin.ts',	name: 'PRELOADER89_APOXI_PMB8875' },
	{ input: 'firmware/preloader89_apoxi_pmb8876.bin',			output: 'src/preloader89/preloader89.bin.ts',	name: 'PRELOADER89_APOXI_PMB8876' },
	{ input: 'firmware/preloader89_dwd_usb_apoxi_pmb8876.bin',	output: 'src/preloader89/preloader89.bin.ts',	name: 'PRELOADER89_DWD_USB_APOXI_PMB8876' },
	{ input: 'firmware/flasher89_siemens.bin',					output: 'src/flasher89/flasher89.bin.ts',		name: 'FLASHER89_SIEMENS' },
	{ input: 'firmware/flasher89_apoxi.bin',					output: 'src/flasher89/flasher89.bin.ts',		name: 'FLASHER89_APOXI' },
];

for (const [output, binaries] of Map.groupBy(BINARIES, ({ output }) => output)) {
	const exports = binaries.map(({ input, name }) => {
		const base64 = fs.readFileSync(input).toString('base64');
		const lines: string[] = [];
		for (let i = 0; i < base64.length; i += LINE_LENGTH)
			lines.push(`\t'${base64.substring(i, i + LINE_LENGTH)}'`);
		return `export const ${name} = Buffer.from(\n${lines.join(' +\n')},\n\t'base64'\n);\n`;
	});
	fs.writeFileSync(output, exports.join('\n'));
}
