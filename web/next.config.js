// Any NEXT_PUBLIC_ variable is inlined into the browser bundle. The API
// token once shipped that way and had to be rotated; a public variable
// whose name reads like a secret now fails the build instead. Database
// names are included: a connection string carries its password.
const SECRET_LIKE = /(TOKEN|SECRET|PASSWORD|PRIVATE|API_KEY|DATABASE|POSTGRES|^NEXT_PUBLIC_PG)/;
const exposed = Object.keys(process.env).filter(
  (name) =>
    name.startsWith("NEXT_PUBLIC_") &&
    SECRET_LIKE.test(name) &&
    // PostHog's project key is public by design (it only ingests events).
    name !== "NEXT_PUBLIC_POSTHOG_KEY",
);
if (exposed.length > 0) {
  throw new Error(
    `Refusing to build: ${exposed.join(", ")} would be inlined into the client ` +
      "bundle. Use a server-only variable (no NEXT_PUBLIC_ prefix) read from a route handler.",
  );
}

/** @type {import('next').NextConfig} */
const nextConfig = {
  reactStrictMode: true,
  poweredByHeader: false,
  // Explorer and Datasets were removed from the UI (2026-12). Old links
  // land on the home page instead of a 404.
  // Share links (/s/<token>): never cached, so revoking works on the next
  // request; never indexed; the token never leaks to the government
  // sites the page links to (docs/design/accounts-postgres.md §5).
  async headers() {
    return [
      {
        source: "/s/:token*",
        headers: [
          { key: "Cache-Control", value: "private, no-store" },
          { key: "X-Robots-Tag", value: "noindex, nofollow" },
          { key: "Referrer-Policy", value: "no-referrer" },
        ],
      },
    ];
  },
  async redirects() {
    return [
      { source: "/explorer", destination: "/", permanent: true },
      { source: "/explorer/:path*", destination: "/", permanent: true },
      { source: "/datasets", destination: "/", permanent: true },
      { source: "/datasets/:path*", destination: "/", permanent: true },
    ];
  },
};

module.exports = nextConfig;
