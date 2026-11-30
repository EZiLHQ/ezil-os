import { expect, test } from 'bun:test';
import { deriveEditorBridgeToken, EDITOR_BRIDGE_SYNC_PATH, handleEditorBridgeRequest, privateEditorNonce, PROFILE_GRANT_PATH } from './editor-bridge';

test('only the current private boot sees the expiry and syncs as an unattended owner', async () => {
  const sandboxId = 'guac-0123456789abcdef-123456789abcdef0';
  const secret = 'fixture-secret';
  const nonce = 'boot-one';
  const token = await deriveEditorBridgeToken(secret, sandboxId, privateEditorNonce(nonce));
  const regular = await deriveEditorBridgeToken(secret, sandboxId, nonce);
  const privateGrant = { nonce, expiresAt: 1000 };
  const forwarded: Request[] = [];
  const deps = { sandboxId, secret, nonce: null, privateGrant, osUrl: 'https://os-staging.ezil.work',
    now: () => 950, log() {}, fetch: async (request: Request) => { forwarded.push(request); return Response.json({ok:true}); } };
  const get = (bearer: string) => new Request('https://code.example' + PROFILE_GRANT_PATH, {headers: {authorization: 'Bearer ' + bearer}});
  const sync = (ownerId: string, bearer = token) => new Request('https://code.example' + EDITOR_BRIDGE_SYNC_PATH, {method:'POST',
    headers:{authorization: 'Bearer ' + bearer}, body: JSON.stringify({ ownerId, protocol: 2 })});
  const result = await handleEditorBridgeRequest(get(token), deps);
  expect(result.status).toBe(200);
  expect(result.headers.get('cache-control')).toBe('no-store');
  expect(await result.json()).toEqual({expiresAt:1000});
  for (const req of [get(regular), get('0'.repeat(64))]) expect((await handleEditorBridgeRequest(req, deps)).status).toBe(404);
  expect((await handleEditorBridgeRequest(get(token), {...deps, privateGrant: null})).status).toBe(404);
  expect((await handleEditorBridgeRequest(sync('unattended.abc'), {...deps, now:() => 1000})).status).toBe(401);
  expect((await handleEditorBridgeRequest(sync('unattended.abc'), {...deps, privateGrant: {...privateGrant, nonce: 'boot-two'}})).status).toBe(401);
  expect((await handleEditorBridgeRequest(sync('ext.person'), deps)).status).toBe(403);
  expect((await handleEditorBridgeRequest(sync('unattended.abc', regular), deps)).status).toBe(401);
  expect(forwarded).toHaveLength(0);
  expect((await handleEditorBridgeRequest(sync('unattended.abc'), deps)).status).toBe(200);
  expect(forwarded).toHaveLength(1);
  expect(await forwarded[0]!.json()).toEqual({ownerId:'unattended.abc', protocol:2});
  expect(forwarded[0]!.headers.has('authorization')).toBe(false);
  expect(forwarded[0]!.headers.has('x-ezil-signature')).toBe(true);
});
