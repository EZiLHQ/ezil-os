/**
 * The Worker half of test_aws_browser_route.py: the REAL `handleAwsBrowserHost` (worker/src/aws-origin.ts)
 * for `aws-<port>-<sandboxId>-aws.<zoneRoot>`, whose origin fetch is pointed at the real host edge on the
 * test namespace's loopback. Reads one JSON job on stdin, writes one JSON line per case on stdout.
 * Nothing here reaches a network outside that loopback. Run by: bun aws_browser_route_driver.ts < job.json
 */
import { handleAwsBrowserHost, type AwsTunnelRecord } from '../../../worker/src/aws-origin';
import { mintPreviewBootstrapToken, mintPreviewCookie, PREVIEW_COOKIE_NAME } from '../../../worker/src/hmac';

interface Case {
  name: string;
  port: number;
  path: string;
  method?: string;
  /** Mint the preview cookie for this sandbox (another computer's id = another owner); null = no cookie. */
  cookieSandbox?: string | null;
  /** Mint a /preview-bootstrap token for this sandbox and put it in the query as `token`. */
  bootstrapSandbox?: string;
  headers?: Record<string, string>;
  /** Override the tunnel record the registry answers (a stale epoch, an unverified origin). */
  record?: Partial<AwsTunnelRecord> | null;
}

interface Job {
  edgePort: number;
  zone: string;
  zoneRoot: string;
  secret: string;
  record: AwsTunnelRecord;
  cases: Case[];
}

const job = JSON.parse(await Bun.stdin.text()) as Job;
const now = Date.now();
const upstreamCalls: string[] = [];

for (const c of job.cases) {
  const record = c.record === null ? null : { ...job.record, originVerifiedAt: now - 1_000, ...c.record };
  const url = new URL(`https://aws-${c.port}-${job.record.sandboxId}-aws.${job.zoneRoot}${c.path}`);
  if (c.bootstrapSandbox) url.searchParams.set('token', await mintPreviewBootstrapToken(job.secret, c.bootstrapSandbox, now));
  const headers = new Headers(c.headers ?? {});
  if (c.cookieSandbox) headers.set('cookie', `${PREVIEW_COOKIE_NAME}=${await mintPreviewCookie(job.secret, c.cookieSandbox, now)}`);
  const request = new Request(url, { method: c.method ?? 'GET', headers });
  upstreamCalls.length = 0;
  const res = await handleAwsBrowserHost(request, url, {
    routingEnabled: true, zone: job.zone, secrets: [job.secret], zoneRoot: job.zoneRoot, nowMs: () => now,
    lookup: async (sid) => (sid === job.record.sandboxId ? record : null),
    fetch: async (input, init) => {
      // The origin hostname the Worker chose stays in the record of calls; the bytes go to the host edge.
      const target = new URL(input);
      upstreamCalls.push(target.hostname + target.pathname);
      return fetch(`http://127.0.0.1:${job.edgePort}${target.pathname}${target.search}`, { ...init, redirect: 'manual' });
    },
  });
  const body = res ? (await res.text()).slice(0, 300) : null;
  console.log(JSON.stringify({
    name: c.name, routed: res !== null, status: res?.status ?? null, body,
    location: res?.headers.get('location') ?? null, setCookie: res?.headers.has('set-cookie') ?? false,
    originCalls: [...upstreamCalls],
  }));
}
