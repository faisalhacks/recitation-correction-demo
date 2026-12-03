import type { NextConfig } from "next";

/**
 * This app is a pure client-side demo — every route prerenders to static HTML
 * and all of its state lives in the browser (localStorage, BroadcastChannel and
 * IndexedDB). So it is exported as plain files rather than served by a Node
 * runtime: there is no server work to do, and a static bundle is the one shape
 * every host can take without configuration.
 *
 * `basePath` is set only for GitHub Pages, which serves a project site from a
 * repository subpath. Netlify and Vercel serve from the root, and hard-coding
 * the subpath would break every asset URL there, so it is gated on the
 * environment variable the Pages build sets.
 *
 * One thing this choice makes true and worth knowing: microphone capture needs
 * a secure context. Every host below serves HTTPS, so recording works on the
 * deployed demo exactly as it does on localhost.
 */

const isGitHubPages = process.env.GITHUB_PAGES === "true";

const nextConfig: NextConfig = {
  output: "export",
  basePath: isGitHubPages ? "/recitation-correction-demo" : undefined,
  // The exporter cannot run the image optimizer, which needs a server. No
  // route uses next/image today; this keeps that true if one ever does.
  images: { unoptimized: true },
  // Static hosts serve /student as /student/index.html, so emit the directory
  // form rather than relying on the host to rewrite extensionless paths.
  trailingSlash: true,
  // `cacheComponents` and `partialPrefetching` were dropped to get here: Next
  // refuses to combine either with `output: "export"`. Nothing is lost. Both
  // tune how a server renders and revalidates, and this app has no server —
  // every screen is a client component reading browser storage, so there is no
  // render work left to cache and no server round-trip left to prefetch.
  turbopack: {
    rules: {
      "*.css": {
        loaders: ["@tailwindcss/turbopack"],
        as: "*.css",
      },
    },
  },
};

export default nextConfig;
