import createMiddleware from 'next-intl/middleware';
import { routing } from './i18n/routing';
import { neon } from '@neondatabase/serverless';
import { attachDatabasePool } from '@vercel/functions';
import type { NextFetchEvent, NextRequest } from 'next/server';
import { Pool } from 'pg';
import { driverFor } from './lib/db/driver';

// Our own database server (db.institrace.co.uk, the move off Neon, Dec 2026): one small pg pool for this proxy, which
// runs on Node, so it reaches PgBouncer over TCP. A Neon address keeps Neon's HTTP insert below, unchanged.
let serverPool: Pool | undefined;
function pageViewPool(connectionString: string): Pool {
  if (!serverPool) {
    serverPool = new Pool({ connectionString, application_name: 'sefton-links-proxy', max: 2, idleTimeoutMillis: 10_000, connectionTimeoutMillis: 10_000 });
    if (process.env.VERCEL) attachDatabasePool(serverPool);
  }
  return serverPool;
}

const BOT_RE = /bot|crawl|spider|slurp|googlebot|bingbot|yandex|facebookexternalhit|twitterbot|linkedinbot/i;

function getDevice(ua: string): string {
  const l = ua.toLowerCase();
  if (l.includes("tablet") || l.includes("ipad")) return "tablet";
  if (l.includes("mobile") || (l.includes("android") && !l.includes("tablet"))) return "mobile";
  return "desktop";
}

const intlMiddleware = createMiddleware(routing);

export default function proxy(request: NextRequest, event: NextFetchEvent) {
  const { pathname } = request.nextUrl;
  const ua = request.headers.get("user-agent") ?? "";

  const accept = request.headers.get("accept") ?? "";
  const secFetchMode = request.headers.get("sec-fetch-mode");
  const secFetchDest = request.headers.get("sec-fetch-dest");
  const isPageRequest =
    accept.includes("text/html") &&
    secFetchMode === "navigate" &&
    secFetchDest === "document";

  const skip =
    !isPageRequest ||
    pathname.startsWith("/_next") ||
    pathname.startsWith("/_vercel") ||
    pathname.startsWith("/api") ||
    pathname.startsWith("/admin") ||
    /\.(ico|png|jpg|jpeg|gif|svg|css|js|woff|woff2|txt|xml|json|webp|map)$/.test(pathname) ||
    request.headers.get("next-router-prefetch") === "1" ||
    BOT_RE.test(ua);

  if (!skip) {
    const dbUrl = process.env.DATABASE_URL;
    if (dbUrl) {
      let referrerDomain: string | null = null;
      try { referrerDomain = new URL(request.headers.get("referer") ?? "").hostname.replace(/^www\./, ""); } catch {}
      const device = getDevice(ua);
      const id = crypto.randomUUID();
      if (driverFor(dbUrl) === "pg") {
        event.waitUntil(
          pageViewPool(dbUrl)
            .query(
              'INSERT INTO "PageView" (id, path, referrer, device, "createdAt") VALUES ($1, $2, $3, $4, NOW())',
              [id, pathname.slice(0, 500), referrerDomain, device],
            )
            .then(() => undefined, () => undefined),
        );
      } else neon(dbUrl)`
        INSERT INTO "PageView" (id, path, referrer, device, "createdAt")
        VALUES (${id}, ${pathname.slice(0, 500)}, ${referrerDomain}, ${device}, NOW())
      `.catch(() => {});
    }
  }

  return intlMiddleware(request);
}

export const config = {
  // /feed is the RSS route (app/feed/route.ts), outside the [locale] tree. Keep it
  // away from next-intl, which would rewrite it to /en/feed and return a 404.
  matcher: ['/((?!api|_next|_vercel|feed|.*\\..*).*)'],
};
