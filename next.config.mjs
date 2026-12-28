import { readFileSync } from 'fs';
import securityHeadersModule from './lib/securityHeaders.js';

const { securityHeaders } = securityHeadersModule;
const { version } = JSON.parse(readFileSync(new URL('./package.json', import.meta.url), 'utf8'));

/** @type {import('next').NextConfig} */
const nextConfig = {
    // The integration tests run their own dev server; a separate build directory
    // keeps it from overwriting the one a developer's server is using (#187).
    distDir: process.env.NEXT_DIST_DIR || '.next',
    output: 'standalone',
    // lib/schemaCheck.ts reads the schema at runtime to spot a database that is behind it (#316).
    outputFileTracingIncludes: { '/api/health': ['./prisma/schema.prisma'] },
    env: {
        NEXT_PUBLIC_APP_VERSION: version,
    },
    async headers() {
        return [{ source: '/:path*', headers: securityHeaders(process.env.NODE_ENV !== 'production') }];
    },
};

export default nextConfig;
