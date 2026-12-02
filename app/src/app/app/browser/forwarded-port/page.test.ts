import { renderToStaticMarkup } from 'react-dom/server';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { safeReturnUrl } from '@/utils/constants';
import ForwardedPortPage from './page';

const mocks = vi.hoisted(() => ({
    context: vi.fn(), list: vi.fn(), redirect: vi.fn(), notFound: vi.fn(), defaultComputer: vi.fn(), provider: vi.fn(),
}));
vi.mock('next/headers', () => ({ headers: () => new Headers() }));
vi.mock('next/navigation', () => ({ redirect: mocks.redirect, notFound: mocks.notFound }));
vi.mock('@/server/api/trpc', () => ({ createTRPCContext: mocks.context }));
vi.mock('@/server/api/root', () => ({
    appRouter: { createCaller: () => ({
        computer: { list: mocks.list, getOrCreateDefault: mocks.defaultComputer },
        cloudflareGuacamole: { isConfigured: mocks.provider },
    }) },
}));
const id = '11111111-1111-4111-8111-111111111111';
beforeEach(() => {
    vi.clearAllMocks();
    mocks.redirect.mockImplementation((url: string) => { throw Error(url); });
    mocks.notFound.mockImplementation(() => { throw Error('NEXT_NOT_FOUND'); });
});

describe('Code forwarded-port handoff', () => {
    const computer = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
    const fromCode = 'guac-owner-bbbbbbbbbbbb4bbb';
    const open = (query: Record<string, string | string[]>) =>
        ForwardedPortPage({ searchParams: Promise.resolve(query) });

    beforeEach(() => {
        mocks.context.mockResolvedValue({ user: { id: 'owner' } });
        mocks.list.mockResolvedValue([{ id }, { id: computer }]);
    });

    it.each([['8181', 'browser'], ['3002', 'preview'], ['8443', 'code']])('selects the owned computer for port %s', async (port, app) => {
        await expect(open({ fromCode, port })).rejects.toThrow(`/app/${app}?computer=${computer}`);
        expect(mocks.defaultComputer).not.toHaveBeenCalled();
        expect(mocks.provider).not.toHaveBeenCalled();
    });

    it('retains an authenticated Browser return target across sign-in', async () => {
        mocks.context.mockResolvedValue({ user: null });
        await expect(open({ fromCode, port: '8181' })).rejects.toThrow('/login');
        const login = new URL(mocks.redirect.mock.calls[0][0], 'https://os.example');
        expect(safeReturnUrl(login.searchParams.get('returnUrl'))).toBe(`/app/browser/forwarded-port?fromCode=${fromCode}&port=8181`);
        expect(mocks.list).not.toHaveBeenCalled();
    });

    it('gives an honest unsupported-port result without starting a different service', async () => {
        const html = renderToStaticMarkup(await open({ fromCode, port: '3000' }));
        expect(html).toContain('Port 3000 has no hosted preview');
        expect(html).toContain(`/app/code?computer=${computer}`);
        expect(mocks.defaultComputer).not.toHaveBeenCalled();
        expect(mocks.redirect).not.toHaveBeenCalled();
    });

    it('refuses missing and ambiguous computers without changing selection', async () => {
        await expect(open({ fromCode: 'guac-other-bbbbbbbbbbbb4bbb', port: '8181' })).rejects.toThrow('NEXT_NOT_FOUND');
        for (const rows of [[], [{ id: computer }, { id: computer.replace(/b$/, 'c') }]]) {
            mocks.list.mockResolvedValueOnce(rows);
            await expect(open({ fromCode, port: '8181' })).rejects.toThrow('NEXT_NOT_FOUND');
        }
        expect(mocks.defaultComputer).not.toHaveBeenCalled();
    });

    it('explains a lookup outage without opening the default computer', async () => {
        mocks.list.mockRejectedValueOnce(Error('lookup unavailable'));
        expect(renderToStaticMarkup(await open({ fromCode, port: '8181' }))).toContain('Couldn&#x27;t open your computer');
        expect(mocks.defaultComputer).not.toHaveBeenCalled();
    });

    it('rejects conflicting, repeated and non-port input before reading any computers', async () => {
        for (const query of [
            { fromCode, port: '3000', computer: id }, { fromCode, port: ['8181', '3002'] },
            { fromCode, port: '0' }, { fromCode, port: '65536' }, { fromCode, port: '3002', url: 'https://example.test' },
        ] as Record<string, string | string[]>[]) {
            await expect(open(query)).rejects.toThrow('NEXT_NOT_FOUND');
        }
        expect(mocks.list).not.toHaveBeenCalled();
        expect(mocks.defaultComputer).not.toHaveBeenCalled();
    });
});
