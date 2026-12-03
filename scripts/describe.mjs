import { writeFile } from 'node:fs/promises';
import world from '../src/world.mjs';

await writeFile(new URL('../describe.json', import.meta.url), JSON.stringify(world.describe, null, 2) + '\n');
