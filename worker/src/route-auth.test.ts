/**
 * Route-level tests against the Worker's REAL `fetch()` entrypoint.
 *
 * Every other test in this package exercises a pure submodule, so nothing
 * proved that the route TABLE in `./index.ts` actually calls the authorizer it
 * is supposed to. That gap is exactly how `DELETE /sandbox/:name` shipped with
 * no authorization at all while every `/project-files/*` route had one — a
 * fully green suite coexisted with a live, exploitable, unauthenticated
 * destructive endpoint (see `docs/PLATFORM-NOTES.md`, "Verify the claim, not
 * the code").
 *
 * `./index.ts` cannot normally be imported under `bun test` because
 * `@cloudflare/sandbox` imports `cloudflare:workers`, which only resolves
 * inside the Workers runtime. `mock.module()` supplies that specifier, after
 * which `default.fetch(request, env)` runs the genuine route table — the same
 * regex matching, the same ordering, the same handlers. Only the Durable
 * Object namespace is faked (`fakeSandboxNamespace` below), and it RECORDS
 * every call, so "the handler was never reached" is an assertion rather than
 * an inference.
 *
 * This is not a substitute for the workerd boot test (`./boot.test.ts`) — that
 * one proves the entrypoint starts; this one proves what it routes.
 */

import { AI_CREDENTIAL_STORAGE_KEY, AI_CREDENTIAL_REVOKED_AT_STORAGE_KEY, AI_CREDITS_PENDING_STORAGE_KEY, AI_MODEL_ACCESS_MAX_AGE_MS, AI_MODEL_ACCESS_STORAGE_KEY, AI_PROXY_NONCE_STORAGE_KEY, chooseAiCredential, deriveAiProxyToken, exactCacheScope, mintAiCredentialSignature, usableAiCredential, type StoredAiCredential } from './ai-proxy';
import { afterEach, beforeEach, describe, expect, it, mock, setSystemTime, spyOn } from 'bun:test';

// Must be registered before `./index.ts` is imported (see module doc). The
// shapes are only what `@cloudflare/sandbox` destructures at import time.
mock.module('cloudflare:workers', () => ({
  DurableObject: class {},
  WorkerEntrypoint: class {},
  RpcTarget: class {},
  RpcStub: class {},
  env: {},
}));

import { deriveEditorBridgeToken } from './editor-bridge';
import { hmacSha256Hex, mintPreviewTokenV2, PREVIEW_TOKEN_PAYLOAD, TOKEN_MAX_AGE_MS, type PreviewTokenV2Claims } from './hmac';
import { SCREEN_MODES } from './screen-modes';
import { AWS_GATEWAY_HEADER, verifyGatewayHeader } from './aws-origin';
import { sha256Hex } from './aws-ice';

const SECRET = 'route-auth-test-secret';
const SANDBOX_NAME = 'guac-abcdef0123456789-fedcba9876543210';

/** Mint the SAME `t=<unix_ms>,v1=<hex>` envelope `/sandbox/preview` uses. */
async function mintToken(secret = SECRET, now = Date.now()): Promise<string> {
  return `t=${now},v1=${await hmacSha256Hex(secret, PREVIEW_TOKEN_PAYLOAD(now))}`;
}

interface CallLog {
  profileEditorAdmissions: Array<{ binding: unknown; signedAt: number; forAgent?: true }>;
  aiNonces: string[];
  editorBootComputerIds: Array<string | undefined>;
  aiStored: StoredAiCredential[];
  aiDeletes: number;
  terminateSandbox: number;
  resetRuntimeForAcceptance: number;
  restartDesktopStack: Array<{ hostname: string; sandboxId: string; explicitMode: unknown; fallbackMode: unknown; computerId?: string }>;
  destroy: number;
  flushWorkspaceNow: number;
  getExposedPorts: number;
  getImageId: number;
  getExposedPortHosts: string[];
  exec: number;
  /** Every `containerFetch(url, init, port)` the route table actually made. */
  containerFetch: Array<{ url: string; port: number; method: string; headers: Record<string, string>; body: string }>;
  /**
   * Every request that reached the Durable Object's HTTP entrypoint
   * (`stub.fetch`) — i.e. what the SDK's REAL `wsConnect()` delivered after its
   * own `switchPort()` ran. `port` is resolved exactly the way
   * `Sandbox.fetch` + `Container.fetch` resolve it, so a handler that loses the
   * upgrade headers is recorded as hitting port 3000, not 8443.
   */
  wsConnect: Array<{ url: string; port: number; method: string; headers: Record<string, string> }>;
  /** Every `exposePort(port, {hostname, token})` the route table actually made. */
  exposePort: Array<{ port: number; token: string; hostname: string }>;
  /**
   * Every `startProcess(command, {env})` — i.e. the ACTUAL container boot
   * environment. This is the only place `NEKO_SCREEN` can be observed: it is
   * an env var on the launcher process, never an argv and never a response
   * field, so a test that reads anything else is testing a paraphrase.
   */
  startProcess: Array<{ command: string; env: Record<string, string> }>;
  browserObservations: Array<{ body: string; deadline: number; hasCapability?: boolean }>;
  browserOpens: Array<{ body: string; deadline: number; sandboxId: string }>;
}

/** Opaque stand-in for a `WebSocket`; only its identity is ever compared. */
const FAKE_UPSTREAM_WS = { id: 'upstream-ws' } as unknown as WebSocket;

/**
 * code-server's `authenticateOrigin` (`src/node/http.ts`), ported faithfully —
 * duplicated from `preview-bridge.test.ts` on purpose so each test module stays
 * self-contained. Runs on code-server's WS router only, which is why the editor
 * renders fine over HTTP and only the sockets 403.
 *
 * `getHost()` honours `Forwarded`, then `X-Forwarded-Host`, then `Host`.
 * Throws on rejection; code-server maps that to HTTP 403.
 */
function simulateCodeServerEnsureOrigin(headers: Record<string, string>, origin: string | null): void {
  if (!origin) return;
  const originHost = new URL(origin).host.trim().toLowerCase();
  let host: string | undefined;
  if (headers['forwarded'] !== undefined) {
    host = /host="?([^";]+)"?/.exec(headers['forwarded'])?.[1]?.trim().toLowerCase();
  } else if (headers['x-forwarded-host'] !== undefined && headers['x-forwarded-host'] !== '') {
    host = headers['x-forwarded-host'].split(',')[0]?.trim().toLowerCase();
  } else {
    host = headers['host'];
  }
  if (host === undefined) throw new Error('no host headers found');
  if (host !== originHost) throw new Error(`incorrect origin: ${originHost} does not match host ${host}`);
}

/**
 * A fake `DurableObjectNamespace` whose stub answers the handful of RPCs the
 * routes under test call, records every invocation, and returns a function for
 * anything else the SDK pokes at (`configure`, etc.).
 */
function fakeSandboxNamespace(options: {
  exposedPorts?: Array<{ port: number; url: string; status: string }>;
  imageId?: string | null;
  aiAccountFixture?: { credential: StoredAiCredential; boot: string | null };
  getImageId?: () => Promise<string | null>;
  terminateResult?: Record<string, unknown>;
  /** Upstream response the fake container returns for `containerFetch`. */
  containerResponse?: () => Response;
  /**
   * Opt in to a container fake complete enough for `ensureDesktop` to run to
   * completion (`startProcess`/`waitForPort`/`exposePort`), so `POST
   * /sandbox/preview` can be exercised end to end. Return `false` for a port
   * to make that ONE exposure fail the way the real SDK does (throw), which
   * is how the app/code best-effort branches are reached without also killing
   * the mandatory desktop-port exposure.
   */
  exposePort?: (port: number) => boolean;
  /**
   * Canned response for `restartDesktopStack` — this fake stands in for the
   * WHOLE Durable Object (see this function's own doc comment), so it is the
   * DO's `restartDesktopStack` RPC method itself that is replaced here, not
   * the real one's internals. What THOSE internals do (`listProcesses` /
   * `killProcess` / `getProcess` / `unexposePort` / `ensureDesktop`) is
   * covered by the pure decision helpers in `sandbox-control.test.ts`
   * (`buildRestartReport`, `findDesktopLauncherProcess`) — exactly the same
   * split `terminateSandbox`/`buildTerminateReport` already uses. This block
   * only proves the ROUTE TABLE (auth, kill switch, response mapping).
   */
  restartResult?: Record<string, unknown>;
  restartThrows?: unknown;
  /** Canned `resetRuntimeForAcceptance` answer (default: the reset is scheduled). */
  resetResult?: Record<string, unknown>;
  /** Make `resetRuntimeForAcceptance` throw, as an object on an older revision does. */
  resetThrows?: Error;
  /**
   * When set, any `exec()` command touching the container's boot-telemetry
   * NDJSON path (`ezil-telemetry.ndjson` — see `drainContainerBootTelemetry`,
   * `./index.ts`) returns this as `stdout` instead of the default `''`. Lets a
   * test prove boot-phase data actually reaches `spoolTelemetry()`.
   */
  containerTelemetryNdjson?: string;
  /**
   * Canned `exec()` answers keyed off the command string, so a route that
   * READS a file out of the container (`/sandbox/:name/logs`,
   * `/sandbox/:name/cpu-diag`) can be driven end to end through the REAL route
   * table with realistic container stdout. Return `undefined` to fall through
   * to the default `{ exitCode: 0, stdout: '', stderr: '' }`, which is what
   * every pre-existing test in this file still gets.
   */
  execResult?: (command: string) => { exitCode: number; stdout: string; stderr: string } | undefined;
  /**
   * Override the fake `flushWorkspaceNow` RPC's own behavior — e.g. a
   * deferred promise the test resolves manually, to prove `/sandbox/preview`
   * does or doesn't wait on it (z2-mint-latency: it must NOT, when `ctx` is
   * present). Still counted in `calls.flushWorkspaceNow` exactly like the
   * default. Defaults to an immediately-resolved `{}`.
   */
  flushWorkspaceNow?: () => Promise<unknown>;
  /** Records/answers the DO's `hydrateWorkspace` RPC (v2 store claim tests). */
  hydrateWorkspace?: (params: unknown) => Promise<unknown>;
}): { binding: unknown; calls: CallLog } {
  /** The sandbox id the Worker actually opened the DO with. */
  let openedWith = SANDBOX_NAME;
  const calls: CallLog = {
    profileEditorAdmissions: [],
    aiNonces: [],
    editorBootComputerIds: [],
    aiStored: [],
    aiDeletes: 0,
    terminateSandbox: 0,
    resetRuntimeForAcceptance: 0,
    restartDesktopStack: [],
    destroy: 0,
    flushWorkspaceNow: 0,
    getExposedPorts: 0,
    getImageId: 0,
    getExposedPortHosts: [],
    exec: 0,
    containerFetch: [],
    wsConnect: [],
    exposePort: [],
    startProcess: [],
    browserObservations: [],
    browserOpens: [],
  };

  let credential = options.aiAccountFixture?.credential;
  // Plans predate these route tests: a verified every-model plan unless a push names a list.
  let modelAccess: { known: boolean; includedModels?: readonly string[] | null } = { known: true, includedModels: null };
  let nonce: string | null = null;
  let processResult: unknown;
  const impl: Record<string, (...args: unknown[]) => Promise<unknown>> = {
    grantProfileEditorAdmission: async (binding, signedAt, forAgent) => {
      calls.profileEditorAdmissions.push({ binding, signedAt: Number(signedAt), ...(forAgent === true ? { forAgent: true as const } : {}) });
      return { ok: true, expiresAt: Number(signedAt) + 3_600_000, requiresRestart: true };
    },
    getAiProxyNonce: async () => nonce,
    getRunningAiProxyNonce: async () => options.aiAccountFixture?.boot ?? null,
    getAiCreditsRelay: async () => 'none',
    getPrivateEditorGrant: async () => null,
    getEditorBridgeNonce: async () => calls.editorBootComputerIds.at(-1) ? nonce : null,
    getAiCredential: async () => usableAiCredential(credential),
    getAiModelAccess: async () => modelAccess,
    putAiCredential: async (...args) => {
      const result = chooseAiCredential(credential, args[0] as StoredAiCredential);
      credential = result.keep;
      if (args[2] !== undefined) modelAccess = { known: true, includedModels: args[2] as readonly string[] | null };
      if (result.stored) calls.aiStored.push(result.keep);
      return { stored: result.stored, expiresAt: result.keep.expiresAt };
    },
    dropAiCredential: async (...args) => {
      calls.aiDeletes++;
      if (args[0] === undefined || args[0] === credential?.token) credential = undefined;
    },
    startAiDesktop: async (...args) => {
      const [hostname, sandboxId, command, env, computerId] = args as [string, string, string, Record<string, string>, string?];
      nonce = crypto.randomUUID();
      calls.aiNonces.push(nonce);
      calls.editorBootComputerIds.push(computerId);
      processResult = await impl.startProcess!(command, { env: { ...env,
        EZIL_AI_BASE_URL: `https://8443-${sandboxId}-code.${hostname}/ai/v1`,
        EZIL_AI_PROXY_TOKEN: await deriveAiProxyToken(SECRET, sandboxId, nonce),
      } });
      return 'ai-launcher';
    },
    getProcess: async () => processResult,
    desktopReachable: async () => true,
    observeExistingBrowser: async (body, deadline, capability) => {
      calls.browserObservations.push({ body: String(body), deadline: Number(deadline),
        ...(typeof capability === 'string' && { hasCapability: /^[A-Za-z0-9_-]{43}$/.test(capability) }) });
      return options.containerResponse?.() ?? Response.json({ ok: false, error: 'browser_page_unavailable' });
    },
    openBrowserUrl: async (body, deadline, sandboxId) => {
      calls.browserOpens.push({ body: String(body), deadline: Number(deadline), sandboxId: String(sandboxId) });
      return options.containerResponse?.() ?? Response.json({ ok: false, error: 'destination_denied' });
    },
    hydrateWorkspace: async (...args: unknown[]) =>
      options.hydrateWorkspace ? options.hydrateWorkspace(args[0]) : ({ mounted: true, mountPath: '/workspace' }),
    containerFetch: async (...args: unknown[]) => {
      const [url, init, port] = args as [string, RequestInit | undefined, number];
      const headers: Record<string, string> = {};
      new Headers(init?.headers).forEach((v, k) => {
        headers[k] = v;
      });
      // The BODY is recorded too: several routes transform the caller's
      // numbers before sending them on (the screen route fits an arbitrary
      // measurement to something the platform can apply), and 'it reached the
      // container' is a much weaker claim than 'it reached the container
      // carrying the right value'.
      const bodyText = typeof init?.body === 'string' ? init.body : '';
      calls.containerFetch.push({ url, port, method: (init?.method ?? 'GET').toUpperCase(), headers, body: bodyText });
      // 🔴 `containerFetch` is a Durable Object JSRPC method. When the
      // container answers an upgrade it returns 101 + `webSocket`, and that
      // return value cannot be serialized back across the RPC boundary —
      // workerd rejects the call with exactly this message (reproduced against
      // real workerd, and observed in production as a 502 on every code-server
      // socket). Modelling it here is what makes the WebSocket tests below
      // able to fail: the previous fake returned a bare
      // `new Response(null, {status: 101})`, the one shape RPC *can* carry and
      // the one shape production can never produce.
      if ((headers.upgrade ?? '').toLowerCase() === 'websocket') {
        throw new Error(
          'Could not serialize object of type "WebSocket". This type does not support serialization.',
        );
      }
      return (
        options.containerResponse?.() ??
        new Response('<html><head></head><body>upstream</body></html>', {
          status: 200,
          headers: { 'content-type': 'text/html; charset=utf-8' },
        })
      );
    },
    // The Durable Object's HTTP entrypoint. Note this is NOT a stand-in for
    // `wsConnect()`: `getSandbox()` supplies the REAL `wsConnect`, which is
    // `switchPort()` + `stub.fetch()`, so the SDK's own implementation runs and
    // only this last hop is faked. Unlike a JSRPC method, this boundary CAN
    // carry a 101 + `webSocket` — it is the same one the working neko desktop
    // stream crosses, and a raw HTTP/1.1 upgrade through this exact shape was
    // verified end to end against real workerd.
    //
    // Port resolution mirrors `Sandbox.fetch` -> `Container.fetch` exactly,
    // including the trap: the WebSocket branch requires BOTH `Upgrade:
    // websocket` and a `Connection` containing `upgrade`, and anything that
    // misses it silently falls back to `determinePort(url)` — 3000, the SDK's
    // own control plane. A handler that drops either header is therefore
    // recorded here as talking to port 3000, not to the bridge port.
    fetch: async (...args: unknown[]) => {
      const [request] = args as [Request];
      const headers: Record<string, string> = {};
      request.headers.forEach((v, k) => {
        headers[k] = v;
      });
      const takesUpgradeBranch =
        (headers.upgrade ?? '').toLowerCase() === 'websocket' &&
        (headers.connection ?? '').toLowerCase().includes('upgrade');
      const proxyMatch = /^\/proxy\/(\d+)/.exec(new URL(request.url).pathname);
      const port = takesUpgradeBranch
        ? Number(headers['cf-container-target-port'])
        : proxyMatch
          ? Number(proxyMatch[1])
          : 3000;
      calls.wsConnect.push({ url: request.url, port, method: request.method, headers });
      if (!takesUpgradeBranch) {
        return new Response('sandbox control plane, not the bridge port', { status: 404 });
      }
      const res = new Response(null, { status: 101 });
      Object.defineProperty(res, 'webSocket', { value: FAKE_UPSTREAM_WS, configurable: true });
      return res;
    },
    terminateSandbox: async () => {
      calls.terminateSandbox++;
      return (
        options.terminateResult ?? {
          ok: true,
          terminated: true,
          stopped: true,
          outcome: 'destroyed',
          wasRunning: true,
          runningAfter: false,
        }
      );
    },
    restartDesktopStack: async (...args: unknown[]) => {
      if ('restartThrows' in options) throw options.restartThrows;
      const [hostname, sandboxId, explicitMode, fallbackMode, computerId] = args as [string, string, unknown, unknown, string?];
      calls.restartDesktopStack.push({ hostname, sandboxId, explicitMode, fallbackMode, computerId });
      return (
        options.restartResult ?? {
          ok: true,
          mode: 'neko',
          outcome: 'restarted',
          wasRunning: true,
          stopConfirmed: true,
          bootOk: true,
        }
      );
    },
    destroy: async () => {
      calls.destroy++;
    },
    flushWorkspaceNow: async () => {
      calls.flushWorkspaceNow++;
      return options.flushWorkspaceNow ? await options.flushWorkspaceNow() : { ok: true };
    },
    getExposedPorts: async (...args: unknown[]) => {
      calls.getExposedPorts++;
      calls.getExposedPortHosts.push(args[0] as string);
      return options.exposedPorts ?? [];
    },
    getImageId: async () => {
      calls.getImageId++;
      return options.getImageId ? await options.getImageId() : options.imageId ?? null;
    },
    exec: async (...args: unknown[]) => {
      calls.exec++;
      const [command] = args as [string | undefined];
      if (
        options.containerTelemetryNdjson !== undefined &&
        typeof command === 'string' &&
        command.includes('ezil-telemetry.ndjson')
      ) {
        return { exitCode: 0, stdout: options.containerTelemetryNdjson, stderr: '' };
      }
      if (options.execResult) {
        const canned = options.execResult(typeof command === 'string' ? command : '');
        if (canned) return canned;
      }
      return { exitCode: 0, stdout: '', stderr: '' };
    },
    // Only wired when `options.exposePort` is supplied — otherwise the Proxy's
    // `async () => undefined` default keeps every pre-existing test's
    // behaviour byte-identical.
    ...(options.exposePort
      ? {
          startProcess: async (...args: unknown[]) => {
            const [command, opts] = args as [string, { env?: Record<string, string> } | undefined];
            calls.startProcess.push({ command, env: { ...(opts?.env ?? {}) } });
            return {
              waitForPort: async () => undefined,
              getLogs: async () => ({ stdout: '', stderr: '' }),
            };
          },
          exposePort: async (...args: unknown[]) => {
            const [port, opts] = args as [number, { hostname: string; token: string }];
            if (!options.exposePort!(port)) {
              throw new Error(`fake exposePort refused port ${port}`);
            }
            calls.exposePort.push({ port, token: opts.token, hostname: opts.hostname });
            // Compose the hostname the same way the real SDK does — from the
            // sandbox id the Worker actually opened the DO with, NOT a test
            // constant. `handlePreviewBootstrap` re-parses that id out of the
            // hostname and verifies the bootstrap token against it, so a fake
            // that invents an id would make the round-trip test below pass or
            // fail for the wrong reason.
            return { url: `https://${port}-${openedWith}-${opts.token}.${opts.hostname}` };
          },
        }
      : {}),
  };
  impl.runningContainerFetch = impl.containerFetch!;
  impl.stopRuntimeForAcceptance = impl.terminateSandbox!;
  impl.resetRuntimeForAcceptance = async () => { calls.resetRuntimeForAcceptance++; if (options.resetThrows) throw options.resetThrows; return options.resetResult ?? { ok: true }; };

  const stub = new Proxy(
    {},
    {
      get(_target, prop) {
        if (typeof prop !== 'string' || prop === 'then') return undefined;
        if (prop in impl) return impl[prop];
        return async () => undefined;
      },
    },
  );

  return {
    binding: {
      idFromName: (name: string) => {
        openedWith = name;
        return { name };
      },
      get: () => stub,
    },
    calls,
  };
}

async function loadWorker(): Promise<{ fetch(request: Request, env: unknown, ctx?: ExecutionContext): Promise<Response> }> {
  const mod = (await import('./index')) as unknown as {
    default: { fetch(request: Request, env: unknown, ctx?: ExecutionContext): Promise<Response> };
  };
  return mod.default;
}

let worker: { fetch(request: Request, env: unknown, ctx?: ExecutionContext): Promise<Response> };

beforeEach(async () => {
  worker = await loadWorker();
});

describe('staging Profile Builder editor admission', () => {
  const origin = 'https://api-desktop-staging.ezil.work';
  const userId = 'a0000001-1111-4111-8111-111111111111';
  const computerId = 'b0000001-2222-4222-8222-222222222222';
  const sandboxId = 'guac-a000000111114111-b000000122224222';
  const path = '/sandbox/' + sandboxId + '/profile-editor-admission';
  const body = JSON.stringify({ purpose: 'universe-profile-editor-v1' });
  const identity = { userId, computerId, sandboxId, provider: 'cloudflare', generation: 0, leaseEpoch: 0, store: '' } as const;
  const stage = { SANDBOX_HMAC_SECRET: SECRET, EZIL_EDITOR_BRIDGE_ENVIRONMENT: 'staging',
    EZIL_OS_BRIDGE_URL: 'https://os-staging.ezil.work', EZIL_PROFILE_EDITOR_ADMISSION: 'enabled', SANDBOX_PREVIEW_ZONE_ROOT: 'ezil.work' };

  async function request(overrides: Partial<PreviewTokenV2Claims> = {}, options: {
    secret?: string; body?: string; origin?: string; route?: string; signed?: boolean;
  } = {}) {
    const route = options.route ?? path;
    const data = options.body ?? body;
    const headers = new Headers({ 'content-type': 'application/json' });
    if (options.signed !== false) headers.set('x-ezil-auth', await mintPreviewTokenV2(options.secret ?? SECRET,
      { ...identity, ts: Date.now(), ...overrides }, { method: 'POST', path: route, body: data }));
    return new Request((options.origin ?? origin) + route, { method: 'POST', headers, body: data });
  }

  function expectSleeping(calls: CallLog) {
    expect(calls.startProcess).toHaveLength(0);
    expect(calls.restartDesktopStack).toHaveLength(0);
    expect(calls.aiNonces).toHaveLength(0);
    expect(calls.exec).toBe(0);
    expect(calls.containerFetch).toHaveLength(0);
    expect(calls.getExposedPorts).toBe(0);
    expect(calls.exposePort).toHaveLength(0);
  }

  it('records the exact signed placement and expiry without waking the computer', async () => {
    for (const generation of [0, 1]) {
      const { binding, calls } = fakeSandboxNamespace({});
      const ts = Date.now();
      const res = await worker.fetch(await request({ generation, ts }), { ...stage, Sandbox: binding });
      expect(res.status).toBe(200);
      expect(await res.json()).toEqual({ ok: true, expiresAt: ts + 3_600_000, requiresRestart: true });
      expect(calls.profileEditorAdmissions).toEqual([{ binding: { ...identity, generation }, signedAt: ts }]);
      expectSleeping(calls);
    }
  });

  it('requires a signed profile agent purpose before granting private startup', async () => {
    const { binding, calls } = fakeSandboxNamespace({});
    const ts = Date.now();
    const options = { body: JSON.stringify({ purpose: 'universe-profile-agent-v1' }) };
    const res = await worker.fetch(await request({ ts }, options), { ...stage, Sandbox: binding });
    expect(res.status).toBe(200);
    expect(calls.profileEditorAdmissions).toEqual([{ binding: identity, signedAt: ts, forAgent: true }]);
    const unsigned = await worker.fetch(await request({ ts }, { ...options, signed: false }), { ...stage, Sandbox: binding });
    expect(unsigned.status).toBeGreaterThanOrEqual(400);
    expect(calls.profileEditorAdmissions).toHaveLength(1);
    expectSleeping(calls);
  });

  it('requires the primary signer, a full bound Cloudflare placement and the exact input', async () => {
    const { binding, calls } = fakeSandboxNamespace({});
    const alias = 'fixture-mission-key';
    const marker = 'unpublished-fixture-marker';
    const env = { ...stage, SANDBOX_MISSION_HMAC_SECRET: alias, Sandbox: binding };
    const incoming = [
      await request({}, { signed: false }), await request({}, { secret: alias }),
      await request({ userId: 'a000000111114111' }), await request({ computerId: 'b000000122224222' }),
      await request({ userId: computerId }), await request({ computerId: userId }), await request({ sandboxId: SANDBOX_NAME }),
      await request({ provider: 'aws-ec2' }), await request({ generation: 2 }), await request({ leaseEpoch: 1 }),
      await request({ store: 'r2' }),
      await request({}, { body: JSON.stringify({ purpose: marker }) }),
      await request({}, { body: JSON.stringify({ purpose: 'universe-profile-editor-v1', extra: marker }) }),
    ];
    const legacy = await request({}, { signed: false });
    legacy.headers.set('authorization', 'Bearer ' + await mintToken());
    incoming.push(legacy);
    for (const req of incoming) {
      const res = await worker.fetch(req, env);
      expect(res.status).toBeGreaterThanOrEqual(400);
      const reply = await res.text();
      for (const privateValue of [marker, SECRET, alias, userId, computerId]) expect(reply).not.toContain(privateValue);
    }
    const noPrimary = await worker.fetch(await request({}, { secret: alias }), { ...env, SANDBOX_HMAC_SECRET: undefined });
    expect(noPrimary.status).toBeGreaterThanOrEqual(400);
    expect(calls.profileEditorAdmissions).toHaveLength(0);
    expectSleeping(calls);
  });

  it('requires the exact staging host, OS origin, environment and enable switch', async () => {
    const { binding, calls } = fakeSandboxNamespace({});
    for (const override of [
      { EZIL_PROFILE_EDITOR_ADMISSION: undefined }, { EZIL_PROFILE_EDITOR_ADMISSION: 'off' },
      { EZIL_EDITOR_BRIDGE_ENVIRONMENT: 'production' }, { EZIL_OS_BRIDGE_URL: 'https://os.ezil.work' },
    ]) {
      expect((await worker.fetch(await request(), { ...stage, ...override, Sandbox: binding })).status).toBeGreaterThanOrEqual(400);
    }
    expect((await worker.fetch(await request({}, { origin: 'https://api-desktop.ezil.work' }), { ...stage, Sandbox: binding })).status).toBeGreaterThanOrEqual(400);
    expect(calls.profileEditorAdmissions).toHaveLength(0);
    expectSleeping(calls);
  });
});

describe('isolated runtime stop for stale recovery acceptance', () => {
  it('requires staging scope and signed authorization before stopping anything', async () => {
    const { binding, calls } = fakeSandboxNamespace({});
    const token = await mintToken();
    const env = { Sandbox: binding, SANDBOX_HMAC_SECRET: SECRET,
      EZIL_ACCEPTANCE_ENV: 'staging', EZIL_ACCEPTANCE_SANDBOX: SANDBOX_NAME };
    const request = (name: string, signed = true) => new Request(`https://api-desktop.ezil.org/sandbox/${name}/acceptance-idle-stop`, {
      method: 'POST', headers: signed ? { authorization: `Bearer ${token}` } : {},
    });
    expect((await worker.fetch(request(SANDBOX_NAME), {...env,EZIL_ACCEPTANCE_ENV:'production'})).status).toBe(404);
    expect((await worker.fetch(request('guac-other-computer'), env)).status).toBe(404);
    expect((await worker.fetch(request(SANDBOX_NAME, false), env)).status).toBe(401);
    expect(calls.terminateSandbox).toBe(0);
    expect((await worker.fetch(request(SANDBOX_NAME), env)).status).toBe(200);
    expect(calls.terminateSandbox).toBe(1);
  });
});

describe('isolated object reset onto the deployed code for acceptance', () => {
  it('requires staging scope and signed authorization before resetting anything', async () => {
    const { binding, calls } = fakeSandboxNamespace({});
    const token = await mintToken();
    const env = { Sandbox: binding, SANDBOX_HMAC_SECRET: SECRET,
      EZIL_ACCEPTANCE_ENV: 'staging', EZIL_ACCEPTANCE_SANDBOX: SANDBOX_NAME };
    const request = (name: string, signed = true) => new Request(`https://api-desktop.ezil.org/sandbox/${name}/acceptance-reset`, {
      method: 'POST', headers: signed ? { authorization: `Bearer ${token}` } : {},
    });
    expect((await worker.fetch(request(SANDBOX_NAME), {...env,EZIL_ACCEPTANCE_ENV:'production'})).status).toBe(404);
    expect((await worker.fetch(request(SANDBOX_NAME), {...env,EZIL_ACCEPTANCE_ENV:undefined})).status).toBe(404);
    expect((await worker.fetch(request('guac-other-computer'), env)).status).toBe(404);
    expect((await worker.fetch(request(SANDBOX_NAME, false), env)).status).toBe(401);
    expect(calls.resetRuntimeForAcceptance).toBe(0);
    const response = await worker.fetch(request(SANDBOX_NAME), env);
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ ok: true });
    expect(calls.resetRuntimeForAcceptance).toBe(1);
    expect(calls.terminateSandbox).toBe(0);
  });

  it('reports a running test computer as a conflict instead of resetting it', async () => {
    const { binding } = fakeSandboxNamespace({ resetResult: { ok: false, error: 'runtime_running' } });
    const response = await worker.fetch(new Request(`https://api-desktop.ezil.org/sandbox/${SANDBOX_NAME}/acceptance-reset`, {
      method: 'POST', headers: { authorization: `Bearer ${await mintToken()}` },
    }), { Sandbox: binding, SANDBOX_HMAC_SECRET: SECRET, EZIL_ACCEPTANCE_ENV: 'staging', EZIL_ACCEPTANCE_SANDBOX: SANDBOX_NAME });
    expect(response.status).toBe(409);
    expect(await response.json()).toEqual({ ok: false, error: 'runtime_running' });
  });
  it('reports an object still on the previous revision as unsupported, any other failure as failed', async () => {
    const env = (resetThrows: Error) => ({ Sandbox: fakeSandboxNamespace({ resetThrows }).binding, SANDBOX_HMAC_SECRET: SECRET,
      EZIL_ACCEPTANCE_ENV: 'staging', EZIL_ACCEPTANCE_SANDBOX: SANDBOX_NAME });
    const call = async (resetThrows: Error) => worker.fetch(new Request(`https://api-desktop.ezil.org/sandbox/${SANDBOX_NAME}/acceptance-reset`, {
      method: 'POST', headers: { authorization: `Bearer ${await mintToken()}` },
    }), env(resetThrows));
    const old = await call(new TypeError('The RPC receiver does not implement the method "resetRuntimeForAcceptance".'));
    expect(old.status).toBe(501);
    expect(await old.json()).toEqual({ ok: false, error: 'acceptance_reset_unsupported' });
    const broken = await call(new Error('storage unavailable'));
    expect(broken.status).toBe(502);
    expect(await broken.json()).toEqual({ ok: false, error: 'acceptance_reset_failed' });
  });
});

// ── DELETE /sandbox/:name — the exploitable defect ──────────────────────────

describe('DELETE /sandbox/:name is HMAC-gated', () => {
  it('REJECTS an unsigned DELETE with 401 and never reaches the sandbox', async () => {
    const { binding, calls } = fakeSandboxNamespace({});
    const res = await worker.fetch(
      new Request(`https://api-desktop.ezil.org/sandbox/${SANDBOX_NAME}`, { method: 'DELETE' }),
      { Sandbox: binding, SANDBOX_HMAC_SECRET: SECRET },
    );

    expect(res.status).toBe(401);
    const body = (await res.json()) as { ok: boolean; error: string };
    expect(body.ok).toBe(false);
    expect(body.error).toContain('hmac_required');
    // The whole point: no teardown work happened.
    expect(calls.terminateSandbox).toBe(0);
    expect(calls.destroy).toBe(0);
    expect(calls.flushWorkspaceNow).toBe(0);
  });

  it('ACCEPTS a signed DELETE via `Authorization: Bearer` and terminates', async () => {
    const { binding, calls } = fakeSandboxNamespace({});
    const res = await worker.fetch(
      new Request(`https://api-desktop.ezil.org/sandbox/${SANDBOX_NAME}`, {
        method: 'DELETE',
        headers: { authorization: `Bearer ${await mintToken()}` },
      }),
      { Sandbox: binding, SANDBOX_HMAC_SECRET: SECRET },
    );

    expect(res.status).toBe(200);
    const body = (await res.json()) as Record<string, unknown>;
    expect(body.ok).toBe(true);
    expect(body.terminated).toBe(true);
    expect(body.outcome).toBe('destroyed');
    expect(body.sandboxName).toBe(SANDBOX_NAME);
    expect(calls.terminateSandbox).toBe(1);
  });

  it('ACCEPTS a signed DELETE via `?token=` (the /preview-bootstrap precedent)', async () => {
    const { binding, calls } = fakeSandboxNamespace({});
    const token = encodeURIComponent(await mintToken());
    const res = await worker.fetch(
      new Request(`https://api-desktop.ezil.org/sandbox/${SANDBOX_NAME}?token=${token}`, { method: 'DELETE' }),
      { Sandbox: binding, SANDBOX_HMAC_SECRET: SECRET },
    );
    expect(res.status).toBe(200);
    expect(calls.terminateSandbox).toBe(1);
  });

  it('ACCEPTS a signed DELETE via a JSON body `{token}` (same envelope as every POST route)', async () => {
    const { binding, calls } = fakeSandboxNamespace({});
    const res = await worker.fetch(
      new Request(`https://api-desktop.ezil.org/sandbox/${SANDBOX_NAME}`, {
        method: 'DELETE',
        body: JSON.stringify({ token: await mintToken() }),
      }),
      { Sandbox: binding, SANDBOX_HMAC_SECRET: SECRET },
    );
    expect(res.status).toBe(200);
    expect(calls.terminateSandbox).toBe(1);
  });

  it('rejects a token signed with the WRONG secret', async () => {
    const { binding, calls } = fakeSandboxNamespace({});
    const res = await worker.fetch(
      new Request(`https://api-desktop.ezil.org/sandbox/${SANDBOX_NAME}`, {
        method: 'DELETE',
        headers: { authorization: `Bearer ${await mintToken('a-different-secret')}` },
      }),
      { Sandbox: binding, SANDBOX_HMAC_SECRET: SECRET },
    );
    expect(res.status).toBe(401);
    expect((await res.json() as { error: string }).error).toBe('hmac_signature_mismatch');
    expect(calls.terminateSandbox).toBe(0);
  });

  it('rejects an EXPIRED token (replay of a captured signature)', async () => {
    const { binding, calls } = fakeSandboxNamespace({});
    const stale = await mintToken(SECRET, Date.now() - TOKEN_MAX_AGE_MS - 60_000);
    const res = await worker.fetch(
      new Request(`https://api-desktop.ezil.org/sandbox/${SANDBOX_NAME}`, {
        method: 'DELETE',
        headers: { authorization: `Bearer ${stale}` },
      }),
      { Sandbox: binding, SANDBOX_HMAC_SECRET: SECRET },
    );
    expect(res.status).toBe(401);
    expect((await res.json() as { error: string }).error).toBe('hmac_token_expired');
    expect(calls.terminateSandbox).toBe(0);
  });

  it('rejects a malformed token', async () => {
    const { binding, calls } = fakeSandboxNamespace({});
    const res = await worker.fetch(
      new Request(`https://api-desktop.ezil.org/sandbox/${SANDBOX_NAME}`, {
        method: 'DELETE',
        headers: { authorization: 'Bearer not-a-token' },
      }),
      { Sandbox: binding, SANDBOX_HMAC_SECRET: SECRET },
    );
    expect(res.status).toBe(401);
    expect((await res.json() as { error: string }).error).toBe('hmac_malformed_token');
    expect(calls.terminateSandbox).toBe(0);
  });

  it('accepts the compatibility secret name and the additive mission alias', async () => {
    for (const env of [
      { CLOUDFLARE_GUACAMOLE_HMAC_SECRET: SECRET },
      { SANDBOX_HMAC_SECRET: 'primary', SANDBOX_MISSION_HMAC_SECRET: SECRET },
    ]) {
      const { binding, calls } = fakeSandboxNamespace({});
      const res = await worker.fetch(
        new Request(`https://api-desktop.ezil.org/sandbox/${SANDBOX_NAME}`, {
          method: 'DELETE',
          headers: { authorization: `Bearer ${await mintToken()}` },
        }),
        { Sandbox: binding, ...env },
      );
      expect(res.status).toBe(200);
      expect(calls.terminateSandbox).toBe(1);
    }
  });

  it('a malformed JSON body does not bypass auth (parse failure is not an allow)', async () => {
    const { binding, calls } = fakeSandboxNamespace({});
    const res = await worker.fetch(
      new Request(`https://api-desktop.ezil.org/sandbox/${SANDBOX_NAME}`, {
        method: 'DELETE',
        body: '{not json',
      }),
      { Sandbox: binding, SANDBOX_HMAC_SECRET: SECRET },
    );
    expect(res.status).toBe(401);
    expect(calls.terminateSandbox).toBe(0);
  });

  it('still works keyless in local dev (no secret configured), unchanged', async () => {
    const { binding, calls } = fakeSandboxNamespace({});
    const res = await worker.fetch(
      new Request(`https://api-desktop.ezil.org/sandbox/${SANDBOX_NAME}`, { method: 'DELETE' }),
      { Sandbox: binding },
    );
    expect(res.status).toBe(200);
    expect(calls.terminateSandbox).toBe(1);
  });
});

// ── DELETE honesty ──────────────────────────────────────────────────────────

describe('DELETE /sandbox/:name reports what actually happened', () => {
  it('does NOT claim terminated for a name that had nothing running (the live wrong-name case)', async () => {
    const { binding } = fakeSandboxNamespace({
      terminateResult: {
        ok: true,
        terminated: false,
        stopped: true,
        outcome: 'not_running',
        wasRunning: false,
        runningAfter: false,
      },
    });
    const res = await worker.fetch(
      new Request(`https://api-desktop.ezil.org/sandbox/${SANDBOX_NAME}-nekodesktop`, {
        method: 'DELETE',
        headers: { authorization: `Bearer ${await mintToken()}` },
      }),
      { Sandbox: binding, SANDBOX_HMAC_SECRET: SECRET },
    );
    expect(res.status).toBe(200);
    const body = (await res.json()) as Record<string, unknown>;
    expect(body.terminated).toBe(false);
    expect(body.outcome).toBe('not_running');
    expect(body.wasRunning).toBe(false);
  });

  it('is a 500 when the container is still running after destroy()', async () => {
    const { binding } = fakeSandboxNamespace({
      terminateResult: {
        ok: false,
        terminated: false,
        stopped: false,
        outcome: 'still_running',
        wasRunning: true,
        runningAfter: true,
        error: 'container_still_running_after_destroy',
      },
    });
    const res = await worker.fetch(
      new Request(`https://api-desktop.ezil.org/sandbox/${SANDBOX_NAME}`, {
        method: 'DELETE',
        headers: { authorization: `Bearer ${await mintToken()}` },
      }),
      { Sandbox: binding, SANDBOX_HMAC_SECRET: SECRET },
    );
    expect(res.status).toBe(500);
    const body = (await res.json()) as Record<string, unknown>;
    expect(body.ok).toBe(false);
    expect(body.terminated).toBe(false);
    expect(body.outcome).toBe('still_running');
  });

  it('keeps `mode: "production"` on the wire (unknown external consumers)', async () => {
    const { binding } = fakeSandboxNamespace({});
    const res = await worker.fetch(
      new Request(`https://api-desktop.ezil.org/sandbox/${SANDBOX_NAME}`, {
        method: 'DELETE',
        headers: { authorization: `Bearer ${await mintToken()}` },
      }),
      { Sandbox: binding, SANDBOX_HMAC_SECRET: SECRET },
    );
    expect((await res.json() as Record<string, unknown>).mode).toBe('production');
  });
});

describe('GET /sandbox/:name/system protects storage-only image metadata', () => {
  const path = `/sandbox/${SANDBOX_NAME}/system`;
  const endpoint = `https://api-desktop.ezil.org${path}`;
  const imageId = 'ezil-os:2026.10_20-build';
  const v2Token = (patch: Partial<PreviewTokenV2Claims> = {}, signedPath = path, secret = SECRET) =>
    mintPreviewTokenV2(secret, {
      ts: Date.now(), sandboxId: SANDBOX_NAME, computerId: 'computer-1', userId: 'user-1',
      provider: 'cloudflare', store: '', generation: 0, leaseEpoch: 0, ...patch,
    }, { method: 'GET', path: signedPath, body: '' });

  function expectNoContainerCalls(calls: CallLog) {
    expect(calls.getExposedPorts).toBe(0);
    expect(calls.exec).toBe(0);
    expect(calls.containerFetch).toEqual([]);
    expect(calls.startProcess).toEqual([]);
    expect(calls.flushWorkspaceNow).toBe(0);
  }

  it('refuses unsigned, bad, expired and unconfigured auth before reading metadata', async () => {
    const { binding, calls } = fakeSandboxNamespace({ imageId });
    for (const token of [undefined, await mintToken('wrong-secret'), await mintToken(SECRET, Date.now() - TOKEN_MAX_AGE_MS - 1_000)]) {
      const res = await worker.fetch(new Request(endpoint, {
        headers: token ? { Authorization: `Bearer ${token}` } : {},
      }), { Sandbox: binding, SANDBOX_HMAC_SECRET: SECRET });
      expect(res.status).toBe(401);
      const body = await res.json();
      expect(body).toMatchObject({ ok: false });
      expect(body).not.toHaveProperty('imageId');
      expect(JSON.stringify(body)).not.toContain(imageId);
    }
    const unconfigured = await worker.fetch(new Request(endpoint), { Sandbox: binding });
    expect(unconfigured.status).toBe(401);
    expect(await unconfigured.json()).toEqual({ ok: false, error: 'system_auth_not_configured' });
    expect(calls.getImageId).toBe(0);
    expectNoContainerCalls(calls);
  });

  it('accepts v1 bearer/query and v2 signatures without container I/O', async () => {
    for (const version of ['v1-bearer', 'v1-query', 'v2']) {
      const { binding, calls } = fakeSandboxNamespace({ imageId });
      const token = version === 'v2' ? await v2Token() : await mintToken();
      const request = version === 'v1-query'
        ? new Request(`${endpoint}?token=${encodeURIComponent(token)}`)
        : new Request(endpoint, { headers: version === 'v2' ? { 'x-ezil-auth': token } : { Authorization: `Bearer ${token}` } });
      const res = await worker.fetch(request, { Sandbox: binding, SANDBOX_HMAC_SECRET: SECRET });
      expect(res.status).toBe(200);
      expect(await res.json()).toEqual({ ok: true, imageId });
      expect(calls.getImageId).toBe(1);
      expectNoContainerCalls(calls);
    }
  });

  it('refuses bad or mismatched v2 signatures before reading metadata', async () => {
    const { binding, calls } = fakeSandboxNamespace({ imageId });
    for (const token of [await v2Token({}, path, 'wrong-secret'), await v2Token({ sandboxId: 'another-sandbox' }), await v2Token({}, `${path}-other`)]) {
      const res = await worker.fetch(new Request(endpoint, { headers: { 'x-ezil-auth': token } }),
        { Sandbox: binding, SANDBOX_HMAC_SECRET: SECRET });
      expect(res.status).toBe(401);
      expect(await res.json()).not.toHaveProperty('imageId');
    }
    expect(calls.getImageId).toBe(0);
    expectNoContainerCalls(calls);
  });

  it('returns null for missing metadata or storage errors without waking a container', async () => {
    for (const getImageId of [async () => null, async () => { throw new Error('private storage failure'); }]) {
      const { binding, calls } = fakeSandboxNamespace({ getImageId });
      const res = await worker.fetch(new Request(endpoint, { headers: { Authorization: `Bearer ${await mintToken()}` } }),
        { Sandbox: binding, SANDBOX_HMAC_SECRET: SECRET });
      expect(res.status).toBe(200);
      expect(await res.json()).toEqual({ ok: true, imageId: null });
      expect(calls.getImageId).toBe(1);
      expectNoContainerCalls(calls);
    }
  });
});

// ── GET /sandbox/:name/status — the confirmation signal ─────────────────────

describe('GET /sandbox/:name/status tells the truth for a neko desktop', () => {
  it('never reads image metadata and preserves the public response shape', async () => {
    const { binding, calls } = fakeSandboxNamespace({
      exposedPorts: [{ port: 8181, url: 'https://8181-x-nekodesktop.ezil.org', status: 'active' }],
      getImageId: async () => { throw new Error('storage unavailable'); },
    });
    const res = await worker.fetch(
      new Request(`https://api-desktop.ezil.org/sandbox/${SANDBOX_NAME}/status`),
      { Sandbox: binding },
    );
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      ok: true, sandboxName: SANDBOX_NAME, guacamoleRunning: true, mode: 'neko',
      desktopRunning: true, runningModes: ['neko'], modeSource: 'detected',
    });
    expect(calls.getImageId).toBe(0);
    expect(calls.exec).toBe(0);
    expect(calls.containerFetch).toEqual([]);
    expect(calls.startProcess).toEqual([]);
  });

  it('does not expose a stored imageId on the unauthenticated route', async () => {
    const { binding, calls } = fakeSandboxNamespace({ imageId: 'ezil-os:2026.10_20-build' });
    const res = await worker.fetch(
      new Request(`https://api-desktop.ezil.org/sandbox/${SANDBOX_NAME}/status`),
      { Sandbox: binding, SANDBOX_HMAC_SECRET: SECRET },
    );
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      ok: true, sandboxName: SANDBOX_NAME, guacamoleRunning: false, mode: 'guacamole',
      desktopRunning: false, runningModes: [], modeSource: 'default',
    });
    expect(calls.getImageId).toBe(0);
    expect(calls.exec).toBe(0);
    expect(calls.containerFetch).toEqual([]);
    expect(calls.startProcess).toEqual([]);
    expect(calls.flushWorkspaceNow).toBe(0);
  });

  it('reports guacamoleRunning:true / mode:"neko" for a live neko desktop with no desktopMode param', async () => {
    const { binding, calls } = fakeSandboxNamespace({
      exposedPorts: [
        { port: 8181, url: 'https://8181-x-nekodesktop.ezil.org', status: 'active' },
        { port: 3002, url: 'https://3002-x-app.ezil.org', status: 'active' },
      ],
    });
    const res = await worker.fetch(
      new Request(`https://api-desktop.ezil.org/sandbox/${SANDBOX_NAME}/status`),
      { Sandbox: binding },
    );
    expect(res.status).toBe(200);
    const body = (await res.json()) as Record<string, unknown>;
    // The exact assertion the live run failed: a streaming neko desktop used
    // to answer {"guacamoleRunning":false,"mode":"guacamole"}.
    expect(body.guacamoleRunning).toBe(true);
    expect(body.mode).toBe('neko');
    expect(body.modeSource).toBe('detected');
    expect(body.desktopRunning).toBe(true);
    expect(body.runningModes).toEqual(['neko']);
    expect(body.sandboxName).toBe(SANDBOX_NAME);
    expect(calls.getExposedPorts).toBe(1);
  });

  it('reports false before any hydrate, omits imageId, and does not wake it', async () => {
    const { binding, calls } = fakeSandboxNamespace({ exposedPorts: [] });
    const res = await worker.fetch(
      new Request(`https://api-desktop.ezil.org/sandbox/${SANDBOX_NAME}/status`),
      { Sandbox: binding },
    );
    const body = (await res.json()) as Record<string, unknown>;
    expect(body.guacamoleRunning).toBe(false);
    expect(body.desktopRunning).toBe(false);
    expect(body.modeSource).toBe('default');
    expect(body).not.toHaveProperty('imageId');
    expect(calls.exec).toBe(0);
    expect(calls.containerFetch).toEqual([]);
    expect(calls.startProcess).toEqual([]);
  });

  it('honors an explicit ?desktopMode= literally (unchanged contract)', async () => {
    const { binding } = fakeSandboxNamespace({
      exposedPorts: [{ port: 8181, url: 'https://x', status: 'active' }],
    });
    const res = await worker.fetch(
      new Request(`https://api-desktop.ezil.org/sandbox/${SANDBOX_NAME}/status?desktopMode=guacamole`),
      { Sandbox: binding },
    );
    const body = (await res.json()) as Record<string, unknown>;
    expect(body.mode).toBe('guacamole');
    expect(body.modeSource).toBe('requested');
    expect(body.guacamoleRunning).toBe(false);
    expect(body.desktopRunning).toBe(true);
  });

  it('still 400s on an invalid desktopMode rather than silently coercing', async () => {
    const { binding } = fakeSandboxNamespace({});
    const res = await worker.fetch(
      new Request(`https://api-desktop.ezil.org/sandbox/${SANDBOX_NAME}/status?desktopMode=novnc`),
      { Sandbox: binding },
    );
    expect(res.status).toBe(400);
    expect((await res.json() as { error: string }).error).toContain('invalid_desktop_mode');
  });

  it('reports a guacamole desktop unchanged (Phase 1 non-regression)', async () => {
    const { binding } = fakeSandboxNamespace({
      exposedPorts: [{ port: 8080, url: 'https://x', status: 'active' }],
    });
    const res = await worker.fetch(
      new Request(`https://api-desktop.ezil.org/sandbox/${SANDBOX_NAME}/status`),
      { Sandbox: binding },
    );
    const body = (await res.json()) as Record<string, unknown>;
    expect(body.guacamoleRunning).toBe(true);
    expect(body.mode).toBe('guacamole');
  });
});

// ── GET /preview-status — the second unauthenticated mutating route ─────────

describe('GET /preview-status is no longer anonymous', () => {
  const APP_HOST = `3002-${SANDBOX_NAME}-app.ezil.org`;

  it('REJECTS an unsigned poll and never execs into the container', async () => {
    const { binding, calls } = fakeSandboxNamespace({});
    const res = await worker.fetch(new Request(`https://${APP_HOST}/preview-status`), {
      Sandbox: binding,
      SANDBOX_HMAC_SECRET: SECRET,
    });
    expect(res.status).toBe(401);
    // `probeAppPreviewStatus` can exec `buildDevserverRestartCommand()` — an
    // anonymous caller must not be able to restart a dev server or cold-boot
    // (bill) a container.
    expect(calls.exec).toBe(0);
  });

  it('ACCEPTS the ezil_preview cookie minted by /preview-bootstrap', async () => {
    const { mintPreviewCookie } = await import('./hmac');
    const { binding, calls } = fakeSandboxNamespace({});
    const cookie = await mintPreviewCookie(SECRET, SANDBOX_NAME);
    const res = await worker.fetch(
      new Request(`https://${APP_HOST}/preview-status`, { headers: { cookie: `ezil_preview=${cookie}` } }),
      { Sandbox: binding, SANDBOX_HMAC_SECRET: SECRET },
    );
    expect(res.status).toBe(200);
    expect(calls.exec).toBeGreaterThan(0);
  });

  it('ACCEPTS the sandboxId-bound bootstrap token (server-side pollers)', async () => {
    const { mintPreviewBootstrapToken } = await import('./hmac');
    const { binding } = fakeSandboxNamespace({});
    const token = encodeURIComponent(await mintPreviewBootstrapToken(SECRET, SANDBOX_NAME));
    const res = await worker.fetch(new Request(`https://${APP_HOST}/preview-status?token=${token}`), {
      Sandbox: binding,
      SANDBOX_HMAC_SECRET: SECRET,
    });
    expect(res.status).toBe(200);
  });

  it("rejects a bootstrap token minted for a DIFFERENT sandbox (no cross-tenant replay)", async () => {
    const { mintPreviewBootstrapToken } = await import('./hmac');
    const { binding, calls } = fakeSandboxNamespace({});
    const token = encodeURIComponent(await mintPreviewBootstrapToken(SECRET, 'guac-someone-else'));
    const res = await worker.fetch(new Request(`https://${APP_HOST}/preview-status?token=${token}`), {
      Sandbox: binding,
      SANDBOX_HMAC_SECRET: SECRET,
    });
    expect(res.status).toBe(401);
    expect(calls.exec).toBe(0);
  });

  it('is unchanged in local dev (no secret configured)', async () => {
    const { binding } = fakeSandboxNamespace({});
    const res = await worker.fetch(new Request(`https://${APP_HOST}/preview-status`), { Sandbox: binding });
    expect(res.status).toBe(200);
  });
});

// ── POST /sandbox/:name/focus ────────────────────────────────────────────────
// Mirrors the `DELETE /sandbox/:name` coverage above: same shared HMAC
// envelope (`authorizeSignedControlRequest`), but with the additional
// closed-enum `app` body field this route adds on top.

describe('POST /sandbox/:name/focus is HMAC-gated with a closed-enum `app`', () => {
  it('REJECTS an unsigned request with 401 and never execs', async () => {
    const { binding, calls } = fakeSandboxNamespace({});
    const res = await worker.fetch(
      new Request(`https://api-desktop.ezil.org/sandbox/${SANDBOX_NAME}/focus`, {
        method: 'POST',
        body: JSON.stringify({ app: 'vscode' }),
      }),
      { Sandbox: binding, SANDBOX_HMAC_SECRET: SECRET },
    );
    expect(res.status).toBe(401);
    expect(calls.exec).toBe(0);
  });

  it('ACCEPTS a signed request via `Authorization: Bearer` and execs neko-switch-app.sh vscode', async () => {
    const { binding, calls } = fakeSandboxNamespace({});
    const res = await worker.fetch(
      new Request(`https://api-desktop.ezil.org/sandbox/${SANDBOX_NAME}/focus`, {
        method: 'POST',
        headers: { authorization: `Bearer ${await mintToken()}` },
        body: JSON.stringify({ app: 'vscode' }),
      }),
      { Sandbox: binding, SANDBOX_HMAC_SECRET: SECRET },
    );
    expect(res.status).toBe(200);
    const body = (await res.json()) as Record<string, unknown>;
    expect(body.ok).toBe(true);
    expect(body.app).toBe('vscode');
    expect(calls.exec).toBe(1);
  });

  it('ACCEPTS `chromium` too', async () => {
    const { binding, calls } = fakeSandboxNamespace({});
    const res = await worker.fetch(
      new Request(`https://api-desktop.ezil.org/sandbox/${SANDBOX_NAME}/focus`, {
        method: 'POST',
        headers: { authorization: `Bearer ${await mintToken()}` },
        body: JSON.stringify({ app: 'chromium' }),
      }),
      { Sandbox: binding, SANDBOX_HMAC_SECRET: SECRET },
    );
    expect(res.status).toBe(200);
    expect(calls.exec).toBe(1);
  });

  it('REJECTS an app outside the closed enum, even when properly signed', async () => {
    const { binding, calls } = fakeSandboxNamespace({});
    const res = await worker.fetch(
      new Request(`https://api-desktop.ezil.org/sandbox/${SANDBOX_NAME}/focus`, {
        method: 'POST',
        headers: { authorization: `Bearer ${await mintToken()}` },
        body: JSON.stringify({ app: 'firefox' }),
      }),
      { Sandbox: binding, SANDBOX_HMAC_SECRET: SECRET },
    );
    expect(res.status).toBe(400);
    expect((await res.json() as { error: string }).error).toContain('invalid_focus_app');
    expect(calls.exec).toBe(0);
  });

  it('REJECTS a shell-metacharacter injection attempt in `app`, even when properly signed', async () => {
    const { binding, calls } = fakeSandboxNamespace({});
    const res = await worker.fetch(
      new Request(`https://api-desktop.ezil.org/sandbox/${SANDBOX_NAME}/focus`, {
        method: 'POST',
        headers: { authorization: `Bearer ${await mintToken()}` },
        body: JSON.stringify({ app: 'vscode; rm -rf /' }),
      }),
      { Sandbox: binding, SANDBOX_HMAC_SECRET: SECRET },
    );
    expect(res.status).toBe(400);
    expect(calls.exec).toBe(0);
  });

  it('ACCEPTS a signed request via `?token=` (the /preview-bootstrap precedent)', async () => {
    const { binding, calls } = fakeSandboxNamespace({});
    const token = encodeURIComponent(await mintToken());
    const res = await worker.fetch(
      new Request(`https://api-desktop.ezil.org/sandbox/${SANDBOX_NAME}/focus?token=${token}`, {
        method: 'POST',
        body: JSON.stringify({ app: 'vscode' }),
      }),
      { Sandbox: binding, SANDBOX_HMAC_SECRET: SECRET },
    );
    expect(res.status).toBe(200);
    expect(calls.exec).toBe(1);
  });

  it('rejects a token signed with the WRONG secret', async () => {
    const { binding, calls } = fakeSandboxNamespace({});
    const res = await worker.fetch(
      new Request(`https://api-desktop.ezil.org/sandbox/${SANDBOX_NAME}/focus`, {
        method: 'POST',
        headers: { authorization: `Bearer ${await mintToken('a-different-secret')}` },
        body: JSON.stringify({ app: 'vscode' }),
      }),
      { Sandbox: binding, SANDBOX_HMAC_SECRET: SECRET },
    );
    expect(res.status).toBe(401);
    expect(calls.exec).toBe(0);
  });

  it('the kill switch (SANDBOX_FOCUS=off) hard-disables the route with a 404, before auth runs', async () => {
    const { binding, calls } = fakeSandboxNamespace({});
    const res = await worker.fetch(
      new Request(`https://api-desktop.ezil.org/sandbox/${SANDBOX_NAME}/focus`, {
        method: 'POST',
        headers: { authorization: `Bearer ${await mintToken()}` },
        body: JSON.stringify({ app: 'vscode' }),
      }),
      { Sandbox: binding, SANDBOX_HMAC_SECRET: SECRET, SANDBOX_FOCUS: 'off' },
    );
    expect(res.status).toBe(404);
    expect(calls.exec).toBe(0);
  });

  it('still works keyless in local dev (no secret configured), unchanged', async () => {
    const { binding, calls } = fakeSandboxNamespace({});
    const res = await worker.fetch(
      new Request(`https://api-desktop.ezil.org/sandbox/${SANDBOX_NAME}/focus`, {
        method: 'POST',
        body: JSON.stringify({ app: 'vscode' }),
      }),
      { Sandbox: binding },
    );
    expect(res.status).toBe(200);
    expect(calls.exec).toBe(1);
  });

  it('surfaces a non-zero exec exit code as a 500, not a false success', async () => {
    // A one-off binding whose `exec` fails, rather than `fakeSandboxNamespace`'s
    // always-succeeds fake — everything else routes through the same Proxy
    // fallback that binding uses for RPCs this test doesn't care about.
    const failingBinding = {
      idFromName: (name: string) => ({ name }),
      get: () =>
        new Proxy(
          {},
          {
            get(_t, prop) {
              if (prop === 'exec') return async () => ({ exitCode: 1, stdout: '', stderr: 'no such display' });
              if (typeof prop !== 'string' || prop === 'then') return undefined;
              return async () => undefined;
            },
          },
        ),
    };
    const res = await worker.fetch(
      new Request(`https://api-desktop.ezil.org/sandbox/${SANDBOX_NAME}/focus`, {
        method: 'POST',
        headers: { authorization: `Bearer ${await mintToken()}` },
        body: JSON.stringify({ app: 'vscode' }),
      }),
      { Sandbox: failingBinding, SANDBOX_HMAC_SECRET: SECRET },
    );
    expect(res.status).toBe(500);
    const body = (await res.json()) as { ok: boolean; error: string };
    expect(body.ok).toBe(false);
    expect(body.error).toContain('focus_switch_failed');
  });
});

// ── POST /sandbox/:name/screen ───────────────────────────────────────────────
// Live X screen resize. Same shared-HMAC envelope as `/focus`. The mode table
// and the `NEKO_SCREEN` formatting are proven exhaustively in
// `./screen-modes.test.ts`; this block proves the ROUTE TABLE — auth, that a
// bad body never reaches the container at all, that a valid one reaches neko's
// admin API on the right port with the right JSON, and that a refusal comes
// back as a refusal rather than a false success.

/**
 * A `fakeSandboxNamespace` whose container answers neko's `/api/login` with a
 * token and `/api/room/screen` with whatever `screenResponse` says.
 *
 * The discrimination is on the URL the Worker actually asked for, read out of
 * the call log — which `fakeSandboxNamespace` writes BEFORE it consults
 * `containerResponse`. So a handler that hit the wrong endpoint gets the wrong
 * answer here, rather than being quietly handed the right one.
 */
function fakeNekoScreenSandbox(
  screenResponse: () => Response,
  loginStatus = 200,
  /**
   * What `GET /api/room/screen` reports — the READ-BACK, deliberately settable
   * to something OTHER than what was posted. Neko's POST echoes the request
   * even when the X server did something else (measured: `900x1600` posted,
   * `896x1600` applied), so a fake that always agreed with the POST could not
   * fail for the one reason this route reads back at all.
   */
  readBack: (() => Response) | null = () =>
    new Response(JSON.stringify({ width: 1080, height: 1920 }), { status: 200 }),
): { binding: unknown; calls: CallLog } {
  const fake: { binding: unknown; calls: CallLog } = fakeSandboxNamespace({
    containerResponse: () => {
      const last = fake.calls.containerFetch[fake.calls.containerFetch.length - 1] ?? { url: '' };
      const url = last.url;
      if (url.includes('/api/login')) {
        return loginStatus === 200
          ? new Response(JSON.stringify({ token: 'neko-admin-token' }), {
              status: 200,
              headers: { 'content-type': 'application/json' },
            })
          : new Response('nope', { status: loginStatus });
      }
      // The GET read-back and the POST set share a path; only the method tells
      // them apart, and the call log records the method for exactly this.
      if (url.includes('/api/room/screen') && (last as { method?: string }).method === 'GET') {
        return readBack ? readBack() : new Response('no', { status: 500 });
      }
      return screenResponse();
    },
  }) as { binding: unknown; calls: CallLog };
  return fake;
}

describe('POST /sandbox/:name/screen is HMAC-gated and validates before touching the container', () => {
  it('REJECTS an unsigned request with 401 and never reaches the container', async () => {
    const { binding, calls } = fakeSandboxNamespace({});
    const res = await worker.fetch(
      new Request(`https://api-desktop.ezil.org/sandbox/${SANDBOX_NAME}/screen`, {
        method: 'POST',
        body: JSON.stringify({ width: 1080, height: 1920 }),
      }),
      { Sandbox: binding, SANDBOX_HMAC_SECRET: SECRET },
    );
    expect(res.status).toBe(401);
    expect(calls.containerFetch.length).toBe(0);
  });

  it('rejects a token signed with the WRONG secret', async () => {
    const { binding, calls } = fakeSandboxNamespace({});
    const res = await worker.fetch(
      new Request(`https://api-desktop.ezil.org/sandbox/${SANDBOX_NAME}/screen`, {
        method: 'POST',
        headers: { authorization: `Bearer ${await mintToken('some-other-secret')}` },
        body: JSON.stringify({ width: 1080, height: 1920 }),
      }),
      { Sandbox: binding, SANDBOX_HMAC_SECRET: SECRET },
    );
    expect(res.status).toBe(401);
    expect(calls.containerFetch.length).toBe(0);
  });

  it('🔴 a signed request for a size outside the TABLE is fitted, not refused', async () => {
    // ── THIS TEST USED TO ASSERT THE OPPOSITE ──────────────────────────────
    // It required a 400 for any size that was not one of the twelve table
    // entries, on the stated reasoning that such a size "is not a modeline the
    // X server advertises, so it can only ever fail". That reasoning was never
    // measured, and it is wrong: driven through `POST /api/room/screen` against
    // a real container, RandR applies arbitrary sizes inside the framebuffer —
    // 1176x1448, 1512x830 and 1368x912 all exactly, 994x1456 as 992x1456 with
    // the width floored to a multiple of 8, and only 1928x1080 (outside the
    // 1920x1920 framebuffer) refused with 422.
    //
    // That belief is what made the streamed desktop letterbox: a phone asking
    // for 1170x2532 was answered with the nearest of seven aspect ratios and
    // lost 17.9% of its picture to black bands. The Worker now FITS the ask —
    // clamped, scaled under the pixel ceiling, 8-aligned — so the desktop is
    // the caller's own shape.
    const { binding, calls } = fakeNekoScreenSandbox(
      () => new Response(JSON.stringify({ width: 880, height: 1918 }), { status: 200 }),
      200,
      () => new Response(JSON.stringify({ width: 880, height: 1918 }), { status: 200 }),
    );
    const res = await worker.fetch(
      new Request(`https://api-desktop.ezil.org/sandbox/${SANDBOX_NAME}/screen`, {
        method: 'POST',
        headers: { authorization: `Bearer ${await mintToken()}` },
        body: JSON.stringify({ width: 1170, height: 2532 }),
      }),
      { Sandbox: binding, SANDBOX_HMAC_SECRET: SECRET },
    );
    expect(res.status).toBe(200);
    // It reached the container, and with the FITTED size — not the raw ask and
    // not a table entry.
    const posts = calls.containerFetch.filter(
      (c) => c.url.includes('/api/room/screen') && (c as { method?: string }).method === 'POST',
    );
    expect(posts.length).toBe(1);
    expect(posts[0]!.body).toContain('880');
    expect(posts[0]!.body).toContain('1918');
  });

  it('🔴 a size it cannot make a screen out of is still refused before the container', async () => {
    // Fitting is not the same as accepting anything. Below the minimum axis
    // there is no screen to be had, and inventing one would put a size on the
    // wire that no display ever had.
    for (const body of [{ width: 10, height: 10 }, { width: 1, height: 900 }]) {
      const { binding, calls } = fakeSandboxNamespace({});
      const res = await worker.fetch(
        new Request(`https://api-desktop.ezil.org/sandbox/${SANDBOX_NAME}/screen`, {
          method: 'POST',
          headers: { authorization: `Bearer ${await mintToken()}` },
          body: JSON.stringify(body),
        }),
        { Sandbox: binding, SANDBOX_HMAC_SECRET: SECRET },
      );
      expect(res.status).toBe(400);
      expect(calls.containerFetch.length).toBe(0);
    }
  });

  it('🔴 a stringly-typed size 400s and never reaches the container', async () => {
    for (const body of [
      { width: '1080', height: '1920' },
      { width: 1080.5, height: 1920 },
      { width: '1080x1920x24; rm -rf /', height: 1920 },
      {},
      [1080, 1920],
    ]) {
      const { binding, calls } = fakeSandboxNamespace({});
      const res = await worker.fetch(
        new Request(`https://api-desktop.ezil.org/sandbox/${SANDBOX_NAME}/screen`, {
          method: 'POST',
          headers: { authorization: `Bearer ${await mintToken()}` },
          body: JSON.stringify(body),
        }),
        { Sandbox: binding, SANDBOX_HMAC_SECRET: SECRET },
      );
      expect(`${JSON.stringify(body)} -> ${res.status}`).toBe(`${JSON.stringify(body)} -> 400`);
      expect(calls.containerFetch.length).toBe(0);
    }
  });

  it('a malformed JSON body 400s (parse failure is not an allow)', async () => {
    const { binding, calls } = fakeSandboxNamespace({});
    const res = await worker.fetch(
      new Request(`https://api-desktop.ezil.org/sandbox/${SANDBOX_NAME}/screen`, {
        method: 'POST',
        headers: { authorization: `Bearer ${await mintToken()}` },
        body: '{not json',
      }),
      { Sandbox: binding, SANDBOX_HMAC_SECRET: SECRET },
    );
    expect(res.status).toBe(400);
    expect(calls.containerFetch.length).toBe(0);
  });

  it('ACCEPTS a signed, in-table request and posts {width,height,rate} to neko on port 8181', async () => {
    const one = fakeNekoScreenSandbox(() => new Response('{}', { status: 200 }));

    const res = await worker.fetch(
      new Request(`https://api-desktop.ezil.org/sandbox/${SANDBOX_NAME}/screen`, {
        method: 'POST',
        headers: { authorization: `Bearer ${await mintToken()}` },
        body: JSON.stringify({ width: 1080, height: 1920 }),
      }),
      { Sandbox: one.binding, SANDBOX_HMAC_SECRET: SECRET },
    );

    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      ok: true,
      sandboxId: SANDBOX_NAME,
      width: 1080,
      height: 1920,
      verified: true,
      requested: { width: 1080, height: 1920 },
    });

    expect(one.calls.containerFetch.length).toBe(3);
    expect(one.calls.containerFetch[0]!.url).toBe('http://127.0.0.1:8181/api/login');
    expect(one.calls.containerFetch[0]!.port).toBe(8181);
    expect(one.calls.containerFetch[1]!.url).toBe('http://127.0.0.1:8181/api/room/screen');
    expect(one.calls.containerFetch[1]!.method).toBe('POST');
    expect(one.calls.containerFetch[1]!.port).toBe(8181);
    expect(one.calls.containerFetch[1]!.headers.authorization).toBe('Bearer neko-admin-token');
    // The read-back. Its absence is the whole defect this guards.
    expect(one.calls.containerFetch[2]!.url).toBe('http://127.0.0.1:8181/api/room/screen');
    expect(one.calls.containerFetch[2]!.method).toBe('GET');
  });

  it("🔴 reports the READ-BACK, not the POST's echo — neko echoes the request even when X did something else", async () => {
    // Measured against a real container: posting `900x1600` answers 200 with
    // `{"width":900,"height":1600}` while the display is actually `896x1600`
    // (Xvfb floors the width to a multiple of 8). A route that trusted the POST
    // body would put a size on the wire that never existed, and the client
    // would letterbox to an aspect the stream does not have.
    const one = fakeNekoScreenSandbox(
      () => new Response(JSON.stringify({ width: 720, height: 1280 }), { status: 200 }),
      200,
      () => new Response(JSON.stringify({ width: 712, height: 1280 }), { status: 200 }),
    );
    const res = await worker.fetch(
      new Request(`https://api-desktop.ezil.org/sandbox/${SANDBOX_NAME}/screen`, {
        method: 'POST',
        headers: { authorization: `Bearer ${await mintToken()}` },
        body: JSON.stringify({ width: 720, height: 1280 }),
      }),
      { Sandbox: one.binding, SANDBOX_HMAC_SECRET: SECRET },
    );
    const body = (await res.json()) as { width: number; height: number; verified: boolean; requested: unknown };
    expect(`${body.width}x${body.height}`).toBe('712x1280');
    expect(body.verified).toBe(true);
    expect(body.requested).toEqual({ width: 720, height: 1280 });
  });

  it('🔴 says `verified: false` when the read-back cannot be read, instead of claiming the ask', async () => {
    for (const readBack of [
      () => new Response('nope', { status: 500 }),
      () => new Response('<html>not json</html>', { status: 200 }),
      () => new Response(JSON.stringify({ width: '720', height: 1280 }), { status: 200 }),
      () => new Response(JSON.stringify({ height: 1280 }), { status: 200 }),
      () => new Response(JSON.stringify({ width: 0, height: 0 }), { status: 200 }),
    ]) {
      const one = fakeNekoScreenSandbox(() => new Response('{}', { status: 200 }), 200, readBack);
      const res = await worker.fetch(
        new Request(`https://api-desktop.ezil.org/sandbox/${SANDBOX_NAME}/screen`, {
          method: 'POST',
          headers: { authorization: `Bearer ${await mintToken()}` },
          body: JSON.stringify({ width: 720, height: 1280 }),
        }),
        { Sandbox: one.binding, SANDBOX_HMAC_SECRET: SECRET },
      );
      const body = (await res.json()) as { ok: boolean; width: number; verified: boolean };
      // Still a success — the set itself was accepted — but honestly labelled,
      // so the app declines to tell the shell its ask was honoured.
      expect(`ok=${body.ok} verified=${body.verified} width=${body.width}`).toBe('ok=true verified=false width=720');
    }
  });

  it('🔴 an X server that cannot change mode comes back as screen_unsupported, not a false success', async () => {
    // This is the Xvfb case, which is EVERY container until the Xorg+dummy
    // migration lands: the framebuffer is fixed at process start and RandR
    // advertises one mode, so neko rejects the set. The client must letterbox
    // and stop asking — which it can only do if this is reported honestly.
    const one = fakeNekoScreenSandbox(() => new Response('unknown screen configuration', { status: 422 }));

    const res = await worker.fetch(
      new Request(`https://api-desktop.ezil.org/sandbox/${SANDBOX_NAME}/screen`, {
        method: 'POST',
        headers: { authorization: `Bearer ${await mintToken()}` },
        body: JSON.stringify({ width: 1080, height: 1920 }),
      }),
      { Sandbox: one.binding, SANDBOX_HMAC_SECRET: SECRET },
    );

    expect(res.status).toBe(502);
    const body = (await res.json()) as { ok: boolean; error: string };
    expect(body.ok).toBe(false);
    expect(body.error).toBe('screen_unsupported_422');
  });

  it('a 500 from neko is screen_upstream, NOT screen_unsupported (a retry is worth it, a mode that does not exist is not)', async () => {
    const one = fakeNekoScreenSandbox(() => new Response('boom', { status: 500 }));

    const res = await worker.fetch(
      new Request(`https://api-desktop.ezil.org/sandbox/${SANDBOX_NAME}/screen`, {
        method: 'POST',
        headers: { authorization: `Bearer ${await mintToken()}` },
        body: JSON.stringify({ width: 1280, height: 720 }),
      }),
      { Sandbox: one.binding, SANDBOX_HMAC_SECRET: SECRET },
    );
    expect((await res.json() as { error: string }).error).toBe('screen_upstream_500');
  });

  it('a failed neko login is reported, never treated as a resize that worked', async () => {
    const one = fakeNekoScreenSandbox(() => new Response('{}', { status: 200 }), 401);
    const res = await worker.fetch(
      new Request(`https://api-desktop.ezil.org/sandbox/${SANDBOX_NAME}/screen`, {
        method: 'POST',
        headers: { authorization: `Bearer ${await mintToken()}` },
        body: JSON.stringify({ width: 1280, height: 720 }),
      }),
      { Sandbox: one.binding, SANDBOX_HMAC_SECRET: SECRET },
    );
    expect(res.status).toBe(502);
    const body = (await res.json()) as { ok: boolean; error: string };
    expect(body.ok).toBe(false);
    expect(body.error).toBe('screen_login_failed_401');
    // The set was never attempted.
    expect(one.calls.containerFetch.length).toBe(1);
  });

  it('🔴 leaks neither the derived neko admin credential nor the session token into the response', async () => {
    for (const [label, one] of [
      ['login refused', fakeNekoScreenSandbox(() => new Response('{}', { status: 200 }), 401)],
      ['set refused', fakeNekoScreenSandbox(() => new Response('unknown screen configuration', { status: 422 }))],
      ['set succeeded', fakeNekoScreenSandbox(() => new Response('{}', { status: 200 }))],
    ] as Array<[string, { binding: unknown; calls: CallLog }]>) {
      const res = await worker.fetch(
        new Request(`https://api-desktop.ezil.org/sandbox/${SANDBOX_NAME}/screen`, {
          method: 'POST',
          headers: { authorization: `Bearer ${await mintToken()}` },
          body: JSON.stringify({ width: 1280, height: 720 }),
        }),
        { Sandbox: one.binding, SANDBOX_HMAC_SECRET: SECRET },
      );
      const text = await res.text();
      expect(`${label}: ${/password/i.test(text)}`).toBe(`${label}: false`);
      expect(`${label}: ${text.includes('neko-admin-token')}`).toBe(`${label}: false`);
    }
  });
});

// ── GET /sandbox/:name/screen ────────────────────────────────────────────────
// The READ half of the same path. It exists because without it the shell can
// only learn the desktop's size by CHANGING it, and a change restarts the
// capture pipeline — so the shell never reconciled, and a desktop whose size
// moved out of band (a troubleshoot restart resets the container to 1920x1080
// and sets no NEKO_SCREEN; a warm container is handed to a window that never
// asked for its size) stayed letterboxed to an aspect the stream did not have
// until the window was closed and reopened.
//
// These assert the three properties that make it safe to call on a hot path:
// it is gated exactly like the POST, it NEVER writes, and an unreadable screen
// is an error rather than a plausible-looking default.
describe('GET /sandbox/:name/screen observes without changing anything', () => {
  it('REJECTS an unsigned request with 401 and never reaches the container', async () => {
    const { binding, calls } = fakeSandboxNamespace({});
    const res = await worker.fetch(
      new Request(`https://api-desktop.ezil.org/sandbox/${SANDBOX_NAME}/screen`),
      { Sandbox: binding, SANDBOX_HMAC_SECRET: SECRET },
    );
    expect(res.status).toBe(401);
    expect(calls.containerFetch.length).toBe(0);
  });

  it('rejects a token signed with the WRONG secret', async () => {
    const { binding, calls } = fakeSandboxNamespace({});
    const res = await worker.fetch(
      new Request(`https://api-desktop.ezil.org/sandbox/${SANDBOX_NAME}/screen`, {
        headers: { authorization: `Bearer ${await mintToken('some-other-secret')}` },
      }),
      { Sandbox: binding, SANDBOX_HMAC_SECRET: SECRET },
    );
    expect(res.status).toBe(401);
    expect(calls.containerFetch.length).toBe(0);
  });

  it('🔴 signed, it reports the READ-BACK and issues NO POST to /api/room/screen', async () => {
    // The read-back deliberately differs from the mode table's default, so a
    // handler that answered from a constant instead of from the container
    // could not pass.
    const { binding, calls } = fakeNekoScreenSandbox(
      () => new Response('should never be called', { status: 500 }),
      200,
      () => new Response(JSON.stringify({ width: 888, height: 1920 }), { status: 200 }),
    );
    const res = await worker.fetch(
      new Request(`https://api-desktop.ezil.org/sandbox/${SANDBOX_NAME}/screen`, {
        headers: { authorization: `Bearer ${await mintToken(SECRET)}` },
      }),
      { Sandbox: binding, SANDBOX_HMAC_SECRET: SECRET },
    );
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      ok: true,
      sandboxId: SANDBOX_NAME,
      width: 888,
      height: 1920,
    });

    // 🔴 THE ASSERTION THAT MATTERS. A read that resized would be worse than
    // no read at all: it would restart the capture pipeline every time the
    // shell reconciled, which is the exact cost the route exists to avoid.
    const screenPosts = calls.containerFetch.filter(
      (c) => c.url.includes('/api/room/screen') && (c as { method?: string }).method === 'POST',
    );
    expect(screenPosts).toEqual([]);
  });

  it('🔴 answers `screen_unreadable`, never a plausible default, when the container will not say', async () => {
    // Replacing a stale belief with a DIFFERENT untruth is the one outcome
    // this route must never produce — the caller cannot tell the two apart.
    const { binding } = fakeNekoScreenSandbox(
      () => new Response('unused', { status: 500 }),
      200,
      null,
    );
    const res = await worker.fetch(
      new Request(`https://api-desktop.ezil.org/sandbox/${SANDBOX_NAME}/screen`, {
        headers: { authorization: `Bearer ${await mintToken(SECRET)}` },
      }),
      { Sandbox: binding, SANDBOX_HMAC_SECRET: SECRET },
    );
    expect(res.status).toBe(502);
    expect(await res.json()).toMatchObject({ ok: false, error: 'screen_unreadable' });
  });

  it('surfaces a failed neko login rather than inventing a size', async () => {
    const { binding } = fakeNekoScreenSandbox(() => new Response('unused', { status: 500 }), 403);
    const res = await worker.fetch(
      new Request(`https://api-desktop.ezil.org/sandbox/${SANDBOX_NAME}/screen`, {
        headers: { authorization: `Bearer ${await mintToken(SECRET)}` },
      }),
      { Sandbox: binding, SANDBOX_HMAC_SECRET: SECRET },
    );
    expect(res.status).toBe(502);
    expect(await res.json()).toMatchObject({ ok: false, error: 'screen_login_failed_403' });
  });
});


// ── POST /sandbox/:name/restart ──────────────────────────────────────────────
// Same shared-HMAC envelope as `DELETE /sandbox/:name` and `/focus`. The DO's
// OWN restart logic (SIGTERM reusing terminate_stack, stop-confirm polling,
// unexpose-then-relaunch, the neko-only guard) is covered by the pure
// decision helpers in `sandbox-control.test.ts` — see `fakeSandboxNamespace`'s
// doc comment on `restartResult`. This block proves the ROUTE TABLE: auth,
// the kill switch, mode resolution, and status-code mapping from `outcome`.

// ── POST /sandbox/:name/logs (container boot-log tail) ──────────────────────
//
// The route table is driven for real; only the container's `exec` is faked,
// and it is faked with output shaped like what genuinely lands in
// `/tmp/neko.log` (Chromium/code-server/neko stdout, not just `[ezil-boot]`
// lines). So "the response never carries a URL/path/token" is measured on the
// actual HTTP body, not inferred from the handler's source.

/** Answer both commands `handleNekoLogs` issues, with `raw` as the log body. */
function fakeNekoLogExec(raw: string) {
  return (command: string) => {
    if (command.includes("wc -c < '/tmp/neko.log'")) {
      return {
        exitCode: 0,
        stdout: `exists\n${raw.length}\n${raw.split('\n').length}\n`,
        stderr: '',
      };
    }
    if (command.includes("tail -c") && command.includes("'/tmp/neko.log'")) {
      return { exitCode: 0, stdout: raw, stderr: '' };
    }
    return undefined;
  };
}

describe('delegated Browser observation Worker route', () => {
  const pathname = '/sandbox/' + SANDBOX_NAME + '/browser-observe';
  const origin = 'https://api-desktop-staging.ezil.work';
  const body = JSON.stringify({ binding: 'a'.repeat(64) });
  const claims = {
    ts: Date.now(), sandboxId: SANDBOX_NAME, userId: 'abcdef01-2345-6789-8012-abcdef012345',
    computerId: 'fedcba98-7654-3210-8012-fedcba987654',
    provider: 'cloudflare' as const, store: '' as const, generation: 0, leaseEpoch: 0,
  };
  function environment(binding: unknown) {
    return { Sandbox: binding, SANDBOX_HMAC_SECRET: SECRET, SANDBOX_MCP_BROWSER_OBSERVE: 'on', SANDBOX_PREVIEW_ZONE_ROOT: 'ezil.work' };
  }
  async function signed(input: Partial<PreviewTokenV2Claims> = {}, sent = body) {
    const token = await mintPreviewTokenV2(SECRET, { ...claims, ts: Date.now(), ...input }, { method: 'POST', path: pathname, body: sent });
    return new Request(origin + pathname, { method: 'POST', body: sent, headers: { 'x-ezil-auth': token, 'content-type': 'application/json' } });
  }

  it('delivers the exact signed body to the already-running RPC only on staging', async () => {
    const { binding, calls } = fakeSandboxNamespace({});
    const result = await worker.fetch(await signed(), environment(binding));
    expect(result.status).toBe(200);
    expect(await result.json()).toEqual({ ok: false, error: 'browser_page_unavailable' });
    expect(calls.browserObservations).toHaveLength(1);
    expect(calls.browserObservations[0]?.body).toBe(body);
    expect(calls.startProcess).toHaveLength(0);
    expect(calls.containerFetch).toHaveLength(0);
    expect(calls.exposePort).toHaveLength(0);
  });

  it('modern reads need a distinct stage gate and private sidecar capability', async () => {
    const { binding, calls } = fakeSandboxNamespace({});
    const env = environment(binding);
    const modern = JSON.stringify({ binding: 'b'.repeat(64), action: { kind: 'read', includeFrame: true } });
    expect((await worker.fetch(await signed({}, modern), env)).status).toBe(404);
    expect(calls.browserObservations).toHaveLength(0);
    const approved = await worker.fetch(await signed({}, modern), { ...env, SANDBOX_MCP_BROWSER_CONTROL: 'on' });
    expect(approved.status).toBe(200);
    expect(calls.browserObservations).toEqual([{ body: modern, deadline: expect.any(Number), hasCapability: true }]);
    expect(calls.startProcess).toHaveLength(0);
    expect(calls.exposePort).toHaveLength(0);
  });

  it('opens only the fixed first-party destination with the signed owner binding and open gate', async () => {
    const { binding, calls } = fakeSandboxNamespace({});
    const input = {
      binding: 'b'.repeat(64), requestId: '5da1234a-cfb1-42b1-9951-a2d98376927c', action: { kind: 'open_profile_builder' },
    };
    const fixedOrigin = 'https://universe-staging.ezil.work';
    const env = {
      ...environment(binding), SANDBOX_MCP_BROWSER_OBSERVE: 'off',
      SANDBOX_MCP_BROWSER_OPEN: 'on', EZIL_BROWSER_TEST_ALLOWED_ORIGINS: fixedOrigin,
    };
    const send = async (value: unknown, config = env) => worker.fetch(await signed({}, JSON.stringify(value)), config);
    for (const config of [
      { ...env, SANDBOX_MCP_BROWSER_OPEN: 'off', SANDBOX_MCP_BROWSER_CONTROL: 'on' },
      { ...env, EZIL_BROWSER_TEST_ALLOWED_ORIGINS: fixedOrigin + '.example' },
    ]) expect((await send(input, config)).status).toBe(404);
    expect((await send({ action: { kind: 'read' } })).status).toBe(404);
    expect((await send({ binding: input.binding })).status).toBe(404);
    for (const bad of [
      { ...input, url: fixedOrigin }, { ...input, action: { ...input.action, url: fixedOrigin } },
      { ...input, browserSessionId: 'a'.repeat(43) }, { ...input, binding: '' }, { ...input, requestId: 'bad' },
    ]) expect((await send(bad)).status).toBe(400);
    expect((await worker.fetch(await signed({ userId: '11111111-1111-4111-8111-111111111111' }, JSON.stringify(input)), env)).status).toBe(401);
    expect(calls.browserObservations).toHaveLength(0);
    expect((await send(input)).status).toBe(200);
    expect(calls.browserObservations).toEqual([{ body: JSON.stringify(input), deadline: expect.any(Number), hasCapability: true }]);
    expect(calls.startProcess).toHaveLength(0);
  });

  it('passes public pages and bound reads only under the owner-scoped staging capability', async () => {
    const { binding, calls } = fakeSandboxNamespace({});
    const env = { ...environment(binding), SANDBOX_MCP_BROWSER_OPEN: 'on', EZIL_BROWSER_TEST_ALLOWED_ORIGINS: 'https://universe-staging.ezil.work' };
    const bound = 'a'.repeat(64);
    const handle = 'H'.repeat(43);
    const opener = { binding: bound, requestId: '5da1234a-cfb1-42b1-9951-a2d98376927c', action: { kind: 'open_public_url', url: 'https://example.com/page' } };
    const read = { binding: bound, browserSessionId: handle, action: { kind: 'read_public_page' } };
    const send = async (data: unknown) => worker.fetch(await signed({}, JSON.stringify(data)), env);
    for (const url of ['javascript:alert(1)', 'http://127.0.0.1', 'http://0x7f000001', 'https://foo.internal', 'https://os-staging.ezil.work',
      'https://not.example:8443', 'https://user:pass@example.com']) {
      expect((await send({ ...opener, action: { ...opener.action, url } })).status).toBe(400);
    }
    expect((await send({ ...read, browserSessionId: undefined })).status).toBe(400);
    expect((await send({ ...read, arbitrary: true })).status).toBe(400);
    expect((await worker.fetch(await signed({}, JSON.stringify(opener)), environment(binding))).status).toBe(404);
    expect((await worker.fetch(await signed({ userId: '11111111-1111-4111-8111-111111111111' }, JSON.stringify(opener)), env)).status).toBe(401);
    expect(calls.browserObservations).toHaveLength(0);
    for (const data of [opener, { ...opener, browserSessionId: handle }, read]) expect((await send(data)).status).toBe(200);
    expect(calls.browserObservations.map(call => call.hasCapability)).toEqual([true, true, true]);
  });

  it('passes the exact public click, type and capture shapes and refuses every near miss before dispatch', async () => {
    const { binding, calls } = fakeSandboxNamespace({});
    const env = { ...environment(binding), SANDBOX_MCP_BROWSER_OPEN: 'on', EZIL_BROWSER_TEST_ALLOWED_ORIGINS: 'https://universe-staging.ezil.work' };
    const base = { binding: 'a'.repeat(64), browserSessionId: 'H'.repeat(43), requestId: '5da1234a-cfb1-42b1-9951-a2d98376927c' };
    const click = { ...base, action: { kind: 'click_public_element', ref: 'e16' } };
    const type = { ...base, action: { kind: 'type_public_element', ref: 'e1', text: "Héllo, docs search!" } };
    const capture = { binding: base.binding, browserSessionId: base.browserSessionId, action: { kind: 'capture_public_page' } };
    const send = async (data: unknown, config: Record<string, unknown> = env) => worker.fetch(await signed({}, JSON.stringify(data)), config);
    for (const bad of [
      { ...click, requestId: undefined }, { ...click, browserSessionId: undefined }, { ...click, extra: 1 }, { ...click, requestId: 'x' },
      ...['e0', 'e17', 'e01', 'E1', 'e1 ', '', 'a'.repeat(22), 1].map(ref => ({ ...click, action: { ...click.action, ref } })),
      { ...click, action: { ...click.action, text: 'x' } }, { ...click, action: { ...click.action, url: 'https://example.com/' } },
      { ...type, action: { kind: 'type_public_element', ref: 'e1' } },
      ...['', 'x'.repeat(81), 'line\nbreak', '<b>', 'a/b', 'https://example.com', 7].map(text => ({ ...type, action: { ...type.action, text } })),
      { ...capture, requestId: base.requestId }, { ...capture, browserSessionId: undefined }, { ...capture, action: { ...capture.action, ref: 'e1' } },
    ]) expect((await send(bad)).status, JSON.stringify(bad)).toBe(400);
    // The generic desktop-tab click stays behind its own closed control gate.
    expect((await send({ ...click, action: { kind: 'click', ref: 'e1' } })).status).toBe(404);
    for (const data of [click, type, capture]) expect((await send(data, environment(binding))).status).toBe(404);
    expect(calls.browserObservations).toHaveLength(0);
    for (const data of [click, type, capture]) expect((await send(data)).status).toBe(200);
    expect(calls.browserObservations.map(call => [JSON.parse(call.body).action.kind, call.hasCapability])).toEqual([
      ['click_public_element', true], ['type_public_element', true], ['capture_public_page', true]]);
  });

  it('caps a public page reply at 16 KiB and only a capture reply at 96 KiB', async () => {
    const env = { SANDBOX_MCP_BROWSER_OPEN: 'on', EZIL_BROWSER_TEST_ALLOWED_ORIGINS: 'https://universe-staging.ezil.work' };
    const base = { binding: 'a'.repeat(64), browserSessionId: 'H'.repeat(43) };
    const click = { ...base, requestId: '5da1234a-cfb1-42b1-9951-a2d98376927c', action: { kind: 'click_public_element', ref: 'e1' } };
    const capture = { ...base, action: { kind: 'capture_public_page' } };
    const reply = (size: number) => () => new Response('{' + ' '.repeat(size - 2) + '}', { headers: { 'content-type': 'application/json' } });
    for (const [data, size, status] of [[click, 16_384, 200], [click, 16_385, 503], [capture, 98_304, 200], [capture, 98_305, 503],
      [{ ...base, action: { kind: 'read_public_page' } }, 16_385, 503]] as const) {
      const { binding } = fakeSandboxNamespace({ containerResponse: reply(size) });
      const answer = await worker.fetch(await signed({}, JSON.stringify(data)), { ...environment(binding), ...env });
      expect(answer.status, `${data.action.kind} ${size}`).toBe(status);
      if (status === 200) expect((await answer.arrayBuffer()).byteLength).toBe(size);
    }
  });

  const hostKey = new Uint8Array(32).fill(23);
  const awsClaims = { provider: 'aws-ec2' as const, generation: 4, leaseEpoch: 7 };
  const current = { ...awsClaims, sandboxId: SANDBOX_NAME, computerId: claims.computerId,
    controlKey: Buffer.from(hostKey).toString('base64'), originVerified: true };
  const fixed = { binding: 'a'.repeat(64), requestId: '5da1234a-cfb1-42b1-9951-a2d98376927c', action: { kind: 'open_profile_builder' } };
  const open = { ...fixed, action: { kind: 'open_public_url', url: 'https://example.com/?view=brief' } };
  const fixedRead = { binding: fixed.binding, browserSessionId: 'H'.repeat(43) };
  const read = { ...fixedRead, action: { kind: 'read_public_page' } };
  const click = { ...fixedRead, requestId: fixed.requestId, action: { kind: 'click_public_element', ref: 'e2' } };
  const type = { ...fixedRead, requestId: fixed.requestId, action: { kind: 'type_public_element', ref: 'e3', text: 'docs search' } };
  const capture = { ...fixedRead, action: { kind: 'capture_public_page' } };
  function awsEnv(binding: unknown, record: unknown = current) {
    return { ...environment(binding), AWS_ROUTING_ENABLED: 'on', SANDBOX_MCP_BROWSER_OPEN: 'on',
      SANDBOX_MCP_BROWSER_OBSERVE: 'off', EZIL_BROWSER_TEST_ALLOWED_ORIGINS: 'https://universe-staging.ezil.work',
      AWS_ORIGIN_ZONE: 'origin.ezil.work', AWS_ORIGIN_ZONE_ALLOWLIST: 'origin.ezil.work',
      AWS_TUNNELS: { idFromName: (id: string) => id, get: () => ({ fetch: async (request: Request) => {
        expect(new URL(request.url).pathname).toBe('/get-for-browser');
        return Response.json({ record });
      } }) } };
  }

  it('re-signs the exact bytes for the live AWS host and only returns the bounded sidecar JSON', async () => {
    const { binding, calls } = fakeSandboxNamespace({});
    const fetched: Request[] = [];
    const realFetch = globalThis.fetch;
    const page = { ok: true, observed: 'public_page', url: 'https://example.com/', title: 'Example', text: '頁'.repeat(600),
      browserSessionId: fixedRead.browserSessionId, expiresAt: new Date(Date.now() + 120000).toISOString() };
    globalThis.fetch = (async (input: string, init: RequestInit) => {
      expect(init.redirect).toBe('error');
      expect(init.signal).toBeDefined();
      fetched.push(new Request(input, init));
      const request = JSON.parse(String(init.body));
      const result = request.action?.kind === 'open_profile_builder' || !request.action
        ? { ok: true, observed: 'profile_builder', profileHeadingVisible: true, universeIdentity: 'unverified',
          expiresAt: page.expiresAt, browserSessionId: page.browserSessionId } : page;
      return Response.json(result, { headers: { 'x-sensitive': 'hidden' } });
    }) as typeof fetch;
    try {
      for (const command of [open, { ...open, browserSessionId: fixedRead.browserSessionId }, read, fixed, fixedRead, click, type, capture]) {
        const raw = JSON.stringify(command, null, 1);
        const answer = await worker.fetch(await signed(awsClaims, raw), awsEnv(binding));
        expect(answer.status).toBe(200);
        expect(answer.headers.get('x-sensitive')).toBeNull();
        const req = fetched.at(-1)!;
        const path = '/__ezil/control/profile-browser/' + await sha256Hex(raw);
        expect(req.url).toBe('https://c-' + SANDBOX_NAME + '-g4-e7.origin.ezil.work' + path);
        expect(await req.text()).toBe(raw);
        expect(req.headers.get('x-ezil-auth')).toBeNull();
        expect(await verifyGatewayHeader(req.headers.get(AWS_GATEWAY_HEADER), hostKey, current, 'POST', path, Math.floor(Date.now() / 1000)))
          .toEqual({ ok: true });
      }
      expect(fetched).toHaveLength(8);
      expect(calls.browserObservations).toHaveLength(0);
    } finally { globalThis.fetch = realFetch; }
  });

  it('never dispatches a missing or stale AWS epoch, generic action, detached observe, or secondary sandbox authority', async () => {
    const { binding, calls } = fakeSandboxNamespace({});
    const realFetch = globalThis.fetch;
    let hostCalls = 0;
    globalThis.fetch = (async () => { hostCalls++; return Response.json({ ok: true }); }) as typeof fetch;
    try {
      const raw = JSON.stringify(open);
      for (const record of [null, { ...current, originVerified: false }, { ...current, generation: 5 },
        { ...current, leaseEpoch: 8 }, { ...current, computerId: claims.userId }, { ...current, controlKey: '' }]) {
        expect((await worker.fetch(await signed(awsClaims, raw), awsEnv(binding, record))).status).toBe(503);
      }
      for (const command of [{ binding: fixed.binding }, { ...fixedRead, action: { kind: 'read' } },
        { ...fixedRead, action: { kind: 'click' } }, { ...read, browserSessionId: undefined }, { ...fixedRead, headers: {} }]) {
        expect((await worker.fetch(await signed(awsClaims, JSON.stringify(command)), awsEnv(binding))).status).toBe(400);
      }
      for (const changes of [{ userId: '11111111-1111-4111-8111-111111111111' }, { generation: 0 }, { leaseEpoch: 0 }]) {
        expect((await worker.fetch(await signed({ ...awsClaims, ...changes }, raw), awsEnv(binding))).status).toBe(401);
      }
      const mission = await mintPreviewTokenV2('test-mission', { ...claims, ...awsClaims, ts: Date.now() },
        { method: 'POST', path: pathname, body: raw });
      const request = new Request(origin + pathname, { method: 'POST', headers: { 'x-ezil-auth': mission, 'content-type': 'application/json' }, body: raw });
      expect((await worker.fetch(request, { ...awsEnv(binding), SANDBOX_MISSION_HMAC_SECRET: 'test-mission' })).status).toBe(401);
      expect((await worker.fetch(await signed({ ...awsClaims, ts: Date.now() - 8500 }, raw), awsEnv(binding))).status).toBe(503);
      expect(hostCalls).toBe(0);
      expect(calls.browserObservations).toHaveLength(0);
      expect(calls.startProcess).toHaveLength(0);
    } finally { globalThis.fetch = realFetch; }
  });

  it('refuses an oversize or redirected AWS browser response without exposing the origin response', async () => {
    const { binding } = fakeSandboxNamespace({});
    const realFetch = globalThis.fetch;
    const sized = (size: number) => new Response('{' + ' '.repeat(size - 2) + '}', { headers: { 'content-type': 'application/json' } });
    try {
      for (const [command, response] of [[open, sized(16_385)], [click, sized(16_385)], [capture, sized(98_305)],
        [open, new Response('private host response')], [open, Response.redirect('https://example.com/', 302)]] as const) {
        globalThis.fetch = (async () => response) as typeof fetch;
        const answer = await worker.fetch(await signed(awsClaims, JSON.stringify(command)), awsEnv(binding));
        expect(answer.status).toBe(503);
        expect(await answer.json()).toEqual({ ok: false, error: 'internal_error' });
      }
      for (const [command, size] of [[type, 16_384], [capture, 90_000]] as const) {
        globalThis.fetch = (async () => sized(size)) as typeof fetch;
        const answer = await worker.fetch(await signed(awsClaims, JSON.stringify(command)), awsEnv(binding));
        expect(answer.status).toBe(200);
        expect((await answer.arrayBuffer()).byteLength).toBe(size);
      }
    } finally { globalThis.fetch = realFetch; }
  });

  it('refuses legacy auth, unrelated owners, AWS, oversized input and a closed gate', async () => {
    const { binding, calls } = fakeSandboxNamespace({});
    const env = environment(binding);
    const legacy = new Request(origin + pathname, {
      method: 'POST', body, headers: { authorization: 'Bearer ' + await mintToken() },
    });
    expect((await worker.fetch(legacy, env)).status).toBe(401);
    expect((await worker.fetch(await signed({ userId: '11111111-1111-4111-8111-111111111111' }), env)).status).toBe(401);
    expect((await worker.fetch(await signed({ provider: 'aws-ec2', generation: 1, leaseEpoch: 1 }), env)).status).toBe(401);
    expect((await worker.fetch(await signed({}, 'x'.repeat(1025)), env)).status).toBe(413);
    expect((await worker.fetch(await signed(), { ...env, SANDBOX_MCP_BROWSER_OBSERVE: 'off' })).status).toBe(404);
    expect(calls.browserObservations).toHaveLength(0);
    expect(calls.exposePort).toHaveLength(0);
  });
});

describe('isolated browser open Worker route', () => {
  const origin = 'https://api-desktop-staging.ezil.work';
  const pathname = '/sandbox/' + SANDBOX_NAME + '/browser-open-url';
  const requestId = '3a9dbafb-cc83-4ad9-afc1-2e104dc9d2a2';
  const body = JSON.stringify({ binding: 'a'.repeat(64), requestId, url: 'https://fixture.test/', timeoutMs: 30_000 });

  async function signed(overrides: Partial<PreviewTokenV2Claims> = {}, input = body, targetOrigin = origin) {
    const token = await mintPreviewTokenV2(SECRET, {
      ts: Date.now(), sandboxId: SANDBOX_NAME, userId: 'abcdef01-2345-6789-8012-abcdef012345',
      computerId: 'fedcba98-7654-3210-8012-fedcba987654',
      provider: 'cloudflare', store: '', generation: 0, leaseEpoch: 0, ...overrides,
    }, { method: 'POST', path: pathname, body: input });
    return new Request(targetOrigin + pathname, { method: 'POST', body: input, headers: { 'x-ezil-auth': token } });
  }

  it('forwards the bound body only from the opted-in staging route without boot or port exposure', async () => {
    const receipt = { ok: true, runId: requestId, finalUrl: 'https://fixture.test/', title: 'Fixture', httpStatus: 200, elapsedMs: 40 };
    const { binding, calls } = fakeSandboxNamespace({ containerResponse: () => Response.json(receipt) });
    const env = {
      Sandbox: binding, SANDBOX_HMAC_SECRET: SECRET, SANDBOX_PREVIEW_ZONE_ROOT: 'ezil.work',
      SANDBOX_MCP_BROWSER_OPEN: 'on', EZIL_BROWSER_TEST_ALLOWED_ORIGINS: 'https://fixture.test',
    };
    const answer = await worker.fetch(await signed(), env);
    expect(answer.status).toBe(200);
    expect(answer.headers.get('cache-control')).toBe('no-store');
    expect(await answer.json()).toEqual(receipt);
    expect(calls.browserOpens).toEqual([{ body, deadline: expect.any(Number), sandboxId: SANDBOX_NAME }]);
    expect(calls.startProcess).toHaveLength(0);
    expect(calls.exposePort).toHaveLength(0);

    expect((await worker.fetch(await signed(), { ...env, SANDBOX_MCP_BROWSER_OPEN: 'off' })).status).toBe(404);
    expect((await worker.fetch(await signed({}, body, 'https://api-desktop.ezil.work'), env)).status).toBe(404);
    expect((await worker.fetch(await signed({ provider: 'aws-ec2', generation: 1, leaseEpoch: 1 }), env)).status).toBe(401);
    expect((await worker.fetch(await signed({ userId: '11111111-1111-4111-8111-111111111111' }), env)).status).toBe(401);
    expect((await worker.fetch(await signed({ ts: Date.now() - 60_000 }), env)).status).toBe(401);
    expect((await worker.fetch(await signed({}, 'x'.repeat(4097)), env)).status).toBe(413);
    expect((await worker.fetch(await signed({}, body.replace('30000', '30001')), env)).status).toBe(400);
    expect(calls.browserOpens).toHaveLength(1);
  });
});

// ── /sandbox/:name/browser/:verb ─────────────────────────────────────────────
// The desktop browser's automation surface — the thing an MCP client drives.
// It had NO route-level tests at all, which is how the defect below survived:
// nine of the ten verbs worked, so everything an agent DOES was fine, and the
// only broken one was the liveness probe a client calls FIRST.
describe('/sandbox/:name/browser/:verb — the agent-facing surface', () => {
  const browserUrl = (verb: string) =>
    `https://api-desktop.ezil.org/sandbox/${SANDBOX_NAME}/browser/${verb}`;

  /** A container that answers anything on 9223 with a recognisable body. */
  function fakeSidecar() {
    return fakeSandboxNamespace({
      containerResponse: () =>
        new Response(JSON.stringify({ ok: true, chromeConnected: true, cdpUrl: 'http://127.0.0.1:9222' }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        }),
    }) as { binding: unknown; calls: CallLog };
  }

  it('REJECTS an unsigned request and never reaches the container', async () => {
    const { binding, calls } = fakeSidecar();
    const res = await worker.fetch(
      new Request(browserUrl('snapshot'), { method: 'POST', body: '{}' }),
      { Sandbox: binding, SANDBOX_HMAC_SECRET: SECRET },
    );
    expect(res.status).toBe(401);
    expect(calls.containerFetch.length).toBe(0);
  });

  it('🔴 GET /browser/health reaches the sidecar — it is the ONLY GET verb and it was unreachable', async () => {
    // The defect: `BROWSER_SIDECAR_GET_VERBS = ['health']` and
    // `resolveSidecarVerb` enforces the method, but only a POST route was
    // registered. So the contract's single GET verb answered
    // `browser_verb_method_mismatch: 'health' is GET, not POST` and there was
    // no other door to reach it through.
    const { binding, calls } = fakeSidecar();
    const res = await worker.fetch(
      new Request(browserUrl('health'), {
        headers: { authorization: `Bearer ${await mintToken(SECRET)}` },
      }),
      { Sandbox: binding, SANDBOX_HMAC_SECRET: SECRET },
    );
    expect(res.status).toBe(200);
    expect(calls.containerFetch.length).toBeGreaterThan(0);
    expect(calls.containerFetch[calls.containerFetch.length - 1]!.url).toContain('/health');
  });

  it('POST /browser/health is still refused — admitting GET must not make the verb take both', async () => {
    const { binding } = fakeSidecar();
    const res = await worker.fetch(
      new Request(browserUrl('health'), {
        method: 'POST',
        headers: { authorization: `Bearer ${await mintToken(SECRET)}` },
        body: '{}',
      }),
      { Sandbox: binding, SANDBOX_HMAC_SECRET: SECRET },
    );
    expect(res.status).toBe(400);
    expect(JSON.stringify(await res.json())).toContain('browser_verb_method_mismatch');
  });

  it('🔴 GET on an ACTION verb is refused — admitting GET to the route did not widen the surface', async () => {
    // The direction that matters. If this ever passes, a GET — cached,
    // prefetched, followed by a crawler — could click inside the user's
    // logged-in browser.
    for (const verb of ['click', 'type', 'navigate']) {
      const { binding, calls } = fakeSidecar();
      const res = await worker.fetch(
        new Request(browserUrl(verb), {
          headers: { authorization: `Bearer ${await mintToken(SECRET)}` },
        }),
        { Sandbox: binding, SANDBOX_HMAC_SECRET: SECRET },
      );
      expect(res.status).toBe(400);
      expect(calls.containerFetch.length).toBe(0);
    }
  });

  it('a verb outside the allowlist never reaches the container, by either method', async () => {
    for (const [verb, method] of [['evaluate', 'POST'], ['cdp', 'GET'], ['raw', 'POST']] as const) {
      const { binding, calls } = fakeSidecar();
      const res = await worker.fetch(
        new Request(browserUrl(verb), {
          method,
          headers: { authorization: `Bearer ${await mintToken(SECRET)}` },
          ...(method === 'POST' ? { body: '{}' } : {}),
        }),
        { Sandbox: binding, SANDBOX_HMAC_SECRET: SECRET },
      );
      expect(res.status).toBe(400);
      expect(calls.containerFetch.length).toBe(0);
    }
  });

  it('SANDBOX_BROWSER=off hard-disables the whole surface, GET included', async () => {
    for (const init of [{ method: 'POST', body: '{}' }, {}] as const) {
      const { binding, calls } = fakeSidecar();
      const res = await worker.fetch(
        new Request(browserUrl('health'), {
          ...init,
          headers: { authorization: `Bearer ${await mintToken(SECRET)}` },
        }),
        { Sandbox: binding, SANDBOX_HMAC_SECRET: SECRET, SANDBOX_BROWSER: 'off' },
      );
      expect(res.status).toBe(404);
      expect(calls.containerFetch.length).toBe(0);
    }
  });
});

describe('POST /sandbox/:name/logs is HMAC-gated and never returns a raw container line', () => {
  const LOGS_URL = `https://api-desktop.ezil.org/sandbox/${SANDBOX_NAME}/logs`;

  it('REJECTS an unsigned request with 401 and never execs', async () => {
    const { binding, calls } = fakeSandboxNamespace({});
    const res = await worker.fetch(new Request(LOGS_URL, { method: 'POST', body: '{}' }), {
      Sandbox: binding,
      SANDBOX_HMAC_SECRET: SECRET,
    });
    expect(res.status).toBe(401);
    expect(calls.exec).toBe(0);
  });

  it('ACCEPTS a signed request and returns the redacted tail', async () => {
    const { binding, calls } = fakeSandboxNamespace({
      execResult: fakeNekoLogExec(
        '[ezil-boot][start-neko] +12ms starting\n' +
          '[ezil-boot] +21534ms phase=neko_serve_bind event=end status=error phase_ms=120034 cumulative_ms=21534\n',
      ),
    });
    const res = await worker.fetch(
      new Request(LOGS_URL, {
        method: 'POST',
        body: JSON.stringify({ token: await mintToken() }),
      }),
      { Sandbox: binding, SANDBOX_HMAC_SECRET: SECRET },
    );
    expect(res.status).toBe(200);
    const body = (await res.json()) as Record<string, unknown>;
    expect(body.ok).toBe(true);
    expect(body.path).toBe('/tmp/neko.log');
    expect(body.exists).toBe(true);
    expect(body.redacted).toBe(true);
    expect(body.returnedLines).toBe(2);
    // The phase line — the whole point of the route — survives intact.
    expect(String(body.content)).toContain('phase=neko_serve_bind event=end status=error');
    expect(calls.exec).toBe(2); // stat, then bounded tail
  });

  it('strips URLs, absolute paths, IPs and tokens out of the HTTP RESPONSE BODY', async () => {
    const { binding } = fakeSandboxNamespace({
      execResult: fakeNekoLogExec(
        [
          '[9:1:0819/061500.1:ERROR:CONSOLE(1)] "boom", source: https://acme.example/app?sid=SECRET123 (1)',
          '[code-server] error opening /home/user1/workspace/proj-1/notes.md',
          'ice candidate 203.0.113.42 srflx',
          'auth failed token=t=1755583200000,v1=deadbeefcafef00d',
        ].join('\n'),
      ),
    });
    const res = await worker.fetch(
      new Request(LOGS_URL, {
        method: 'POST',
        body: JSON.stringify({ token: await mintToken() }),
      }),
      { Sandbox: binding, SANDBOX_HMAC_SECRET: SECRET },
    );
    const raw = await res.text();
    expect(res.status).toBe(200);
    for (const leak of [
      'acme.example',
      'SECRET123',
      'user1',
      'proj-1',
      'notes.md',
      '203.0.113.42',
      'deadbeefcafef00d',
    ]) {
      expect(`${leak} present in body: ${raw.includes(leak)}`).toBe(`${leak} present in body: false`);
    }
    // But the diagnosis is still there.
    expect(raw).toContain('boom');
    expect(raw).toContain('ERROR:CONSOLE');
  });

  it('reports exists:false as a clean 200, not a 500', async () => {
    // The default fake `exec` returns empty stdout, which parses as `missing`.
    const { binding } = fakeSandboxNamespace({});
    const res = await worker.fetch(
      new Request(LOGS_URL, {
        method: 'POST',
        body: JSON.stringify({ token: await mintToken() }),
      }),
      { Sandbox: binding, SANDBOX_HMAC_SECRET: SECRET },
    );
    expect(res.status).toBe(200);
    const body = (await res.json()) as Record<string, unknown>;
    expect(body.ok).toBe(true);
    expect(body.exists).toBe(false);
    expect(body.content).toBe('');
  });

  it('honours the caller-supplied maxLines cap in the command it runs', async () => {
    let tailCmd = '';
    const { binding } = fakeSandboxNamespace({
      execResult: (command: string) => {
        if (command.startsWith('tail -c')) tailCmd = command;
        return fakeNekoLogExec('a\nb\nc\n')(command);
      },
    });
    await worker.fetch(
      new Request(LOGS_URL, {
        method: 'POST',
        body: JSON.stringify({ token: await mintToken(), maxLines: 7 }),
      }),
      { Sandbox: binding, SANDBOX_HMAC_SECRET: SECRET },
    );
    expect(tailCmd).toContain('tail -n 7');
    expect(tailCmd).toContain("'/tmp/neko.log'");
  });

  it('clamps an absurd maxLines rather than issuing an unbounded read', async () => {
    let tailCmd = '';
    const { binding } = fakeSandboxNamespace({
      execResult: (command: string) => {
        if (command.startsWith('tail -c')) tailCmd = command;
        return fakeNekoLogExec('a\n')(command);
      },
    });
    await worker.fetch(
      new Request(LOGS_URL, {
        method: 'POST',
        body: JSON.stringify({ token: await mintToken(), maxLines: 10_000_000 }),
      }),
      { Sandbox: binding, SANDBOX_HMAC_SECRET: SECRET },
    );
    expect(tailCmd).toContain('tail -n 2000');
  });

  it('a caller-supplied `path` is ignored — the file read is always /tmp/neko.log', async () => {
    const seen: string[] = [];
    const { binding } = fakeSandboxNamespace({
      execResult: (command: string) => {
        seen.push(command);
        return fakeNekoLogExec('x\n')(command);
      },
    });
    const res = await worker.fetch(
      new Request(LOGS_URL, {
        method: 'POST',
        body: JSON.stringify({
          token: await mintToken(),
          path: '/etc/shadow',
          file: '/etc/shadow',
          maxLines: 5,
        }),
      }),
      { Sandbox: binding, SANDBOX_HMAC_SECRET: SECRET },
    );
    expect(res.status).toBe(200);
    expect((await res.json() as { path: string }).path).toBe('/tmp/neko.log');
    expect(seen.join('\n')).not.toContain('/etc/shadow');
    for (const cmd of seen) expect(cmd).toContain('/tmp/neko.log');
  });

  it('EZIL_NEKO_LOGS=off 404s before the handler and never execs', async () => {
    const { binding, calls } = fakeSandboxNamespace({});
    const res = await worker.fetch(
      new Request(LOGS_URL, {
        method: 'POST',
        body: JSON.stringify({ token: await mintToken() }),
      }),
      { Sandbox: binding, SANDBOX_HMAC_SECRET: SECRET, EZIL_NEKO_LOGS: 'off' },
    );
    expect(res.status).toBe(404);
    expect((await res.json() as { error: string }).error).toBe('neko_logs_disabled');
    expect(calls.exec).toBe(0);
  });

  it('is ON by default — an absent EZIL_NEKO_LOGS does not disable it (contract §2)', async () => {
    const { binding } = fakeSandboxNamespace({ execResult: fakeNekoLogExec('hello\n') });
    const res = await worker.fetch(
      new Request(LOGS_URL, {
        method: 'POST',
        body: JSON.stringify({ token: await mintToken() }),
      }),
      { Sandbox: binding, SANDBOX_HMAC_SECRET: SECRET },
    );
    expect(res.status).toBe(200);
  });

  it('GET is not routed — the surface is POST-only', async () => {
    const { binding, calls } = fakeSandboxNamespace({});
    const res = await worker.fetch(new Request(LOGS_URL, { method: 'GET' }), {
      Sandbox: binding,
      SANDBOX_HMAC_SECRET: SECRET,
    });
    expect(res.status).toBe(404);
    expect(calls.exec).toBe(0);
  });
});

describe('POST /sandbox/:name/restart is HMAC-gated the same way as DELETE/focus', () => {
  it('REJECTS an unsigned request with 401 and never calls the DO', async () => {
    const { binding, calls } = fakeSandboxNamespace({});
    const res = await worker.fetch(
      new Request(`https://api-desktop.ezil.org/sandbox/${SANDBOX_NAME}/restart`, { method: 'POST' }),
      { Sandbox: binding, SANDBOX_HMAC_SECRET: SECRET },
    );
    expect(res.status).toBe(401);
    expect(calls.restartDesktopStack.length).toBe(0);
  });

  it('rejects a token signed with the WRONG secret', async () => {
    const { binding, calls } = fakeSandboxNamespace({});
    const res = await worker.fetch(
      new Request(`https://api-desktop.ezil.org/sandbox/${SANDBOX_NAME}/restart`, {
        method: 'POST',
        headers: { authorization: `Bearer ${await mintToken('a-different-secret')}` },
      }),
      { Sandbox: binding, SANDBOX_HMAC_SECRET: SECRET },
    );
    expect(res.status).toBe(401);
    expect(calls.restartDesktopStack.length).toBe(0);
  });

  it('ACCEPTS a signed request via `Authorization: Bearer` and calls the DO exactly once', async () => {
    const { binding, calls } = fakeSandboxNamespace({});
    const res = await worker.fetch(
      new Request(`https://api-desktop.ezil.org/sandbox/${SANDBOX_NAME}/restart`, {
        method: 'POST',
        headers: { authorization: `Bearer ${await mintToken()}` },
      }),
      { Sandbox: binding, SANDBOX_HMAC_SECRET: SECRET },
    );
    expect(res.status).toBe(200);
    const body = (await res.json()) as Record<string, unknown>;
    expect(body.ok).toBe(true);
    expect(body.outcome).toBe('restarted');
    expect(calls.restartDesktopStack.length).toBe(1);
    expect(calls.restartDesktopStack[0].sandboxId).toBe(SANDBOX_NAME);
    // No explicit `?desktopMode=` — auto-detection is the DO's job, so the
    // route passes `undefined` through rather than guessing.
    expect(calls.restartDesktopStack[0].explicitMode).toBeUndefined();
  });

  it('ACCEPTS a signed request via `?token=` (the /preview-bootstrap precedent)', async () => {
    const { binding, calls } = fakeSandboxNamespace({});
    const token = encodeURIComponent(await mintToken());
    const res = await worker.fetch(
      new Request(`https://api-desktop.ezil.org/sandbox/${SANDBOX_NAME}/restart?token=${token}`, { method: 'POST' }),
      { Sandbox: binding, SANDBOX_HMAC_SECRET: SECRET },
    );
    expect(res.status).toBe(200);
    expect(calls.restartDesktopStack.length).toBe(1);
  });

  it('forwards an explicit `?desktopMode=` through to the DO', async () => {
    const { binding, calls } = fakeSandboxNamespace({});
    const res = await worker.fetch(
      new Request(`https://api-desktop.ezil.org/sandbox/${SANDBOX_NAME}/restart?desktopMode=neko`, {
        method: 'POST',
        headers: { authorization: `Bearer ${await mintToken()}` },
      }),
      { Sandbox: binding, SANDBOX_HMAC_SECRET: SECRET },
    );
    expect(res.status).toBe(200);
    expect(calls.restartDesktopStack[0].explicitMode).toBe('neko');
  });

  it('rejects an invalid `?desktopMode=` with a 400, before calling the DO', async () => {
    const { binding, calls } = fakeSandboxNamespace({});
    const res = await worker.fetch(
      new Request(`https://api-desktop.ezil.org/sandbox/${SANDBOX_NAME}/restart?desktopMode=bogus`, {
        method: 'POST',
        headers: { authorization: `Bearer ${await mintToken()}` },
      }),
      { Sandbox: binding, SANDBOX_HMAC_SECRET: SECRET },
    );
    expect(res.status).toBe(400);
    expect(calls.restartDesktopStack.length).toBe(0);
  });

  it('the kill switch (SANDBOX_RESTART=off) hard-disables the route with a 404, before auth runs', async () => {
    const { binding, calls } = fakeSandboxNamespace({});
    const res = await worker.fetch(
      new Request(`https://api-desktop.ezil.org/sandbox/${SANDBOX_NAME}/restart`, { method: 'POST' }),
      { Sandbox: binding, SANDBOX_HMAC_SECRET: SECRET, SANDBOX_RESTART: 'off' },
    );
    expect(res.status).toBe(404);
    expect(calls.restartDesktopStack.length).toBe(0);
  });

  it('still works keyless in local dev (no secret configured), unchanged', async () => {
    const { binding, calls } = fakeSandboxNamespace({});
    const res = await worker.fetch(
      new Request(`https://api-desktop.ezil.org/sandbox/${SANDBOX_NAME}/restart`, { method: 'POST' }),
      { Sandbox: binding },
    );
    expect(res.status).toBe(200);
    expect(calls.restartDesktopStack.length).toBe(1);
  });

  it('maps a `stop_timed_out` / `boot_failed` outcome to a 500 (fail loud, never a false 200)', async () => {
    const { binding, calls } = fakeSandboxNamespace({
      restartResult: {
        ok: false,
        mode: 'neko',
        outcome: 'stop_timed_out',
        wasRunning: true,
        stopConfirmed: false,
        bootOk: false,
        error: 'desktop_stack_did_not_stop_within_grace_period',
      },
    });
    const res = await worker.fetch(
      new Request(`https://api-desktop.ezil.org/sandbox/${SANDBOX_NAME}/restart`, {
        method: 'POST',
        headers: { authorization: `Bearer ${await mintToken()}` },
      }),
      { Sandbox: binding, SANDBOX_HMAC_SECRET: SECRET },
    );
    expect(res.status).toBe(500);
    const body = (await res.json()) as { ok: boolean; outcome: string };
    expect(body.ok).toBe(false);
    expect(body.outcome).toBe('stop_timed_out');
    expect(calls.restartDesktopStack.length).toBe(1);
  });

  it('maps an `unsupported_mode` outcome (Guacamole has no teardown trap) to a 400, not a 500', async () => {
    const { binding } = fakeSandboxNamespace({
      restartResult: {
        ok: false,
        mode: 'guacamole',
        outcome: 'unsupported_mode',
        wasRunning: false,
        stopConfirmed: false,
        bootOk: false,
        error: 'restart_not_supported_for_mode:guacamole',
      },
    });
    const res = await worker.fetch(
      new Request(`https://api-desktop.ezil.org/sandbox/${SANDBOX_NAME}/restart`, {
        method: 'POST',
        headers: { authorization: `Bearer ${await mintToken()}` },
      }),
      { Sandbox: binding, SANDBOX_HMAC_SECRET: SECRET },
    );
    expect(res.status).toBe(400);
    const body = (await res.json()) as { outcome: string };
    expect(body.outcome).toBe('unsupported_mode');
  });

  it('never calls terminateSandbox or destroy — restart must never tear down the container', async () => {
    const { binding, calls } = fakeSandboxNamespace({});
    await worker.fetch(
      new Request(`https://api-desktop.ezil.org/sandbox/${SANDBOX_NAME}/restart`, {
        method: 'POST',
        headers: { authorization: `Bearer ${await mintToken()}` },
      }),
      { Sandbox: binding, SANDBOX_HMAC_SECRET: SECRET },
    );
    expect(calls.terminateSandbox).toBe(0);
    expect(calls.destroy).toBe(0);
  });
});

// ── POST /sandbox/preview: boot-time screen sizing (NEKO_SCREEN) ────────────
//
// The whole Tier-1 fix is one environment variable on the container's launcher
// process. So these tests read `calls.startProcess[0].env` — the actual boot
// env — and nothing else. There is deliberately no test asserting that
// `index.ts` contains the string `NEKO_SCREEN`: this repo has already shipped a
// guard that asserted the text someone typed rather than what it did.

describe('POST /sandbox/preview: NEKO_SCREEN boot env', () => {
  async function preview(body: Record<string, unknown>, binding: unknown) {
    return worker.fetch(
      new Request('https://api-desktop.ezil.org/sandbox/preview', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          token: await mintToken(),
          projectId: 'proj-1',
          userId: 'user-1',
          desktopMode: 'neko',
          ...body,
        }),
      }),
      { Sandbox: binding, SANDBOX_WORKSPACE_R2_BUCKET: {}, SANDBOX_HMAC_SECRET: SECRET },
    );
  }

  it('🔴 does NOT set NEKO_SCREEN when the caller asks for nothing (an old bundle must be unaffected)', async () => {
    const { binding, calls } = fakeSandboxNamespace({ exposePort: () => true });
    await preview({}, binding);
    expect(calls.startProcess.length).toBe(1);
    expect('NEKO_SCREEN' in calls.startProcess[0]!.env).toBe(false);
  });

  it('sets NEKO_SCREEN=<W>x<H>x24 for an in-table portrait request', async () => {
    const { binding, calls } = fakeSandboxNamespace({ exposePort: () => true });
    await preview({ screen: { width: 1080, height: 1920 } }, binding);
    expect(calls.startProcess[0]!.env.NEKO_SCREEN).toBe('1080x1920x24');
  });

  it('sets NEKO_SCREEN for every entry in the table, and for no other value', async () => {
    for (const mode of SCREEN_MODES) {
      const { binding, calls } = fakeSandboxNamespace({ exposePort: () => true });
      await preview({ screen: { width: mode.width, height: mode.height } }, binding);
      expect(`${mode.width}x${mode.height} -> ${calls.startProcess[0]!.env.NEKO_SCREEN}`).toBe(
        `${mode.width}x${mode.height} -> ${mode.width}x${mode.height}x24`,
      );
    }
  });

  it('🔴 leaves NEKO_SCREEN unset for a hostile or malformed screen, rather than 400ing the whole boot', async () => {
    // The rule is "behaves exactly as today", not "fails loudly": a caller
    // whose measurement went wrong must still get a working desktop.
    for (const screen of [
      { width: '1080x1920x24; rm -rf /', height: 1920 },
      { width: '1080', height: '1920' },
      { width: 1080.5, height: 1920 },
      { width: 1170, height: 2532 }, // plausible, but not an advertised mode
      { width: 999999, height: 999999 },
      'portrait',
      null,
      [1080, 1920],
    ]) {
      const { binding, calls } = fakeSandboxNamespace({ exposePort: () => true });
      const res = await preview({ screen }, binding);
      expect(`${JSON.stringify(screen)} -> ${res.status}`).toBe(`${JSON.stringify(screen)} -> 200`);
      expect(`${JSON.stringify(screen)} -> ${calls.startProcess[0]!.env.NEKO_SCREEN}`).toBe(
        `${JSON.stringify(screen)} -> undefined`,
      );
    }
  });

  it('🔴 every NEKO_SCREEN this route can produce matches /^\\d+x\\d+x24$/', async () => {
    // The property that matters on a path ending at `Xvfb -screen 0 "$NEKO_SCREEN"`.
    for (const mode of SCREEN_MODES) {
      const { binding, calls } = fakeSandboxNamespace({ exposePort: () => true });
      await preview({ screen: { width: mode.width, height: mode.height } }, binding);
      expect(calls.startProcess[0]!.env.NEKO_SCREEN).toMatch(/^\d+x\d+x24$/);
    }
  });

  it('does not disturb the neko credential env it sits alongside', async () => {
    const { binding, calls } = fakeSandboxNamespace({ exposePort: () => true });
    await preview({ screen: { width: 720, height: 1280 } }, binding);
    const env = calls.startProcess[0]!.env;
    expect(env.NEKO_SCREEN).toBe('720x1280x24');
    for (const key of [
      'NEKO_MEMBER_MULTIUSER_USER_PASSWORD',
      'NEKO_MEMBER_MULTIUSER_ADMIN_PASSWORD',
      'NEKO_PASSWORD',
      'NEKO_PASSWORD_ADMIN',
      'DESKTOP_MODE',
    ]) {
      expect(`${key} present: ${typeof env[key] === 'string' && env[key] !== ''}`).toBe(`${key} present: true`);
    }
  });

  it('never sets NEKO_SCREEN in guacamole mode (there is no neko desktop to size)', async () => {
    const { binding, calls } = fakeSandboxNamespace({ exposePort: () => true });
    await preview({ desktopMode: 'guacamole', screen: { width: 1080, height: 1920 } }, binding);
    expect('NEKO_SCREEN' in calls.startProcess[0]!.env).toBe(false);
  });
});

// ── POST /sandbox/preview hands back ready-to-embed bridge URLs ─────────────
//
// Exercised through the REAL route table with a container fake complete enough
// for `ensureDesktop` to run to completion, rather than by asserting on the
// source text of `handlePreview` — the whole point of the field is that a
// caller can navigate straight to it, and only a real response proves the
// composed URL is well-formed.

describe('POST /sandbox/preview returns appPreviewUrl + codePreviewUrl', () => {
  async function preview(env: Record<string, unknown>, binding: unknown) {
    const res = await worker.fetch(
      new Request('https://api-desktop.ezil.org/sandbox/preview', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          token: await mintToken(),
          projectId: 'proj-1',
          userId: 'user-1',
          desktopMode: 'neko',
        }),
      }),
      { Sandbox: binding, SANDBOX_WORKSPACE_R2_BUCKET: {}, SANDBOX_HMAC_SECRET: SECRET, ...env },
    );
    return { res, body: (await res.json()) as Record<string, unknown> };
  }

  it('exposes 3002/app AND 8443/code and returns a bootstrap URL for each', async () => {
    const { binding, calls } = fakeSandboxNamespace({ exposePort: () => true });
    const { res, body } = await preview({}, binding);

    expect(res.status).toBe(200);
    expect(body.ok).toBe(true);

    // Both bridge ports were actually exposed, with the tokens the routes bind.
    const exposures = calls.exposePort.map((e) => `${e.port}/${e.token}`);
    expect(exposures).toContain('3002/app');
    expect(exposures).toContain('8443/code');

    const appPreviewUrl = new URL(String(body.appPreviewUrl));
    const codePreviewUrl = new URL(String(body.codePreviewUrl));
    expect(/^3002-[a-zA-Z0-9-]+-app\.ezil\.org$/.test(appPreviewUrl.hostname)).toBe(true);
    expect(/^8443-[a-zA-Z0-9-]+-code\.ezil\.org$/.test(codePreviewUrl.hostname)).toBe(true);
    for (const u of [appPreviewUrl, codePreviewUrl]) {
      expect(u.protocol).toBe('https:');
      expect(u.pathname).toBe('/preview-bootstrap');
      expect(u.searchParams.get('token')).toMatch(/^t=\d+,v1=[0-9a-f]+$/);
    }
  });

  it('the returned URL is one the bridge host itself accepts (round trip)', async () => {
    // The strongest available check short of a live container: take the URL
    // `/sandbox/preview` handed back and feed it to `fetch()` again. A wrong
    // secret, a wrong sandboxId binding, or a malformed hostname all fail here
    // and cannot be papered over by a source-text assertion.
    const { binding } = fakeSandboxNamespace({ exposePort: () => true });
    const { body } = await preview({}, binding);

    for (const field of ['appPreviewUrl', 'codePreviewUrl'] as const) {
      const res = await worker.fetch(new Request(String(body[field])), {
        Sandbox: binding, SANDBOX_WORKSPACE_R2_BUCKET: {},
        SANDBOX_HMAC_SECRET: SECRET,
      });
      expect(`${field} -> ${res.status}`).toBe(`${field} -> 302`);
      expect(res.headers.get('set-cookie')).toContain('Partitioned');
      expect(res.headers.get('location')).toContain('ezil_pv=');
    }
  });

  it('🔴 still returns both URLs on a WARM call (desktop already exposed)', async () => {
    // The second and every subsequent /sandbox/preview for a project takes
    // ensureDesktop's already-exposed fast path, which skips re-exposure. If
    // that path reports the bridge ports as not-exposed, the URLs go null and
    // the shell gets a working window on the first open of a project and an
    // empty one forever after — a 200 with no error anywhere. `getExposedPorts`
    // is the authority and is already fetched on that path.
    const host = 'ezil.org';
    const id = 'guac-warmwarmwarmwarm-poolpoolpoolpool';
    const { binding, calls } = fakeSandboxNamespace({
      exposedPorts: [
        { port: 8181, url: `https://8181-${id}-nekodesktop.${host}`, status: 'open' },
        { port: 3002, url: `https://3002-${id}-app.${host}`, status: 'open' },
        { port: 8443, url: `https://8443-${id}-code.${host}`, status: 'open' },
      ],
    });
    const { res, body } = await preview({}, binding);

    expect(res.status).toBe(200);
    // Fast path really was taken: nothing was re-exposed.
    expect(calls.exposePort).toHaveLength(0);
    expect(String(body.appPreviewUrl)).toContain(`3002-${id}-app.${host}/preview-bootstrap?token=`);
    expect(String(body.codePreviewUrl)).toContain(`8443-${id}-code.${host}/preview-bootstrap?token=`);
    expect((body.codePreviewExpose as { attempted: boolean; exposed: boolean }).attempted).toBe(false);
    expect((body.codePreviewExpose as { attempted: boolean; exposed: boolean }).exposed).toBe(true);
  });

  it('is null (never absent) when the port could not be exposed', async () => {
    // Desktop port (8181) still exposes; the two bridge ports throw, which is
    // exactly the shape of the original port-3000 reservation bug. The preview
    // response must still be a 200 — the desktop itself is up.
    const { binding } = fakeSandboxNamespace({ exposePort: (port) => port === 8181 });
    const { res, body } = await preview({}, binding);
    expect(res.status).toBe(200);
    expect('appPreviewUrl' in body).toBe(true);
    expect('codePreviewUrl' in body).toBe(true);
    expect(body.appPreviewUrl).toBeNull();
    expect(body.codePreviewUrl).toBeNull();
    // …and the failure is surfaced, not swallowed.
    expect((body.codePreviewExpose as { attempted: boolean; exposed: boolean }).attempted).toBe(true);
    expect((body.codePreviewExpose as { attempted: boolean; exposed: boolean }).exposed).toBe(false);
  });
});

describe('preview hostname isolation', () => {
  const stagingEnv = {
    SANDBOX_PREVIEW_ZONE_ROOT: 'ezil.work',
    SANDBOX_DEFAULT_DESKTOP_MODE: 'neko',
    SANDBOX_HMAC_SECRET: SECRET,
    // Preview readiness now requires durable workspace storage (final checkpoint).
    SANDBOX_WORKSPACE_R2_BUCKET: {},
  };

  for (const { origin, root, env } of [
    { origin: 'https://api-desktop.ezil.org', root: 'ezil.org', env: {} },
    { origin: 'https://api-desktop-staging.ezil.work', root: 'ezil.work', env: stagingEnv },
  ]) {
    for (const mode of ['neko', 'guacamole']) {
      it(`${mode} preview on ${origin} uses one wildcard TLS label`, async () => {
        const { binding, calls } = fakeSandboxNamespace({ exposePort: () => true });
        const workerEnv = { Sandbox: binding, SANDBOX_HMAC_SECRET: SECRET, SANDBOX_WORKSPACE_R2_BUCKET: {}, ...env };
        const res = await worker.fetch(new Request(`${origin}/sandbox/preview`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ token: await mintToken(), projectId: 'proj-1', userId: 'user-1', desktopMode: mode }),
        }), workerEnv);
        expect(res.status).toBe(200);
        const body = await res.json() as Record<string, unknown>;
        expect(body.ok).toBe(true);
        expect(calls.getExposedPortHosts).toEqual([root]);
        expect(calls.exposePort.length).toBeGreaterThan(0);
        for (const exposure of calls.exposePort) expect(exposure.hostname).toBe(root);
        const fields = mode === 'neko' ? ['guacamoleUrl', 'appPreviewUrl', 'codePreviewUrl'] : ['guacamoleUrl'];
        for (const field of fields) {
          const url = new URL(String(body[field]));
          expect(url.hostname.endsWith(`.${root}`)).toBe(true);
          const label = url.hostname.slice(0, -(root.length + 1));
          expect(label).toMatch(/^[a-z0-9-]+$/);
          expect(label.length).toBeLessThanOrEqual(63);
          if (field !== 'guacamoleUrl') {
            const bootstrap = await worker.fetch(new Request(url), workerEnv);
            expect(bootstrap.status).toBe(302);
            expect(bootstrap.headers.get('set-cookie')).toContain('Partitioned');
          }
        }
      });
    }

    it(`status and restart on ${origin} use the same preview root`, async () => {
      const { binding, calls } = fakeSandboxNamespace({});
      const workerEnv = { Sandbox: binding, SANDBOX_HMAC_SECRET: SECRET, SANDBOX_WORKSPACE_R2_BUCKET: {}, ...env };
      const status = await worker.fetch(new Request(`${origin}/sandbox/${SANDBOX_NAME}/status`), workerEnv);
      expect(status.status).toBe(200);
      expect(calls.getExposedPortHosts).toEqual([root]);
      const restart = await worker.fetch(new Request(`${origin}/sandbox/${SANDBOX_NAME}/restart`, {
        method: 'POST', headers: { authorization: `Bearer ${await mintToken()}` },
      }), workerEnv);
      expect(restart.status).toBe(200);
      expect(calls.restartDesktopStack[0].hostname).toBe(root);
    });
  }

  it('uses the staging root for warm preview discovery without exposing ports again', async () => {
    const { binding, calls } = fakeSandboxNamespace({
      exposedPorts: [
        { port: 8181, url: `https://8181-${SANDBOX_NAME}-nekodesktop.ezil.work`, status: 'open' },
        { port: 3002, url: `https://3002-${SANDBOX_NAME}-app.ezil.work`, status: 'open' },
        { port: 8443, url: `https://8443-${SANDBOX_NAME}-code.ezil.work`, status: 'open' },
      ],
    });
    const res = await worker.fetch(new Request('https://api-desktop-staging.ezil.work/sandbox/preview', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ token: await mintToken(), projectId: 'proj-1', userId: 'user-1' }),
    }), { Sandbox: binding, ...stagingEnv });
    expect(res.status).toBe(200);
    const body = await res.json() as Record<string, unknown>;
    expect(body.mode).toBe('neko');
    expect(calls.getExposedPortHosts).toEqual(['ezil.work']);
    expect(calls.exposePort).toHaveLength(0);
    for (const field of ['guacamoleUrl', 'appPreviewUrl', 'codePreviewUrl']) {
      expect(new URL(String(body[field])).hostname.endsWith('.ezil.work')).toBe(true);
    }
  });

  it('rejects foreign API, bridge and desktop hosts before opening any sandbox', async () => {
    const binding = new Proxy({}, { get() { throw new Error('must not access the namespace'); } });
    for (const host of [
      'api-desktop.ezil.org', `3002-${SANDBOX_NAME}-app.ezil.org`,
      `8443-${SANDBOX_NAME}-code.ezil.org`, `8181-${SANDBOX_NAME}-nekodesktop.ezil.org`,
      'ezil.work.attacker.invalid', 'notezil.work',
    ]) {
      const res = await worker.fetch(new Request(`https://${host}/sandbox/${SANDBOX_NAME}/status`), {
        Sandbox: binding, ...stagingEnv,
      });
      expect(res.status).toBe(421);
      expect(await res.json()).toEqual({ ok: false, error: 'preview_hostname_outside_zone' });
    }
  });

  it('rejects unapproved or nested preview roots before opening a sandbox', async () => {
    const binding = new Proxy({}, { get() { throw new Error('must not access the namespace'); } });
    for (const root of ['', 'api-desktop-staging.ezil.work', '*.ezil.work', 'https://ezil.work',
      'ezil.work:443', 'ezil.work/', 'ezil.work.', 'worker.workers.dev', 'attacker.invalid']) {
      const res = await worker.fetch(new Request('https://api-desktop-staging.ezil.work/health'), {
        Sandbox: binding, SANDBOX_PREVIEW_ZONE_ROOT: root,
      });
      expect(res.status).toBe(500);
      expect(await res.json()).toEqual({ ok: false, error: 'invalid_preview_zone_root' });
    }
  });

  it('retains workers.dev health diagnostics but refuses staging API calls there', async () => {
    const binding = new Proxy({}, { get() { throw new Error('must not access the namespace'); } });
    const origin = 'https://ezil-os-worker-staging.example.workers.dev';
    const workerEnv = { Sandbox: binding, ...stagingEnv };
    expect((await worker.fetch(new Request(`${origin}/health`), workerEnv)).status).toBe(200);
    expect((await worker.fetch(new Request(`${origin}/sandbox/preview`, { method: 'POST' }), workerEnv)).status).toBe(421);
  });

  it('preserves localhost/IP and port normalization for local development', async () => {
    for (const [host, normalized] of [['localhost:8787', 'localhost:8787'], ['127.0.0.1:8787', 'localhost:8787'],
      ['0.0.0.0:8787', 'localhost:8787'], ['api-desktop-staging.ezil.work:8787', 'ezil.work:8787']]) {
      const { binding, calls } = fakeSandboxNamespace({});
      const res = await worker.fetch(new Request(`http://${host}/sandbox/${SANDBOX_NAME}/status`), {
        Sandbox: binding, ...stagingEnv,
      });
      expect(res.status).toBe(200);
      expect(calls.getExposedPortHosts).toEqual([normalized]);
    }
  });
});

// ── z2-mint-latency: pre-handoff flush must not block a WARM response ───────
//
// Measured live against an already-running production container (see
// scratchpad report), the pre-handoff `flushWorkspaceNow()` RPC alone cost
// 441-754ms on a warm `/sandbox/preview` call, paid synchronously before the
// response even though the response has no dependency on it (it hands back a
// streaming-desktop URL; the flush only pushes local files TO R2 for
// durability). It is now handed to `ctx.waitUntil()` when available — same
// contract `spoolTelemetry()` already uses — with an inline `await` fallback
// preserved for any caller with no `ExecutionContext` (so a dropped flush
// stays impossible, only its position relative to the response changes).
//
// Both directions are proven with a CONTROLLABLE flush (a promise the test
// resolves by hand) rather than a timer, so there is no flakiness window:
//   - with ctx: the response promise must settle on its own, `deferred.resolve()`
//     is called strictly AFTER awaiting it — if the code regressed to an
//     inline `await`, this test would time out, not merely mis-assert.
//   - without ctx: the response promise must NOT have settled ahead of a
//     Promise.resolve() sentinel, proving it is still gated on the flush.
describe('POST /sandbox/preview: final checkpoint gates readiness', () => {
  for (const withContext of [true, false]) {
    it(`waits for the checkpoint with ExecutionContext=${withContext}`, async () => {
      let release!: () => void, entered!: () => void;
      const gate = new Promise<void>(r => { release = r; });
      const started = new Promise<void>(r => { entered = r; });
      const order: string[] = [];
      const { binding, calls } = fakeSandboxNamespace({
        exposedPorts: [{ port: 8181, url: 'https://8181-test-nekodesktop.ezil.org', status: 'open' }],
        flushWorkspaceNow: async () => { entered(); await gate; order.push('flush'); return { ok: true }; },
      });
      const ctx = withContext ? { waitUntil: () => {} } as unknown as ExecutionContext : undefined;
      const response = worker.fetch(new Request('https://api-desktop.ezil.org/sandbox/preview', {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ token: await mintToken(), projectId: 'proj-1', userId: 'user-1', desktopMode: 'neko' }),
      }), { Sandbox: binding, SANDBOX_WORKSPACE_R2_BUCKET: {}, SANDBOX_HMAC_SECRET: SECRET }, ctx)
        .then(res => { order.push('response'); return res; });
      await started;
      expect(order).toEqual([]);
      release();
      expect((await response).status).toBe(200);
      expect(order).toEqual(['flush', 'response']);
      expect(calls.flushWorkspaceNow).toBe(1);
    });
  }
  for (const throws of [true, false]) {
    it(`refuses readiness on checkpoint ${throws ? 'exception' : 'failure'}`, async () => {
      const { binding } = fakeSandboxNamespace({
        exposedPorts: [{ port: 8181, url: 'https://8181-test-nekodesktop.ezil.org', status: 'open' }],
        flushWorkspaceNow: async () => { if (throws) throw new Error('private file contents'); return { ok: false }; },
      });
      const res = await worker.fetch(new Request('https://api-desktop.ezil.org/sandbox/preview', {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ token: await mintToken(), projectId: 'proj-1', userId: 'user-1', desktopMode: 'neko' }),
      }), { Sandbox: binding, SANDBOX_WORKSPACE_R2_BUCKET: {}, SANDBOX_HMAC_SECRET: SECRET });
      expect(res.status).toBe(503);
      expect(await res.json()).toEqual({ ok: false, error: 'workspace_checkpoint_failed' });
    });
  }
});

// ── Telemetry: boot phase/outcome data reaches the R2 spool ─────────────────
//
// Before this, `proc.getLogs()` was read only on the FAILURE path inside
// `ensureDesktop`, and nowhere durable at all — a healthy boot's own
// container-emitted phase timings were invisible everywhere except a live
// `wrangler tail`. This proves the fix end to end through the REAL route
// table: a fake R2 bucket stands in for `TELEMETRY_R2_BUCKET`, and the fake
// container's `exec()` answers the boot-telemetry drain command
// (`ezil-telemetry.ndjson`) with canned NDJSON — see `fakeSandboxNamespace`'s
// `containerTelemetryNdjson` option.
describe('telemetry: boot phase/outcome data reaches the R2 spool on a SUCCESSFUL boot', () => {
  function fakeTelemetryBucket(): { bucket: unknown; puts: Array<{ key: string; body: string }> } {
    const puts: Array<{ key: string; body: string }> = [];
    return {
      puts,
      bucket: {
        put: async (key: string, body: string) => {
          puts.push({ key, body });
          return {};
        },
      },
    };
  }

  const CONTAINER_NDJSON = [
    '{"eventClass":"boot_phase","source":"container","site":"xvfb","code":"ok","outcome":"ok","durationMs":210}',
    '{"eventClass":"boot_summary","source":"container","site":"ready","code":"ok","outcome":"ok","durationMs":5900}',
  ].join('\n');

  async function preview(env: Record<string, unknown>, binding: unknown) {
    const res = await worker.fetch(
      new Request('https://api-desktop.ezil.org/sandbox/preview', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          token: await mintToken(),
          projectId: 'proj-telemetry',
          userId: 'user-telemetry',
          desktopMode: 'neko',
        }),
      }),
      { Sandbox: binding, SANDBOX_WORKSPACE_R2_BUCKET: {}, SANDBOX_HMAC_SECRET: SECRET, ...env },
    );
    return { res, body: (await res.json()) as Record<string, unknown> };
  }

  it('spools ONE ndjson object containing the worker boot_summary AND the container-emitted lines', async () => {
    const { binding } = fakeSandboxNamespace({ exposePort: () => true, containerTelemetryNdjson: CONTAINER_NDJSON });
    const { bucket, puts } = fakeTelemetryBucket();
    const { res, body } = await preview({ TELEMETRY_R2_BUCKET: bucket }, binding);

    expect(res.status).toBe(200);
    expect(body.ok).toBe(true);

    expect(puts).toHaveLength(1);
    const lines = puts[0].body.split('\n').map((l) => JSON.parse(l) as Record<string, unknown>);
    // The Worker's own boot_summary (sandbox.preview.desktop_ready, ok).
    expect(lines.some((l) => l.eventClass === 'boot_summary' && l.source === 'worker' && l.outcome === 'ok')).toBe(
      true,
    );
    // The container's own two lines, drained via the exec() fake.
    expect(lines.some((l) => l.source === 'container' && l.site === 'xvfb')).toBe(true);
    expect(lines.some((l) => l.source === 'container' && l.eventClass === 'boot_summary' && l.site === 'ready')).toBe(
      true,
    );
    // Every row is correlated to THIS request, joinable across worker+container.
    const correlationId = body.correlationId as string;
    expect(correlationId).toBeTruthy();
    expect(lines.every((l) => l.correlationId === correlationId)).toBe(true);
    // Keyed by that same correlation id (design doc §4.1's v1/dt=/hh=/ layout).
    expect(puts[0].key).toContain(`/${correlationId}.ndjson`);
    expect(puts[0].key.startsWith('v1/dt=')).toBe(true);
  });

  it('is a silent no-op when TELEMETRY_R2_BUCKET is not configured — never fails the preview', async () => {
    const { binding } = fakeSandboxNamespace({ exposePort: () => true, containerTelemetryNdjson: CONTAINER_NDJSON });
    const { res, body } = await preview({}, binding);
    expect(res.status).toBe(200);
    expect(body.ok).toBe(true);
    // No bucket binding at all — nothing to assert on except that this didn't throw.
  });

  it('still spools the worker boot_summary even with NO container telemetry present (older image)', async () => {
    const { binding } = fakeSandboxNamespace({ exposePort: () => true }); // no containerTelemetryNdjson
    const { bucket, puts } = fakeTelemetryBucket();
    const { res } = await preview({ TELEMETRY_R2_BUCKET: bucket }, binding);
    expect(res.status).toBe(200);
    expect(puts).toHaveLength(1);
    const lines = puts[0].body.split('\n').map((l) => JSON.parse(l) as Record<string, unknown>);
    expect(lines.every((l) => l.source === 'worker')).toBe(true);
    expect(lines.some((l) => l.eventClass === 'boot_summary')).toBe(true);
  });
});

// ── POST /telemetry/drain + /telemetry/ack ──────────────────────────────────
//
// `spoolTelemetry()` above has been PUTting to `TELEMETRY_R2_BUCKET` all
// along; before this, nothing ever read it back — `worker/src/telemetry.ts`'s
// own "KNOWN GAP" doc comment says so outright. These prove the missing last
// hop through the REAL route table: same shared-HMAC envelope as
// `/focus`/`/restart`/`DELETE /sandbox/:name`, same kill-switch vocabulary.
describe('POST /telemetry/drain + /telemetry/ack are HMAC-gated and read/delete only the v1/ spool prefix', () => {
  function fakeSpoolBucket(seed: Record<string, string> = {}) {
    const store = new Map<string, string>(Object.entries(seed));
    const deletedKeys: string[] = [];
    const bucket = {
      list: async ({ prefix, cursor, limit }: { prefix: string; cursor?: string; limit?: number }) => {
        const keys = [...store.keys()].filter((k) => k.startsWith(prefix)).sort();
        const startIdx = cursor ? keys.indexOf(cursor) + 1 : 0;
        const page = keys.slice(startIdx, startIdx + (limit ?? 200));
        const truncated = startIdx + page.length < keys.length;
        return {
          objects: page.map((key) => ({ key })),
          truncated,
          cursor: truncated ? page[page.length - 1] : undefined,
        };
      },
      get: async (key: string) => {
        const body = store.get(key);
        if (body === undefined) return null;
        return { text: async () => body };
      },
      delete: async (keys: string | string[]) => {
        for (const k of Array.isArray(keys) ? keys : [keys]) {
          store.delete(k);
          deletedKeys.push(k);
        }
      },
    };
    return { bucket, store, deletedKeys };
  }

  it('REJECTS an unsigned /telemetry/drain request with 401', async () => {
    const { bucket } = fakeSpoolBucket();
    const res = await worker.fetch(
      new Request('https://api-desktop.ezil.org/telemetry/drain', { method: 'POST', body: '{}' }),
      { TELEMETRY_R2_BUCKET: bucket, SANDBOX_HMAC_SECRET: SECRET },
    );
    expect(res.status).toBe(401);
  });

  it('a signed drain lists+reads back the spooled objects, one page, cursor+truncated reported honestly', async () => {
    const { bucket } = fakeSpoolBucket({
      'v1/dt=2026-08-03/hh=14/a.ndjson': '{"eventClass":"boot_summary","source":"worker","site":"x","code":"ok","outcome":"ok","eventId":"e1","schemaVersion":1,"occurredAt":"2026-08-03T14:00:00.000Z"}',
      'v1/dt=2026-08-03/hh=14/b.ndjson': '{"eventClass":"boot_phase","source":"container","site":"y","code":"ok","outcome":"ok","eventId":"e2","schemaVersion":1,"occurredAt":"2026-08-03T14:00:00.000Z"}',
    });
    const res = await worker.fetch(
      new Request('https://api-desktop.ezil.org/telemetry/drain', {
        method: 'POST',
        headers: { authorization: `Bearer ${await mintToken()}` },
        body: JSON.stringify({}),
      }),
      { TELEMETRY_R2_BUCKET: bucket, SANDBOX_HMAC_SECRET: SECRET },
    );
    expect(res.status).toBe(200);
    const body = (await res.json()) as { ok: boolean; objects: { key: string; body: string }[]; truncated: boolean };
    expect(body.ok).toBe(true);
    expect(body.objects).toHaveLength(2);
    expect(body.objects.map((o) => o.key).sort()).toEqual([
      'v1/dt=2026-08-03/hh=14/a.ndjson',
      'v1/dt=2026-08-03/hh=14/b.ndjson',
    ]);
    expect(body.truncated).toBe(false);
  });

  it('respects a caller-requested `limit`, paginating via `cursor`', async () => {
    const { bucket } = fakeSpoolBucket({
      'v1/a.ndjson': 'line-a',
      'v1/b.ndjson': 'line-b',
      'v1/c.ndjson': 'line-c',
    });
    const res1 = await worker.fetch(
      new Request('https://api-desktop.ezil.org/telemetry/drain', {
        method: 'POST',
        headers: { authorization: `Bearer ${await mintToken()}` },
        body: JSON.stringify({ limit: 2 }),
      }),
      { TELEMETRY_R2_BUCKET: bucket, SANDBOX_HMAC_SECRET: SECRET },
    );
    const body1 = (await res1.json()) as { objects: { key: string }[]; truncated: boolean; cursor?: string };
    expect(body1.objects).toHaveLength(2);
    expect(body1.truncated).toBe(true);
    expect(body1.cursor).toBeTruthy();

    const res2 = await worker.fetch(
      new Request('https://api-desktop.ezil.org/telemetry/drain', {
        method: 'POST',
        headers: { authorization: `Bearer ${await mintToken()}` },
        body: JSON.stringify({ limit: 2, cursor: body1.cursor }),
      }),
      { TELEMETRY_R2_BUCKET: bucket, SANDBOX_HMAC_SECRET: SECRET },
    );
    const body2 = (await res2.json()) as { objects: { key: string }[]; truncated: boolean };
    expect(body2.objects).toHaveLength(1);
    expect(body2.truncated).toBe(false);
  });

  it('🔴 a caller-requested limit above 200 is clamped, never honoured as-is', async () => {
    const seed: Record<string, string> = {};
    for (let i = 0; i < 5; i++) seed[`v1/k${i}.ndjson`] = 'x';
    const { bucket } = fakeSpoolBucket(seed);
    let seenLimit: number | undefined;
    const originalList = bucket.list;
    bucket.list = async (opts: { limit?: number }) => {
      seenLimit = opts.limit;
      return originalList(opts as { prefix: string; cursor?: string; limit?: number });
    };
    await worker.fetch(
      new Request('https://api-desktop.ezil.org/telemetry/drain', {
        method: 'POST',
        headers: { authorization: `Bearer ${await mintToken()}` },
        body: JSON.stringify({ limit: 999_999 }),
      }),
      { TELEMETRY_R2_BUCKET: bucket, SANDBOX_HMAC_SECRET: SECRET },
    );
    expect(seenLimit).toBe(200);
  });

  it('the kill switch (SANDBOX_TELEMETRY_DRAIN=off) hard-disables /telemetry/drain with a 404, before auth runs', async () => {
    const { bucket } = fakeSpoolBucket();
    const res = await worker.fetch(
      new Request('https://api-desktop.ezil.org/telemetry/drain', {
        method: 'POST',
        headers: { authorization: `Bearer ${await mintToken()}` },
        body: '{}',
      }),
      { TELEMETRY_R2_BUCKET: bucket, SANDBOX_HMAC_SECRET: SECRET, SANDBOX_TELEMETRY_DRAIN: 'off' },
    );
    expect(res.status).toBe(404);
  });

  it('is a clean 500 (never a false ok:true) when TELEMETRY_R2_BUCKET is not configured', async () => {
    const res = await worker.fetch(
      new Request('https://api-desktop.ezil.org/telemetry/drain', {
        method: 'POST',
        headers: { authorization: `Bearer ${await mintToken()}` },
        body: '{}',
      }),
      { SANDBOX_HMAC_SECRET: SECRET },
    );
    expect(res.status).toBe(500);
    const parsed = (await res.json()) as { ok: boolean };
    expect(parsed.ok).toBe(false);
  });

  it('REJECTS an unsigned /telemetry/ack request with 401 and deletes nothing', async () => {
    const { bucket, store } = fakeSpoolBucket({ 'v1/a.ndjson': 'x' });
    const res = await worker.fetch(
      new Request('https://api-desktop.ezil.org/telemetry/ack', {
        method: 'POST',
        body: JSON.stringify({ keys: ['v1/a.ndjson'] }),
      }),
      { TELEMETRY_R2_BUCKET: bucket, SANDBOX_HMAC_SECRET: SECRET },
    );
    expect(res.status).toBe(401);
    expect(store.has('v1/a.ndjson')).toBe(true);
  });

  it('a signed ack deletes exactly the given keys', async () => {
    const { bucket, store, deletedKeys } = fakeSpoolBucket({
      'v1/a.ndjson': 'x',
      'v1/b.ndjson': 'y',
    });
    const res = await worker.fetch(
      new Request('https://api-desktop.ezil.org/telemetry/ack', {
        method: 'POST',
        headers: { authorization: `Bearer ${await mintToken()}` },
        body: JSON.stringify({ keys: ['v1/a.ndjson'] }),
      }),
      { TELEMETRY_R2_BUCKET: bucket, SANDBOX_HMAC_SECRET: SECRET },
    );
    expect(res.status).toBe(200);
    const body = (await res.json()) as { ok: boolean; deleted: number };
    expect(body.ok).toBe(true);
    expect(body.deleted).toBe(1);
    expect(store.has('v1/a.ndjson')).toBe(false);
    expect(store.has('v1/b.ndjson')).toBe(true);
    expect(deletedKeys).toEqual(['v1/a.ndjson']);
  });

  it('🔴 REJECTS a key outside the v1/ spool prefix, even properly signed — never a delete-anything primitive', async () => {
    const { bucket, deletedKeys } = fakeSpoolBucket({ 'v1/a.ndjson': 'x' });
    const res = await worker.fetch(
      new Request('https://api-desktop.ezil.org/telemetry/ack', {
        method: 'POST',
        headers: { authorization: `Bearer ${await mintToken()}` },
        body: JSON.stringify({ keys: ['some-other-object.json', '../v1/a.ndjson'] }),
      }),
      { TELEMETRY_R2_BUCKET: bucket, SANDBOX_HMAC_SECRET: SECRET },
    );
    expect(res.status).toBe(200);
    const body = (await res.json()) as { ok: boolean; deleted: number };
    expect(body.deleted).toBe(0);
    expect(deletedKeys).toEqual([]);
  });

  it('the kill switch (SANDBOX_TELEMETRY_DRAIN=off) hard-disables /telemetry/ack with a 404 too', async () => {
    const { bucket, store } = fakeSpoolBucket({ 'v1/a.ndjson': 'x' });
    const res = await worker.fetch(
      new Request('https://api-desktop.ezil.org/telemetry/ack', {
        method: 'POST',
        headers: { authorization: `Bearer ${await mintToken()}` },
        body: JSON.stringify({ keys: ['v1/a.ndjson'] }),
      }),
      { TELEMETRY_R2_BUCKET: bucket, SANDBOX_HMAC_SECRET: SECRET, SANDBOX_TELEMETRY_DRAIN: 'off' },
    );
    expect(res.status).toBe(404);
    expect(store.has('v1/a.ndjson')).toBe(true);
  });
});

// ── code-server bridge host, whole journey through the REAL route table ─────
//
// The failure this block exists to catch: code-server is launched with
// `--auth none` and no proxy base-path, so it emits ROOT-ABSOLUTE asset URLs
// and opens its extension-host WebSocket at the root. A dispatcher that only
// understands `/preview*` 404s every one of those and the editor renders
// blank, with a completely green unit suite — this project's signature
// "correct in isolation, broken in composition" failure. Every assertion here
// runs through `worker.fetch()`, not through the handler functions directly.

const CODE_HOST = `8443-${SANDBOX_NAME}-code.ezil.org`;
const APP_HOST = `3002-${SANDBOX_NAME}-app.ezil.org`;

async function bootstrapCodeHost(
  worker: { fetch(request: Request, env: unknown, ctx?: ExecutionContext): Promise<Response> },
  binding: unknown,
): Promise<{ cookie: string; fallbackParam: string; location: string; res: Response }> {
  const { mintPreviewBootstrapToken } = await import('./hmac');
  const token = await mintPreviewBootstrapToken(SECRET, SANDBOX_NAME);
  const res = await worker.fetch(
    new Request(`https://${CODE_HOST}/preview-bootstrap?token=${encodeURIComponent(token)}`),
    { Sandbox: binding, SANDBOX_HMAC_SECRET: SECRET },
  );
  const setCookie = res.headers.get('set-cookie') ?? '';
  const cookie = /ezil_preview=([^;]+)/.exec(setCookie)?.[1] ?? '';
  const location = res.headers.get('location') ?? '';
  const fallbackParam = new URLSearchParams(location.split('?')[1] ?? '').get('ezil_pv') ?? '';
  return { cookie, fallbackParam, location, res };
}

describe('code-server bridge host (8443-<id>-code.ezil.org)', () => {
  it('bootstraps with a CHIPS-partitioned cookie AND the ezil_pv fallback on the redirect', async () => {
    const { binding } = fakeSandboxNamespace({});
    const { res, cookie, fallbackParam, location } = await bootstrapCodeHost(worker, binding);

    expect(res.status).toBe(302);
    const setCookie = res.headers.get('set-cookie') ?? '';
    // All four are load-bearing together: without `Partitioned`, Chrome drops
    // a SameSite=None cookie in a cross-site iframe outright.
    expect(setCookie).toContain('Partitioned');
    expect(setCookie).toContain('SameSite=None');
    expect(setCookie).toContain('Secure');
    expect(setCookie).toContain('HttpOnly');
    expect(location.startsWith('/preview/')).toBe(true);
    // The fallback carries the SAME value as the cookie, so it can never be a
    // weaker credential than the cookie it stands in for.
    expect(fallbackParam).toBe(cookie);
    expect(cookie.length).toBeGreaterThan(0);
  });

  it('proxies /preview/ to port 8443 and does NOT inject RUNTIME_SHIM', async () => {
    const { binding, calls } = fakeSandboxNamespace({});
    const { cookie } = await bootstrapCodeHost(worker, binding);

    const res = await worker.fetch(
      new Request(`https://${CODE_HOST}/preview/`, { headers: { cookie: `ezil_preview=${cookie}` } }),
      { Sandbox: binding, SANDBOX_HMAC_SECRET: SECRET },
    );

    expect(res.status).toBe(200);
    expect(calls.containerFetch).toHaveLength(1);
    expect(calls.containerFetch[0].port).toBe(8443);
    expect(calls.containerFetch[0].url).toBe('http://127.0.0.1:8443/');
    const body = await res.text();
    // 🔴 The known landmine: RUNTIME_SHIM monkey-patches window.WebSocket and
    // would break code-server's extension host instantly.
    expect(body).not.toContain('window.WebSocket');
    expect(body).not.toContain('/preview-ws');
    expect(body).toContain('upstream');
  });

  it('proxies ROOT-ABSOLUTE code-server asset paths instead of 404ing them', async () => {
    const { binding, calls } = fakeSandboxNamespace({
      containerResponse: () =>
        new Response('console.log(1)', { status: 200, headers: { 'content-type': 'application/javascript' } }),
    });
    const { cookie } = await bootstrapCodeHost(worker, binding);

    for (const assetPath of [
      '/_static/out/vs/workbench/workbench.web.main.js',
      '/stable-abc123/static/out/media/letterpress-dark.svg',
      '/manifest.json',
      '/healthz',
    ]) {
      calls.containerFetch.length = 0;
      const res = await worker.fetch(
        new Request(`https://${CODE_HOST}${assetPath}`, { headers: { cookie: `ezil_preview=${cookie}` } }),
        { Sandbox: binding, SANDBOX_HMAC_SECRET: SECRET },
      );
      expect(`${assetPath} -> ${res.status}`).toBe(`${assetPath} -> 200`);
      expect(calls.containerFetch).toHaveLength(1);
      expect(calls.containerFetch[0].url).toBe(`http://127.0.0.1:8443${assetPath}`);
      expect(calls.containerFetch[0].port).toBe(8443);
    }
  });

  it('preserves the query string (minus ezil_pv) on a proxied code-server request', async () => {
    const { binding, calls } = fakeSandboxNamespace({});
    const { cookie, fallbackParam } = await bootstrapCodeHost(worker, binding);

    await worker.fetch(
      new Request(
        `https://${CODE_HOST}/?folder=/home/neko/project&ezil_pv=${encodeURIComponent(fallbackParam)}`,
        { headers: { cookie: `ezil_preview=${cookie}` } },
      ),
      { Sandbox: binding, SANDBOX_HMAC_SECRET: SECRET },
    );

    expect(calls.containerFetch).toHaveLength(1);
    expect(calls.containerFetch[0].url).toContain('folder=');
    // The internal auth parameter must never reach code-server itself.
    expect(calls.containerFetch[0].url).not.toContain('ezil_pv');
  });

  it('routes a WebSocket upgrade at the ROOT to the WS proxy on 8443', async () => {
    // code-server opens its extension-host / terminal sockets at the base
    // path, NOT under `/preview-ws/` (RUNTIME_SHIM, which performs that
    // rewrite for Next/Vite HMR, is deliberately never injected here) — so
    // the upgrade must be detected by header, not by path prefix.
    const { binding, calls } = fakeSandboxNamespace({});
    const { cookie } = await bootstrapCodeHost(worker, binding);

    const res = await worker.fetch(
      new Request(`https://${CODE_HOST}/?type=ExtensionHost&reconnectionToken=abc`, {
        headers: {
          cookie: `ezil_preview=${cookie}`,
          upgrade: 'websocket',
          connection: 'Upgrade',
          origin: `https://${CODE_HOST}`,
        },
      }),
      { Sandbox: binding, SANDBOX_HMAC_SECRET: SECRET },
    );

    expect(res.status).toBe(101);
    // 🔴 The socket itself has to survive the hop. A 101 with no `webSocket`
    // is not an upgrade — it is the shape the old fake invented, and the one
    // the platform cannot actually return through JSRPC.
    expect(res.webSocket).toBe(FAKE_UPSTREAM_WS);
    // 🔴 …and it must NOT have gone through the RPC boundary at all.
    expect(calls.containerFetch).toHaveLength(0);
    expect(calls.wsConnect).toHaveLength(1);
    expect(calls.wsConnect[0].port).toBe(8443);
    expect(calls.wsConnect[0].url).toBe('http://127.0.0.1:8443/?type=ExtensionHost&reconnectionToken=abc');
    expect(calls.wsConnect[0].headers.upgrade).toBe('websocket');
    expect(calls.wsConnect[0].headers.connection.toLowerCase()).toContain('upgrade');
  });

  it("🔴 forwards the REAL bridge host, so code-server's WS origin check can pass", async () => {
    const { binding, calls } = fakeSandboxNamespace({});
    const { cookie } = await bootstrapCodeHost(worker, binding);

    await worker.fetch(
      new Request(`https://${CODE_HOST}/?type=ExtensionHost`, {
        headers: {
          cookie: `ezil_preview=${cookie}`,
          upgrade: 'websocket',
          connection: 'Upgrade',
          origin: `https://${CODE_HOST}`,
          // A caller-supplied `Forwarded` outranks `X-Forwarded-Host` in
          // code-server's `getHost()`, so it must not survive the hop.
          forwarded: 'host=attacker.example;proto=https',
        },
      }),
      { Sandbox: binding, SANDBOX_HMAC_SECRET: SECRET },
    );

    const forwarded = calls.wsConnect[0].headers;
    expect(forwarded['x-forwarded-host']).toBe(CODE_HOST);
    expect(forwarded['x-forwarded-host']).not.toBe('preview.local');
    expect(forwarded.forwarded).toBeUndefined();
    // Behavioural, not string-shaped: run code-server's own algorithm.
    expect(() => simulateCodeServerEnsureOrigin(forwarded, `https://${CODE_HOST}`)).not.toThrow();
    expect(() => simulateCodeServerEnsureOrigin(forwarded, 'https://ezil-os.vercel.app')).toThrow(
      /incorrect origin/,
    );
    // The shipped bug, for contrast: `preview.local` rejects every origin,
    // including the bridge host's own.
    expect(() =>
      simulateCodeServerEnsureOrigin({ 'x-forwarded-host': 'preview.local' }, `https://${CODE_HOST}`),
    ).toThrow(/incorrect origin/);
  });

  it('🔴 forwards the REAL bridge host on the code host HTTP path too (one identity, not two)', async () => {
    const { binding, calls } = fakeSandboxNamespace({});
    const { cookie } = await bootstrapCodeHost(worker, binding);

    await worker.fetch(
      new Request(`https://${CODE_HOST}/`, { headers: { cookie: `ezil_preview=${cookie}` } }),
      { Sandbox: binding, SANDBOX_HMAC_SECRET: SECRET },
    );
    expect(calls.containerFetch[0].headers['x-forwarded-host']).toBe(CODE_HOST);
  });

  it('🔴 an upgrade whose hop-by-hop `Connection` was stripped still lands on 8443', async () => {
    // `Connection` is hop-by-hop; nothing guarantees it survives to the
    // Worker. If the bridge merely forwards what it received, `Sandbox.fetch`
    // misses its WebSocket branch and quietly falls back to
    // `determinePort(url)` = 3000 — the SDK's own control plane, not
    // code-server. The socket would "connect" to the wrong service.
    const { binding, calls } = fakeSandboxNamespace({});
    const { cookie } = await bootstrapCodeHost(worker, binding);

    const res = await worker.fetch(
      new Request(`https://${CODE_HOST}/?type=ExtensionHost`, {
        headers: { cookie: `ezil_preview=${cookie}`, upgrade: 'websocket', origin: `https://${CODE_HOST}` },
      }),
      { Sandbox: binding, SANDBOX_HMAC_SECRET: SECRET },
    );

    expect(res.status).toBe(101);
    expect(calls.wsConnect[0].port).toBe(8443);
    expect(calls.wsConnect[0].port).not.toBe(3000);
  });

  it('🔴 an unauthenticated WebSocket upgrade never reaches the container', async () => {
    // code-server runs `--auth none`; this gate is the only thing between the
    // public internet and a root shell. The WS path must not be an exception.
    const { binding, calls } = fakeSandboxNamespace({});
    const res = await worker.fetch(
      new Request(`https://${CODE_HOST}/?type=ExtensionHost`, {
        headers: { upgrade: 'websocket', connection: 'Upgrade', origin: `https://${CODE_HOST}` },
      }),
      { Sandbox: binding, SANDBOX_HMAC_SECRET: SECRET },
    );
    expect(res.status).toBe(401);
    expect(calls.wsConnect).toHaveLength(0);
    expect(calls.containerFetch).toHaveLength(0);
  });

  it('🔴 the catch-all opens NO hole: every code-host path 401s without auth', async () => {
    const { binding, calls } = fakeSandboxNamespace({});
    for (const p of ['/', '/preview/', '/_static/x.js', '/stable-abc/static/y.css', '/healthz']) {
      const res = await worker.fetch(new Request(`https://${CODE_HOST}${p}`), {
        Sandbox: binding,
        SANDBOX_HMAC_SECRET: SECRET,
      });
      expect(`${p} -> ${res.status}`).toBe(`${p} -> 401`);
    }
    // code-server runs `--auth none`, so "the request never reached the
    // container" is the assertion that matters, not just the status code.
    expect(calls.containerFetch).toHaveLength(0);
  });

  it('accepts the ezil_pv query fallback when the browser dropped the cookie entirely', async () => {
    const { binding, calls } = fakeSandboxNamespace({});
    const { fallbackParam } = await bootstrapCodeHost(worker, binding);

    const res = await worker.fetch(
      new Request(`https://${CODE_HOST}/_static/x.js?ezil_pv=${encodeURIComponent(fallbackParam)}`),
      { Sandbox: binding, SANDBOX_HMAC_SECRET: SECRET },
    );
    expect(res.status).toBe(200);
    expect(calls.containerFetch).toHaveLength(1);
  });

  it('rejects an ezil_pv minted for a DIFFERENT sandbox', async () => {
    const { binding, calls } = fakeSandboxNamespace({});
    const { mintPreviewCookie } = await import('./hmac');
    const foreign = await mintPreviewCookie(SECRET, 'guac-1111111111111111-2222222222222222');
    const res = await worker.fetch(
      new Request(`https://${CODE_HOST}/_static/x.js?ezil_pv=${encodeURIComponent(foreign)}`),
      { Sandbox: binding, SANDBOX_HMAC_SECRET: SECRET },
    );
    expect(res.status).toBe(401);
    expect(calls.containerFetch).toHaveLength(0);
  });

  it('leaves the APP host 404 contract untouched (no accidental catch-all there)', async () => {
    const { binding, calls } = fakeSandboxNamespace({});
    const { mintPreviewBootstrapToken } = await import('./hmac');
    const token = await mintPreviewBootstrapToken(SECRET, SANDBOX_NAME);
    const boot = await worker.fetch(
      new Request(`https://${APP_HOST}/preview-bootstrap?token=${encodeURIComponent(token)}`),
      { Sandbox: binding, SANDBOX_HMAC_SECRET: SECRET },
    );
    const cookie = /ezil_preview=([^;]+)/.exec(boot.headers.get('set-cookie') ?? '')?.[1] ?? '';
    expect(cookie.length).toBeGreaterThan(0);

    const res = await worker.fetch(
      new Request(`https://${APP_HOST}/_next/static/chunk.js`, {
        headers: { cookie: `ezil_preview=${cookie}` },
      }),
      { Sandbox: binding, SANDBOX_HMAC_SECRET: SECRET },
    );
    expect(res.status).toBe(404);
    expect(calls.containerFetch).toHaveLength(0);
  });

  it('still injects RUNTIME_SHIM on the APP host (no cross-target regression)', async () => {
    const { binding } = fakeSandboxNamespace({});
    const { mintPreviewBootstrapToken } = await import('./hmac');
    const token = await mintPreviewBootstrapToken(SECRET, SANDBOX_NAME);
    const boot = await worker.fetch(
      new Request(`https://${APP_HOST}/preview-bootstrap?token=${encodeURIComponent(token)}`),
      { Sandbox: binding, SANDBOX_HMAC_SECRET: SECRET },
    );
    const cookie = /ezil_preview=([^;]+)/.exec(boot.headers.get('set-cookie') ?? '')?.[1] ?? '';

    const res = await worker.fetch(
      new Request(`https://${APP_HOST}/preview/`, { headers: { cookie: `ezil_preview=${cookie}` } }),
      { Sandbox: binding, SANDBOX_HMAC_SECRET: SECRET },
    );
    const body = await res.text();
    expect(body).toContain('window.WebSocket');
    expect(body).toContain('/preview-ws');
  });

  it('the APP host HMR socket also crosses via wsConnect, still under `preview.local`', async () => {
    // Same platform fix (never JSRPC for a socket), deliberately WITHOUT the
    // forwarded-host change: the user's dev server is untrusted project code
    // and must keep seeing one synthetic host, never the sandbox-scoped bridge
    // hostname. Only code-server needs the real one, and only because it
    // origin-checks its own sockets against it.
    const { binding, calls } = fakeSandboxNamespace({});
    const { mintPreviewBootstrapToken } = await import('./hmac');
    const token = await mintPreviewBootstrapToken(SECRET, SANDBOX_NAME);
    const boot = await worker.fetch(
      new Request(`https://${APP_HOST}/preview-bootstrap?token=${encodeURIComponent(token)}`),
      { Sandbox: binding, SANDBOX_HMAC_SECRET: SECRET },
    );
    const cookie = /ezil_preview=([^;]+)/.exec(boot.headers.get('set-cookie') ?? '')?.[1] ?? '';

    const res = await worker.fetch(
      new Request(`https://${APP_HOST}/preview-ws/_next/webpack-hmr`, {
        headers: { cookie: `ezil_preview=${cookie}`, upgrade: 'websocket', connection: 'Upgrade' },
      }),
      { Sandbox: binding, SANDBOX_HMAC_SECRET: SECRET },
    );

    expect(res.status).toBe(101);
    expect(res.webSocket).toBe(FAKE_UPSTREAM_WS);
    expect(calls.containerFetch).toHaveLength(0);
    expect(calls.wsConnect).toHaveLength(1);
    expect(calls.wsConnect[0].port).toBe(3002);
    expect(calls.wsConnect[0].url).toBe('http://127.0.0.1:3002/_next/webpack-hmr');
    expect(calls.wsConnect[0].headers['x-forwarded-host']).toBe('preview.local');
    expect(calls.wsConnect[0].headers['x-forwarded-host']).not.toContain(SANDBOX_NAME);
  });
});

// ── Whole-surface guard ─────────────────────────────────────────────────────

describe('no other mutating route is reachable unauthenticated', () => {
  it('every mutating route rejects an unsigned request when a secret is configured', async () => {
    const mutating: Array<{ method: string; url: string }> = [
      { method: 'POST', url: `https://api-desktop.ezil.org/sandbox/preview` },
      { method: 'POST', url: `https://api-desktop.ezil.org/sandbox/${SANDBOX_NAME}/workspace-diag` },
      { method: 'POST', url: `https://api-desktop.ezil.org/sandbox/${SANDBOX_NAME}/cpu-diag` },
      { method: 'POST', url: `https://api-desktop.ezil.org/sandbox/${SANDBOX_NAME}/logs` },
      { method: 'POST', url: `https://api-desktop.ezil.org/sandbox/${SANDBOX_NAME}/twen` },
      { method: 'POST', url: `https://api-desktop.ezil.org/sandbox/${SANDBOX_NAME}/focus` },
      { method: 'POST', url: `https://api-desktop.ezil.org/sandbox/${SANDBOX_NAME}/screen` },
      { method: 'POST', url: `https://api-desktop.ezil.org/sandbox/${SANDBOX_NAME}/restart` },
      { method: 'POST', url: `https://api-desktop.ezil.org/project-files/put` },
      { method: 'POST', url: `https://api-desktop.ezil.org/project-files/delete` },
      { method: 'POST', url: `https://api-desktop.ezil.org/project-files/list` },
      { method: 'DELETE', url: `https://api-desktop.ezil.org/sandbox/${SANDBOX_NAME}` },
    ];

    for (const { method, url } of mutating) {
      const { binding, calls } = fakeSandboxNamespace({});
      const res = await worker.fetch(
        new Request(url, { method, ...(method === 'POST' ? { body: '{}' } : {}) }),
        { Sandbox: binding, SANDBOX_WORKSPACE_R2_BUCKET: {}, SANDBOX_HMAC_SECRET: SECRET },
      );
      expect(`${method} ${new URL(url).pathname} -> ${res.status}`).toBe(
        `${method} ${new URL(url).pathname} -> 401`,
      );
      expect(calls.terminateSandbox + calls.destroy + calls.exec + calls.restartDesktopStack.length).toBe(0);
    }
  });

  it('/health stays open and unauthenticated (read-only, no sandbox touched)', async () => {
    const { binding, calls } = fakeSandboxNamespace({});
    const res = await worker.fetch(new Request('https://api-desktop.ezil.org/health'), { Sandbox: binding });
    expect(res.status).toBe(200);
    expect((await res.json() as { build: string }).build).toBe('ezil-os');
    expect(calls.getExposedPorts + calls.exec).toBe(0);
  });

  it('an unknown path 404s rather than falling through to a raw forward', async () => {
    const { binding } = fakeSandboxNamespace({});
    const res = await worker.fetch(
      new Request('https://api-desktop.ezil.org/sandbox/a/b/c', { method: 'DELETE' }),
      { Sandbox: binding, SANDBOX_HMAC_SECRET: SECRET },
    );
    expect(res.status).toBe(404);
  });
});

describe('preview persistence is required before desktop readiness', () => {
  it('returns 503 and never starts the desktop when the workspace bucket is missing', async () => {
    const { binding, calls } = fakeSandboxNamespace({ exposePort: () => true });
    const res = await worker.fetch(new Request('https://api-desktop.ezil.org/sandbox/preview', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ token: await mintToken(), projectId: 'proj-1', userId: 'user-1', desktopMode: 'neko' }),
    }), { Sandbox: binding, SANDBOX_HMAC_SECRET: SECRET });
    expect(res.status).toBe(503); expect(calls.startProcess).toHaveLength(0);
    expect(await res.json()).toMatchObject({ ok: false, error: 'workspace_persistence_unavailable' });
  });
  it('rejects loose-object writes after a checkpoint without mutating storage', async () => {
    let puts = 0;
    const res = await worker.fetch(new Request('https://api-desktop.ezil.org/project-files/put', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ token: await mintToken(), key: 'p/branches/main/a.txt', bodyBase64: 'YQ==' }),
    }), { SANDBOX_HMAC_SECRET: SECRET, SANDBOX_WORKSPACE_R2_BUCKET: {
      head: async (key: string) => key === 'p/branches/main/.ezil-snapshots/latest.json' ? {} : null,
      put: async () => { puts++; },
    } });
    expect(res.status).toBe(409); expect(puts).toBe(0);
    expect(await res.json()).toMatchObject({ error: 'workspace_git_checkpoint_authoritative' });
  });
});

it('checks the actual list prefix even when a caller also supplies a decoy key', async () => {
  let listed = false;
  const res = await worker.fetch(new Request('https://api-desktop.ezil.org/project-files/list', {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ token: await mintToken(), key: 'decoy', prefix: 'p/branches/main/' }),
  }), { SANDBOX_HMAC_SECRET: SECRET, SANDBOX_WORKSPACE_R2_BUCKET: {
    head: async (key: string) => key === 'p/branches/main/.ezil-snapshots/latest.json' ? {} : null,
    list: async () => { listed = true; return { objects: [], truncated: false }; },
  } });
  expect(res.status).toBe(409); expect(listed).toBe(false);
});

it('refuses direct snapshot object access before any storage read', async () => {
  for (const operation of ['put', 'get', 'head', 'delete', 'list']) {
    let touched = false;
    const res = await worker.fetch(new Request(`https://api-desktop.ezil.org/project-files/${operation}`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ token: await mintToken(), key: 'p/branches/main/.ezil-snapshots/latest.json',
        prefix: 'p/branches/main/.ezil-snapshots/', bodyBase64: 'eA==' }),
    }), { SANDBOX_HMAC_SECRET: SECRET, SANDBOX_WORKSPACE_R2_BUCKET: {
      head: async () => { touched = true; return null; },
    } });
    expect(res.status).toBe(409); expect(touched).toBe(false);
  }
});

// ── v2 signed envelope (C-5): bound to method, path, body and computer ──────

describe('v2 signed envelope on the real route table', () => {
  const USER = 'user-1';
  const PROJECT = 'proj-1';
  const PREVIEW_SANDBOX = 'guac-user1-proj1';
  const PORTS = [{ port: 8181, url: 'https://8181-test-nekodesktop.ezil.org', status: 'open' }];
  const claims = (patch: Partial<PreviewTokenV2Claims> = {}): PreviewTokenV2Claims => ({
    ts: Date.now(), sandboxId: PREVIEW_SANDBOX, computerId: PROJECT, userId: USER,
    provider: 'cloudflare', store: '', generation: 0, leaseEpoch: 0, ...patch,
  });
  const previewBody = JSON.stringify({ projectId: PROJECT, userId: USER, desktopMode: 'neko' });
  async function signedPreview(opts: { claims?: PreviewTokenV2Claims; signBody?: string; sendBody?: string; secret?: string } = {}) {
    const body = opts.signBody ?? previewBody;
    const token = await mintPreviewTokenV2(opts.secret ?? SECRET, opts.claims ?? claims(), { method: 'POST', path: '/sandbox/preview', body });
    return new Request('https://api-desktop.ezil.org/sandbox/preview', {
      method: 'POST', headers: { 'content-type': 'application/json', 'x-ezil-auth': token }, body: opts.sendBody ?? body,
    });
  }
  function previewNs() {
    const hydrations: unknown[] = [];
    const ns = fakeSandboxNamespace({
      exposedPorts: PORTS,
      flushWorkspaceNow: async () => ({ ok: true }),
      hydrateWorkspace: async (p) => { hydrations.push(p); return { mounted: true, mountPath: '/workspace' }; },
    });
    return { ...ns, hydrations };
  }
  const env = (binding: unknown, extra: Record<string, unknown> = {}) =>
    ({ Sandbox: binding, SANDBOX_WORKSPACE_R2_BUCKET: {}, SANDBOX_HMAC_SECRET: SECRET, ...extra });

  it('accepts a valid v2 preview and boots exactly the signed computer', async () => {
    const { binding, hydrations } = previewNs();
    const res = await worker.fetch(await signedPreview(), env(binding));
    expect(res.status).toBe(200);
    expect(hydrations).toHaveLength(1);
    expect(hydrations[0]).not.toHaveProperty('expectedStore');
  });

  it('forwards a non-empty store claim to the Durable Object, which owns the decision', async () => {
    const { binding, hydrations } = previewNs();
    const res = await worker.fetch(await signedPreview({ claims: claims({ store: 's3' }) }), env(binding));
    expect(res.status).toBe(200);
    expect(hydrations[0]).toMatchObject({ expectedStore: 's3' });
  });

  for (const [name, mutate] of [
    ['tampered body', { sendBody: previewBody.replace(PROJECT, 'proj-2') }],
    ['tampered sandboxId', { claims: claims({ sandboxId: 'guac-user1-proj2' }) }],
    ['claims for another user', { claims: claims({ userId: 'user-2', sandboxId: 'guac-user2-proj1' }) }],
    ['provider not served by this Worker', { claims: claims({ provider: 'aws-ec2' }) }],
    ['expired token', { claims: claims({ ts: Date.now() - 6 * 60_000 }) }],
    ['wrong secret', { secret: 'not-the-secret' }],
  ] as const) {
    it(`refuses ${name} with 401 and never reaches the computer`, async () => {
      const { binding, calls, hydrations } = previewNs();
      const res = await worker.fetch(await signedPreview(mutate), env(binding));
      expect(res.status).toBe(401);
      expect(hydrations).toHaveLength(0);
      expect(calls.startProcess).toHaveLength(0);
    });
  }

  it('a failing v2 header is never retried as v1, even with a valid v1 body token', async () => {
    const { binding, hydrations } = previewNs();
    const bodyWithV1 = JSON.stringify({ token: await mintToken(), projectId: PROJECT, userId: USER, desktopMode: 'neko' });
    const req = await signedPreview({ signBody: previewBody, sendBody: bodyWithV1 });
    const res = await worker.fetch(req, env(binding));
    expect(res.status).toBe(401);
    expect(hydrations).toHaveLength(0);
  });

  it('refuses a v2 token placed in the body (its digest cannot cover itself)', async () => {
    const { binding, hydrations } = previewNs();
    const token = await mintPreviewTokenV2(SECRET, claims(), { method: 'POST', path: '/sandbox/preview', body: previewBody });
    const res = await worker.fetch(new Request('https://api-desktop.ezil.org/sandbox/preview', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ token, projectId: PROJECT, userId: USER, desktopMode: 'neko' }),
    }), env(binding));
    expect(res.status).toBe(401);
    expect(await res.json()).toEqual({ ok: false, error: 'hmac_v2_token_misplaced' });
    expect(hydrations).toHaveLength(0);
  });

  it('fails closed with no secret configured', async () => {
    const { binding, hydrations } = previewNs();
    const res = await worker.fetch(await signedPreview(), { Sandbox: binding, SANDBOX_WORKSPACE_R2_BUCKET: {} });
    expect(res.status).toBe(401);
    expect(await res.json()).toEqual({ ok: false, error: 'hmac_secret_not_configured' });
    expect(hydrations).toHaveLength(0);
  });

  it('per-sandbox routes: the signed sandboxId must be the path target', async () => {
    const { binding, calls } = fakeSandboxNamespace({});
    const del = async (signedFor: string) => new Request(`https://api-desktop.ezil.org/sandbox/${SANDBOX_NAME}`, {
      method: 'DELETE',
      headers: { 'x-ezil-auth': await mintPreviewTokenV2(SECRET, claims({ sandboxId: signedFor }),
        { method: 'DELETE', path: `/sandbox/${SANDBOX_NAME}`, body: '' }) },
    });
    const wrong = await worker.fetch(await del('guac-someone-else'), { Sandbox: binding, SANDBOX_HMAC_SECRET: SECRET });
    expect(wrong.status).toBe(401);
    expect(await wrong.json()).toEqual({ ok: false, error: 'hmac_v2_sandbox_mismatch' });
    expect(calls.terminateSandbox).toBe(0);
    const right = await worker.fetch(await del(SANDBOX_NAME), { Sandbox: binding, SANDBOX_HMAC_SECRET: SECRET });
    expect(right.status).toBe(200);
    expect(calls.terminateSandbox).toBe(1);
  });

  it('a v2 request with ANY query string is refused (the query is not signed)', async () => {
    const { binding, calls } = fakeSandboxNamespace({});
    const restart = async (query: string) => {
      const token = await mintPreviewTokenV2(SECRET, claims({ sandboxId: SANDBOX_NAME }),
        { method: 'POST', path: `/sandbox/${SANDBOX_NAME}/restart`, body: '{}' });
      return worker.fetch(new Request(`https://api-desktop.ezil.org/sandbox/${SANDBOX_NAME}/restart${query}`, {
        method: 'POST', headers: { 'x-ezil-auth': token }, body: '{}',
      }), { Sandbox: binding, SANDBOX_HMAC_SECRET: SECRET });
    };
    for (const q of ['?desktopMode=guacamole', '?a=1', '?token=x']) {
      const res = await restart(q);
      expect(res.status).toBe(401);
      expect(await res.json()).toEqual({ ok: false, error: 'hmac_v2_query_not_allowed' });
    }
    expect(calls.restartDesktopStack).toHaveLength(0);
    expect((await restart('')).status).not.toBe(401); // positive control: same token, no query
  });

  it('a v2 token signed for another route is refused (path is bound)', async () => {
    const { binding, calls } = fakeSandboxNamespace({});
    const token = await mintPreviewTokenV2(SECRET, claims({ sandboxId: SANDBOX_NAME }),
      { method: 'POST', path: `/sandbox/${SANDBOX_NAME}/restart`, body: '' });
    const res = await worker.fetch(new Request(`https://api-desktop.ezil.org/sandbox/${SANDBOX_NAME}`, {
      method: 'DELETE', headers: { 'x-ezil-auth': token },
    }), { Sandbox: binding, SANDBOX_HMAC_SECRET: SECRET });
    expect(res.status).toBe(401);
    expect(calls.terminateSandbox).toBe(0);
  });

  it('an oversized body is refused before it is buffered for the digest', async () => {
    const { binding, hydrations } = previewNs();
    const big = 'x'.repeat(32 * 1024 * 1024); // over the largest signed-route cap (~26.7 MiB)
    const res = await worker.fetch(new Request('https://api-desktop.ezil.org/sandbox/preview', {
      method: 'POST', headers: { 'content-type': 'application/json', 'x-ezil-auth': 'v2.garbage.00' }, body: big,
    }), env(binding));
    expect(res.status).toBe(413);
    expect(await res.json()).toEqual({ ok: false, error: 'request_too_large' });
    expect(hydrations).toHaveLength(0);
    // Without a Content-Length (a streamed body) the bounded reader still stops it.
    const stream = new ReadableStream<Uint8Array>({ start(c) { for (let i = 0; i < 32; i++) c.enqueue(new Uint8Array(1024 * 1024)); c.close(); } });
    const streamed = await worker.fetch(new Request('https://api-desktop.ezil.org/sandbox/preview', {
      method: 'POST', headers: { 'x-ezil-auth': 'v2.garbage.00' }, body: stream, duplex: 'half',
    } as RequestInit), env(binding));
    expect(streamed.status).toBe(413);
    // A declared Content-Length over the cap is refused without reading a byte.
    const declared = await worker.fetch(new Request('https://api-desktop.ezil.org/sandbox/preview', {
      method: 'POST', headers: { 'x-ezil-auth': 'v2.garbage.00', 'content-length': String(64 * 1024 * 1024) }, body: '{}',
    }), env(binding));
    expect(declared.status).toBe(413);
  });

  it('project-files: a v2 token reaches only its own computer\'s keys', async () => {
    const files = async (key: string) => {
      const body = JSON.stringify({ key });
      const token = await mintPreviewTokenV2(SECRET, claims(), { method: 'POST', path: '/project-files/get', body });
      return worker.fetch(new Request('https://api-desktop.ezil.org/project-files/get', {
        method: 'POST', headers: { 'x-ezil-auth': token }, body,
      }), { SANDBOX_HMAC_SECRET: SECRET, SANDBOX_WORKSPACE_R2_BUCKET: { head: async () => null, get: async () => null } });
    };
    const other = await files('proj-2/branches/main/a.txt');
    expect(other.status).toBe(401);
    expect(await other.json()).toEqual({ ok: false, error: 'hmac_v2_scope_mismatch' });
    expect((await files(`${PROJECT}/branches/main/a.txt`)).status).not.toBe(401);
  });

  it('GET /health advertises the accepted token versions', async () => {
    const health = async (extra: Record<string, unknown>) =>
      (await (await worker.fetch(new Request('https://api-desktop.ezil.org/health'), { SANDBOX_HMAC_SECRET: SECRET, ...extra })).json()) as { previewTokenVersions?: string[] };
    expect((await health({})).previewTokenVersions).toEqual(['v1', 'v2']);
    expect((await health({ EZIL_PREVIEW_TOKEN_V1_UNTIL: '2000-01-01T00:00:00Z' })).previewTokenVersions).toEqual(['v2']);
  });

  describe('EZIL_PREVIEW_TOKEN_V1_UNTIL', () => {
    const v1Delete = async () => new Request(`https://api-desktop.ezil.org/sandbox/${SANDBOX_NAME}`, {
      method: 'DELETE', headers: { authorization: `Bearer ${await mintToken()}` },
    });
    it('v1 is accepted while the cutoff is in the future', async () => {
      const { binding, calls } = fakeSandboxNamespace({});
      const res = await worker.fetch(await v1Delete(), { Sandbox: binding, SANDBOX_HMAC_SECRET: SECRET,
        EZIL_PREVIEW_TOKEN_V1_UNTIL: new Date(Date.now() + 3_600_000).toISOString() });
      expect(res.status).toBe(200);
      expect(calls.terminateSandbox).toBe(1);
    });
    for (const [label, until] of [['after the cutoff', new Date(Date.now() - 1000).toISOString()], ['with an unparseable cutoff', 'soon']] as const) {
      it(`v1 is refused ${label}, on every signed route family`, async () => {
        const { binding, calls, hydrations } = previewNs();
        const e = { Sandbox: binding, SANDBOX_HMAC_SECRET: SECRET, SANDBOX_WORKSPACE_R2_BUCKET: {}, EZIL_PREVIEW_TOKEN_V1_UNTIL: until };
        const del = await worker.fetch(await v1Delete(), e);
        expect(del.status).toBe(401);
        expect(await del.json()).toEqual({ ok: false, error: 'hmac_v1_token_retired' });
        const preview = await worker.fetch(new Request('https://api-desktop.ezil.org/sandbox/preview', {
          method: 'POST', headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ token: await mintToken(), projectId: PROJECT, userId: USER, desktopMode: 'neko' }),
        }), e);
        expect(preview.status).toBe(401);
        const diag = await worker.fetch(new Request(`https://api-desktop.ezil.org/sandbox/${SANDBOX_NAME}/workspace-diag`, {
          method: 'POST', body: JSON.stringify({ token: await mintToken() }),
        }), e);
        expect(diag.status).toBe(401);
        const files = await worker.fetch(new Request('https://api-desktop.ezil.org/project-files/get', {
          method: 'POST', body: JSON.stringify({ token: await mintToken(), key: 'proj-1/branches/main/a.txt' }),
        }), e);
        expect(files.status).toBe(401);
        expect(calls.terminateSandbox).toBe(0);
        expect(hydrations).toHaveLength(0);
        // v2 still works after the cutoff.
        expect((await worker.fetch(await signedPreview(), e)).status).toBe(200);
      });
    }
  });
});

describe('AI credential and code-host routes', () => {
  const userId = 'abcdef01-2345-6789-abcd-ef0123456789';
  const jwt = (claims: Record<string, unknown>) => `e30.${Buffer.from(JSON.stringify(claims)).toString('base64url')}.c2ln`;
  const token = (extra = {}) => jwt({ sub: userId, role: 'authenticated', exp: Math.floor(Date.now() / 1000) + 3600, ...extra });
  const credentialRequest = async (method: 'POST' | 'DELETE', accessToken?: string, signed = true) => {
    const body = method === 'POST' ? JSON.stringify({ accessToken }) : '';
    return new Request(`https://api-desktop.ezil.org/sandbox/${SANDBOX_NAME}/ai-credential`, {
      method, body: body || undefined,
      headers: signed ? { 'x-ezil-signature': await mintAiCredentialSignature(SECRET, SANDBOX_NAME, new TextEncoder().encode(body), Date.now(), method) } : {},
    });
  };

  it('pushes only an owner-bound live authenticated JWT, retains later expiry, and deletes while disabled', async () => {
    const { binding, calls } = fakeSandboxNamespace({});
    const env = { Sandbox: binding, SANDBOX_HMAC_SECRET: SECRET, SANDBOX_AI_PROXY: 'off' };
    for (const bad of [token({ sub: '00000000-0000-0000-0000-000000000000' }), token({ role: 'anon' }), token({ exp: 1 })]) {
      expect((await worker.fetch(await credentialRequest('POST', bad), env)).status).toBe(400);
    }
    expect(calls.aiStored).toHaveLength(0);
    expect((await worker.fetch(await credentialRequest('POST', token(), false), env)).status).toBe(401);
    expect((await worker.fetch(await credentialRequest('POST', token()), { Sandbox: binding })).status).toBe(503);
    expect((await worker.fetch(await credentialRequest('POST', token()), env)).status).toBe(200);
    const older = token({ exp: Math.floor(Date.now() / 1000) + 600 });
    expect(await (await worker.fetch(await credentialRequest('POST', older), env)).json()).toMatchObject({ stored: false });
    expect(calls.aiStored).toHaveLength(1);
    expect((await worker.fetch(await credentialRequest('DELETE', undefined, false), env)).status).toBe(401);
    expect(calls.aiDeletes).toBe(0);
    expect((await worker.fetch(await credentialRequest('DELETE'), env)).status).toBe(200);
    expect(calls.aiDeletes).toBe(1);
    expect(calls.exec).toBe(0);
    expect(calls.startProcess).toHaveLength(0);
  });

  it('owns /ai before the code cookie gate, and refuses unconfigured AWS hosts', async () => {
    const { binding, calls } = fakeSandboxNamespace({});
    const url = `https://8443-${SANDBOX_NAME}-code.ezil.org/ai/v1/models`;
    const env = { Sandbox: binding, SANDBOX_HMAC_SECRET: SECRET };
    const disabled = await worker.fetch(new Request(url), { ...env, SANDBOX_AI_PROXY: 'off' });
    expect(disabled.status).toBe(503);
    expect(await disabled.json()).toEqual({ error: { code: 'os_ai_unavailable', source: 'ezil-os-proxy' } });
    const unauthorized = await worker.fetch(new Request(url), { ...env, SANDBOX_AI_PROXY: 'on' });
    expect(unauthorized.status).toBe(401);
    expect(await unauthorized.json()).toMatchObject({ error: { code: 'os_proxy_unauthorized' } });
    const upstream = spyOn(globalThis, 'fetch').mockResolvedValue(Response.json({}));
    try {
      for (const cookie of [null, 'ezil_preview=not-an-ai-token']) {
        const responses = await worker.fetch(new Request(`https://8443-${SANDBOX_NAME}-code.ezil.org/ai/v1/responses`, {
          method: 'POST', headers: cookie === null ? {} : { cookie },
        }), env);
        expect(responses.status).toBe(401);
        expect(await responses.json()).toMatchObject({ error: { code: 'os_proxy_unauthorized', source: 'ezil-os-proxy' } });
        expect(responses.headers.get('set-cookie')).toBeNull();
        expect(responses.headers.get('location')).toBeNull();
      }
      const admin = await worker.fetch(new Request(`https://8443-${SANDBOX_NAME}-code.ezil.org/ai/v1/admin/pending`, { method: 'POST' }), env);
      expect(admin.status).toBe(404);
      expect(await admin.json()).toMatchObject({ error: { code: 'not_found', source: 'ezil-os-proxy' } });
      expect(admin.headers.get('set-cookie')).toBeNull();
      expect(upstream).not.toHaveBeenCalled();
    } finally { upstream.mockRestore(); }
    for (const flag of ['on', 'off']) {
      const res = await worker.fetch(new Request(`https://aws-8443-${SANDBOX_NAME}-aws.ezil.org/ai/v1/models`), { ...env, AWS_ROUTING_ENABLED: flag });
      expect(res.status).toBe(404);
      expect(await res.json()).toMatchObject({ error: { code: 'os_ai_unavailable' } });
    }
    expect(calls.containerFetch).toHaveLength(0);
  });

  it('a pushed plan list reaches the proxy: another model is refused before any upstream call; a malformed list stores nothing', async () => {
    const { binding, calls } = fakeSandboxNamespace({});
    const env = { Sandbox: binding, SANDBOX_HMAC_SECRET: SECRET, AWS_ROUTING_ENABLED: 'on',
      SANDBOX_PREVIEW_ZONE_ROOT: 'ezil.org', AWS_ORIGIN_ZONE: 'origin.ezil.org', AWS_ORIGIN_ZONE_ALLOWLIST: 'origin.ezil.org',
      AWS_TUNNELS: { idFromName: (id: string) => id, get: (id: string) => ({ fetch: async () =>
        Response.json({ record: { sandboxId: id, aiProxyNonce: 'aws-boot-plan' } }) }) } };
    const push = async (includedModels: unknown) => {
      const body = JSON.stringify({ accessToken: token(), includedModels });
      return worker.fetch(new Request(`https://api-desktop.ezil.org/sandbox/${SANDBOX_NAME}/ai-credential`, { method: 'POST', body,
        headers: { 'x-ezil-signature': await mintAiCredentialSignature(SECRET, SANDBOX_NAME, new TextEncoder().encode(body), Date.now(), 'POST') } }), env);
    };
    const auth = await deriveAiProxyToken(SECRET, SANDBOX_NAME, 'aws-boot-plan');
    const send = (model: string) => worker.fetch(new Request(`https://aws-8443-${SANDBOX_NAME}-aws.ezil.org/ai/v1/messages`, {
      method: 'POST', body: JSON.stringify({ model, max_tokens: 16 }), headers: { authorization: `Bearer ${auth}`, 'content-type': 'application/json' } }), env);
    const realFetch = globalThis.fetch;
    const upstream: Request[] = [];
    globalThis.fetch = (async (request: Request) => { upstream.push(request); return Response.json({ ok: true }); }) as typeof fetch;
    try {
      for (const bad of [[], ['Gemini'], 'gemini-3.8-flash']) {
        const res = await push(bad);
        expect(res.status).toBe(400);
        expect(await res.json()).toMatchObject({ error: 'included_models_malformed' });
      }
      expect(calls.aiStored).toHaveLength(0);
      expect((await push(['gemini-3.8-flash'])).status).toBe(200);
      const refused = await send('claude-opus-5-5');
      expect(refused.status).toBe(403);
      expect(await refused.json()).toMatchObject({ error: { code: 'os_model_not_included', source: 'ezil-os-proxy' } });
      expect(upstream).toHaveLength(0);
      expect((await send('gemini-3.8-flash')).status).toBe(200);
      expect(upstream).toHaveLength(1);
      expect((await push(null)).status).toBe(200);
      expect((await send('claude-opus-5-5')).status).toBe(200);
      expect(upstream).toHaveLength(2);
    } finally { globalThis.fetch = realFetch; }
  });

  it('AWS code hosts share the signed credential store and enforce every proxy guard', async () => {
    const { binding, calls } = fakeSandboxNamespace({});
    let nonce: string | null = 'aws-boot-one';
    let present = true;
    const env = { Sandbox: binding, SANDBOX_HMAC_SECRET: SECRET, AWS_ROUTING_ENABLED: 'on', CF_CONTAINER_ADMISSION_PAUSED: '1',
      SANDBOX_PREVIEW_ZONE_ROOT: 'ezil.org', AWS_ORIGIN_ZONE: 'origin.ezil.org', AWS_ORIGIN_ZONE_ALLOWLIST: 'origin.ezil.org',
      AWS_TUNNELS: { idFromName: (id: string) => id, get: (id: string) => ({ fetch: async () =>
        Response.json({ record: present ? { sandboxId: id, aiProxyNonce: nonce } : null }) }) } };
    const origin = `https://aws-8443-${SANDBOX_NAME}-aws.ezil.org`;
    const auth = await deriveAiProxyToken(SECRET, SANDBOX_NAME, nonce!);
    const req = (bearer: string | null = auth, path = '/ai/v1/models', init: RequestInit = {}, host = origin) =>
      new Request(host + path, { ...init, headers: { ...(bearer === null ? {} : { authorization: `Bearer ${bearer}` }),
        cookie: 'ezil_preview=not-an-ai-token', 'x-ezil-ai-nonce': 'client-chosen', ...init.headers } });
    const realFetch = globalThis.fetch;
    const upstream: Request[] = [];
    globalThis.fetch = (async (request: Request) => { upstream.push(request); return Response.json({ models: [] }); }) as typeof fetch;
    try {
      expect((await worker.fetch(await credentialRequest('POST', token(), false), env)).status).toBe(401);
      expect((await worker.fetch(await credentialRequest('POST', token()), env)).status).toBe(200);
      expect((await worker.fetch(req(), env)).status).toBe(200);
      expect(upstream[0]!.url).toBe('https://ai.ezil.work/v1/models');
      expect(upstream[0]!.headers.get('authorization')).toBe(`Bearer ${calls.aiStored[0]!.token}`);
      upstream.length = 0;
      for (const bad of [null, 'f'.repeat(64), await deriveAiProxyToken(SECRET, 'guac-other-computer', nonce!),
        await deriveAiProxyToken(SECRET, SANDBOX_NAME, 'cloudflare-boot')]) {
        const res = await worker.fetch(req(bad), env);
        expect(res.status).toBe(401);
        expect(await res.json()).toMatchObject({ error: { code: 'os_proxy_unauthorized' } });
      }
      for (const path of ['/ai', '/ai/v1/admin/pending', '/ai/v1/responses']) {
        expect((await worker.fetch(req(auth, path), env)).status).toBe(404);
      }
      expect((await worker.fetch(req(auth, '/ai/v1/models', { method: 'POST' }), env)).status).toBe(404);
      // The Messages transport contract permits 4 MiB, including imported projects above the former 160 KiB cap.
      const admitted = JSON.stringify({ model: 'gemini-3.8-flash', max_tokens: 16, messages: [{ role: 'user', content: 'x'.repeat(160 * 1024 + 1) }] });
      expect((await worker.fetch(req(auth, '/ai/v1/messages', { method: 'POST', body: admitted }), env)).status).toBe(200);
      expect(await upstream[0]!.text()).toBe(admitted);
      upstream.length = 0;
      for (const headers of [{}, { 'content-length': '1' }, { 'content-length': String(4_194_304 + 1) }]) {
        const refused = await worker.fetch(req(auth, '/ai/v1/messages', { method: 'POST', body: 'x'.repeat(4_194_304 + 1), headers }), env);
        expect(refused.status).toBe(413);
        expect(await refused.json()).toMatchObject({ error: { code: 'body_too_large', source: 'ezil-os-proxy' } });
        expect(upstream).toHaveLength(0);
      }
      for (const over of [{ SANDBOX_AI_PROXY: 'off' }, { SANDBOX_AI_PROXY: 'false', EZIL_AI_GATEWAY_URL: 'invalid' }]) {
        const off = await worker.fetch(req(null), { ...env, ...over });
        expect(off.status).toBe(503);
        expect(await off.json()).toEqual({ error: { code: 'os_ai_unavailable', source: 'ezil-os-proxy' } });
      }
      for (const over of [{ AWS_ROUTING_ENABLED: 'off' }, { AWS_ORIGIN_ZONE_ALLOWLIST: '' }, { AWS_TUNNELS: undefined }]) {
        expect((await worker.fetch(req(), { ...env, ...over })).status).toBe(404);
      }
      expect((await worker.fetch(req(), { ...env, SANDBOX_HMAC_SECRET: undefined })).status).toBe(503);
      for (const host of [origin.replace('8443', '8181'), origin.replace('.ezil.org', '.evil.org'), origin.replace('-aws.', '-code.')]) {
        expect((await worker.fetch(req(auth, '/ai/v1/models', {}, host), env)).status).not.toBe(200);
      }
      nonce = 'aws-boot-two';
      expect((await worker.fetch(req(), env)).status).toBe(401);
      nonce = null;
      expect((await worker.fetch(req(), env)).status).toBe(401);
      present = false;
      expect((await worker.fetch(req(), env)).status).toBe(401);
      expect(upstream).toHaveLength(0);
      present = true; nonce = 'aws-boot-one';
      expect((await worker.fetch(await credentialRequest('DELETE'), env)).status).toBe(200);
      expect(await (await worker.fetch(req(), env)).json()).toMatchObject({ error: { code: 'os_session_missing' } });
      expect(calls.exec).toBe(0);
      expect(calls.startProcess).toHaveLength(0);
      expect(calls.containerFetch).toHaveLength(0);
    } finally { globalThis.fetch = realFetch; }
  });

  it('opts eligible chat into the exact cache only when the existing EZIL_AI_GATEWAY_URL is the staging Gateway', async () => {
    const { binding } = fakeSandboxNamespace({});
    const nonce = 'aws-boot-cache';
    const base = { Sandbox: binding, SANDBOX_HMAC_SECRET: SECRET, AWS_ROUTING_ENABLED: 'on',
      SANDBOX_PREVIEW_ZONE_ROOT: 'ezil.org', AWS_ORIGIN_ZONE: 'origin.ezil.org', AWS_ORIGIN_ZONE_ALLOWLIST: 'origin.ezil.org',
      AWS_TUNNELS: { idFromName: (id: string) => id, get: (id: string) => ({ fetch: async () =>
        Response.json({ record: { sandboxId: id, aiProxyNonce: nonce } }) }) } };
    const auth = await deriveAiProxyToken(SECRET, SANDBOX_NAME, nonce);
    const body = JSON.stringify({ model: 'us.moonshotai.kimi-k3', max_tokens: 16, stream: false, messages: [{ role: 'user', content: 'q' }] });
    const send = (env: Record<string, unknown>) => worker.fetch(new Request(`https://aws-8443-${SANDBOX_NAME}-aws.ezil.org/ai/v1/messages`, {
      method: 'POST', body, headers: { authorization: `Bearer ${auth}`, 'content-type': 'application/json',
        'x-ezil-cache': 'exact', 'x-ezil-cache-scope': 'client-chosen' } }), env);
    const realFetch = globalThis.fetch;
    const upstream: Request[] = [];
    globalThis.fetch = (async (request: Request) => { upstream.push(request);
      return new Response('{"id":"m"}', { status: 200, headers: { 'content-type': 'application/json', 'x-ezil-cache': 'HIT' } }); }) as typeof fetch;
    try {
      expect((await worker.fetch(await credentialRequest('POST', token()), base)).status).toBe(200);
      const staging = await send({ ...base, EZIL_AI_GATEWAY_URL: 'https://ai-staging.ezil.work' });
      expect(staging.status).toBe(200);
      expect(staging.headers.get('x-ezil-cache')).toBe('HIT');
      expect(upstream[0]!.url).toBe('https://ai-staging.ezil.work/v1/messages');
      expect(upstream[0]!.headers.get('x-ezil-cache')).toBe('exact');
      expect(upstream[0]!.headers.get('x-ezil-cache-scope')).toBe(await exactCacheScope(SECRET, SANDBOX_NAME));
      expect(await upstream[0]!.text()).toBe(body);
      // Production's Gateway, and the default when the variable is unset: no opt-in, nothing passed back.
      for (const env of [{ ...base, EZIL_AI_GATEWAY_URL: 'https://ai.ezil.work' }, base]) {
        upstream.length = 0;
        const res = await send(env);
        expect(res.status).toBe(200);
        expect(res.headers.get('x-ezil-cache')).toBeNull();
        expect(upstream[0]!.url).toBe('https://ai.ezil.work/v1/messages');
        expect([...upstream[0]!.headers.keys()].filter((k) => k.startsWith('x-ezil-cache'))).toEqual([]);
      }
    } finally { globalThis.fetch = realFetch; }
  });

  it('injects boot vars even with the kill switch off; an exposed warm desktop never rotates', async () => {
    const { binding, calls } = fakeSandboxNamespace({ exposePort: () => true });
    const env = { Sandbox: binding, SANDBOX_HMAC_SECRET: SECRET, SANDBOX_AI_PROXY: 'off', SANDBOX_DESKTOP_MODE: 'neko', SANDBOX_NEKO_ICE_POLICY: 'diagnostic', SANDBOX_WORKSPACE_R2_BUCKET: {} };
    const body = JSON.stringify({ token: await mintToken(), userId, projectId: 'fedcba98-7654-3210-fedc-ba9876543210', desktopMode: 'neko' });
    const res = await worker.fetch(new Request('https://api-desktop.ezil.org/sandbox/preview', { method: 'POST', body }), env);
    expect(res.status).toBe(200);
    expect(calls.startProcess[0]?.env.EZIL_AI_BASE_URL).toBe(`https://8443-${SANDBOX_NAME}-code.ezil.org/ai/v1`);
    expect(calls.startProcess[0]?.env.EZIL_AI_PROXY_TOKEN).toBe(await deriveAiProxyToken(SECRET, SANDBOX_NAME, calls.aiNonces[0]!));
    const aiRequest = () => new Request(`https://8443-${SANDBOX_NAME}-code.ezil.org/ai/v1/models`, {
      headers: { authorization: `Bearer ${calls.startProcess[0]!.env.EZIL_AI_PROXY_TOKEN}` },
    });
    const missing = await worker.fetch(aiRequest(), { ...env, SANDBOX_AI_PROXY: 'on' });
    expect(missing.status).toBe(401);
    expect(await missing.json()).toMatchObject({ error: { code: 'os_session_missing' } });
    await worker.fetch(await credentialRequest('POST', token()), env);
    await worker.fetch(await credentialRequest('DELETE'), env);
    expect(await (await worker.fetch(aiRequest(), { ...env, SANDBOX_AI_PROXY: 'on' })).json()).toMatchObject({ error: { code: 'os_session_missing' } });
    const warm = fakeSandboxNamespace({ exposedPorts: [{ port: 8181, url: 'https://desktop.ezil.org' }] });
    await worker.fetch(new Request('https://api-desktop.ezil.org/sandbox/preview', { method: 'POST', body }), { ...env, Sandbox: warm.binding });
    expect(warm.calls.aiNonces).toHaveLength(0);
  });
});

describe('AI Durable Object storage and boot lifecycle', () => {
  async function object(secret: string | undefined = SECRET) {
    const { Sandbox } = await import('./index');
    const values = new Map<string, unknown>();
    const storage = {
      get: async (key: string) => values.get(key),
      put: async (key: string, value: unknown) => { values.set(key, value); },
      delete: async (key: string) => values.delete(key),
      transaction: async (operation: (txn: unknown) => unknown) => operation(storage),
    };
    const obj = Object.create(Sandbox.prototype);
    Object.assign(obj, { ctx: { storage, container: { running: true } }, env: { SANDBOX_HMAC_SECRET: secret, SANDBOX_AI_PROXY: 'off' }, runtimeMutationTail: Promise.resolve() });
    return { obj, values };
  }

  // Route auth and storage ordering both run for real; only SDK plumbing and
  // transactional storage are faked. Recreate the DO to prove durable revocation.
  async function credentialRoute() {
    const state = await object();
    let obj = state.obj;
    const stub = new Proxy({}, {
      get(_target, prop) {
        if (prop === 'then') return undefined;
        if (prop === 'putAiCredential' || prop === 'putAiModelAccess' || prop === 'dropAiCredential') return obj[prop].bind(obj);
        return async () => undefined;
      },
    });
    const env = { Sandbox: { idFromName: () => ({}), get: () => stub }, SANDBOX_HMAC_SECRET: SECRET };
    return {
      ...state,
      recover: () => { obj = Object.assign(Object.create(Object.getPrototypeOf(obj)), { ctx: obj.ctx }); },
      send: async (method: 'POST' | 'DELETE', signedAt: number, accessToken?: string, metadata: Record<string, unknown> = {}) => {
        const body = method === 'POST' ? JSON.stringify({ accessToken, ...metadata }) : '';
        const response = await worker.fetch(new Request(`https://api-desktop.ezil.org/sandbox/${SANDBOX_NAME}/ai-credential`, {
          method, body: body || undefined,
          headers: { 'x-ezil-signature': await mintAiCredentialSignature(SECRET, SANDBOX_NAME, new TextEncoder().encode(body), signedAt, method) },
        }), env);
        expect(response.status).toBe(200);
        return response.json();
      },
    };
  }

  const sessionToken = (sessionId: string, issuedAt: number) => `e30.${Buffer.from(JSON.stringify({
    sub: 'abcdef01-2345-6789-abcd-ef0123456789', role: 'authenticated',
    session_id: sessionId, iat: Math.floor(issuedAt / 1000), exp: Math.floor(issuedAt / 1000) + 3600,
  })).toString('base64url')}.c2ln`;

  it('CF Editor boot requires the full allowlisted ID on its provider, and old boot authority cannot carry forward', async () => {
    const { obj, values } = await object();
    const computer = 'fedcba98-7654-3210-fedc-ba9876543210';
    const sameSandboxPrefix = 'fedcba98-7654-3210-1234-567890abcdef';
    const stage = { ...obj.env, EZIL_OS_BRIDGE_URL: 'https://os-staging.ezil.work', EZIL_EDITOR_BRIDGE_ENVIRONMENT: 'staging' };
    for (const targets of [undefined, `aws-ec2:${computer}`, `cloudflare:${computer},*`]) {
      obj.env = { ...stage, EZIL_EDITOR_BRIDGE_TARGETS: targets };
      expect((await obj.aiProxyBootEnv('ezil.work', SANDBOX_NAME, computer)).EZIL_EDITOR_BRIDGE_TOKEN).toBeUndefined();
    }
    obj.env = { ...stage, EZIL_EDITOR_BRIDGE_TARGETS: `cloudflare:${computer}` };
    expect((await obj.aiProxyBootEnv('ezil.work', SANDBOX_NAME)).EZIL_EDITOR_BRIDGE_TOKEN).toBeUndefined();
    expect((await obj.aiProxyBootEnv('ezil.work', SANDBOX_NAME, sameSandboxPrefix)).EZIL_EDITOR_BRIDGE_TOKEN).toBeUndefined();
    const on = await obj.aiProxyBootEnv('ezil.work', SANDBOX_NAME, computer);
    const nonce = values.get(AI_PROXY_NONCE_STORAGE_KEY) as string;
    expect(on.EZIL_AI_PROXY_TOKEN).toBe(await deriveAiProxyToken(SECRET, SANDBOX_NAME, nonce));
    expect(on.EZIL_EDITOR_BRIDGE_TOKEN).toBe(await deriveEditorBridgeToken(SECRET, SANDBOX_NAME, nonce));
    expect(on.EZIL_EDITOR_BRIDGE_TOKEN).not.toBe(on.EZIL_AI_PROXY_TOKEN);
    expect(await obj.getEditorBridgeNonce()).toBe(nonce);
    obj.env = { ...obj.env, EZIL_EDITOR_BRIDGE_ENVIRONMENT: 'production' };
    expect(await obj.getEditorBridgeNonce()).toBeNull();
    obj.env = { ...obj.env, EZIL_EDITOR_BRIDGE_ENVIRONMENT: 'staging' };
    expect((await obj.aiProxyBootEnv('ezil.work', SANDBOX_NAME, sameSandboxPrefix)).EZIL_EDITOR_BRIDGE_TOKEN).toBeUndefined();
    expect(await obj.getEditorBridgeNonce()).toBeNull();
  });

  it('dynamic admission grants only the complete signed placement; cold grant, warm replay and sync fences', async () => {
    const { obj, values } = await object();
    const { PROFILE_EDITOR_GRANT_KEY, PROFILE_EDITOR_TTL_MS } = await import('./profile-editor-admission');
    const { REVERSE_IMPORT_KEY } = await import('./workspace-migration-import');
    const binding = { userId: 'a0000001-1111-4111-8111-111111111111', computerId: 'b0000001-2222-4222-8222-222222222222',
      sandboxId: 'guac-a000000111114111-b000000122224222', provider: 'cloudflare', generation: 1, leaseEpoch: 0, store: '' } as const;
    Object.assign(obj.env, { EZIL_PROFILE_EDITOR_ADMISSION: 'enabled', EZIL_OS_BRIDGE_URL: 'https://os-staging.ezil.work',
      EZIL_EDITOR_BRIDGE_ENVIRONMENT: 'staging' });
    const ts = Date.now() - 1000;
    const expiry = ts + PROFILE_EDITOR_TTL_MS;
    obj.ctx.container.running = false;
    expect(await obj.grantProfileEditorAdmission(binding, ts)).toEqual({ ok: true, expiresAt: expiry, requiresRestart: false });
    expect(values.has(AI_PROXY_NONCE_STORAGE_KEY)).toBe(false);
    obj.ctx.container.running = true;
    for (const foreign of [{ ...binding, userId: binding.userId.slice(0, -1) + '9' },
      { ...binding, computerId: binding.computerId.slice(0, -1) + '9' }, { ...binding, generation: 0 }]) {
      if (foreign.generation === 1) expect(await obj.grantProfileEditorAdmission(foreign, ts + 1)).toEqual({ ok: false });
      expect((await obj.aiProxyBootEnv('ezil.work', binding.sandboxId, foreign.computerId, foreign)).EZIL_EDITOR_BRIDGE_TOKEN).toBeUndefined();
      expect(await obj.getEditorBridgeNonce()).toBeNull();
    }
    expect((await obj.aiProxyBootEnv('ezil.work', binding.sandboxId, binding.computerId)).EZIL_EDITOR_BRIDGE_TOKEN).toBeUndefined();
    const warm = await obj.getAiProxyNonce();
    expect(await obj.grantProfileEditorAdmission(binding, ts)).toEqual({ ok: true, expiresAt: expiry, requiresRestart: true });
    expect(await obj.getAiProxyNonce()).toBe(warm);
    const approved = await obj.aiProxyBootEnv('ezil.work', binding.sandboxId, binding.computerId, binding);
    const nonce = await obj.getAiProxyNonce();
    expect(approved.EZIL_EDITOR_BRIDGE_TOKEN).toBe(await deriveEditorBridgeToken(SECRET, binding.sandboxId, nonce));
    expect(await obj.getEditorBridgeNonce()).toBe(nonce);
    expect(await obj.grantProfileEditorAdmission(binding, ts)).toEqual({ ok: true, expiresAt: expiry, requiresRestart: false });
    expect(await obj.getAiProxyNonce()).toBe(nonce);
    obj.env.EZIL_PROFILE_EDITOR_ADMISSION = 'off';
    expect(await obj.getEditorBridgeNonce()).toBeNull();
    obj.env.EZIL_PROFILE_EDITOR_ADMISSION = 'enabled';
    values.set(REVERSE_IMPORT_KEY, { status: 'pending' });
    expect(await obj.getEditorBridgeNonce()).toBeNull();
    values.delete(REVERSE_IMPORT_KEY);
    expect(await obj.getEditorBridgeNonce()).toBe(nonce);
    values.set(PROFILE_EDITOR_GRANT_KEY, { ...binding, expiresAt: Date.now() - 1 });
    expect(await obj.getEditorBridgeNonce()).toBeNull();
  });

  it('activates a dormant boot only for a signed private request on that placement', async () => {
    const { obj, values } = await object();
    const { PROFILE_EDITOR_TTL_MS } = await import('./profile-editor-admission');
    const { REVERSE_IMPORT_KEY } = await import('./workspace-migration-import');
    const { privateEditorNonce } = await import('./editor-bridge');
    const binding = { userId: 'a0000001-1111-4111-8111-111111111111', computerId: 'b0000001-2222-4222-8222-222222222222',
      sandboxId: 'guac-a000000111114111-b000000122224222', provider: 'cloudflare', generation: 1, leaseEpoch: 0, store: '' } as const;
    Object.assign(obj.env, { EZIL_PROFILE_EDITOR_ADMISSION: 'enabled', EZIL_OS_BRIDGE_URL: 'https://os-staging.ezil.work',
      EZIL_EDITOR_BRIDGE_ENVIRONMENT: 'staging' });
    obj.ctx.container.running = true;
    const boot = await obj.aiProxyBootEnv('ezil.work', binding.sandboxId, binding.computerId, binding);
    const nonce = await obj.getAiProxyNonce();
    expect(boot.EZIL_PROFILE_EDITOR_BOOT_TOKEN).toBe(await deriveEditorBridgeToken(SECRET, binding.sandboxId, privateEditorNonce(nonce)));
    expect(boot.EZIL_EDITOR_BRIDGE_TOKEN).toBeUndefined();
    expect(boot.EZIL_AI_PROXY_TOKEN).not.toBe(boot.EZIL_PROFILE_EDITOR_BOOT_TOKEN);
    expect(await obj.getPrivateEditorGrant()).toBeNull();
    const ts = Date.now() - 1000;
    await obj.grantProfileEditorAdmission(binding, ts);
    expect(await obj.getPrivateEditorGrant()).toBeNull();
    const expiresAt = ts + PROFILE_EDITOR_TTL_MS;
    expect(await obj.grantProfileEditorAdmission(binding, ts, true)).toEqual({ ok: true, expiresAt, requiresRestart: false });
    await obj.grantProfileEditorAdmission(binding, ts + 100);
    expect(await obj.getPrivateEditorGrant()).toEqual({ nonce, expiresAt });
    expect(await obj.getEditorBridgeNonce()).toBeNull();
    obj.ctx.container.running = false;
    expect(await obj.getPrivateEditorGrant()).toBeNull();
    obj.ctx.container.running = true;
    values.set(REVERSE_IMPORT_KEY, { status: 'pending' });
    expect(await obj.getPrivateEditorGrant()).toBeNull();
    values.delete(REVERSE_IMPORT_KEY);
    const other = { ...binding, generation: 0 };
    await obj.aiProxyBootEnv('ezil.work', binding.sandboxId, binding.computerId, other);
    expect(await obj.getPrivateEditorGrant()).toBeNull();
    expect(await obj.getAiProxyNonce()).not.toBe(nonce);
  });

  it('refuses a signed POST replay after logout, including timestamp ties and DO recovery', async () => {
    const { obj, values, send, recover } = await credentialRoute();
    const t = Date.now() - 10_000;
    const token = sessionToken('session-one', t);
    expect(await send('POST', t, token)).toMatchObject({ stored: true });
    const stored = values.get(AI_CREDENTIAL_STORAGE_KEY);
    expect(await send('POST', t, token)).toMatchObject({ stored: true });
    expect(values.get(AI_CREDENTIAL_STORAGE_KEY)).toBe(stored);
    await send('DELETE', t + 1000);
    expect(await obj.getAiCredential()).toBeNull();
    expect(values.get(AI_CREDENTIAL_REVOKED_AT_STORAGE_KEY)).toBe(t + 1000);
    recover();
    expect(await send('POST', t, token)).toMatchObject({ stored: false });
    expect(await send('POST', t + 1000, token)).toMatchObject({ stored: false });
    await send('DELETE', t + 1000);
    await send('DELETE', t);
    expect(values.get(AI_CREDENTIAL_REVOKED_AT_STORAGE_KEY)).toBe(t + 1000);
    expect(await obj.getAiCredential()).toBeNull();
  });

  it('an older signed DELETE cannot remove a newer push, even when both pushes carry the same JWT', async () => {
    const { obj, values, send } = await credentialRoute();
    const t = Date.now() - 10_000;
    const token = sessionToken('session-one', t);
    await send('POST', t, token);
    expect(await send('POST', t + 2000, token)).toMatchObject({ stored: true });
    expect(await send('POST', t, token)).toMatchObject({ stored: false });
    await send('DELETE', t + 1000);
    await send('DELETE', t + 1000);
    expect(await obj.getAiCredential()).toBe(token);
    expect(values.get(AI_CREDENTIAL_STORAGE_KEY)).toMatchObject({ signedAt: t + 2000 });
    // Logout wins ties regardless of whether the push arrived first or last.
    await send('DELETE', t + 2000);
    expect(await obj.getAiCredential()).toBeNull();
    expect(await send('POST', t + 2000, token)).toMatchObject({ stored: false });
  });

  it('accepts a new login after logout and makes replaying the old DELETE harmless', async () => {
    const { obj, values, send, recover } = await credentialRoute();
    const t = Date.now() - 10_000;
    const oldToken = sessionToken('session-one', t);
    const newToken = sessionToken('session-two', t + 2000);
    await send('POST', t, oldToken);
    await send('DELETE', t + 1000);
    recover();
    expect(await send('POST', t + 2000, newToken)).toMatchObject({ stored: true });
    await send('DELETE', t + 1000);
    expect(await send('POST', t, oldToken)).toMatchObject({ stored: false });
    expect(await obj.getAiCredential()).toBe(newToken);
    expect(values.get(AI_CREDENTIAL_REVOKED_AT_STORAGE_KEY)).toBe(t + 1000);
  });

  it('retains a logout watermark even if the signed DELETE arrives before the first push', async () => {
    const { obj, send, recover } = await credentialRoute();
    const t = Date.now() - 10_000;
    await send('DELETE', t + 1000);
    recover();
    expect(await send('POST', t, sessionToken('session-one', t))).toMatchObject({ stored: false });
    expect(await obj.getAiCredential()).toBeNull();
  });

  it('keeps credentials across DO instances, drops only the rejected token, and supports unconditional logout', async () => {
    const { obj, values } = await object();
    const expiresAt = Date.now() + 3600_000;
    await obj.putAiCredential({ token: 'new', expiresAt }, 1);
    await obj.putAiCredential({ token: 'old', expiresAt: expiresAt - 1000 }, 2);
    const recovered = Object.create(Object.getPrototypeOf(obj));
    Object.assign(recovered, { ctx: obj.ctx });
    expect(await recovered.getAiCredential()).toBe('new');
    await recovered.dropAiCredential('old');
    expect(await recovered.getAiCredential()).toBe('new');
    await recovered.dropAiCredential('new');
    expect(await recovered.getAiCredential()).toBeNull();
    await obj.putAiCredential({ token: 'new', expiresAt }, 3);
    await obj.dropAiCredential();
    expect(values.has(AI_CREDENTIAL_STORAGE_KEY)).toBe(false);
  });

  it('orders the plan list by its own signed time; unknown until a fresh push says, and never extended by a token-only push', async () => {
    const { obj, values } = await object();
    const expiresAt = Date.now() + 3600_000;
    const t = Date.now() - 60_000;
    const flash = ['gemini-3.8-flash'];
    const known = (includedModels: readonly string[] | null) => ({ known: true, includedModels });
    expect(await obj.getAiModelAccess()).toEqual({ known: false });
    // A push that could not read the plan (no list) leaves it unknown: never every model.
    await obj.putAiCredential({ token: 'a', expiresAt }, t);
    expect(await obj.getAiModelAccess()).toEqual({ known: false });
    await obj.putAiCredential({ token: 'a', expiresAt }, t + 10, flash);
    expect(await obj.getAiModelAccess()).toEqual(known(flash));
    // A push signed earlier (a beat that read the plan before a change landed) never overwrites a later one.
    await obj.putAiCredential({ token: 'a', expiresAt }, t + 9, null);
    expect(await obj.getAiModelAccess()).toEqual(known(flash));
    // A later push that keeps the older, longer-lived token still updates the plan; null is an explicit answer.
    await obj.putAiCredential({ token: 'b', expiresAt: expiresAt - 1000 }, t + 11, null);
    expect(await obj.getAiCredential()).toBe('a');
    expect(await obj.getAiModelAccess()).toEqual(known(null));
    // Token-only pushes keep the last answer only for its own age: they never refresh it.
    await obj.putAiCredential({ token: 'a', expiresAt }, t + 12, flash);
    await obj.putAiCredential({ token: 'a', expiresAt }, t + 13);
    expect(values.get(AI_MODEL_ACCESS_STORAGE_KEY)).toEqual({ includedModels: flash, signedAt: t + 12 });
    expect(await obj.getAiModelAccess()).toEqual(known(flash));
    // It restricts and grants nothing: logout, a dropped token and teardown leave it for the next push to replace.
    await obj.dropAiCredential(undefined, t + 14);
    await obj.dropAiCredential('a');
    await obj.dropAiCredential();
    expect(await obj.getAiCredential()).toBeNull();
    expect(await obj.getAiModelAccess()).toEqual(known(flash));
    // A push signed at or before the logout watermark changes neither the token nor the plan.
    await obj.putAiCredential({ token: 'c', expiresAt }, t + 14, null);
    expect(await obj.getAiCredential()).toBeNull();
    expect(values.get(AI_MODEL_ACCESS_STORAGE_KEY)).toEqual({ includedModels: flash, signedAt: t + 12 });
    // Older than AI_MODEL_ACCESS_MAX_AGE_MS: unknown again, whatever it said.
    values.set(AI_MODEL_ACCESS_STORAGE_KEY, { includedModels: null, signedAt: Date.now() - AI_MODEL_ACCESS_MAX_AGE_MS - 1000 });
    expect(await obj.getAiModelAccess()).toEqual({ known: false });
  });

  it('a signed first credential push records unknown without inventing model access', async () => {
    const { obj, values, send } = await credentialRoute();
    const t = Date.now() - 1000;
    const token = sessionToken('initial-unknown', t);
    await send('POST', t, token, { creditsPending: null });
    expect(values.get(AI_CREDITS_PENDING_STORAGE_KEY)).toEqual({ pending: null, signedAt: t });
    expect(await obj.getAiCreditsRelay()).toBe('unknown');
    expect(await obj.getAiModelAccess()).toEqual({ known: false });
    expect(values.has(AI_MODEL_ACCESS_STORAGE_KEY)).toBe(false);
    expect(await obj.getAiCredential()).toBe(token);
  });

  it('a signed server plan-only push carries receipt status without creating a credential', async () => {
    const { obj, values, send } = await credentialRoute();
    const t = Date.now() - 1000;
    await send('POST', t, undefined, { includedModels: ['gemini-3.8-flash'], creditsPending: null });
    expect(await obj.getAiModelAccess()).toEqual({ known: true, includedModels: ['gemini-3.8-flash'] });
    expect(await obj.getAiCreditsRelay()).toBe('unknown');
    expect(values.get(AI_CREDITS_PENDING_STORAGE_KEY)).toEqual({ pending: null, signedAt: t });
    expect(await obj.getAiCredential()).toBeNull();
  });

  it('receipt CAS is independent from model timestamps and omitted pushes, including after DO recovery', async () => {
    const { obj, values } = await object();
    const t = Date.now() - 1000;
    const expiresAt = Date.now() + 3600000;
    const flash = ['gemini-3.8-flash'];
    expect(await obj.getAiCreditsRelay()).toBe('legacy');
    await obj.putAiModelAccess(flash, t + 200);
    await obj.putAiCredential({ token: 'a', expiresAt }, t + 180, undefined, true);
    expect(values.get(AI_MODEL_ACCESS_STORAGE_KEY)).toEqual({ includedModels: flash, signedAt: t + 200 });
    expect(values.get(AI_CREDITS_PENDING_STORAGE_KEY)).toEqual({ pending: true, signedAt: t + 180 });
    await obj.putAiModelAccess(flash, t + 300, true);
    await obj.putAiModelAccess(null, t + 250, false);
    expect(values.get(AI_CREDITS_PENDING_STORAGE_KEY)).toEqual({ pending: true, signedAt: t + 300 });
    await obj.putAiModelAccess(flash, t + 400);
    expect(values.get(AI_CREDITS_PENDING_STORAGE_KEY)).toEqual({ pending: true, signedAt: t + 300 });
    const recovered = Object.assign(Object.create(Object.getPrototypeOf(obj)), { ctx: obj.ctx });
    expect(await recovered.getAiCreditsRelay()).toBe('pending');
    await obj.putAiModelAccess(null, t + 350, false);
    expect(values.get(AI_MODEL_ACCESS_STORAGE_KEY)).toEqual({ includedModels: flash, signedAt: t + 400 });
    expect(await recovered.getAiCreditsRelay()).toBe('none');
    await obj.dropAiCredential(undefined, t + 500);
    await obj.putAiCredential({ token: 'old', expiresAt }, t + 450, null, null);
    expect(await obj.getAiCredential()).toBeNull();
    expect(values.get(AI_MODEL_ACCESS_STORAGE_KEY)).toEqual({ includedModels: flash, signedAt: t + 400 });
    expect(await recovered.getAiCreditsRelay()).toBe('unknown');
  });

  // Background work with the browser hidden or closed: one browser push, then only the server's plan-only pushes.
  // Route signatures, DO storage ordering and the proxy all run for real on a moved clock; only the Gateway is faked.
  describe('server plan refresh with no browser (accelerated clock)', () => {
    const FLASH = 'gemini-3.8-flash';
    const MINUTE = 60_000;
    async function computer() {
      const state = await object();
      state.values.set(AI_PROXY_NONCE_STORAGE_KEY, 'boot');
      const stub = new Proxy({}, {
        get(_target, prop) {
          if (prop === 'then') return undefined;
          if (typeof prop === 'string' && /^(put|get|drop)Ai/.test(prop)) return state.obj[prop].bind(state.obj);
          return async () => undefined;
        },
      });
      const env = { Sandbox: { idFromName: () => ({}), get: () => stub }, SANDBOX_HMAC_SECRET: SECRET, SANDBOX_AI_PROXY: 'on' };
      const push = async (fields: Record<string, unknown>, signedAt = Date.now(), signed = true) => {
        const body = JSON.stringify(fields);
        return worker.fetch(new Request(`https://api-desktop.ezil.org/sandbox/${SANDBOX_NAME}/ai-credential`, { method: 'POST', body,
          headers: signed ? { 'x-ezil-signature': await mintAiCredentialSignature(SECRET, SANDBOX_NAME, new TextEncoder().encode(body), signedAt, 'POST') } : {} }), env);
      };
      const bearer = await deriveAiProxyToken(SECRET, SANDBOX_NAME, 'boot');
      const send = async (model: string) => {
        const res = await worker.fetch(new Request(`https://8443-${SANDBOX_NAME}-code.ezil.org/ai/v1/messages`, {
          method: 'POST', body: JSON.stringify({ model, max_tokens: 16 }),
          headers: { authorization: `Bearer ${bearer}`, 'content-type': 'application/json' } }), env);
        return { status: res.status, code: res.status === 200 ? null : ((await res.json()) as { error: { code: string } }).error.code };
      };
      return { ...state, push, send };
    }
    const realFetch = globalThis.fetch;
    const upstream: string[] = [];
    let t0 = 0;
    const at = (minutes: number) => setSystemTime(new Date(t0 + minutes * MINUTE));
    beforeEach(() => {
      t0 = Date.now();
      upstream.length = 0;
      globalThis.fetch = (async (request: Request) => {
        upstream.push(((await request.json()) as { model: string }).model);
        return Response.json({ ok: true });
      }) as typeof fetch;
    });
    afterEach(() => { setSystemTime(); globalThis.fetch = realFetch; });
    const browserPush = (c: Awaited<ReturnType<typeof computer>>, includedModels: readonly string[] | null) => c.push({
      accessToken: `e30.${Buffer.from(JSON.stringify({ sub: 'abcdef01-2345-6789-abcd-ef0123456789', role: 'authenticated',
        exp: Math.floor(t0 / 1000) + 3600 })).toString('base64url')}.c2ln`, includedModels });

    it('keeps the current plan past its 30 minutes, follows a paid-to-Free change, and still ends with the token', async () => {
      const c = await computer();
      expect((await browserPush(c, null)).status).toBe(200);
      const credential = c.values.get(AI_CREDENTIAL_STORAGE_KEY);
      // The tab is hidden from here on: the server refreshes the plan every 10 minutes and sends nothing else.
      for (const minute of [10, 20, 30, 40]) {
        at(minute);
        const res = await c.push({ includedModels: null });
        expect(await res.json()).toMatchObject({ ok: true, planStored: true });
      }
      at(45);
      expect(await c.send('claude-opus-5-5')).toEqual({ status: 200, code: null });
      expect(upstream).toEqual(['claude-opus-5-5']);
      // The paid plan ends: the next refresh carries Free's list, and only Flash passes.
      at(46);
      await c.push({ includedModels: [FLASH] });
      expect(await c.send('claude-opus-5-5')).toEqual({ status: 403, code: 'os_model_not_included' });
      expect(await c.send(FLASH)).toEqual({ status: 200, code: null });
      expect(upstream).toEqual(['claude-opus-5-5', FLASH]);
      // A refresh signed before the change, arriving a minute late, never reopens every model: the Worker orders by
      // the signed time, not by when the push arrives.
      at(47);
      expect(await (await c.push({ includedModels: null }, t0 + 45 * MINUTE)).json()).toMatchObject({ ok: true, planStored: false });
      expect(await c.send('claude-opus-5-5')).toEqual({ status: 403, code: 'os_model_not_included' });
      // No refresh touched the token: once it expires, a fresh plan is not enough.
      expect(c.values.get(AI_CREDENTIAL_STORAGE_KEY)).toBe(credential);
      at(61);
      await c.push({ includedModels: [FLASH] });
      expect(await c.send(FLASH)).toEqual({ status: 401, code: 'os_session_missing' });
      expect(upstream).toEqual(['claude-opus-5-5', FLASH]);
    });

    it('with no refresh (the plan could not be read) the same call waits for a plan and sends nothing', async () => {
      const c = await computer();
      await browserPush(c, null);
      at(30);
      expect(await c.send('claude-opus-5-5')).toEqual({ status: 200, code: null });
      at(31);
      expect(await c.send('claude-opus-5-5')).toEqual({ status: 503, code: 'os_plan_unavailable' });
      expect(await c.send(FLASH)).toEqual({ status: 503, code: 'os_plan_unavailable' });
      expect(upstream).toEqual(['claude-opus-5-5']);
    });

    it('refuses an unsigned, empty or malformed refresh and stores nothing; a refresh never creates a token', async () => {
      const c = await computer();
      expect((await c.push({ includedModels: [FLASH] }, Date.now(), false)).status).toBe(401);
      for (const [fields, error] of [[{}, 'included_models_missing'], [{ includedModels: [] }, 'included_models_malformed'],
        [{ includedModels: 'gemini-3.8-flash' }, 'included_models_malformed']] as const) {
        const res = await c.push(fields);
        expect(res.status).toBe(400);
        expect(await res.json()).toMatchObject({ error: error });
      }
      // A body that names a token at all, even null, is a credential push and is refused as one.
      expect((await c.push({ accessToken: null, includedModels: [FLASH] })).status).toBe(400);
      expect(c.values.has(AI_MODEL_ACCESS_STORAGE_KEY)).toBe(false);
      expect(await (await c.push({ includedModels: null })).json()).toMatchObject({ ok: true, planStored: true });
      expect(c.values.has(AI_CREDENTIAL_STORAGE_KEY)).toBe(false);
      expect(await c.send(FLASH)).toEqual({ status: 401, code: 'os_session_missing' });
      expect(upstream).toEqual([]);
    });
  });

  it('serializes concurrent starts, reuses their nonce, and rotates when the stopped launcher is restarted', async () => {
    const { obj, values } = await object();
    let running = false;
    const launched: Record<string, string>[] = [];
    obj.listProcesses = async () => running ? [{ id: 'launcher', command: 'DESKTOP_MODE=neko bash /usr/local/bin/start-desktop.sh', status: 'running' }] : [];
    obj.startProcess = async (_: string, options: { env: Record<string, string> }) => {
      launched.push(options.env); running = true; return { id: 'launcher' };
    };
    const start = () => obj.startAiDesktop('ezil.org', SANDBOX_NAME, 'DESKTOP_MODE=neko bash /usr/local/bin/start-desktop.sh', {});
    await Promise.all([start(), start()]);
    expect(launched).toHaveLength(1);
    const oldNonce = values.get(AI_PROXY_NONCE_STORAGE_KEY) as string;
    expect(launched[0]!.EZIL_AI_PROXY_TOKEN).toBe(await deriveAiProxyToken(SECRET, SANDBOX_NAME, oldNonce));
    running = false;
    await start();
    expect(launched).toHaveLength(2);
    expect(values.get(AI_PROXY_NONCE_STORAGE_KEY)).not.toBe(oldNonce);
    expect(launched[1]!.EZIL_AI_PROXY_TOKEN).not.toBe(launched[0]!.EZIL_AI_PROXY_TOKEN);
    const unconfigured = await object('');
    expect((await unconfigured.obj.aiProxyBootEnv('ezil.org', SANDBOX_NAME)).EZIL_AI_PROXY_TOKEN).toBe('');
  });

  it('keeps browser boot capabilities independent and derives a narrow per-sandbox Worker bearer', async () => {
    const { obj } = await object();
    obj.env.EZIL_BROWSER_TEST_ALLOWED_ORIGINS = 'https://fixture.test';
    obj.listProcesses = async () => [];
    const launched: Record<string, string>[] = [];
    obj.startProcess = async (_: string, options: { env: Record<string, string> }) => {
      launched.push(options.env);
      return { id: 'launcher' };
    };
    const start = (sandboxId = SANDBOX_NAME) => obj.startAiDesktop('ezil.work', sandboxId,
      'DESKTOP_MODE=neko bash /usr/local/bin/start-desktop.sh', {});

    await start();
    expect(launched[0]?.EZIL_BROWSER_TEST_ALLOWED_ORIGINS).toBeUndefined();
    obj.env.EZIL_CODE_BROWSER_MCP = 'on';
    await start();
    expect(launched[1]).toMatchObject({
      EZIL_BROWSER_TEST_ALLOWED_ORIGINS: 'https://fixture.test', EZIL_CODE_BROWSER_MCP: 'on',
    });
    expect(launched[1]?.EZIL_WORKER_BROWSER_MCP_TOKEN).toBeUndefined();

    obj.env.EZIL_CODE_BROWSER_MCP = 'off';
    obj.env.SANDBOX_MCP_BROWSER_OPEN = 'on';
    await start();
    await start('guac-1aaaaaaaabbbbbbb-1cccccccdddddddd');
    expect(launched[2]?.EZIL_CODE_BROWSER_MCP).toBeUndefined();
    expect(launched[2]?.EZIL_WORKER_BROWSER_MCP_TOKEN).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(launched[2]?.EZIL_WORKER_BROWSER_MCP_TOKEN).not.toBe(launched[3]?.EZIL_WORKER_BROWSER_MCP_TOKEN);
    expect(Object.values(launched[2] ?? {})).not.toContain(SECRET);
  });

  it('allows lifecycle transitions during browser I/O and suppresses a superseded boot receipt', async () => {
    const { obj, values } = await object();
    values.set(AI_PROXY_NONCE_STORAGE_KEY, 'old-boot');
    let resolveFetch!: (response: Response) => void;
    const upstream = new Promise<Response>(resolve => { resolveFetch = resolve; });
    let markDispatch!: () => void;
    const dispatched = new Promise<void>(resolve => { markDispatch = resolve; });
    obj.ctx.container.getTcpPort = () => ({ fetch: () => { markDispatch(); return upstream; } });

    const result = obj.openBrowserUrl('{}', Date.now() + 1_000, SANDBOX_NAME, 'test');
    await dispatched;
    await obj.withRuntimeMutation(async () => { values.set(AI_PROXY_NONCE_STORAGE_KEY, 'new-boot'); });
    resolveFetch(Response.json({ ok: true }));
    expect((await result).status).toBe(409);
  });

  it('starts Neko beside a Guacamole launcher, then reuses only the matching Neko launcher', async () => {
    const { obj, values } = await object();
    const command = 'DESKTOP_MODE=neko bash /usr/local/bin/start-desktop.sh';
    const processes = [{ id: 'guacamole', command: 'DESKTOP_MODE=guacamole bash /usr/local/bin/start-desktop.sh', status: 'running' }];
    const launched: Array<{ command: string; env: Record<string, string> }> = [];
    const killProcess = mock(async () => {});
    obj.killProcess = killProcess;
    obj.listProcesses = async () => processes;
    obj.startProcess = async (command: string, options: { env: Record<string, string> }) => {
      launched.push({ command, env: options.env });
      processes.push({ id: 'neko', command, status: 'starting' });
      return { id: 'neko' };
    };
    values.set(AI_PROXY_NONCE_STORAGE_KEY, 'old-boot');
    const start = () => obj.startAiDesktop('ezil.org', SANDBOX_NAME, command, { DESKTOP_MODE: 'neko' });
    expect(await start()).toBe('neko');
    const nonce = values.get(AI_PROXY_NONCE_STORAGE_KEY) as string;
    expect(nonce).not.toBe('old-boot');
    expect(launched).toHaveLength(1);
    expect(launched[0]).toMatchObject({ command, env: {
      DESKTOP_MODE: 'neko', EZIL_AI_PROXY_TOKEN: await deriveAiProxyToken(SECRET, SANDBOX_NAME, nonce),
    } });
    expect(await start()).toBe('neko');
    expect(launched).toHaveLength(1);
    expect(values.get(AI_PROXY_NONCE_STORAGE_KEY)).toBe(nonce);
    expect(killProcess).not.toHaveBeenCalled();
  });

  it('the real restart path rotates and injects a fresh boot token', async () => {
    const { obj, values } = await object();
    obj.env.SANDBOX_NEKO_ICE_POLICY = 'diagnostic';
    obj.withRuntimeTransition = async (operation: () => Promise<unknown>) => operation();
    let running = true;
    let exposed = [{ port: 8181, url: 'https://desktop.ezil.org' }];
    let launched: Record<string, string> = {};
    obj.getExposedPorts = async () => exposed;
    obj.listProcesses = async () => running ? [{ id: 'launcher', command: '/usr/local/bin/start-desktop.sh', status: 'running' }] : [];
    obj.killProcess = async () => { running = false; };
    obj.unexposePort = async () => { exposed = []; };
    obj.getProcess = async () => ({ status: running ? 'running' : 'completed', waitForPort: async () => {}, getLogs: async () => ({}) });
    obj.startProcess = async (_: string, options: { env: Record<string, string> }) => { launched = options.env; running = true; return { id: 'fresh' }; };
    obj.exposePort = async (port: number) => ({ url: `https://${port}-desktop.ezil.org` });
    values.set(AI_PROXY_NONCE_STORAGE_KEY, 'old-boot');
    const result = await obj.restartDesktopStack('ezil.org', SANDBOX_NAME, 'neko', 'neko');
    expect(result.ok).toBe(true);
    const nonce = values.get(AI_PROXY_NONCE_STORAGE_KEY) as string;
    expect(nonce).not.toBe('old-boot');
    expect(launched.EZIL_AI_BASE_URL).toBe(`https://8443-${SANDBOX_NAME}-code.ezil.org/ai/v1`);
    expect(launched.EZIL_AI_PROXY_TOKEN).toBe(await deriveAiProxyToken(SECRET, SANDBOX_NAME, nonce));
  });


  it('forgets credentials and nonce on teardown even when no container remains', async () => {
    const { obj, values } = await object();
    obj.ctx.container.running = false;
    obj.cancelWorkspaceFlushLoop = async () => {};
    values.set(AI_CREDENTIAL_STORAGE_KEY, { token: 'stored', expiresAt: Date.now() + 3600_000 });
    values.set(AI_PROXY_NONCE_STORAGE_KEY, 'old');
    // The inherited SDK destroy cannot run under Bun; the production method catches
    // that failure after deleting AI state, so the privacy postcondition is testable.
    await obj.terminateSandboxWithCheckpoint();
    expect(values.has(AI_CREDENTIAL_STORAGE_KEY)).toBe(false);
    expect(values.has(AI_PROXY_NONCE_STORAGE_KEY)).toBe(false);
  });

  it('preserves the teardown outcome when the SDK throws an empty diagnostic', async () => {
    const { obj } = await object();
    obj.ctx.container.running = false;
    obj.cancelWorkspaceFlushLoop = async () => {};
    const sdk = Object.getPrototypeOf(Object.getPrototypeOf(obj));
    const destroy = spyOn(sdk, 'destroy').mockRejectedValue(new Error('  '));
    const logs = spyOn(console, 'error').mockImplementation(() => {});
    try {
      expect(await obj.terminateSandboxWithCheckpoint()).toMatchObject({ ok: true, outcome: 'not_running' });
    } finally {
      destroy.mockRestore();
      logs.mockRestore();
    }
  });

});


describe('Worker JSON error response boundary', () => {
  it('returns a truthful retryable503 when a central CF start is admission-paused', async () => {
    const logs = spyOn(console, 'error').mockImplementation(() => {});
    try {
      const { binding } = fakeSandboxNamespace({ restartThrows: new Error('computer_updating') });
      const res = await worker.fetch(new Request(`https://api-desktop.ezil.org/sandbox/${SANDBOX_NAME}/restart`, { method: 'POST' }),
        { Sandbox: binding, CF_CONTAINER_ADMISSION_PAUSED: '1' });
      expect(res.status).toBe(503); expect(res.headers.get('retry-after')).toBe('10');
      expect(res.headers.get('cache-control')).toBe('no-store');
      expect(await res.json()).toEqual({ ok: false, error: 'computer_updating',
        notice: 'Computers are being updated. Please retry shortly.', retryAfterSeconds: 10 });
    } finally { logs.mockRestore(); }
  });

  it('keeps explicit route error codes when an exception names a different public code', async () => {
    const logs = spyOn(console, 'error').mockImplementation(() => {});
    try {
      const thrown = new Error('setsockoptint: private runtime failure');
      const bucket = {
        list: async () => { throw thrown; },
        delete: async () => { throw thrown; },
      };
      for (const action of ['drain', 'ack']) {
        const res = await worker.fetch(
          new Request(`https://api-desktop.ezil.org/telemetry/${action}`, {
            method: 'POST',
            headers: { authorization: `Bearer ${await mintToken()}` },
            body: JSON.stringify({ keys: ['v1/a.ndjson'] }),
          }),
          { TELEMETRY_R2_BUCKET: bucket, SANDBOX_HMAC_SECRET: SECRET },
        );
        expect(res.status).toBe(500);
        expect(await res.json()).toEqual({ ok: false, error: `telemetry_${action}_failed` });
      }
      const { binding } = fakeSandboxNamespace({ containerResponse: () => { throw thrown; } });
      const res = await worker.fetch(
        new Request(`https://api-desktop.ezil.org/sandbox/${SANDBOX_NAME}/browser/health`, {
          headers: { authorization: `Bearer ${await mintToken()}` },
        }),
        { Sandbox: binding, SANDBOX_HMAC_SECRET: SECRET },
      );
      expect(res.status).toBe(502);
      expect(await res.json()).toEqual({ ok: false, error: 'browser_sidecar_unreachable', port: 9223 });
      expect(logs).toHaveBeenCalledWith('[worker] response error:', thrown);
    } finally { logs.mockRestore(); }
  });

  it('returns internal_error for thrown messages and strings, logging details only on the server', async () => {
    const logs = spyOn(console, 'error').mockImplementation(() => {});
    try {
      const error = new Error('private SDK message');
      error.stack = 'Error: private SDK message\n    at /srv/private.ts:42';
      for (const thrown of [error, 'private_code_shaped_secret']) {
        const { binding } = fakeSandboxNamespace({ restartThrows: thrown });
        const res = await worker.fetch(
          new Request(`https://api-desktop.ezil.org/sandbox/${SANDBOX_NAME}/restart`, { method: 'POST' }),
          { Sandbox: binding },
        );
        expect(res.status).toBe(500);
        const text = await res.text();
        expect(JSON.parse(text)).toEqual({ ok: false, sandboxName: SANDBOX_NAME, error: 'internal_error' });
        expect(text).not.toContain('private');
        expect(logs).toHaveBeenCalledWith('[worker] response error:', thrown);
      }
    } finally { logs.mockRestore(); }
  });

  it('names the two deterministic runtime failures with public codes, never their text', async () => {
    const logs = spyOn(console, 'error').mockImplementation(() => {});
    try {
      for (const [thrown, code] of [
        [new Error('setsockoptint: operation not permitted at /srv/private.ts:9'), 'sandbox_runtime_blocked'],
        [new Error('CustomDomainRequiredError: Port exposure requires a custom domain (private.example)'), 'custom_domain_required'],
        ['SETSOCKOPTINT: private runtime failure', 'sandbox_runtime_blocked'],
        ['Port exposure requires a custom domain: private.example', 'custom_domain_required'],
      ] as const) {
        const { binding } = fakeSandboxNamespace({ restartThrows: thrown });
        const res = await worker.fetch(
          new Request(`https://api-desktop.ezil.org/sandbox/${SANDBOX_NAME}/restart`, { method: 'POST' }),
          { Sandbox: binding },
        );
        expect(res.status).toBe(500);
        const text = await res.text();
        expect(JSON.parse(text)).toEqual({ ok: false, sandboxName: SANDBOX_NAME, error: code });
        expect(text).not.toContain('private');
        expect(logs).toHaveBeenCalledWith('[worker] response error:', thrown);
      }
    } finally { logs.mockRestore(); }
  });

  it('selects allowlisted constants from thrown codes and code-prefixed messages', async () => {
    const logs = spyOn(console, 'error').mockImplementation(() => {});
    try {
      for (const [thrown, code] of [
        ['migrating', 'migrating'],
        [new Error('focus_switch_failed: private diagnostic'), 'focus_switch_failed'],
        ['head_moved: private diagnostic', 'head_moved'],
        ['screen_upstream_418', 'screen_upstream_418'],
        ['screen_upstream_999: private diagnostic', 'internal_error'],
        ['sandbox_runtime_blocked', 'sandbox_runtime_blocked'],
        ['custom_domain_required', 'custom_domain_required'],
      ] as const) {
        const { binding } = fakeSandboxNamespace({ restartThrows: thrown });
        const res = await worker.fetch(
          new Request(`https://api-desktop.ezil.org/sandbox/${SANDBOX_NAME}/restart`, { method: 'POST' }),
          { Sandbox: binding },
        );
        expect(res.status).toBe(500);
        const text = await res.text();
        expect(JSON.parse(text)).toEqual({ ok: false, sandboxName: SANDBOX_NAME, error: code });
        expect(text).not.toContain('private');
        expect(logs).toHaveBeenCalledWith('[worker] response error:', thrown);
      }
    } finally { logs.mockRestore(); }
  });

  it('strips diagnostic suffixes, preserves protocol codes, and logs the original detail', async () => {
    const logs = spyOn(console, 'error').mockImplementation(() => {});
    try {
      for (const [input, output] of [
        ['focus_switch_failed: PRIVATE_MESSAGE', 'focus_switch_failed'],
        ['screen_upstream_418', 'screen_upstream_418'],
        ['screen_upstream_999 PRIVATE_MESSAGE', 'internal_error'],
        ['acceptance_fault_bad_request', 'acceptance_fault_bad_request'],
        ['head_moved', 'head_moved'],
      ]) {
        const { binding } = fakeSandboxNamespace({ restartResult: { ok: false, error: input } });
        const res = await worker.fetch(
          new Request(`https://api-desktop.ezil.org/sandbox/${SANDBOX_NAME}/restart`, { method: 'POST' }),
          { Sandbox: binding },
        );
        expect(await res.json()).toMatchObject({ ok: false, error: output });
        if (input !== output) expect(logs).toHaveBeenCalledWith('[worker] response error:', input);
      }
    } finally { logs.mockRestore(); }
  });

  it('removes nested diagnostic fields while preserving trusted public error codes', async () => {
    const logs = spyOn(console, 'error').mockImplementation(() => {});
    try {
      const { binding } = fakeSandboxNamespace({ restartResult: {
        ok: false, error: 'migrating', detail: 'PRIVATE_DETAIL', message: 'PRIVATE_MESSAGE', stack: 'PRIVATE_STACK',
        steps: [{ error: new Error('PRIVATE_ERROR'), detail: 'PRIVATE_NESTED_DETAIL' }],
      } });
      const res = await worker.fetch(
        new Request(`https://api-desktop.ezil.org/sandbox/${SANDBOX_NAME}/restart`, { method: 'POST' }),
        { Sandbox: binding },
      );
      expect(res.status).toBe(409);
      const text = await res.text();
      expect(text).not.toContain('PRIVATE');
      expect(JSON.parse(text)).toEqual({ ok: false, sandboxName: SANDBOX_NAME, error: 'migrating', steps: [{ error: 'internal_error' }] });
      expect(logs.mock.calls.length).toBeGreaterThan(0);
    } finally { logs.mockRestore(); }
  });
});

// Code's folder bridge, through worker.fetch(): the realm comes from the Worker's EXISTING preview zone
// (src/code-folder-bridge.ts codeShellOriginsFor), never from a setting of its own. Each zone's editors report to
// exactly their own app: production's (unset, ezil.org) to https://os.ezil.work, staging's (ezil.work) to os-staging.
describe('Code folder bridge on the code host: each realm reports to its own app, by the existing preview zone', () => {
  const WORKBENCH = '<!DOCTYPE html><html><head><script nonce="0f3c1e9a-8b7d-4c2e-9f10-3a5b6c7d8e9f">performance.mark("x")</script>'
    + '<meta charset="utf-8" /></head><body></body></html>';
  const workbenchAt = async (host: string, zone: Record<string, string>) => {
    const { mintPreviewBootstrapToken } = await import('./hmac');
    const { binding } = fakeSandboxNamespace({
      containerResponse: () => new Response(WORKBENCH, { status: 200, headers: { 'content-type': 'text/html' } }),
    });
    const env = { Sandbox: binding, SANDBOX_HMAC_SECRET: SECRET, ...zone };
    const token = await mintPreviewBootstrapToken(SECRET, SANDBOX_NAME);
    const boot = await worker.fetch(new Request(`https://${host}/preview-bootstrap?token=${encodeURIComponent(token)}`), env);
    const cookie = /ezil_preview=([^;]+)/.exec(boot.headers.get('set-cookie') ?? '')?.[1] ?? '';
    expect(cookie.length).toBeGreaterThan(0);
    const res = await worker.fetch(new Request(`https://${host}/preview/`, { headers: { cookie: `ezil_preview=${cookie}` } }), env);
    expect(res.status).toBe(200);
    return res.text();
  };

  it('production (zone unset, ezil.org): the workbench gets one bridge, reporting to the production app only', async () => {
    const body = await workbenchAt(CODE_HOST, {});
    expect(body.split('data-ezil-folder-bridge').length - 1).toBe(1);
    expect(body).toContain(JSON.stringify(['https://os.ezil.work']));
    for (const other of ['os.ezil.org', 'os-staging.ezil.work', 'vercel.app', '"*"']) expect(body).not.toContain(other);
    expect(body).toContain('performance.mark("x")');
  });

  it('staging (zone ezil.work): the workbench gets the bridge, reporting to the staging shell only', async () => {
    const body = await workbenchAt(`8443-${SANDBOX_NAME}-code.ezil.work`, { SANDBOX_PREVIEW_ZONE_ROOT: 'ezil.work' });
    expect(body.split('data-ezil-folder-bridge').length - 1).toBe(1);
    expect(body).toContain(JSON.stringify(['https://os-staging.ezil.work']));
    // The older image's composer notice is hidden by the same insertion, once.
    expect(body.split('<style data-ezil-legacy-notice="1">.chat-viewpane .interactive-session>.interactive-input-part::after'
      + '{content:none!important;display:none!important}</style>').length - 1).toBe(1);
  });
});

describe('staging signed account balance on the credential-control route', () => {
  const owner = 'abcdef01-2345-6789-abcd-ef0123456789';
  const computerId = 'fedcba98-7654-3210-fedc-ba9876543210';
  const path = '/sandbox/' + SANDBOX_NAME + '/ai-credential';
  async function signed(secret = SECRET, generation = 1, provider: 'cloudflare' | 'aws-ec2' = 'cloudflare', leaseEpoch = 0) {
    const auth = await mintPreviewTokenV2(secret, {
      ts: Date.now(), userId: owner, computerId, sandboxId: SANDBOX_NAME, provider,
      generation, leaseEpoch, store: '',
    }, { method: 'GET', path, body: '' });
    return { 'x-ezil-auth': auth };
  }

  it('requires v2 on the exact staged service and reads an existing boot without any lifecycle calls', async () => {
    const expiresAt = Date.now() + 3_600_000;
    const token = 'e30.' + Buffer.from(JSON.stringify({ sub: owner, role: 'authenticated', exp: expiresAt / 1000 })).toString('base64url') + '.fixture';
    const { binding, calls } = fakeSandboxNamespace({ aiAccountFixture: { boot: 'live-boot', credential: { token, expiresAt } } });
    const env = { Sandbox: binding, SANDBOX_HMAC_SECRET: SECRET, EZIL_AI_GATEWAY_URL: 'https://ai-staging.ezil.work' };
    const staged = 'https://api-desktop-staging.ezil.work' + path;
    const fetch = spyOn(globalThis, 'fetch').mockImplementation(async function (this: unknown) {
      // Workerd rejects global fetch when it is invoked as a method on the dependency object.
      if (this !== undefined && this !== globalThis) throw new TypeError('Invalid global fetch receiver');
      return Response.json({ available_micro: '17', held_micro: '2', account_public_id: 'private-fixture' });
    });
    try {
      expect((await worker.fetch(new Request(staged, { headers: { authorization: 'Bearer ' + await mintToken() } }), env)).status).toBe(401);
      const mission = 'synthetic-mission-signature-fixture';
      expect((await worker.fetch(new Request(staged, { headers: await signed(mission) }),
        { ...env, SANDBOX_MISSION_HMAC_SECRET: mission })).status).toBe(401);
      expect((await worker.fetch(new Request('https://api-desktop.ezil.work' + path, { headers: await signed() }), env)).status).toBe(404);
      expect((await worker.fetch(new Request(staged, { headers: await signed() }),
        { ...env, EZIL_AI_GATEWAY_URL: 'https://ai.ezil.work' })).status).toBe(404);
      for (const headers of [
        await signed(SECRET, 2), await signed(SECRET, 1, 'cloudflare', 1), await signed(SECRET, 1, 'aws-ec2', 1),
      ]) expect((await worker.fetch(new Request(staged, { headers }), env)).status).toBe(401);
      const stopped = fakeSandboxNamespace({ aiAccountFixture: { boot: null, credential: { token, expiresAt } } });
      expect((await worker.fetch(new Request(staged, { headers: await signed() }), { ...env, Sandbox: stopped.binding })).status).toBe(503);
      expect(fetch).not.toHaveBeenCalled();
      const response = await worker.fetch(new Request(staged, { headers: await signed() }), env);
      expect(response.status).toBe(200);
      expect(await response.json()).toEqual({ balanceMicro: '17', heldMicro: '2' });
      const legacyPin = await worker.fetch(new Request(staged, { headers: await signed(SECRET, 0) }), env);
      expect(legacyPin.status).toBe(200);
      expect(fetch).toHaveBeenCalledTimes(2);
      expect(calls.startProcess).toEqual([]);
      expect(calls.exec).toBe(0);
      expect(calls.aiStored).toEqual([]);
      expect(calls.aiDeletes).toBe(0);
    } finally { fetch.mockRestore(); }
  });
});

describe('Editor bridge sync on the code host (./editor-bridge.ts)', () => {
  const userId = 'abcdef01-2345-6789-abcd-ef0123456789';
  const OS_URL = 'https://os-staging.ezil.work';
  const computerId = 'fedcba98-7654-3210-fedc-ba9876543210';
  const unrelatedId = 'fedcba98-7654-3210-fedc-000000000000';
  const SYNC = { protocol: 1, ownerId: 'window-a', epoch: 0 };
  const expectedSignature = (ts: string, sandbox: string, body: string) => {
    const { createHash, createHmac } = require('node:crypto') as typeof import('node:crypto');
    const hash = createHash('sha256').update(body).digest('hex');
    return `v1=${createHmac('sha256', SECRET).update(`editor-bridge.v1.${ts}.${sandbox}.${hash}`).digest('hex')}`;
  };

  it('Cloudflare: only this boot\'s token reaches OS, as one signed fixed forward; everything else stays here', async () => {
    const { binding, calls } = fakeSandboxNamespace({ exposePort: () => true });
    const env = { Sandbox: binding, SANDBOX_HMAC_SECRET: SECRET, SANDBOX_DESKTOP_MODE: 'neko', SANDBOX_NEKO_ICE_POLICY: 'diagnostic',
      SANDBOX_WORKSPACE_R2_BUCKET: {}, EZIL_OS_BRIDGE_URL: OS_URL, EZIL_EDITOR_BRIDGE_ENVIRONMENT: 'staging',
      EZIL_EDITOR_BRIDGE_TARGETS: `cloudflare:${computerId}` };
    const start = async (legacy = false) => {
      const path = '/sandbox/preview';
      const body = JSON.stringify({ token: legacy ? await mintToken() : undefined, userId, projectId: computerId, desktopMode: 'neko' });
      const auth = legacy ? undefined : await mintPreviewTokenV2(SECRET, {
        ts: Date.now(), sandboxId: SANDBOX_NAME, userId, computerId, provider: 'cloudflare', store: '', generation: 0, leaseEpoch: 0,
      }, { method: 'POST', path, body });
      expect((await worker.fetch(new Request('https://api-desktop.ezil.org' + path, {
        method: 'POST', body, headers: auth ? { 'x-ezil-auth': auth } : {},
      }), env)).status).toBe(200);
      expect(calls.editorBootComputerIds.at(-1)).toBe(legacy ? undefined : computerId);
      return deriveEditorBridgeToken(SECRET, SANDBOX_NAME, calls.aiNonces.at(-1)!);
    };
    const firstBoot = await start();
    const aiToken = calls.startProcess.at(-1)!.env.EZIL_AI_PROXY_TOKEN as string;
    const host = `https://8443-${SANDBOX_NAME}-code.ezil.org`;
    const sync = (bearer: string | null, init: RequestInit = {}, path = '/editor-bridge/v1/sync', extraHeaders: Record<string, string> = {}) =>
      new Request(host + path, { method: 'POST', body: JSON.stringify(SYNC), ...init,
        headers: { 'content-type': 'application/json', cookie: 'ezil_preview=not-a-bridge-token', ...(bearer === null ? {} : { authorization: `Bearer ${bearer}` }), ...extraHeaders } });
    const realFetch = globalThis.fetch;
    const upstream: { url: string; headers: Headers; body: string }[] = [];
    let answer = () => Response.json({ ok: true, protocol: 1, owner: 'self', epoch: 1, deliver: [] });
    globalThis.fetch = (async (request: Request) => {
      upstream.push({ url: request.url, headers: request.headers, body: await request.text() });
      return answer();
    }) as typeof fetch;
    try {
      const ok = await worker.fetch(sync(firstBoot), env);
      expect(ok.status).toBe(200);
      expect(await ok.json()).toMatchObject({ owner: 'self', epoch: 1 });
      expect(upstream).toHaveLength(1);
      const sent = upstream[0]!;
      expect(sent.url).toBe(`${OS_URL}/api/editor-bridge/v1/sync`);
      expect(sent.body).toBe(JSON.stringify(SYNC));
      expect([...sent.headers.keys()].sort()).toEqual(['content-type', 'x-ezil-sandbox', 'x-ezil-signature', 'x-ezil-timestamp']);
      expect(sent.headers.get('x-ezil-sandbox')).toBe(SANDBOX_NAME);
      expect(Math.abs(Number(sent.headers.get('x-ezil-timestamp')) - Date.now() / 1000)).toBeLessThan(5);
      expect(sent.headers.get('x-ezil-signature')).toBe(expectedSignature(sent.headers.get('x-ezil-timestamp')!, SANDBOX_NAME, sent.body));
      upstream.length = 0;

      // Refused here, never forwarded: no or wrong token, THE AI PROXY TOKEN (it is not chat authority),
      // another computer's token, a preview cookie, other paths and methods.
      expect(aiToken).toMatch(/^[0-9a-f]{64}$/);
      expect(aiToken).not.toBe(firstBoot);
      for (const bad of [null, 'f'.repeat(64), aiToken, await deriveEditorBridgeToken(SECRET, 'guac-0000000000000000-0000000000000000', calls.aiNonces[0]!)]) {
        const res = await worker.fetch(sync(bad), env);
        expect(res.status).toBe(401);
        expect(await res.json()).toEqual({ error: { code: 'os_bridge_unauthorized', source: 'ezil-os-bridge' } });
      }
      expect((await worker.fetch(sync(firstBoot, { method: 'GET', body: undefined }), env)).status).toBe(405);
      for (const path of ['/editor-bridge', '/editor-bridge/v1/sync/x', '/editor-bridge/v1/command', '/editor-bridge/v1/sync?x=1', '/editor-bridge/../ai/v1/models']) {
        expect([path, (await worker.fetch(sync(firstBoot, {}, path), env)).status]).toEqual([path, 404]);
      }
      for (const headers of [{}, { 'content-length': '1' }]) {
        const big = await worker.fetch(sync(firstBoot, { body: 'x'.repeat(256 * 1024 + 1) }, undefined, headers), env);
        expect(big.status).toBe(413);
      }
      expect(upstream).toHaveLength(0);

      // OS answers pass through with their status; a redirect or an unreachable OS is a 502, never followed.
      answer = () => Response.json({ error: 'unknown_computer' }, { status: 404 });
      expect((await worker.fetch(sync(firstBoot), env)).status).toBe(404);
      answer = () => new Response(null, { status: 302, headers: { location: 'https://evil.example/' } });
      expect((await worker.fetch(sync(firstBoot), env)).status).toBe(502);
      answer = () => { throw new TypeError('network'); };
      expect((await worker.fetch(sync(firstBoot), env)).status).toBe(502);
      answer = () => Response.json({ ok: true });

      // Off unless the staging Worker pins its exact OS origin; no secret is a 503.
      for (const deployment of [undefined, 'production']) {
        expect((await worker.fetch(sync(firstBoot), { ...env, EZIL_EDITOR_BRIDGE_ENVIRONMENT: deployment })).status).toBe(404);
      }
      expect((await worker.fetch(sync(firstBoot), { ...env, EZIL_OS_BRIDGE_URL: 'https://os.ezil.work' })).status).toBe(404);
      upstream.length = 0;
      for (const osUrl of [undefined, '', 'http://os.ezil.work', 'https://os.ezil.work/api', 'https://user:pw@os.ezil.work', 'not a url']) {
        expect([osUrl, (await worker.fetch(sync(firstBoot), { ...env, EZIL_OS_BRIDGE_URL: osUrl })).status]).toEqual([osUrl, 404]);
      }
      expect((await worker.fetch(sync(firstBoot), { ...env, SANDBOX_HMAC_SECRET: undefined })).status).toBe(503);
      expect(upstream).toHaveLength(0);

      // A restarted computer gets a new nonce: the old boot's token is dead, the new one works.
      const legacyBoot = await start(true);
      expect((await worker.fetch(sync(legacyBoot), env)).status).toBe(404);
      const secondBoot = await start();
      expect(secondBoot).not.toBe(firstBoot);
      expect((await worker.fetch(sync(firstBoot), env)).status).toBe(401);
      expect((await worker.fetch(sync(secondBoot), env)).status).toBe(200);
      expect(calls.containerFetch).toHaveLength(0);
    } finally { globalThis.fetch = realFetch; }
  });

  it('only a bound signed v2 CF restart carries the full computer ID to the boot gate', async () => {
    const { binding, calls } = fakeSandboxNamespace({});
    const url = `https://api-desktop-staging.ezil.work/sandbox/${SANDBOX_NAME}/restart`;
    const body = '{}';
    const path = new URL(url).pathname;
    const request = (headers: HeadersInit) => new Request(url, { method: 'POST', body, headers });
    const sign = (id: string) => mintPreviewTokenV2(SECRET, {
      ts: Date.now(), sandboxId: SANDBOX_NAME, userId, computerId: id, provider: 'cloudflare', store: '', generation: 0, leaseEpoch: 0,
    }, { method: 'POST', path, body });
    const env = { Sandbox: binding, SANDBOX_PREVIEW_ZONE_ROOT: 'ezil.work', SANDBOX_HMAC_SECRET: SECRET };
    expect((await worker.fetch(request({ authorization: `Bearer ${await mintToken()}` }), env)).status).toBe(200);
    expect((await worker.fetch(request({ 'x-ezil-auth': await sign(computerId) }), env)).status).toBe(200);
    expect((await worker.fetch(request({ 'x-ezil-auth': await sign('aaaabbbb-cccc-4444-8888-999900001111') }), env)).status).toBe(200);
    expect(calls.restartDesktopStack.map(call => call.computerId)).toEqual([undefined, computerId, undefined]);
  });

  it('AWS restart stages the existing AI config for unrelated hosts and adds Editor authority only for the selected computer', async () => {
    const configs: Array<Record<string, unknown>> = [];
    const env = {
      AWS_ROUTING_ENABLED: 'on', AWS_ORIGIN_ZONE: 'origin.ezil.work', AWS_ORIGIN_ZONE_ALLOWLIST: 'origin.ezil.work',
      SANDBOX_PREVIEW_ZONE_ROOT: 'ezil.work', SANDBOX_HMAC_SECRET: SECRET, EZIL_OS_BRIDGE_URL: OS_URL,
      EZIL_EDITOR_BRIDGE_ENVIRONMENT: 'staging', SANDBOX_NEKO_TURN_KEY_ID: 'fixture-turn-id',
      SANDBOX_NEKO_TURN_API_TOKEN: 'fixture-only-key', SANDBOX_NEKO_TURN_TTL_SECONDS: '300',
    };
    const nonce = 'fixture-aws-ai-nonce';
    const controlKey = Buffer.alloc(32, 7).toString('base64');
    const realFetch = globalThis.fetch;
    globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = new URL(input instanceof Request ? input.url : input);
      if (url.hostname === 'rtc.live.cloudflare.com') {
        return Response.json({ iceServers: [{ urls: ['turn:relay.example:3478'], username: 'test', credential: 'fixture' }] });
      }
      expect(url.hostname).toBe(`c-${SANDBOX_NAME}-g1-e2.origin.ezil.work`);
      if (url.pathname.endsWith('/desktop')) {
        return Response.json({ ok: true, desktop: 'running', ice: 'applied', configured: false, expiresAt: null,
          aiConfigured: true, bootId: '11111111-1111-4111-8111-111111111111' });
      }
      if (url.pathname.includes('/ice/')) {
        configs.push(JSON.parse(String(init?.body)).ai);
        return Response.json({ ok: true, state: 'already_running' });
      }
      expect(url.pathname).toContain('/restart-desktop/');
      return Response.json({ ok: true, state: 'restart_requested' });
    }) as typeof fetch;
    try {
      const raw = JSON.stringify({ requestId: 'a'.repeat(64) });
      const path = `/sandbox/${SANDBOX_NAME}/restart`;
      const send = async (id: string, targets?: string) => {
        const record = { computerId: id, sandboxId: SANDBOX_NAME, controlKey, generation: 1, leaseEpoch: 2, originVerified: true };
        const token = await mintPreviewTokenV2(SECRET, {
          ts: Date.now(), sandboxId: SANDBOX_NAME, userId, computerId: id, provider: 'aws-ec2', store: '', generation: 1, leaseEpoch: 2,
        }, { method: 'POST', path, body: raw });
        return worker.fetch(new Request('https://api-desktop-staging.ezil.work' + path, {
          method: 'POST', body: raw, headers: { 'x-ezil-auth': token },
        }), { ...env, EZIL_EDITOR_BRIDGE_TARGETS: targets,
          AWS_TUNNELS: { idFromName: (id: string) => id, get: () => ({ fetch: async (request: Request) =>
            new URL(request.url).pathname === '/ai-nonce' ? Response.json({ nonce }) : Response.json({ record }) }) },
        });
      };
      expect((await send(computerId)).status).toBe(202);
      expect((await send(unrelatedId, `aws-ec2:${computerId}`)).status).toBe(202);
      expect((await send(computerId, `cloudflare:${computerId}`)).status).toBe(202);
      expect((await send(computerId, `aws-ec2:${computerId}`)).status).toBe(202);
      const publicConfig = {
        baseUrl: `https://aws-8443-${SANDBOX_NAME}-aws.ezil.work/ai/v1`,
        proxyToken: await deriveAiProxyToken(SECRET, SANDBOX_NAME, nonce),
      };
      expect(configs).toEqual([
        publicConfig, publicConfig, publicConfig,
        { ...publicConfig, editorToken: await deriveEditorBridgeToken(SECRET, SANDBOX_NAME, nonce) },
      ]);
    } finally {
      globalThis.fetch = realFetch;
    }
  });

  it('AWS: only the tunnel record\'s current nonce; a fenced or absent record, or the Cloudflare nonce, is refused', async () => {
    const { binding, calls } = fakeSandboxNamespace({});
    let nonce: string | null = 'aws-boot-one';
    let present = true;
    let recordComputerId = computerId;
    const env = { Sandbox: binding, SANDBOX_HMAC_SECRET: SECRET, AWS_ROUTING_ENABLED: 'on', EZIL_OS_BRIDGE_URL: OS_URL, EZIL_EDITOR_BRIDGE_ENVIRONMENT: 'staging',
      EZIL_EDITOR_BRIDGE_TARGETS: `aws-ec2:${computerId}`,
      SANDBOX_PREVIEW_ZONE_ROOT: 'ezil.org', AWS_ORIGIN_ZONE: 'origin.ezil.org', AWS_ORIGIN_ZONE_ALLOWLIST: 'origin.ezil.org',
      AWS_TUNNELS: { idFromName: (id: string) => id, get: (id: string) => ({ fetch: async () =>
        Response.json({ record: present ? { sandboxId: id, computerId: recordComputerId, aiProxyNonce: nonce } : null }) }) } };
    const origin = `https://aws-8443-${SANDBOX_NAME}-aws.ezil.org`;
    const req = async (bearer: string | null, host = origin) => new Request(`${host}/editor-bridge/v1/sync`, {
      method: 'POST', body: JSON.stringify(SYNC),
      headers: { 'content-type': 'application/json', ...(bearer === null ? {} : { authorization: `Bearer ${bearer}` }) } });
    const realFetch = globalThis.fetch;
    const upstream: Request[] = [];
    globalThis.fetch = (async (request: Request) => { upstream.push(request); return Response.json({ ok: true }); }) as typeof fetch;
    try {
      const good = await deriveEditorBridgeToken(SECRET, SANDBOX_NAME, 'aws-boot-one');
      expect((await worker.fetch(await req(good), env)).status).toBe(200);
      // The AI proxy token for the same boot is not chat authority, and the bridge token is not AI authority.
      expect((await worker.fetch(await req(await deriveAiProxyToken(SECRET, SANDBOX_NAME, 'aws-boot-one')), env)).status).toBe(401);
      const aiWithBridgeToken = await worker.fetch(new Request(`${origin}/ai/v1/models`, { headers: { authorization: `Bearer ${good}` } }), env);
      expect(aiWithBridgeToken.status).toBe(401);
      expect(upstream[0]!.headers.get('x-ezil-sandbox')).toBe(SANDBOX_NAME);
      upstream.length = 0;
      for (const bad of [null, await deriveEditorBridgeToken(SECRET, SANDBOX_NAME, 'cloudflare-boot'), await deriveEditorBridgeToken(SECRET, 'guac-0000000000000000-0000000000000000', 'aws-boot-one')]) {
        expect((await worker.fetch(await req(bad), env)).status).toBe(401);
      }
      nonce = 'aws-boot-two';
      expect((await worker.fetch(await req(good), env)).status).toBe(401);
      nonce = null;
      expect((await worker.fetch(await req(good), env)).status).toBe(401);
      present = false; nonce = 'aws-boot-one';
      expect((await worker.fetch(await req(good), env)).status).toBe(404);
      present = true; recordComputerId = unrelatedId;
      expect((await worker.fetch(await req(good), env)).status).toBe(404);
      recordComputerId = computerId;
      expect((await worker.fetch(await req(good), { ...env, EZIL_EDITOR_BRIDGE_TARGETS: `cloudflare:${computerId}` })).status).toBe(404);
      for (const over of [{ AWS_ROUTING_ENABLED: 'off' }, { AWS_ORIGIN_ZONE_ALLOWLIST: '' }, { AWS_TUNNELS: undefined }]) {
        expect((await worker.fetch(await req(good), { ...env, ...over })).status).toBe(404);
      }
      for (const host of [origin.replace('8443', '8181'), origin.replace('-aws.', '-code.')]) {
        expect((await worker.fetch(await req(good, host), env)).status).not.toBe(200);
      }
      expect(upstream).toHaveLength(0);
      expect(calls.containerFetch).toHaveLength(0);
    } finally { globalThis.fetch = realFetch; }
  });
});
