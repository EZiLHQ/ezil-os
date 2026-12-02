import { expect, it } from 'bun:test';
import Ajv from 'ajv';
import { createHash } from 'node:crypto';
import { mkdtemp, mkdir, rm, writeFile, symlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import schema from './ezil-app.schema.json';
import entries from './catalog.json';
import { appCatalog } from './catalog';
import { parseAppManifest } from './app-manifest';
import { runPublisher } from './ezil-app';

const checkSchema = new Ajv().compile(schema);
const first = entries[0]!;

it('validates every reviewed catalog entry against the committed JSON Schema and the runtime policy', () => {
    expect(entries.length).toBeGreaterThan(0);
    expect(new Set(appCatalog.map(app => app.id)).size).toBe(entries.length);
    for (const entry of entries) {
        expect(checkSchema(entry)).toBe(true);
        expect<unknown>(parseAppManifest(entry)).toEqual(entry);
    }
});

it.each([
    { version: 'latest' }, { id: 'app-store' }, { kind: 'exe' }, { entry: '../bin/run' },
    { entry: 'run --shell' }, { extra: 'unexpected field' }, { artifacts: {} },
    { artifacts: { x86_64: { url: first.artifacts.x86_64.url } } },
    { sourceRepository: 'http://github.com/repo/app' },
    { artifacts: { x86_64: { ...first.artifacts.x86_64, url: 'https://github.com/repo/app/releases/latest/a' } } },
    { installedSize: -3 }, { open: { mode: 'preview', port: 8181 } },
    { fileTypes: ['.pdf', '.pdf'] }, { access: 'a\nb' },
])('rejects an invalid manifest in the schema and runtime parser: %j', change => {
    const input = { ...first, ...change };
    expect(checkSchema(input)).toBe(false);
    expect(() => parseAppManifest(input)).toThrow();
});

it.each([
    'https://github.com/a/b/raw/feature/1.2.7/app',
    'https://raw.githubusercontent.com/a/b/feature/1.2.7/app',
    'https://apps.example.org/latest/app-1.2.7.tar',
    'https://apps.example.org/%6Catest/app-1.2.7.tar',
    'https://apps.example.org/releases/build.tar',
    'https://127.0.0.1/app-1.2.7.tar', 'https://app.internal/app-1.2.7.tar',
    'https://user:pass@host.example.org/app-1.2.7.tar',
    'https://host.example.org:8000/app-1.2.7.tar', 'https://host.example.org/app-1.2.7.tar?token=bad',
])('refuses unsafe or mutable artifact URL %s', url => {
    expect(() => parseAppManifest({ ...first, artifacts: { x86_64: { ...first.artifacts.x86_64, url } } })).toThrow();
});

it('packs publisher bytes, validates the generated manifest and detects an undersized declaration', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'ezil-app-pack-'));
    try {
        const draftPath = join(dir, 'ezil-app.json');
        const artifact = join(dir, 'bundle');
        const root = join(dir, 'extracted');
        await mkdir(root);
        await writeFile(join(root, 'program'), 'run', { mode: 0o755 });
        await symlink('program', join(root, 'AppRun'));
        await writeFile(artifact, 'my archive');
        const draft = { ...first, installedSize: undefined, artifacts: { x86_64: { url: first.artifacts.x86_64.url } } };
        await writeFile(draftPath, JSON.stringify(draft));
        const output = await runPublisher(['pack', draftPath, artifact, root]);
        const manifest = JSON.parse(output);
        expect(manifest.artifacts.x86_64.sha256).toBe(createHash('sha256').update('my archive').digest('hex'));
        expect(manifest.installedSize).toBe(3);
        await writeFile(draftPath, output);
        expect(await runPublisher(['validate', draftPath])).toContain(first.id);
        await writeFile(draftPath, JSON.stringify({ ...draft, installedSize: 2 }));
        await expect(runPublisher(['pack', draftPath, artifact, root])).rejects.toThrow('exceed');
    } finally { await rm(dir, { recursive: true, force: true }); }
});
