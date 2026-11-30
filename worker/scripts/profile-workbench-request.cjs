'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { randomUUID } = require('node:crypto');

const keys = ['ezil.chatBridge.enabled', 'ezil.chatBridge.unattended'];
const lifetime = 60 * 60 * 1000;

function settings(file) {
  let raw;
  try {
    raw = fs.readFileSync(file, 'utf8');
  } catch (error) {
    if (error.code === 'ENOENT') return {};
    throw error;
  }
  // Preserve quoted JSON strings, including URLs or strings resembling trailing commas.
  const clean = raw.replace(/"(?:\\.|[^"\\])*"|\/\*[\s\S]*?\*\/|\/\/[^\n\r]*/g, match => match.startsWith('"') ? match : ' ')
    .replace(/"(?:\\.|[^"\\])*"|,\s*(?=[}\]])/g, match => match.startsWith('"') ? match : '');
  const value = JSON.parse(clean);
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('invalid settings');
  return value;
}

function preferences(dir) {
  const layers = ['User', 'Machine'].map(scope => settings(path.join(dir, scope, 'settings.json')));
  const denied = keys.some(key => layers.some(layer => Object.hasOwn(layer, key) && layer[key] !== true));
  const optedIn = !denied && keys.every(key => layers.some(layer => layer[key] === true));
  return { denied, optedIn };
}

function statusUrl(ai) {
  try {
    const url = new URL(ai);
    const cloudflare = /^8443-guac-[a-f0-9]{16}-[a-f0-9]{16}-code\.ezil\.work$/.test(url.hostname);
    const aws = /^aws-8443-guac-[a-f0-9]{16}-[a-f0-9]{16}-aws\.ezil\.work$/.test(url.hostname);
    if (url.protocol === 'https:' && (cloudflare || aws)
        && !url.port && !url.username && !url.password && url.pathname === '/ai/v1' && !url.search && !url.hash) {
      return new URL('/editor-bridge/v1/profile-grant', url).href;
    }
  } catch {}
  return null;
}

async function decide(dir, env, fetchImpl = fetch, now = Date.now) {
  const { denied, optedIn } = preferences(dir);
  if (denied) return { mode: 'off' };
  if (optedIn && /^[a-f0-9]{64}$/.test(env.EZIL_EDITOR_BRIDGE_TOKEN || '')) return { mode: 'owner' };
  const url = statusUrl(env.EZIL_AI_BASE_URL);
  const token = env.EZIL_PROFILE_EDITOR_BOOT_TOKEN || '';
  if (!url || !/^[a-f0-9]{64}$/.test(token)) return { mode: 'off' };
  let response;
  try {
    response = await fetchImpl(url, { headers: { authorization: 'Bearer ' + token }, redirect: 'error',
      cache: 'no-store', signal: AbortSignal.timeout(3000) });
  } catch {
    return { mode: 'unreachable' };
  }
  if (response.status === 429 || response.status >= 500) return { mode: 'unreachable' };
  if (response.status !== 200) return { mode: 'off' };
  const { expiresAt } = await response.json();
  const time = now();
  return Number.isSafeInteger(expiresAt) && expiresAt > time && expiresAt <= time + lifetime + 60_000
    ? { mode: 'request', expiresAt } : { mode: 'off' };
}

// A transient outage can interrupt an in-flight agent turn. Keep only the live window
// that already received this grant, for at most 45 seconds after a successful check.
function recentlyVerified(receipt, now = Date.now()) {
  try {
    const checkedAt = fs.statSync(receipt).mtimeMs;
    const expiresAt = Number(fs.readFileSync(receipt, 'utf8'));
    return checkedAt <= now + 1000 && checkedAt >= now - 45_000
      && Number.isSafeInteger(expiresAt) && expiresAt > now && expiresAt <= now + lifetime + 60_000;
  } catch { return false; }
}

// Platform defaults are regenerated on boot. Carry only explicit negative remote settings
// through that refresh and through the normal workspace checkpoint. A workspace file cannot
// grant unattended access using this path. A malformed setting preserves the denial.
function machineDenials(file) {
  try {
    const values = settings(file);
    return Object.fromEntries(keys.filter(k => Object.hasOwn(values, k) && values[k] !== true).map(k => [k, false]));
  } catch {
    return Object.fromEntries(keys.map(k => [k, false]));
  }
}

function preserveMachineDenials(action, machine, saved, seed) {
  if (action === 'seed') {
    const denies = machineDenials(fs.existsSync(machine) ? machine : saved);
    if (Object.keys(denies).length) {
      fs.writeFileSync(seed, JSON.stringify({ ...settings(seed), ...denies }, null, 2) + '\n');
    }
    return;
  }
  const denies = machineDenials(machine);
  if (!Object.keys(denies).length) {
    fs.rmSync(saved, {force:true});
    return;
  }
  const bytes = JSON.stringify(denies) + '\n';
  if (fs.existsSync(saved) && fs.readFileSync(saved, 'utf8') === bytes) return;
  fs.mkdirSync(path.dirname(saved), {recursive:true});
  const temp = saved + '.' + randomUUID();
  try {
    fs.writeFileSync(temp, bytes, {flag:'wx',mode:0o600});
    fs.renameSync(temp, saved);
  } finally {
    fs.rmSync(temp, {force:true});
  }
}

if (require.main === module && ['seed', 'capture'].includes(process.argv[2])) {
  preserveMachineDenials(...process.argv.slice(2));
} else if (require.main === module) {
  const [dir, stateDir, action, liveWindow] = process.argv.slice(2);
  const receipt = path.join(stateDir, 'profile-request-expires');
  decide(dir, process.env).catch(() => ({ mode: 'off' })).then(result => {
    if (result.mode === 'unreachable') {
      if (action === 'run' && liveWindow === 'request' && recentlyVerified(receipt)) {
        process.stdout.write('request');
        return;
      }
      result = {mode: 'off'};
    }
    if (action === 'run') {
      // Only the root-owned supervisor directory contains this non-secret receipt. The Worker
      // separately verifies the current boot credential and signed owner grant on EVERY sync.
      if (result.mode === 'request') {
        const temp = receipt + '.tmp';
        fs.writeFileSync(temp, String(result.expiresAt), { mode: 0o600 });
        fs.renameSync(temp, receipt);
      } else {
        fs.rmSync(receipt, { force: true });
      }
    }
    process.stdout.write(result.mode);
  }).catch(() => { process.exitCode = 1; });
}

module.exports = { decide, preferences, statusUrl };
