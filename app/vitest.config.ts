import path from 'node:path';
import { defineConfig } from 'vitest/config';

export default defineConfig({
    test: {
        environment: 'node',
        include: ['src/**/*.test.ts'],
    },
    resolve: {
        alias: {
            '@': path.resolve(__dirname, './src'),
            // `server-only` is not an app dependency: Next resolves it to its own
            // bundled marker at build time. Tests run as server code, so they get
            // the same no-op file Next selects under the react-server condition.
            'server-only': path.resolve(__dirname, './node_modules/next/dist/compiled/server-only/empty.js'),
        },
    },
});
