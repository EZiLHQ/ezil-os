import type { NextConfig } from "next";

const nextConfig: NextConfig = {
  async headers() {
    // Both providers use per-desktop labels under these managed preview
    // zones. Permissions-Policy supports a whole wildcard label, not a
    // partial label such as *-nekodesktop. The iframe further scopes this
    // delegation to its src; the browser still asks for normal permission.
    const desktopOrigins = 'self "https://*.ezil.org" "https://*.ezil.work"';
    return [{
      source: '/:path*',
      headers: [{
        key: 'Permissions-Policy',
        value: `clipboard-read=(${desktopOrigins}), clipboard-write=(${desktopOrigins})`,
      }],
    }, {
      // The OAuth consent page and its decision POST: never framed (an
      // Approve button under someone else's page is the classic clickjack),
      // and the authorization id never leaves in a Referer. (No-store is
      // not set here: Next owns a dynamic page's Cache-Control, and the
      // decision route sets its own.)
      source: '/oauth/:path*',
      headers: [
        { key: 'Content-Security-Policy', value: "frame-ancestors 'none'" },
        { key: 'X-Frame-Options', value: 'DENY' },
        { key: 'Referrer-Policy', value: 'no-referrer' },
      ],
    }];
  },
};

export default nextConfig;
