#!/usr/bin/env bun
import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { lstat, readdir, readFile, realpath, stat } from 'node:fs/promises';
import { join, sep } from 'node:path';
import { parseAppManifest } from './app-manifest';

async function installedBytes(directory: string): Promise<number> {
    const seen = new Set<string>();
    let total = 0;
    async function count(dir: string) {
        for (const child of await readdir(dir, { withFileTypes: true })) {
            const path = join(dir, child.name);
            if (child.isDirectory()) await count(path);
            else if (child.isFile()) {
                const file = await lstat(path, { bigint: true });
                const inode = `${file.dev}:${file.ino}`;
                if (!seen.has(inode)) total += Number(file.size);
                seen.add(inode);
            } else if (!child.isSymbolicLink()) throw new Error('Package contains a special file');
        }
    }
    await count(directory);
    return total;
}

export async function runPublisher(args: string[]): Promise<string> {
    const [command, manifestPath, artifact, root] = args;
    if (command === 'validate' && args.length <= 2) {
        const manifest = parseAppManifest(JSON.parse(await readFile(manifestPath ?? 'ezil-app.json', 'utf8')));
        return `Valid: ${manifest.id} ${manifest.version}`;
    }
    if (command !== 'pack' || args.length !== 4 || !manifestPath || !artifact || !root) {
        throw new Error('Usage: ezil-app validate [manifest.json]\n       ezil-app pack <manifest.json> <artifact> <extracted-directory>');
    }
    const draft = JSON.parse(await readFile(manifestPath, 'utf8'));
    const archive = await stat(artifact);
    if (!archive.isFile() || !archive.size || archive.size > 4 * 1024 ** 3) {
        throw new Error('Artifact must be a nonempty regular file up to 4 GiB');
    }
    const hash = createHash('sha256');
    for await (const chunk of createReadStream(artifact)) hash.update(chunk);
    const bytes = await installedBytes(root);
    if (bytes === 0) throw new Error('Extracted directory is empty');
    // A publisher can reserve extra space for a platform-specific distribution.
    // A supplied, too-small bound is an error, since the installer will enforce it.
    if (draft.installedSize === undefined) draft.installedSize = bytes;
    else if (bytes > draft.installedSize) throw new Error(`Installed files exceed installedSize (${bytes} bytes)`);
    if (!draft.artifacts?.x86_64) throw new Error('Missing artifacts.x86_64');
    draft.artifacts.x86_64.sha256 = hash.digest('hex');
    const manifest = parseAppManifest(draft);
    const directory = await realpath(root);
    const entry = await realpath(join(directory, manifest.entry));
    if (!entry.startsWith(directory + sep)) throw new Error('Entry points outside the extracted directory');
    const info = await stat(entry);
    if (!info.isFile() || !(info.mode & 0o111)) throw new Error('Entry must be an executable regular file');
    return JSON.stringify(manifest, null, 2);
}

if (import.meta.main) {
    try { console.log(await runPublisher(process.argv.slice(2))); }
    catch (err) {
        console.error(err instanceof Error ? err.message : 'Could not read package');
        process.exitCode = 1;
    }
}
