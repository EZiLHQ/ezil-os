import { describe, expect, it } from 'bun:test';
import { readFileSync } from 'node:fs';
import { codeShellOriginsFor } from './code-folder-bridge';
import { appPortFor, codePortFor, portFor } from './desktop-mode';
import { AWS_BROWSER_ROUTE_TOKEN } from './aws-origin';
import { exactCacheEligible, resolveGatewayUrl } from './ai-proxy';
import { panelIntentPolicyFromEnv } from './aws-panel-intent';

interface WorkerConfig {
  name: string;
  compatibility_flags: string[];
  vars: Record<string, string>;
  routes: Array<{ pattern: string; zone_name: string }>;
  containers: Array<{ name?: string; class_name: string; image: string; max_instances: number }>;
  durable_objects: { bindings: Array<{ name: string; class_name: string; script_name?: string }> };
  migrations: Array<{ tag: string; new_sqlite_classes: string[] }>;
  r2_buckets: Array<{ binding: string; bucket_name: string }>;
}

const config = Bun.TOML.parse(readFileSync(new URL('../wrangler.toml', import.meta.url), 'utf8')) as
  WorkerConfig & { env: { staging: WorkerConfig } };
const staging = config.env.staging;

describe('staging Worker resources and routes', () => {
  it('enables inbound Browser cancellation only in staging and retains Node compatibility', () => {
    expect(config.compatibility_flags).toEqual(['nodejs_compat']);
    expect(staging.compatibility_flags).toEqual(['nodejs_compat', 'enable_request_signal']);
  });

  it('uses its own Worker, container application and local Sandbox namespace', () => {
    expect(staging.name).toBe('ezil-os-worker-staging');
    expect(staging.name).not.toBe(config.name);
    expect(staging.durable_objects.bindings).toEqual([
      { name: 'Sandbox', class_name: 'Sandbox' },
      { name: 'AWS_TUNNELS', class_name: 'AwsTunnelRegistry' },
    ]);
    expect(staging.migrations).toEqual([
      { tag: 'v1', new_sqlite_classes: ['Sandbox'] },
      { tag: 'v2', new_sqlite_classes: ['AwsTunnelRegistry'] },
    ]);
    expect(staging.containers).toHaveLength(1);
    expect(staging.containers[0].name).toBe('ezil-os-worker-staging-sandbox');
    expect(staging.containers[0].class_name).toBe('Sandbox');
    expect(staging.containers[0].image).toBe(config.containers[0].image);
    expect(staging.containers[0].max_instances).toBeGreaterThan(0);
    for (const container of config.containers) {
      expect(staging.containers[0].name).not.toBe(container.name);
    }
  });

  it('binds separate workspace and telemetry buckets, neither shared with production', () => {
    expect(staging.r2_buckets).toEqual([
      { binding: 'SANDBOX_WORKSPACE_R2_BUCKET', bucket_name: 'ezil-sandbox-workspaces-staging' },
      { binding: 'TELEMETRY_R2_BUCKET', bucket_name: 'ezil-telemetry-spool-staging' },
    ]);
    const productionBuckets = config.r2_buckets.map((bucket) => bucket.bucket_name);
    for (const bucket of staging.r2_buckets) expect(productionBuckets).not.toContain(bucket.bucket_name);
  });

  it('explicitly configures neko with relay-only ICE and the separate bare zone', () => {
    expect(staging.vars).toEqual({
      SANDBOX_PREVIEW_ZONE_ROOT: 'ezil.work',
      SANDBOX_DEFAULT_DESKTOP_MODE: 'neko',
      SANDBOX_NEKO_ICE_POLICY: 'relay',
      SANDBOX_NEKO_TURN_TTL_SECONDS: '300',
      SANDBOX_AI_PROXY: 'on',
      // os-staging's own Gateway (isolated issuer and store); production stays ai.ezil.work.
      EZIL_AI_GATEWAY_URL: 'https://ai-staging.ezil.work',
      AWS_ROUTING_ENABLED: 'on',
      AWS_ORIGIN_ZONE: 'ezil.work',
      AWS_ORIGIN_ZONE_ALLOWLIST: 'ezil.work',
      EZIL_EDITOR_BRIDGE_ENVIRONMENT: 'staging',
      EZIL_PROFILE_EDITOR_ADMISSION: 'enabled',
      PANEL_INTENT_FOREGROUND_MODELS: 'claude-sonnet-5-5',
      PANEL_INTENT_SMALL_MODELS: 'claude-haiku-5-5',
    });
    expect(config.vars.EZIL_EDITOR_BRIDGE_ENVIRONMENT).toBeUndefined();
    expect(config.vars.EZIL_PROFILE_EDITOR_ADMISSION).toBeUndefined();
    expect(config.vars.EZIL_OS_BRIDGE_URL).toBeUndefined();
    expect(staging.vars.EZIL_OS_BRIDGE_URL).toBeUndefined();
    expect(config.vars.EZIL_EDITOR_BRIDGE_TARGETS).toBeUndefined();
    expect(staging.vars.EZIL_EDITOR_BRIDGE_TARGETS).toBeUndefined();
  });

  it('routes AWS computers in each environment through its own zone', () => {
    expect(config.vars).toMatchObject({ AWS_ROUTING_ENABLED: 'on', AWS_ORIGIN_ZONE: 'ezil.org', AWS_ORIGIN_ZONE_ALLOWLIST: 'ezil.org' });
    expect(staging.vars).toMatchObject({ AWS_ORIGIN_ZONE: 'ezil.work', AWS_ORIGIN_ZONE_ALLOWLIST: 'ezil.work' });
  });

  it('chooses Code\'s folder bridge origin by the existing preview zone, one exact app per realm, with no setting of its own', () => {
    // Staging's own zone selects the staging app; production leaves the zone unset (ezil.org): the production app.
    expect(codeShellOriginsFor(staging.vars.SANDBOX_PREVIEW_ZONE_ROOT)).toEqual(['https://os-staging.ezil.work']);
    expect(config.vars.SANDBOX_PREVIEW_ZONE_ROOT).toBeUndefined();
    expect(codeShellOriginsFor(config.vars.SANDBOX_PREVIEW_ZONE_ROOT)).toEqual(['https://os.ezil.work']);
    expect(readFileSync(new URL('../wrangler.toml', import.meta.url), 'utf8')).not.toMatch(/SHELL_ORIGIN/);
  });

  it('offers the Claude panel only on staging, exactly the documented pair the staging app asks for', () => {
    // The staging app's EZIL_CLAUDE_PANEL_FOREGROUND_MODEL / _SMALL_MODEL (deploy/aws/os-staging/render-env.py pins them).
    expect(panelIntentPolicyFromEnv(staging.vars)).toMatchObject({
      foreground: ['claude-sonnet-5-5'], small: ['claude-haiku-5-5'],
    });
    // Production keeps the route off (404 panel_intent_disabled).
    expect(config.vars.PANEL_INTENT_FOREGROUND_MODELS).toBeUndefined();
    expect(config.vars.PANEL_INTENT_SMALL_MODELS).toBeUndefined();
    expect(panelIntentPolicyFromEnv(config.vars)).toBeNull();
  });

  it('serves the EZiL Chat AI proxy in production against the production Gateway', () => {
    expect(config.vars.SANDBOX_AI_PROXY).toBe('on');
    expect(config.vars.EZIL_AI_GATEWAY_URL).toBe('https://ai.ezil.work');
  });

  it('opts EZiL Chat into the exact response cache on staging only, through its existing Gateway URL, with no setting of its own', () => {
    const eligible = new TextEncoder().encode(JSON.stringify({ model: 'm', stream: false, messages: [] }));
    expect(exactCacheEligible(resolveGatewayUrl(staging.vars.EZIL_AI_GATEWAY_URL), '/v1/messages', eligible)).toBe(true);
    expect(exactCacheEligible(resolveGatewayUrl(config.vars.EZIL_AI_GATEWAY_URL), '/v1/messages', eligible)).toBe(false);
    expect(exactCacheEligible(resolveGatewayUrl(undefined), '/v1/messages', eligible)).toBe(false);
    expect(readFileSync(new URL('../wrangler.toml', import.meta.url), 'utf8')).not.toMatch(/EXACT_CACHE|x-ezil-cache/i);
  });

  it('covers the API and every preview token without claiming a zone catch-all', () => {
    const root = staging.vars.SANDBOX_PREVIEW_ZONE_ROOT;
    const tokens = [portFor('guacamole').token, portFor('neko').token,
      appPortFor('neko')!.token, codePortFor('neko')!.token, AWS_BROWSER_ROUTE_TOKEN];
    const expected = ['api-desktop-staging.ezil.work/*', ...tokens.map((token) => `*-${token}.${root}/*`)];
    expect(staging.routes.map((route) => route.pattern).sort()).toEqual(expected.sort());
    const productionZones = config.routes.map((route) => route.zone_name);
    const productionPatterns = config.routes.map((route) => route.pattern);
    for (const route of staging.routes) {
      expect(route.zone_name).toBe(root);
      expect(productionZones).not.toContain(route.zone_name);
      expect(productionPatterns).not.toContain(route.pattern);
    }
  });
});
