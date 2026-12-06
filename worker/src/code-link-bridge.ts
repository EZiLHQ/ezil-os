/** Code -> EZiL OS link requests: a user-clicked link to this computer (localhost, 127.0.0.1, [::1], or code-server's
 * port proxy) leaves the workbench through `window.open` (VS Code's opener), and after a nonce handshake with the
 * shell's pinned origin this bridge hands that shell the link instead, which opens it in the computer's EZiL Browser
 * (shell/ezil/apps/loopback-link.js classifies it). Links to other sites are not touched. Only while the page holds
 * transient user activation, so a script can't open links on its own.
 *
 * code-server's port proxy links on this document's own origin (`/proxy/<port>/…`, `/absproxy/<port>/…`) are handed
 * over as the loopback address they stand for, with query and fragment kept: `/proxy/<port>` strips its prefix, so
 * `/proxy/3000/a` is `http://localhost:3000/a`; `/absproxy/<port>` forwards the full path, so `/absproxy/5173/x` is
 * `http://localhost:5173/absproxy/5173/x`. The same paths on any other host are not this computer's proxy and are
 * left alone. A local link with credentials, a malformed proxy port, or an address longer than 2048 characters is
 * handed over as `invalid:` (the shell refuses it; no credential leaves).
 *
 * Without the handshake or user activation, for another site or scheme, or for another path on this origin, the
 * original `window.open` runs unchanged (programmatic opens keep code-server's own proxy transport). Over the rate
 * limit (10 posts a minute) a local link is consumed and dropped, never sent to an external tab.
 *
 * Cloudflare (preview-bridge.ts) and AWS (aws-origin.ts) inject the same script. A sibling of the billing bridge
 * (code-billing-bridge.ts) with its own closure, marker and message types. Origins come only from codeShellOriginsFor
 * at the existing injection sites. */
export const LINK_BRIDGE_MARKER = 'data-ezil-link-bridge';

/** The longest address the bridge hands over; the shell's classifier enforces the same bound. */
export const LINK_MAX_LENGTH = 2048;

export function codeLinkBridgeScript(origins: readonly string[]): string {
  // Plain JavaScript embedded in the document.
  return `(()=>{try{
const origins=${JSON.stringify(origins)};
if(window.parent===window||!origins.length||typeof window.open!=="function")return;
let nonce,origin;const posts=[];
const post=(envelope,target)=>{try{
const now=Date.now();while(posts.length&&posts[0]<=now-60000)posts.shift();
if(posts.length>=10)return false;posts.push(now);
window.parent.postMessage(envelope,target);return true;
}catch{return false}};
window.addEventListener("message",ev=>{try{
const d=ev.data;
if(ev.source!==window.parent||!origins.includes(ev.origin)||!d||typeof d!=="object"||Array.isArray(d))return;
if(Object.keys(d).length!==3||!Object.keys(d).every(k=>["type","v","nonce"].includes(k)))return;
if(d.type!=="ezil.code.link.hello"||d.v!==1||typeof d.nonce!=="string"||!/^[A-Za-z0-9_-]{22}$/.test(d.nonce))return;
if(!post({type:"ezil.code.link.ready",v:1,nonce:d.nonce},ev.origin))return;
nonce=d.nonce;origin=ev.origin;
}catch{}});
const local=h=>h==="localhost"||h==="127.0.0.1"||h==="[::1]";
const address=u=>{
if(u.protocol!=="http:"&&u.protocol!=="https:")return null;
const proxied=u.origin===window.location.origin&&/^[/](abs)?proxy[/]/.test(u.pathname);
if(!proxied)return local(u.hostname)?(u.username||u.password?"invalid:":u.href):null;
const m=/^[/](abs)?proxy[/]([1-9][0-9]{0,4})([/].*)?$/.exec(u.pathname);
if(!m||Number(m[2])>65535||u.username||u.password)return "invalid:";
return "http://localhost:"+m[2]+(m[1]?u.pathname:(m[3]||"/"))+u.search+u.hash;
};
const open=window.open;
window.open=function(url){try{
const active=window.navigator&&window.navigator.userActivation&&window.navigator.userActivation.isActive===true;
if(nonce&&active&&(typeof url==="string"||url instanceof URL)){
let href=address(new URL(String(url),window.location.href));
if(href&&href.length>${LINK_MAX_LENGTH})href="invalid:";
if(href){post({type:"ezil.code.link",v:1,nonce,url:href},origin);return null}
}
}catch{}return open.apply(this,arguments)};
}catch{}})();`;
}

/** Same insertion point and CSP nonce rule as the folder, diagnostic and billing bridges, with independent idempotence. */
export function injectCodeLinkBridge(html: string, origins: readonly string[]): string {
  if (!origins.length || html.includes(LINK_BRIDGE_MARKER)) return html;
  const nonce = /<script\s+nonce="([^"]*)"/i.exec(html)?.[1];
  if (!nonce || !/^[A-Za-z0-9+/=_-]{8,128}$/.test(nonce)) return html;
  const head = /<head(\s[^>]*)?>/i.exec(html);
  if (!head) return html;
  const script = codeLinkBridgeScript(origins);
  if (/<\/|<!--/.test(script)) return html;
  const start = head.index + head[0].length;
  const end = html.indexOf('</head>', start);
  const charset = /<meta\s+charset\s*=\s*["']?[A-Za-z0-9_-]+["']?\s*\/?>/i.exec(html.slice(start, end < 0 ? undefined : end));
  const at = charset ? start + charset.index + charset[0].length : start;
  return `${html.slice(0, at)}\n<script nonce="${nonce}" ${LINK_BRIDGE_MARKER}="1">${script}</script>${html.slice(at)}`;
}
