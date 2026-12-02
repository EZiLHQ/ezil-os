import { describe, expect, it, mock } from 'bun:test';
import { approvedTestOrigins, codeBrowserSessionsAllowed } from './code-browser-sessions';

// `./index.ts` loads only with this specifier mocked first (route-auth.test.ts explains why).
mock.module('cloudflare:workers', () => ({ DurableObject: class {}, WorkerEntrypoint: class {}, RpcTarget: class {}, RpcStub: class {}, env: {} }));
const { browserOpenBootEnv } = await import('./index');

const SID = 'guac-0123abcd-4567ef89';
const OTHER = 'guac-0123abcd-00000000';
const ORIGINS = 'http://127.0.0.1:47621 https://fixture.ezil.work';
// The committed staging markers (wrangler.toml [env.staging.vars]) and the Browser-only fixture binding.
const STAGING = { EZIL_EDITOR_BRIDGE_ENVIRONMENT: 'staging', SANDBOX_PREVIEW_ZONE_ROOT: 'ezil.work' };
const eligible = { ...STAGING, EZIL_CODE_BROWSER_FIXTURE_SANDBOX: SID, EZIL_BROWSER_TEST_ALLOWED_ORIGINS: ORIGINS };
// A fully valid acceptance configuration for the same sandbox: a separate authorization that never enables Browser.
const ACCEPTANCE = { EZIL_ACCEPTANCE_ENV: 'staging', EZIL_ACCEPTANCE_SANDBOX: SID };
type BootEnv = Parameters<typeof browserOpenBootEnv>[0];
const boot = (env: Record<string, string>, sandbox = SID) => browserOpenBootEnv(env as unknown as BootEnv, sandbox);

describe('Code Browser sessions: one explicitly named staging Browser fixture only', () => {
  it('the eligible sandbox boots with the Code capability, the session switch and its approved origins', async () => {
    expect(await boot(eligible)).toEqual({
      EZIL_BROWSER_TEST_ALLOWED_ORIGINS: ORIGINS, EZIL_CODE_BROWSER_MCP: 'on', EZIL_CODE_BROWSER_SESSIONS: 'on',
    });
  });

  it('an existing valid acceptance configuration alone stays legacy: Browser needs its own binding', async () => {
    const legacy = { ...STAGING, ...ACCEPTANCE, EZIL_BROWSER_TEST_ALLOWED_ORIGINS: ORIGINS };
    expect(await boot(legacy)).toEqual({});
    expect(await boot({ ...legacy, EZIL_CODE_BROWSER_MCP: 'on' })).toEqual(await boot({ ...STAGING, EZIL_CODE_BROWSER_MCP: 'on', EZIL_BROWSER_TEST_ALLOWED_ORIGINS: ORIGINS }));
    expect((await boot({ ...legacy, EZIL_CODE_BROWSER_MCP: 'on' })).EZIL_CODE_BROWSER_SESSIONS).toBeUndefined();
    // The acceptance inputs are not read: with the Browser binding the result is the same with or without them.
    expect(await boot({ ...eligible, ...ACCEPTANCE })).toEqual(await boot(eligible));
  });

  it('closes on no switch, another sandbox, a non-staging Worker, a malformed sandbox or invalid origins', async () => {
    for (const [env, sandbox] of [
      [{}, SID],
      [eligible, OTHER],
      [{ ...eligible, EZIL_EDITOR_BRIDGE_ENVIRONMENT: 'production' }, SID],
      [{ ...eligible, EZIL_EDITOR_BRIDGE_ENVIRONMENT: undefined }, SID],
      [{ ...eligible, SANDBOX_PREVIEW_ZONE_ROOT: undefined }, SID],
      [{ ...eligible, SANDBOX_PREVIEW_ZONE_ROOT: 'ezil.org' }, SID],
      [{ EZIL_CODE_BROWSER_FIXTURE_SANDBOX: SID, EZIL_BROWSER_TEST_ALLOWED_ORIGINS: ORIGINS }, SID],
      [{ ...eligible, EZIL_CODE_BROWSER_FIXTURE_SANDBOX: '' }, SID],
      [{ ...eligible, EZIL_CODE_BROWSER_FIXTURE_SANDBOX: 'GUAC-0123ABCD-4567EF89' }, 'GUAC-0123ABCD-4567EF89'],
      [{ ...eligible, EZIL_CODE_BROWSER_FIXTURE_SANDBOX: `${SID},${OTHER}` }, SID],
      [{ ...eligible, EZIL_CODE_BROWSER_FIXTURE_SANDBOX: ` ${SID}` }, SID],
      [{ ...eligible, EZIL_BROWSER_TEST_ALLOWED_ORIGINS: '' }, SID],
      [{ ...eligible, EZIL_BROWSER_TEST_ALLOWED_ORIGINS: 'http://127.0.0.1:9222' }, SID],
      [{ ...eligible, EZIL_BROWSER_TEST_ALLOWED_ORIGINS: 'http://127.0.0.1:47621 http://evil.example' }, SID],
      [{ ...eligible, EZIL_BROWSER_TEST_ALLOWED_ORIGINS: 'https://fixture.ezil.work/path' }, SID],
    ] as Array<[Record<string, string>, string]>) {
      expect({ env, sandbox, result: await boot(env, sandbox) }).toEqual({ env, sandbox, result: {} });
    }
  });

  it('the existing global Code switch and the Worker open/control capability are unchanged for every other sandbox', async () => {
    const secrets = { SANDBOX_HMAC_SECRET: 'local-fixture-only' };
    for (const base of [
      { EZIL_CODE_BROWSER_MCP: 'on', EZIL_BROWSER_TEST_ALLOWED_ORIGINS: ORIGINS },
      { SANDBOX_MCP_BROWSER_OPEN: 'on', EZIL_BROWSER_TEST_ALLOWED_ORIGINS: ORIGINS, ...secrets },
      { SANDBOX_MCP_BROWSER_CONTROL: 'on', ...secrets },
    ]) {
      const before = await boot(base, OTHER);
      expect(await boot({ ...base, ...STAGING, EZIL_CODE_BROWSER_FIXTURE_SANDBOX: SID }, OTHER)).toEqual(await boot({ ...base, ...STAGING }, OTHER));
      expect(before.EZIL_CODE_BROWSER_SESSIONS).toBeUndefined();
    }
    // On the eligible sandbox the Worker capability still comes out exactly as before, plus the session switch.
    const open = { SANDBOX_MCP_BROWSER_OPEN: 'on', ...eligible, ...secrets };
    const { EZIL_CODE_BROWSER_SESSIONS, EZIL_CODE_BROWSER_MCP, ...rest } = await boot(open);
    const { EZIL_CODE_BROWSER_FIXTURE_SANDBOX: _fixture, ...withoutFixture } = open;
    expect([EZIL_CODE_BROWSER_SESSIONS, EZIL_CODE_BROWSER_MCP]).toEqual(['on', 'on']);
    expect(rest).toEqual(await boot(withoutFixture));
  });

  it('approved origins follow the sidecar\'s own rule', () => {
    expect(approvedTestOrigins('https://a.example, http://127.0.0.1:47621')).toEqual(['https://a.example', 'http://127.0.0.1:47621']);
    for (const raw of [undefined, '', 'http://127.0.0.1:3000', 'http://localhost:47621', 'https://127.0.0.1', 'https://a.localhost',
      'https://u:p@a.example', 'https://a.example/', 'ftp://a.example', ('https://a.example ').repeat(21)]) {
      expect(approvedTestOrigins(raw)).toBeNull();
    }
    expect(codeBrowserSessionsAllowed(eligible, SID)).toBe(true);
  });
});
