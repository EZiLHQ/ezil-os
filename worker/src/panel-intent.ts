/**
 * Owner intent for a managed Claude Code panel session (`pi1`): the control plane's signer.
 *
 * The AWS host verifies it in infra/host-agent/lib/ezil_host/panel_intent.py:
 *
 *   mac = hex HMAC-SHA256(controlKey raw bytes, "pi1|" + canonical JSON of the intent)
 *
 * under the same per-epoch control key the Worker already uses for `gw1` edge requests
 * (aws-origin.ts). Canonical JSON is Python's `json.dumps(sort_keys=True,
 * separators=(",", ":"), ensure_ascii=True)`: object keys sorted, no whitespace, and every
 * UTF-16 code unit outside printable ASCII written as a lowercase `\uXXXX` escape.
 *
 * The signer checks the intent with the host's rules first and refuses to sign anything the
 * host would refuse, so a malformed intent never leaves the control plane.
 */
import { decodeControlKey } from './aws-origin';

export const PANEL_INTENT_DOMAIN = 'pi1|';
export const PANEL_INTENT_MAX_WINDOW_MS = 3_600_000;
export const PANEL_INTENT_MAX_LAUNCHES = 64;

export interface PanelIntent {
  v: 1;
  operationId: string;
  ownerUserId: string;
  computerId: string;
  generation: number;
  leaseEpoch: number;
  bootId: string;
  models: { foreground: string; small: string };
  maxLaunches: number;
  notBefore: number;
  notAfter: number;
}

const KEYS = ['bootId', 'computerId', 'generation', 'leaseEpoch', 'maxLaunches', 'models', 'notAfter', 'notBefore',
  'operationId', 'ownerUserId', 'v'];
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const BOOT_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const MODEL_RE = /^claude-[a-z0-9][a-z0-9.-]{0,62}$/;

const isUint = (v: unknown): v is number => typeof v === 'number' && Number.isSafeInteger(v) && v >= 0;

/** Python's json.dumps(sort_keys=True, separators=(",", ":"), ensure_ascii=True) for JSON data. */
export function canonicalJson(value: unknown): string {
  const sorted = (v: unknown): unknown => {
    if (Array.isArray(v)) return v.map(sorted);
    if (v !== null && typeof v === 'object') {
      return Object.fromEntries(Object.keys(v).sort().map((k) => [k, sorted((v as Record<string, unknown>)[k])]));
    }
    if (typeof v === 'number' && !Number.isSafeInteger(v)) throw new Error('panel_intent: only safe integers are canonical');
    return v;
  };
  return JSON.stringify(sorted(value)).replace(/[^\x20-\x7e]/g, (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, '0')}`);
}

/** The reason the host would refuse this intent's shape, or null when it is well formed. */
export function panelIntentShapeError(intent: unknown): string | null {
  if (intent === null || typeof intent !== 'object' || Array.isArray(intent)) return 'panel_intent_malformed';
  const i = intent as Record<string, unknown>;
  if (Object.keys(i).sort().join(',') !== KEYS.join(',') || i.v !== 1) return 'panel_intent_malformed';
  for (const k of ['operationId', 'ownerUserId', 'computerId']) {
    if (typeof i[k] !== 'string' || !UUID_RE.test(i[k] as string)) return 'panel_intent_malformed';
  }
  if (typeof i.bootId !== 'string' || !BOOT_RE.test(i.bootId)) return 'panel_intent_malformed';
  for (const k of ['generation', 'leaseEpoch', 'maxLaunches', 'notBefore', 'notAfter']) {
    if (!isUint(i[k])) return 'panel_intent_malformed';
  }
  const m = i.models as Record<string, unknown> | null;
  if (m === null || typeof m !== 'object' || Array.isArray(m) || Object.keys(m).sort().join(',') !== 'foreground,small'
      || !Object.values(m).every((x) => typeof x === 'string' && MODEL_RE.test(x))) {
    return 'panel_intent_malformed';
  }
  const launches = i.maxLaunches as number;
  if (launches < 1 || launches > PANEL_INTENT_MAX_LAUNCHES) return 'panel_intent_malformed';
  const nb = i.notBefore as number, na = i.notAfter as number;
  if (!(nb < na && na <= nb + PANEL_INTENT_MAX_WINDOW_MS)) return 'panel_intent_malformed';
  return null;
}

async function hmacHex(key: Uint8Array, payload: string): Promise<string> {
  const k = await crypto.subtle.importKey('raw', new Uint8Array(key), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const sig = new Uint8Array(await crypto.subtle.sign('HMAC', k, new TextEncoder().encode(payload)));
  return [...sig].map((x) => x.toString(16).padStart(2, '0')).join('');
}

/** Hex MAC of a well-formed intent under the raw 32-byte control key; throws on anything else. */
export async function signPanelIntent(controlKey: Uint8Array, intent: PanelIntent): Promise<string> {
  if (!(controlKey instanceof Uint8Array) || controlKey.length < 32) throw new Error('panel_intent_no_key');
  const shape = panelIntentShapeError(intent);
  if (shape) throw new Error(shape);
  return hmacHex(controlKey, PANEL_INTENT_DOMAIN + canonicalJson(intent));
}

/** The same, keyed by an AWS tunnel record's stored controlKey (base64 of 32 bytes). */
export async function signPanelIntentForRecord(recordControlKey: unknown, intent: PanelIntent): Promise<string> {
  const key = decodeControlKey(recordControlKey);
  if (!key) throw new Error('panel_intent_no_key');
  return signPanelIntent(key, intent);
}
