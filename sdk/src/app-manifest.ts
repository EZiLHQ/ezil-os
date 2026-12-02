// Shared by the publishing CLI, the app server and the Cloudflare Worker.
// Keep this module free of Node APIs and dynamic code generation.
import schema from './ezil-app.schema.json';

export interface AppManifest {
    id: string;
    name: string;
    version: string;
    publisher: string;
    license: string;
    sourceRepository: string;
    kind: 'appimage' | 'tarball' | 'deb';
    artifacts: { x86_64: { url: string; sha256: string } };
    entry: string;
    open: { mode: 'desktop' } | { mode: 'preview'; port: 3002 };
    installedSize: number;
    access: string;
    fileTypes?: string[];
}

export interface AppInstallRecord {
    appId: string;
    version: string;
    manifest: AppManifest;
    state: 'installing' | 'installed' | 'failed' | 'removing';
    reviewed: boolean;
    error: string | null;
}

function invalid(field: string, message: string): never {
    throw new Error(`Invalid app manifest: ${field} ${message}`);
}

function record(value: unknown, field: string, allowed: string[]): Record<string, unknown> {
    if (!value || typeof value !== 'object' || Array.isArray(value)) invalid(field, 'must be an object');
    if (Object.keys(value).some(key => !allowed.includes(key))) invalid(field, 'has an unknown field');
    return value as Record<string, unknown>;
}

interface TextConstraint { pattern: string; maxLength?: number }
function text(value: unknown, field: string, rule: TextConstraint): string {
    if (typeof value !== 'string' || !value.trim() || value.length > (rule.maxLength ?? 2048)
        || /[\u0000-\u001f\u007f]/u.test(value) || !new RegExp(rule.pattern, 'u').test(value)) {
        invalid(field, 'has an invalid value');
    }
    return value;
}

const { properties, definitions } = schema;

export function parseAppId(value: unknown): string {
    const id = text(value, 'id', properties.id);
    if (properties.id.not.enum.includes(id)) invalid('id', 'is reserved for the desktop');
    return id;
}

/** Only public DNS names and credential-free HTTPS URLs. Fetchers must also check DNS results and redirects. */
export function publicAppUrl(value: unknown): URL {
    const raw = text(value, 'URL', definitions.https);
    let url: URL;
    try { url = new URL(raw); } catch { invalid('URL', 'is malformed'); }
    const host = url.hostname;
    if (!host.includes('.') || !/\.[a-z]{2,63}$/i.test(host)
        || /\.(?:localhost|local|internal|home|lan|test|invalid|onion)$/i.test(host)
        || /(?:^|\.)home\.arpa$/i.test(host) || host.split('.').some(label => !/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/i.test(label))) {
        invalid('URL', 'requires a public DNS name');
    }
    return url;
}

function pinnedArtifact(value: unknown, version: string, sha256: string): string {
    const url = publicAppUrl(value);
    let path: string;
    try { path = decodeURIComponent(url.pathname); } catch { invalid('artifact URL', 'has invalid escaping'); }
    if (/[\\%\s?#\u0000-\u001f\u007f]/u.test(path) || path.split('/').some(part => part === '..' || part === '.')
        || /(?:^|[/._-])(?:latest|main|master|head|nightly|snapshot|stable|current|rolling|branches)(?=$|[/._-])/i.test(path)
        || /\/refs\/heads\//i.test(path)) invalid('artifact URL', 'contains a mutable ref or ambiguous path');

    if (url.hostname === 'github.com') {
        // GitHub permits arbitrary branch names. A version in the filename alone does not pin a branch.
        const release = /^\/[^/]+\/[^/]+\/releases\/download\/([^/]+)\/[^/]+$/.exec(path);
        if (!release || (release[1] !== version && release[1] !== 'v' + version)) {
            invalid('artifact URL', 'requires a GitHub release asset tagged with the manifest version');
        }
    } else if (url.hostname === 'raw.githubusercontent.com') {
        if (!/^\/[^/]+\/[^/]+\/[a-f0-9]{40}\//.test(path)) invalid('artifact URL', 'requires a full Git commit');
    } else {
        const escapedVersion = version.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
        if (!new RegExp(`(?:^|[/._-])v?${escapedVersion}(?=$|[/._-])`).test(path)
            && !path.split('/').includes(sha256)) invalid('artifact URL', 'must include the exact version or checksum');
    }
    return url.href;
}

/** Reject unknown fields, mutable references and command strings at every trust boundary. */
export function parseAppManifest(value: unknown): AppManifest {
    const app = record(value, 'manifest', Object.keys(properties));
    const id = parseAppId(app.id);
    const version = text(app.version, 'version', properties.version);
    const kind = app.kind;
    if (kind !== 'appimage' && kind !== 'deb' && kind !== 'tarball') invalid('kind', 'must be appimage, tarball or deb');
    const artifacts = record(app.artifacts, 'artifacts', ['x86_64']);
    const artifact = record(artifacts.x86_64, 'artifacts.x86_64', ['url', 'sha256']);
    const sha256 = text(artifact.sha256, 'sha256', properties.artifacts.properties.x86_64.properties.sha256);
    const url = pinnedArtifact(artifact.url, version, sha256);
    const open = record(app.open, 'open', ['mode', 'port']);
    let launch: AppManifest['open'];
    if (open.mode === 'desktop' && !('port' in open)) launch = { mode: 'desktop' };
    else if (open.mode === 'preview' && open.port === 3002) launch = { mode: 'preview', port: 3002 };
    else invalid('open', 'requires desktop or preview on port 3002');
    const size = app.installedSize;
    if (typeof size !== 'number' || !Number.isSafeInteger(size) || size < 1 || size > properties.installedSize.maximum) {
        invalid('installedSize', 'must be a positive byte count up to 4 GiB');
    }
    let fileTypes: string[] | undefined;
    if ('fileTypes' in app) {
        if (!Array.isArray(app.fileTypes) || app.fileTypes.length > properties.fileTypes.maxItems) invalid('fileTypes', 'must be a list of up to 64 types');
        fileTypes = app.fileTypes.map(item => text(item, 'fileTypes', properties.fileTypes.items));
        if (fileTypes.length !== new Set(fileTypes).size) invalid('fileTypes', 'contains duplicates');
    }
    return {
        id, name: text(app.name, 'name', definitions.label), version,
        publisher: text(app.publisher, 'publisher', definitions.label), license: text(app.license, 'license', definitions.label),
        sourceRepository: publicAppUrl(app.sourceRepository).href, kind, artifacts: { x86_64: { url, sha256 } },
        entry: text(app.entry, 'entry', properties.entry), open: launch, installedSize: size,
        access: text(app.access, 'access', properties.access), ...(fileTypes ? { fileTypes } : {}),
    };
}
