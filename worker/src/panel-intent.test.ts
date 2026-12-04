/**
 * Cross-language contract for the managed panel's owner intent (`pi1`): intents signed here
 * (worker/src/panel-intent.ts) verify in the host's real verifier
 * (infra/host-agent/lib/ezil_host/panel_intent.py, run with python3 -I), and tampered,
 * wrong-domain, wrong-key and malformed ones are refused there. Canonical JSON and MACs are
 * byte-identical in both languages, and the signer refuses exactly what the host refuses.
 */
import { describe, expect, it } from 'bun:test';
import { spawnSync } from 'node:child_process';
import { createHmac } from 'node:crypto';
import { join } from 'node:path';
import {
  canonicalJson, PANEL_INTENT_DOMAIN, panelIntentShapeError, signPanelIntent, signPanelIntentForRecord, type PanelIntent,
} from './panel-intent';

const HOST_LIB = join(import.meta.dir, '..', '..', 'infra', 'host-agent', 'lib');
const KEY = new Uint8Array(32).map((_, i) => (i * 7 + 3) & 0xff);
const OTHER_KEY = new Uint8Array(32).fill(0x78);
const hex = (b: Uint8Array) => [...b].map((x) => x.toString(16).padStart(2, '0')).join('');
const NOW = 1_800_000_000_000;

const PY = String.raw`
import json, sys
sys.path.insert(0, sys.argv[1])
from ezil_host import panel_intent
from ezil_host.fsops import Refused
req = json.load(sys.stdin)
out = {"verify": [], "canonical": [], "sign": []}
for c in req["verify"]:
    try:
        panel_intent.verify(c["intent"], c["mac"], bytes.fromhex(c["keyHex"]), c["binding"], c["now"])
        out["verify"].append("ok")
    except Refused as e:
        out["verify"].append(e.code)
for v in req["canonical"]:
    out["canonical"].append(panel_intent.canonical(v).decode("ascii"))
for c in req["sign"]:
    out["sign"].append(panel_intent.sign(bytes.fromhex(c["keyHex"]), c["intent"]))
print(json.dumps(out))
`;

interface VerifyCase { intent: unknown; mac: unknown; keyHex: string; binding: Record<string, unknown>; now: number }
interface PyRequest { verify?: VerifyCase[]; canonical?: unknown[]; sign?: { keyHex: string; intent: unknown }[] }
interface PyResult { verify: string[]; canonical: string[]; sign: string[] }

function python(req: PyRequest): PyResult {
  const r = spawnSync('python3', ['-I', '-c', PY, HOST_LIB], {
    input: JSON.stringify({ verify: [], canonical: [], sign: [], ...req }), encoding: 'utf8',
  });
  expect(r.stderr).toBe('');
  expect(r.status).toBe(0);
  return JSON.parse(r.stdout) as PyResult;
}

function intent(over: Partial<PanelIntent> = {}): PanelIntent {
  return {
    v: 1, operationId: '11111111-2222-4333-8444-555555555555', ownerUserId: 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee',
    computerId: '0b7d6e2a-1c3f-4a5b-8c9d-0e1f2a3b4c5d', generation: 3, leaseEpoch: 7,
    bootId: '6f1c2d3e-4a5b-4c6d-8e7f-0a1b2c3d4e5f', models: { foreground: 'claude-opus-5-5', small: 'claude-haiku-5-5' },
    maxLaunches: 3, notBefore: NOW - 1000, notAfter: NOW + 600_000, ...over,
  };
}

const bindingOf = (i: PanelIntent) => ({ computerId: i.computerId, generation: i.generation, leaseEpoch: i.leaseEpoch, bootId: i.bootId });
const verifyCase = (i: unknown, mac: unknown, key = KEY, binding = bindingOf(intent())): VerifyCase =>
  ({ intent: i, mac, keyHex: hex(key), binding, now: NOW });

describe('TypeScript-signed pi1 intents in the Python host verifier', () => {
  it('verifies intents signed here, in any key order and through the record key path', async () => {
    const a = intent();
    const reordered = Object.fromEntries(Object.entries(intent({ maxLaunches: 64, generation: 0, leaseEpoch: 0 })).reverse()) as unknown as PanelIntent;
    const recordKey = btoa(String.fromCharCode(...KEY));
    const cases = [
      verifyCase(a, await signPanelIntent(KEY, a)),
      verifyCase(reordered, await signPanelIntent(KEY, reordered), KEY, bindingOf(reordered)),
      verifyCase(a, await signPanelIntentForRecord(recordKey, a)),
    ];
    expect(python({ verify: cases }).verify).toEqual(['ok', 'ok', 'ok']);
  });

  it('refuses every tampered field after signing', async () => {
    const signed = intent();
    const mac = await signPanelIntent(KEY, signed);
    const tampered: [keyof PanelIntent, unknown][] = [
      ['maxLaunches', 64], ['notAfter', NOW + 3_000_000], ['notBefore', NOW - 2000],
      ['operationId', '99999999-2222-4333-8444-555555555555'], ['ownerUserId', 'ffffffff-bbbb-4ccc-8ddd-eeeeeeeeeeee'],
      ['models', { foreground: 'claude-opus-5-5', small: 'claude-opus-5-5' }],
    ];
    const cases = tampered.map(([k, v]) => verifyCase({ ...signed, [k]: v }, mac));
    expect(python({ verify: cases }).verify).toEqual(tampered.map(() => 'panel_intent_bad_mac'));
  });

  it('refuses a wrong domain, no domain, a wrong key and malformed MACs', async () => {
    const i = intent();
    const body = canonicalJson(i);
    const macOf = (key: Uint8Array, payload: string) => createHmac('sha256', key).update(payload).digest('hex');
    const cases = [
      verifyCase(i, macOf(KEY, 'gw1|' + body)),
      verifyCase(i, macOf(KEY, body)),
      verifyCase(i, macOf(KEY, 'pi2|' + body)),
      verifyCase(i, await signPanelIntent(OTHER_KEY, i)),
      verifyCase(i, (await signPanelIntent(KEY, i)).toUpperCase()),
      verifyCase(i, ''),
      verifyCase(i, null),
    ];
    expect(python({ verify: cases }).verify).toEqual([
      'panel_intent_bad_mac', 'panel_intent_bad_mac', 'panel_intent_bad_mac', 'panel_intent_bad_mac',
      'panel_intent_malformed', 'panel_intent_malformed', 'panel_intent_malformed',
    ]);
    expect(macOf(KEY, PANEL_INTENT_DOMAIN + body)).toBe(await signPanelIntent(KEY, i));
  });

  it('a valid MAC still binds the intent to its own computer, generation, epoch and boot', async () => {
    const i = intent();
    const mac = await signPanelIntent(KEY, i);
    const others = [{ computerId: '9f8e7d6c-5b4a-4321-9876-543210fedcba' }, { generation: 4 }, { leaseEpoch: 8 },
      { bootId: '00000000-0000-4000-8000-000000000000' }];
    const cases = others.map((o) => verifyCase(i, mac, KEY, { ...bindingOf(i), ...o }));
    expect(python({ verify: cases }).verify).toEqual(others.map(() => 'panel_intent_other_computer'));
  });
});

describe('canonical JSON and MACs are byte-identical in both languages', () => {
  it('matches Python for nested keys, integers, escapes, non-ASCII, DEL and astral characters', () => {
    const values: unknown[] = [
      intent(),
      { b: 1, a: { d: [3, { z: 'x', y: null }], c: true }, e: false },
      { s: 'quote " backslash \\ slash / tab \t newline \n cr \r bs \b ff \f nul \u0000 us \u001f' },
      { s: 'del \u007f é ü € 日本 😀    ' },
      { 'é': 1, 'a': 2, 'Z': 3, '😀': 4 },
      { n: [0, 1, -1, 9007199254740991, -9007199254740991] },
    ];
    expect(python({ canonical: values }).canonical).toEqual(values.map(canonicalJson));
  });

  it('refuses non-integer numbers instead of guessing Python float formatting', () => {
    for (const n of [1.5, 1e21, Number.NaN, 2 ** 60]) expect(() => canonicalJson({ n })).toThrow();
  });

  it('gives the same MAC as Python for the same intent and key', async () => {
    const intents = [intent(), intent({ maxLaunches: 1, models: { foreground: 'claude-sonnet-5-5', small: 'claude-haiku-5-5' } })];
    const py = python({ sign: intents.map((i) => ({ keyHex: hex(KEY), intent: i })) }).sign;
    expect(py).toEqual(await Promise.all(intents.map((i) => signPanelIntent(KEY, i))));
  });
});

describe('the signer refuses exactly what the host refuses', () => {
  const malformed: [string, unknown][] = [
    ['v 2', { ...intent(), v: 2 }],
    ['extra key', { ...intent(), extra: 1 }],
    ['missing key', (() => { const i: Record<string, unknown> = { ...intent() }; delete i.bootId; return i; })()],
    ['string generation', { ...intent(), generation: '3' }],
    ['boolean generation', { ...intent(), generation: true }],
    ['negative epoch', { ...intent(), leaseEpoch: -1 }],
    ['zero launches', intent({ maxLaunches: 0 })],
    ['too many launches', intent({ maxLaunches: 65 })],
    ['non-claude model', intent({ models: { foreground: 'gpt-5', small: 'claude-haiku-5-5' } })],
    ['model with space', intent({ models: { foreground: 'claude opus', small: 'claude-haiku-5-5' } })],
    ['models extra key', { ...intent(), models: { foreground: 'claude-opus-5-5', small: 'claude-haiku-5-5', third: 'claude-x' } }],
    ['bad operation id', intent({ operationId: 'op-1' })],
    ['uppercase uuid', intent({ computerId: '0B7D6E2A-1C3F-4A5B-8C9D-0E1F2A3B4C5D' })],
    ['window over 1h', intent({ notAfter: NOW - 1000 + 3_600_001 })],
    ['empty window', intent({ notAfter: NOW - 1000 })],
  ];

  it('refuses to sign each malformed intent, and Python refuses the same shape even when signed', async () => {
    for (const [name, bad] of malformed) {
      expect(panelIntentShapeError(bad), name).toBe('panel_intent_malformed');
      await expect(signPanelIntent(KEY, bad as PanelIntent), name).rejects.toThrow('panel_intent_malformed');
    }
    const forced = malformed.map(([, bad]) => verifyCase(bad, createHmac('sha256', KEY)
      .update(PANEL_INTENT_DOMAIN + JSON.stringify(bad)).digest('hex')));
    const pySigned = python({ sign: malformed.map(([, bad]) => ({ keyHex: hex(KEY), intent: bad })) }).sign;
    const pyCases = malformed.map(([, bad], n) => verifyCase(bad, pySigned[n]));
    const results = python({ verify: [...forced, ...pyCases] }).verify;
    expect(results.slice(malformed.length)).toEqual(malformed.map(() => 'panel_intent_malformed'));
    expect(results.slice(0, malformed.length).every((r) => r !== 'ok')).toBe(true);
  });

  it('refuses a short or missing key and an undecodable record key', async () => {
    await expect(signPanelIntent(new Uint8Array(31), intent())).rejects.toThrow('panel_intent_no_key');
    await expect(signPanelIntentForRecord('not-base64', intent())).rejects.toThrow('panel_intent_no_key');
    await expect(signPanelIntentForRecord(undefined, intent())).rejects.toThrow('panel_intent_no_key');
  });
});
