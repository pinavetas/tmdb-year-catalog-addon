import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import app from '../src/app.js';

const output = process.argv[2];
if (!output) throw new Error('Expected the static output directory');
const response = await app.request('/assets/logo-v1.png');
if (response.headers.get('content-type') !== 'image/png') throw new Error('Expected a PNG logo');
const logo = Buffer.from(await response.arrayBuffer());
await mkdir(join(output, 'assets'), { recursive: true });
await writeFile(join(output, 'assets', 'logo-v1.png'), logo);
await writeFile(join(output, 'logo.png'), logo);
