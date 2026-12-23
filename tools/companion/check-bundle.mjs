// Tauri embeds frontendDist in the executable. Stop before packaging if Vite
// omitted an asset, copied a Git LFS pointer or picked up a stale export.
import { readFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { strict as assert } from 'node:assert';

const root = new URL('../../apps/desktop/', import.meta.url);
const expected = {
  'B1-AUTO.glb': 'e9aef3befd97222b4afb47d2d2defdec99c7561185c099e9f0784378bf3c3de0',
  'AUTO-UZ.wav': '621d45f14755786051b0e378245df17bcccf7ca0d559dffe07726ce245fd4e15'
};
for (const [file, digest] of Object.entries(expected)) {
  const input = readFileSync(new URL('public/companions/' + file, root));
  const bundled = readFileSync(new URL('dist/companions/' + file, root));
  assert.equal(createHash('sha256').update(input).digest('hex'), digest, 'Unexpected AUTO asset: ' + file);
  assert.ok(input.equals(bundled), 'Incomplete AUTO bundle: ' + file);
  console.log('Bundled ' + file + ' (' + bundled.length + ' bytes)');
}
