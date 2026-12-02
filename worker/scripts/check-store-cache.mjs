// Runs under Node because Miniflare starts a real workerd process. The edge
// fetch service here stands in for a publisher. R2 and DigestStream are real.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';
import { convertV4MiniflareOptions, Miniflare } from 'miniflare';

const bytes = Buffer.alloc(16 * 1024 ** 2 + 297, 91);
const sha = createHash('sha256').update(bytes).digest('hex');
let reads = 0;
const bundle = await build({ stdin: { resolveDir: fileURLToPath(new URL('../src/', import.meta.url)), contents: `
  import { cacheArtifact, appPayloadKey } from './store-apps';
  export default { async fetch(req, env) {
    const manifest = { artifacts: { x86_64: await req.json() } };
    try {
      await cacheArtifact(env.BUCKET, manifest, 30000);
      return new Response((await env.BUCKET.get(appPayloadKey(manifest.artifacts.x86_64.sha256))).body);
    } catch (e) { return new Response(e.message, { status: 422 }); }
  } };
` }, bundle: true, write: false, format: 'esm', platform: 'browser' });
const mf = new Miniflare(convertV4MiniflareOptions({ modules: true, script: bundle.outputFiles[0].text, compatibilityDate: '2026-06-24',
  r2Buckets: ['BUCKET'],
  outboundService: async (request) => {
    for (const header of ['authorization', 'cookie', 'x-ezil-auth']) assert.equal(request.headers.has(header), false);
    reads++;
    if (new URL(request.url).pathname === '/release') {
      return Response.redirect('https://downloads.example.org/content?signature=fake', 302);
    }
    return new Response(bytes);
  },
}));
try {
  const request = (sha256) => mf.dispatchFetch('https://worker.example.org/store', { method: 'POST',
    body: JSON.stringify({ url: 'https://publisher.example.org/release', sha256 }) });
  const bucket = await mf.getR2Bucket('BUCKET');
  const corrupt = await request('f'.repeat(64));
  assert.equal(await corrupt.text(), 'apps_checksum_mismatch');
  assert.equal((await bucket.list()).objects.length, 0);
  for (const _ of [1, 2]) {
    const response = await request(sha);
    assert.equal(response.status, 200);
    assert.equal(createHash('sha256').update(Buffer.from(await response.arrayBuffer())).digest('hex'), sha);
  }
  assert.equal(reads, 4); // two requests each for the bad and good download, none on the cache hit
  assert.equal((await bucket.list()).objects.length, 1);
} finally {
  await mf.dispose();
}
