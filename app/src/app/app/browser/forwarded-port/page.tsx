import Link from 'next/link';
import { headers } from 'next/headers';
import { notFound, redirect } from 'next/navigation';

import { appRouter } from '@/server/api/root';
import { createTRPCContext } from '@/server/api/trpc';
import { deriveGuacamoleSandboxId } from '@/server/lib/cloudflare-guacamole-provider';
import { FORWARDED_PORT_PATH, Routes, computerViewerRoute, getReturnUrlQueryParam, returnUrlFor } from '@/utils/constants';

export const dynamic = 'force-dynamic';

export default async function ForwardedPortPage({ searchParams }: {
    searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
    const params = await searchParams;
    const { fromCode, port } = params;
    if (Object.keys(params).some(key => key !== 'fromCode' && key !== 'port')
        || typeof fromCode !== 'string' || !/^guac-[a-z0-9]{1,16}-[a-z0-9]{1,16}$/.test(fromCode)
        || typeof port !== 'string' || !/^[1-9]\d{0,4}$/.test(port) || Number(port) > 65535) notFound();
    const heads = new Headers(await headers());
    heads.set('x-trpc-source', 'rsc-forwarded-port');
    const ctx = await createTRPCContext({ headers: heads });
    if (!ctx.user) redirect(`${Routes.LOGIN}?${getReturnUrlQueryParam(returnUrlFor(FORWARDED_PORT_PATH, params))}`);
    const userId = ctx.user.id;
    // This label came from a public hostname. It grants no access, and a stale
    // link must never select a default computer or create a new one.
    const computers = await appRouter.createCaller(ctx).computer.list().catch(() => null);
    if (computers === null) return (
        <main className="flex min-h-screen flex-col items-center justify-center gap-4 bg-black p-4 text-center text-offwhite">
            <h1 className="text-2xl font-semibold">Couldn&apos;t open your computer</h1>
            <Link href={Routes.COMPUTERS} className="text-teal underline">Your computers</Link>
        </main>
    );
    const matches = computers.filter(computer => deriveGuacamoleSandboxId(userId, computer.id) === fromCode);
    if (matches.length !== 1) notFound();
    const computerId = matches[0]!.id;
    if (port === '8181') redirect(computerViewerRoute(computerId));
    if (port === '3002') redirect(`/app/preview?computer=${computerId}`);
    if (port === '8443') redirect(`/app/code?computer=${computerId}`);
    return (
        <main className="flex min-h-screen flex-col items-center justify-center gap-4 bg-black p-4 text-center text-offwhite">
            <h1 className="text-2xl font-semibold">Port {port} has no hosted preview</h1>
            <p>Run your web app on port 3002 to view it in this computer’s Preview.</p>
            <Link href={`/app/code?computer=${computerId}`} className="text-teal underline">Return to Code</Link>
        </main>
    );
}
