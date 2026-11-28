// png-squeeze-01 entry: squeeze each screenshot in /input/<id>/image.png
// into the smallest lossless PNG and write it to /output/<id>/image.png.
// Node 22 runs node /bot/main.ts; JavaScript source only, nothing installed.
// Outside a container MAKEFUN_INPUT_DIR and MAKEFUN_OUTPUT_DIR stand in
// for /input and /output. The encoder (encode.mjs) picks each image's
// cheapest colour form and each row's filter, screens the candidates with
// zlib level 6, and writes the winner with the smallest zlib level 9
// setting. The work is fixed per image: no clock, no randomness, so two
// executions write the same bytes.
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { decodePng, encodePng } from './encode.mjs';

const INPUT_DIR = process.env.MAKEFUN_INPUT_DIR ?? '/input';
const OUTPUT_DIR = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';

for (const id of readdirSync(INPUT_DIR).sort()) {
  const image = decodePng(new Uint8Array(readFileSync(join(INPUT_DIR, id, 'image.png'))));
  mkdirSync(join(OUTPUT_DIR, id), { recursive: true });
  writeFileSync(
    join(OUTPUT_DIR, id, 'image.png'),
    encodePng(image.rgba, image.width, image.height),
  );
}
