const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { decide } = require('./profile-workbench-request.cjs');

function fixture(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'profile-grant-'));
  t.after(() => fs.rmSync(dir, {recursive:true, force:true}));
  function write(scope, contents) {
    fs.mkdirSync(path.join(dir, scope), {recursive:true});
    fs.writeFileSync(path.join(dir, scope, 'settings.json'), contents);
  }
  return {dir,write};
}

const origin = 'https://8443-guac-0123456789abcdef-123456789abcdef0-code.ezil.work';
const env = { EZIL_AI_BASE_URL: origin + '/ai/v1', EZIL_PROFILE_EDITOR_BOOT_TOKEN:'a'.repeat(64) };
const never = () => { throw new Error('unexpected network request'); };

test('missing preferences allow a current signed request on the owned code origin only', async t => {
  const {dir,write} = fixture(t);
  write('User','{ /* hello */ "example":"https://example.com", }');
  const result = await decide(dir, env, async (url, init) => {
    assert.equal(url, origin + '/editor-bridge/v1/profile-grant');
    assert.equal(init.headers.authorization, 'Bearer ' + env.EZIL_PROFILE_EDITOR_BOOT_TOKEN);
    assert.equal(init.redirect,'error');
    return Response.json({expiresAt:2000});
  }, () => 1000);
  assert.deepEqual(result,{mode:'request',expiresAt:2000});
  const aws = 'https://aws-8443-guac-0123456789abcdef-123456789abcdef0-aws.ezil.work';
  assert.deepEqual(await decide(dir, {...env,EZIL_AI_BASE_URL:aws+'/ai/v1'}, async (url,init) => {
    assert.equal(url,aws+'/editor-bridge/v1/profile-grant');
    assert.equal(init.redirect,'error');
    return Response.json({expiresAt:2000});
  }, () => 1000), result);
  for (const url of [origin.replace('https:', 'http:'), origin + '.elsewhere.test', origin + ':9999', aws.replace('-aws.ezil.work','-code.ezil.work'), aws + '.example.net', origin.replace('https://','https://foo@'), 'https://example.org']) {
    assert.deepEqual(await decide(dir, {...env,EZIL_AI_BASE_URL:url+'/ai/v1'}, never), {mode:'off'});
  }
  for (const expiresAt of [null,1000,4e6,'2000']) {
    assert.deepEqual(await decide(dir, env, async () => Response.json({expiresAt}), () => 1000), {mode:'off'});
  }
});

test('user or machine explicit opt-out overrides any signed request and malformed preferences fail closed', async t => {
  const {dir,write} = fixture(t);
  for (const scope of ['User','Machine']) for (const key of ['ezil.chatBridge.enabled','ezil.chatBridge.unattended']) {
    write(scope,JSON.stringify({[key]:false}));
    assert.deepEqual(await decide(dir, env, never), {mode:'off'});
    write(scope,'{}');
  }
  write('Machine','{invalid');
  await assert.rejects(decide(dir,env,never));
});

test('owner-enabled legacy bridge takes effect without network or a profile token', async t => {
  const {dir,write} = fixture(t);
  write('User','{"ezil.chatBridge.enabled":true}');
  write('Machine','{"ezil.chatBridge.unattended":true}');
  assert.deepEqual(await decide(dir, {EZIL_EDITOR_BRIDGE_TOKEN:'b'.repeat(64)}, never), {mode:'owner'});
});
