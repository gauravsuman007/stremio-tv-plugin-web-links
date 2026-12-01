import type { PluginFactory, PluginHost, PluginRoute, PluginRouteContext, ExtraStream, StreamColumn, StreamColumnInput, StreamColumnRow, VpnStatus } from "./contract.mjs";
import type { WebLink, WebLinkQuery, WebLinkScraper } from "./scraper.mjs";
import { changesBetween, snapshotOf, type ScraperChanges, type VersionSnapshot } from "./changes.mjs";
import { readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { loadScrapers, packageOf, packageVersionOf } from "./registry.mjs";
import { makeVpnAwareFetch } from "./vpn-fetch.mjs";
import { getSearchTimeoutMs, initScraperConfig, scraperEnabled, setScraperEnabled, setSearchTimeoutMs } from "./scraper-config.mjs";
import {
    forgetGithubSource,
    importScraperFromGithub,
    importScraperFromStoredSource,
    updateScraperById,
    initGithubImport,
    listGithubSources,
    rememberGithubSource
} from "./github-import.mjs";
import { importSummary, scrapersPage, type GithubSourceRow, type ScraperRow } from "./pages/scrapers.mjs";
import { appBundles } from "./app-bundle.mjs";

const PLUGIN_ID = "web-links";

function parseQuery(type: string, id: string, title: string): WebLinkQuery {
    const [, seasonStr, episodeStr] = id.split(":");
    const season = seasonStr ? Number(seasonStr) : undefined;
    const episode = episodeStr ? Number(episodeStr) : undefined;
    return { type, id, title, season, episode };
}

/** One search budget shared across every scraper for a single title, so a
 *  slow or hung scraper can't stall the whole `extraStreamsFor` call --
 *  and, in turn, the user's "select quality" screen. Set on the settings
 *  page (`getSearchTimeoutMs`, 5s by default). */
function searchBudgetMs(): number {
    return getSearchTimeoutMs();
}

/** A resolve happens after the viewer pressed play: it may take longer. */
const RESOLVE_BUDGET_MS = 15_000;

async function runScraper(
    scraper: WebLinkScraper,
    query: WebLinkQuery,
    fetchImpl: (url: string, init?: RequestInit) => Promise<Response>,
    proxyUrl: string | undefined
) {
    const key = JSON.stringify([scraper.id, scraper.version, query.type, query.id, query.season, query.episode]);
    const now = Date.now();
    for (const [k, entry] of searchCache) if (now - entry.at > entry.ttl) searchCache.delete(k);
    const cached = searchCache.get(key);
    if (cached && !cached.pending) return cached.links;

    // Already answered with placeholders: don't make the viewer wait out the budget again for them.
    const budgetMs = cached ? PENDING_RECHECK_MS : searchBudgetMs();
    const timeout = new Promise<null>((resolve) => setTimeout(() => resolve(null), budgetMs));
    const run = scraper.search(query, { fetch: fetchImpl, budgetMs, proxyUrl }).catch((cause) => {
        console.warn(`[web-links] scraper ${scraper.id} failed:`, cause);
        return null;
    });
    const links = await Promise.race([run, timeout]);
    if (links === null) return cached?.links ?? [];
    // A placeholder row (a resolve still running past the budget) is kept only until the real answer is in.
    const pending = links.some((link) => link.resolveId && !link.quality && !link.height);
    searchCache.set(key, { at: now, ttl: links.length ? SEARCH_CACHE_TTL_MS : EMPTY_SEARCH_CACHE_TTL_MS, links, pending });
    return links;
}

/*
    A TITLE'S WEB LINKS ARE LISTED ONCE, not on every visit to its "select
    quality" screen: coming back from the player shows the same rows at once.
    Safe because a row never carries its final URL -- playing it resolves
    (and re-checks) the link then, so an expired one is fetched afresh.
    Keyed by scraper version, so an updated scraper searches again. An
    answer with placeholder rows (resolves still running) is asked again on
    the next visit, but given only `PENDING_RECHECK_MS` before the same
    placeholders are shown -- the scraper answers at once when it has finished.
*/
const PENDING_RECHECK_MS = 400;
const SEARCH_CACHE_TTL_MS = 3 * 60 * 60_000;
const EMPTY_SEARCH_CACHE_TTL_MS = 10 * 60_000;
const searchCache = new Map<string, { at: number; ttl: number; links: WebLink[]; pending: boolean }>();

/**
 * A resolved link is cached briefly, keyed by exactly what produced it, so
 * ONE play attempt -- which fetches the same URL several times over (a
 * range-probe, an ffprobe, then the actual relay) -- triggers the scraper's
 * (possibly browser-driven) `resolve()` once, not three-plus times. Short
 * enough that a LATER, separate play click always gets a freshly resolved
 * link rather than reusing a token that may have already expired.
 */
const RESOLVE_TTL_MS = 45_000;
const resolveCache = new Map<string, { at: number; link: WebLink | null }>();

function trimResolveCache() {
    const cutoff = Date.now() - RESOLVE_TTL_MS * 4;
    for (const [key, entry] of resolveCache) {
        if (entry.at < cutoff) resolveCache.delete(key);
    }
}

/**
 * The host+port this same server is reachable at, for a link back into
 * itself. NOT `127.0.0.1` -- that was tried and is wrong for exactly the
 * requests this URL exists for: a non-live "direct" source is re-fetched
 * not only by THIS process (`/direct/`'s own relay, which really is
 * in-process) but also by the SEPARATE streaming-server container, for
 * `probe?url=` (codec badges) and, if this plugin's own playlist is ever
 * judged to need repackaging, `hlsv2`'s `mediaURL` fetch -- and `127.0.0.1`
 * from INSIDE THAT container is that container's own loopback, nothing
 * stremio-tv is listening on. Measured: every such cross-container fetch
 * silently failed, which surfaced as no codec badges and a stream that
 * played once, then "converted", then never played again. The container's
 * own name (`stremio-tv`, `docker-compose.yml`'s `container_name`) is what
 * every other cross-container address in that compose file already uses --
 * `SELF_HOST` overrides it for a deployment named differently.
 */
function selfOrigin(): string {
    const host = process.env.SELF_HOST || "stremio-tv";
    const port = process.env.PORT || "3300";
    return `http://${host}:${port}`;
}

/**
 * A link into this plugin's own resolve route, built without a `client`
 * (`extraStreamsFor` isn't handed one) -- plugins run in-process with
 * stremio-tv, but that alone isn't enough, see `selfOrigin()`.
 * `session.id` is included so the resolve handler can VPN-route the same
 * way `extraStreamsFor` did; when it's missing, stremio-tv mints a fresh
 * session and redirects to it, path and query preserved, so the route
 * still resolves correctly either way.
 *
 * Two different paths, chosen by `resolveKind` (see `scraper.mts`):
 * `/resolve` 303s straight to the resolved URL, for a plain file. An HLS
 * playlist needs `/resolve.m3u8` instead -- see that route's own doc for
 * why a redirect can't be used there. stremio-tv's own relay asserts a
 * response's content-type from THIS URL's extension, never from what the
 * resolve route itself returns (see stremio-tv's `proxy.ts`), which is the
 * other reason the path has to actually end in `.m3u8`.
 */
function resolveEndpoint(
    scraperId: string,
    resolveId: string,
    resolveKind: "file" | "hls" | undefined,
    query: WebLinkQuery,
    sessionId: string | undefined
): string {
    const params = new URLSearchParams({ scraper: scraperId, rid: resolveId, type: query.type, id: query.id, title: query.title });
    if (query.season != null) params.set("season", String(query.season));
    if (query.episode != null) params.set("episode", String(query.episode));
    const path = resolveKind === "hls" ? "resolve.m3u8" : "resolve";
    return `${selfOrigin()}/s/${sessionId || "resolve"}/plugin/web-links/${path}?${params.toString()}`;
}

/**
 * Request headers a link can ask the relay to send upstream, besides
 * Referer (`WebLink.referrer`). Some CDNs answer 403 to a Referer alone and
 * serve once `Origin` matches too, as it always does from a browser. The
 * names are an allowlist: the relay's URLs are reachable by anything that
 * can reach the plugin, so it must not let them set Host, Cookie,
 * Authorization and the like.
 */
const RELAY_HEADER_ALLOWED = /^(origin|accept|accept-language|user-agent|x-[a-z0-9-]+)$/i;
const RELAY_HEADER_MAX = 8;
const RELAY_HEADER_VALUE_MAX = 512;

function cleanRelayHeaders(input: unknown): Record<string, string> {
    const out: Record<string, string> = {};
    if (!input || typeof input !== "object") return out;
    for (const [name, value] of Object.entries(input as Record<string, unknown>)) {
        if (Object.keys(out).length >= RELAY_HEADER_MAX) break;
        if (typeof value !== "string" || value.length > RELAY_HEADER_VALUE_MAX) continue;
        if (!RELAY_HEADER_ALLOWED.test(name) || /[\r\n]/.test(value)) continue;
        out[name] = value;
    }
    return out;
}

/** What a link asks the relay to send besides Referer: its `headers`, plus its `userAgent`. */
function linkRelayHeaders(link: { headers?: Record<string, string>; userAgent?: string }): Record<string, string> {
    return cleanRelayHeaders({ ...link.headers, ...(link.userAgent ? { "User-Agent": link.userAgent } : {}) });
}

function encodeRelayHeaders(headers: Record<string, string> | undefined): string | undefined {
    if (!headers || Object.keys(headers).length === 0) return undefined;
    return Buffer.from(JSON.stringify(headers), "utf8").toString("base64url");
}

function decodeRelayHeaders(param: string): Record<string, string> {
    if (!param) return {};
    try {
        return cleanRelayHeaders(JSON.parse(Buffer.from(param, "base64url").toString("utf8")));
    } catch {
        return {};
    }
}

/** The headers for one upstream fetch: the Referer, then the allowed extras. */
function upstreamHeaders(referrer: string | undefined, extra: Record<string, string>): Record<string, string> {
    return { ...(referrer ? { Referer: referrer } : {}), ...extra };
}

/**
 * A link into this plugin's own `/plugin/web-links/segment` route, standing
 * in for a real relative URI (a segment, an init section, a variant
 * playlist) inside a rewritten HLS playlist -- see `rewritePlaylist`.
 *
 * WHY THIS PROXIES BYTES RATHER THAN POINTING AT cinejoy DIRECTLY
 * -------------------------------------------------------------------
 * A first version rewrote relative URIs to cinejoy's own absolute URLs.
 * That played once, briefly, then failed: stremio-tv's own player already
 * carries the lesson for exactly this shape of source (see its `index.ts`,
 * the note above the live-TV `direct` field) -- measured across dozens of
 * live sources, NONE send `access-control-allow-origin`, so hls.js (which
 * fetches segments with XHR, unlike a native HLS `<video>`) cannot read a
 * cross-origin response at all and reports a decode/format error the
 * moment it actually tries. Relaying every segment back through here, the
 * same way stremio-tv's own `/hls/` relay does for a live channel, keeps
 * every fetch same-origin. It also means a web link's segment bytes
 * actually go through the household tunnel when one is configured --
 * without this, only the scraper's OWN search-time calls did, and a viewer
 * had no way to tell the difference from the player.
 *
 * TRULY RELATIVE -- NEITHER `selfOrigin()` NOR A LEADING SLASH.
 * -------------------------------------------------------------------
 * `resolveEndpoint()` bakes `selfOrigin()` in because it is a fresh URL
 * with no base of its own: whoever holds it (stremio-tv's own relay,
 * ffprobe on the separate streaming-server container) has to be able to
 * fetch it cold. This URL is different -- it only ever appears INSIDE a
 * playlist `rewritePlaylist` has already produced, and every consumer of
 * that playlist (the browser's hls.js, ffprobe, ffmpeg's remux) resolves a
 * relative reference against the URL IT fetched the playlist from, not
 * against anything baked into the string. Making this one absolute
 * (`http://stremio-tv:3300/...`) looked harmless and was not: it hard-codes
 * the CONTAINER's own hostname, which only Docker's internal DNS can
 * resolve. ffprobe and ffmpeg run where that resolves and never noticed;
 * the television's own browser does not run there, so every single
 * segment fetch failed outright (hls.js: `fragLoadError HTTP Error 0` on
 * EVERY fragment) and playback fell through to a server-side conversion
 * every time, which is a genuinely different request path and so was
 * never affected.
 *
 * A root-relative path (a leading `/`) is not enough either: stremio-tv
 * itself sits behind a reverse proxy that mounts it at a path prefix
 * (`/app/stremio-tv`, stripped before it ever reaches this process -- see
 * `client.ts`), so a browser resolving a root-relative URI drops that
 * prefix and asks the proxy for a path it does not route. This route and
 * `resolve.m3u8` live in the same directory
 * (`plugin/web-links/resolve.m3u8` next to `plugin/web-links/segment`), so
 * a BARE relative reference -- no leading slash at all -- resolves
 * against whatever the playlist's own URL was, prefix included, for every
 * fetcher on every network without this code ever having to know what
 * that prefix is.
 */
function segmentEndpoint(absoluteUrl: string, referrer: string | undefined, headers?: Record<string, string>): string {
    const params = new URLSearchParams({ u: Buffer.from(absoluteUrl, "utf8").toString("base64url") });
    if (referrer) params.set("ref", Buffer.from(referrer, "utf8").toString("base64url"));
    const hdr = encodeRelayHeaders(headers);
    if (hdr) params.set("hdr", hdr);
    return `segment?${params.toString()}`;
}

/**
 * The same idea as `segmentEndpoint`, for a MASTER playlist's own variant
 * lines -- each one names another PLAYLIST (a `.m3u8`, one per rendition),
 * not a media segment, and needs the same recursive treatment
 * `rewritePlaylist` gives the top-level one: its own relative segment/init
 * references have to resolve correctly too, which only happens if this
 * plugin fetches and rewrites it itself rather than handing the browser a
 * bare proxied byte-stream. See the `/plugin/web-links/variant` route.
 */
function variantEndpoint(absoluteUrl: string, referrer: string | undefined, headers?: Record<string, string>): string {
    const params = new URLSearchParams({ u: Buffer.from(absoluteUrl, "utf8").toString("base64url") });
    if (referrer) params.set("ref", Buffer.from(referrer, "utf8").toString("base64url"));
    const hdr = encodeRelayHeaders(headers);
    if (hdr) params.set("hdr", hdr);
    return `variant?${params.toString()}`;
}

/**
 * Rewrites every relative URI in an HLS playlist into a same-origin link,
 * resolved against `baseUrl` (the real URL the playlist was actually
 * fetched from) before being wrapped. Handles plain URI lines (segments,
 * or a MASTER's variant playlists) and the `URI="..."` attribute on tag
 * lines (`#EXT-X-MAP`, `#EXT-X-KEY`, ...) -- all three are a real fetch a
 * player will make, and all three need proxying for the same reason.
 *
 * A MASTER PLAYLIST'S OWN VARIANT LINES ARE NOT SEGMENTS.
 * A line straight after `#EXT-X-STREAM-INF` names another PLAYLIST, one
 * per resolution -- routing it through `segmentEndpoint` would hand the
 * browser that nested playlist's raw bytes with ITS OWN relative
 * references left unrewritten and therefore unreachable. Route it through
 * `variantEndpoint` instead, which fetches and rewrites it the same way,
 * recursively -- see the `/plugin/web-links/variant` route below.
 */
function rewritePlaylist(text: string, baseUrl: string, referrer: string | undefined, headers?: Record<string, string>): string {
    const proxied = (ref: string, variant: boolean): string => {
        try {
            const absolute = new URL(ref, baseUrl).toString();
            return variant ? variantEndpoint(absolute, referrer, headers) : segmentEndpoint(absolute, referrer, headers);
        } catch {
            return ref;
        }
    };

    let nextIsVariant = false;

    return text
        .split(/\r?\n/)
        .map((line) => {
            if (!line) return line;
            if (line.startsWith("#")) {
                /*
                    A RENDITION'S URI IS A PLAYLIST, NOT A SEGMENT.

                    `#EXT-X-MEDIA` (a separate audio or subtitle track --
                    CineJoy's master has one) and the I-frame variant tag
                    name another playlist, exactly like the line after a
                    STREAM-INF. Sent through `segmentEndpoint` it came back
                    as raw bytes with its own ABSOLUTE segment URLs
                    untouched, so the browser fetched the audio straight
                    from the CDN: cross-origin, off the tunnel, and hls.js
                    failed the whole title with `fragParsingError` -- which
                    the player answered by converting, and the conversion
                    failed on the same playlist. The picture variants were
                    relayed correctly the whole time.
                */
                const isPlaylistTag = /^#EXT-X-(MEDIA|I-FRAME-STREAM-INF):/.test(line);
                const rewritten = line.replace(/URI="([^"]+)"/g, (_m, uri) => `URI="${proxied(uri, isPlaylistTag)}"`);
                nextIsVariant = line.startsWith("#EXT-X-STREAM-INF");
                return rewritten;
            }
            const trimmed = line.trim();
            const variant = nextIsVariant;
            nextIsVariant = false;
            return trimmed ? proxied(trimmed, variant) : line;
        })
        .join("\n");
}

interface ResolveParams {
    scraperId: string;
    rid: string;
    query: WebLinkQuery;
}

/** Shared by both resolve routes: cache lookup, then the scraper's actual
 *  (possibly browser-driven) `resolve()`, cached again on the way out. */
async function resolveWebLink(
    host: PluginHost,
    scrapers: WebLinkScraper[],
    scraperId: string,
    rid: string,
    query: WebLinkQuery,
    ctx: PluginRouteContext
): Promise<WebLink | null> {
    const scraper = scrapers.find((s) => s.id === scraperId);
    if (!scraper?.resolve) return null;

    const cacheKey = `${scraperId}:${rid}:${query.id}:${query.season ?? ""}:${query.episode ?? ""}`;
    const cached = resolveCache.get(cacheKey);
    if (cached && Date.now() - cached.at < RESOLVE_TTL_MS) return cached.link;

    const { fetch: fetchImpl, proxyUrl } = await makeVpnAwareFetch(host, PLUGIN_ID, (ctx.client as { session?: unknown }).session);
    let link: WebLink | null;
    try {
        link = await scraper.resolve(rid, query, { fetch: fetchImpl, budgetMs: RESOLVE_BUDGET_MS, proxyUrl });
    } catch (cause) {
        console.warn(`[web-links] resolve failed for ${scraperId}/${rid}:`, cause);
        link = null;
    }
    trimResolveCache();
    resolveCache.set(cacheKey, { at: Date.now(), link });
    return link;
}

function parseResolveParams(ctx: PluginRouteContext): ResolveParams {
    const query: WebLinkQuery = {
        type: String(ctx.query.get("type") || ""),
        id: String(ctx.query.get("id") || ""),
        title: String(ctx.query.get("title") || "")
    };
    const season = ctx.query.get("season");
    const episode = ctx.query.get("episode");
    if (season) query.season = Number(season);
    if (episode) query.episode = Number(episode);

    return { scraperId: String(ctx.query.get("scraper") || ""), rid: String(ctx.query.get("rid") || ""), query };
}

function redirect(client: PluginRouteContext["client"], to: string) {
    const link = (client as { link(path: string): string }).link;
    return { status: 303, headers: { location: link(to) }, body: "" };
}

const createPlugin: PluginFactory = (host, configDir) => {
    initScraperConfig(configDir);
    initGithubImport(configDir);

    let scrapersPromise = loadScrapers(configDir);

    /** Every loaded scraper with the version the page shows for it. */
    async function snapshot(): Promise<VersionSnapshot> {
        return snapshotOf(
            (await scrapersPromise).map((scraper) => ({
                id: scraper.id,
                name: scraper.name,
                version: packageVersionOf.get(scraper) ?? scraper.version
            }))
        );
    }

    /** Reload after an import and say what that changed. */
    async function reloadAndReport(before: VersionSnapshot): Promise<ScraperChanges> {
        scrapersPromise = loadScrapers(configDir);
        return changesBetween(before, await snapshot());
    }

    async function sendScrapersPage(ctx: PluginRouteContext, note: { text: string; ok: boolean; changes?: ScraperChanges } | null) {
        const all = await scrapersPromise;
        const rows: ScraperRow[] = all.map((scraper) => ({
            id: scraper.id,
            name: scraper.name,
            enabled: scraperEnabled(scraper.id),
            version: packageVersionOf.get(scraper) ?? scraper.version,
            packageId: packageOf.get(scraper),
            maxQuality: scraper.maxQuality,
            fetchMethod: scraper.fetchMethod
        }));
        const githubSources: GithubSourceRow[] = listGithubSources();
        const signedIn = Boolean((ctx.client as { session?: { authKey?: string } }).session?.authKey);
        const capability = await host.requestVpnCapability(PLUGIN_ID, (ctx.client as { session?: unknown }).session);
        const link = (ctx.client as { link(path: string): string }).link;

        return {
            body: scrapersPage(host, ctx.client, signedIn, rows, githubSources, note, (capability.status as VpnStatus | null) ?? null, link, getSearchTimeoutMs()),
            headers: { "content-type": "text/html" }
        };
    }

    const routes: PluginRoute[] = [
        {
            method: "GET",
            path: "/plugin/web-links",
            async handle(ctx) {
                if (ctx.query.has("reload")) {
                    scrapersPromise = loadScrapers(configDir);
                    await scrapersPromise;
                    return redirect(ctx.client, "/plugin/web-links");
                }

                const all = await scrapersPromise;
                const toOn = String(ctx.query.get("on") || "");
                const toOff = String(ctx.query.get("off") || "");
                const asked = toOn || toOff;

                if (asked && all.some((s) => s.id === asked)) {
                    setScraperEnabled(asked, Boolean(toOn));
                    return redirect(ctx.client, "/plugin/web-links");
                }

                return sendScrapersPage(ctx, null);
            }
        },
        {
            method: "POST",
            path: "/plugin/web-links/search-timeout",
            async handle(ctx) {
                const seconds = Number.parseFloat(String(ctx.form.get("seconds") || ""));
                if (!Number.isFinite(seconds)) return sendScrapersPage(ctx, { text: "Enter the timeout in seconds.", ok: false });
                setSearchTimeoutMs(seconds * 1000);
                return sendScrapersPage(ctx, { text: `Search timeout set to ${getSearchTimeoutMs() / 1000}s.`, ok: true });
            }
        },
        {
            method: "POST",
            path: "/plugin/web-links/github-import",
            async handle(ctx) {
                const combo = String(ctx.form.get("repo") || "").trim();
                const parsed = parseGithubRepo(combo);

                if (!parsed) {
                    return sendScrapersPage(ctx, { text: `"${combo}" is not an "owner/repo" address.`, ok: false });
                }

                const { owner, repo } = parsed;
                const token = String(ctx.form.get("token") || "").trim();
                const source = rememberGithubSource(owner, repo, token);

                try {
                    const before = await snapshot();
                    const result = await importScraperFromGithub(configDir, owner, repo, source.token);

                    const changes = await reloadAndReport(before);

                    return sendScrapersPage(ctx, { text: importSummary(result), ok: !result.error || Boolean(result.upToDate), changes });
                } catch (cause) {
                    return sendScrapersPage(ctx, {
                        text: `Import from ${owner}/${repo} failed: ${cause instanceof Error ? cause.message : String(cause)}`,
                        ok: false
                    });
                }
            }
        },
        {
            method: "POST",
            path: "/plugin/web-links/github-recheck",
            async handle(ctx) {
                const owner = String(ctx.form.get("owner") || "");
                const repo = String(ctx.form.get("repo") || "");

                try {
                    const before = await snapshot();
                    const result = await importScraperFromStoredSource(configDir, owner, repo);

                    const changes = await reloadAndReport(before);

                    return sendScrapersPage(ctx, { text: importSummary(result), ok: !result.error || Boolean(result.upToDate), changes });
                } catch (cause) {
                    return sendScrapersPage(ctx, {
                        text: `Check for updates on ${owner}/${repo} failed: ${cause instanceof Error ? cause.message : String(cause)}`,
                        ok: false
                    });
                }
            }
        },
        {
            method: "POST",
            path: "/plugin/web-links/scraper-update",
            async handle(ctx) {
                const id = String(ctx.form.get("id") || "");

                try {
                    const before = await snapshot();
                    const result = await updateScraperById(configDir, id);

                    const changes = await reloadAndReport(before);

                    return sendScrapersPage(ctx, {
                        text: result.updated || result.upToDate ? importSummary({ ...result, id }) : `${id}: ${result.error || "update failed"}`,
                        ok: result.updated || Boolean(result.upToDate),
                        changes
                    });
                } catch (cause) {
                    return sendScrapersPage(ctx, { text: `${id}: ${cause instanceof Error ? cause.message : String(cause)}`, ok: false });
                }
            }
        },
        {
            method: "POST",
            path: "/plugin/web-links/scraper-delete",
            async handle(ctx) {
                const id = String(ctx.form.get("id") || "");

                // The id names a directory, so only a plain package id is accepted.
                if (/^[a-z0-9-]{1,64}$/.test(id)) {
                    for (const scraper of await scrapersPromise) {
                        if (packageOf.get(scraper) === id) setScraperEnabled(scraper.id, true);
                    }

                    rmSync(join(configDir, "scrapers", id), { recursive: true, force: true });
                    scrapersPromise = loadScrapers(configDir);
                }

                return redirect(ctx.client, "/plugin/web-links");
            }
        },
        {
            method: "POST",
            path: "/plugin/web-links/github-forget",
            async handle(ctx) {
                forgetGithubSource(String(ctx.form.get("owner") || ""), String(ctx.form.get("repo") || ""));
                return redirect(ctx.client, "/plugin/web-links");
            }
        },
        {
            // What the Android app can play itself. `script` is relative to this route.
            method: "GET",
            path: "/plugin/web-links/app",
            async handle() {
                const bundles = appBundles(configDir).map(({ script: _script, ...rest }) => ({ ...rest, script: `app.js?package=${rest.package}` }));
                return { status: 200, headers: { "content-type": "application/json", "cache-control": "no-store" }, body: JSON.stringify({ bundles }) };
            }
        },
        {
            method: "GET",
            path: "/plugin/web-links/app.js",
            async handle(ctx) {
                const bundle = appBundles(configDir).find((b) => b.package === String(ctx.query.get("package") || ""));
                if (!bundle) return { status: 404, body: "no app bundle in that package" };
                return { status: 200, headers: { "content-type": "text/javascript; charset=utf-8", "cache-control": "no-store" }, body: bundle.script };
            }
        },
        {
            method: "GET",
            path: "/plugin/web-links/resolve",
            async handle(ctx) {
                const { scraperId, rid, query } = parseResolveParams(ctx);
                const all = await scrapersPromise;
                const link = await resolveWebLink(host, all, scraperId, rid, query, ctx);

                if (!link) return { status: 502, body: "could not resolve this link right now" };

                return { status: 303, headers: { location: link.url }, body: "" };
            }
        },
        {
            method: "GET",
            path: "/plugin/web-links/resolve.m3u8",
            async handle(ctx) {
                const { scraperId, rid, query } = parseResolveParams(ctx);
                const all = await scrapersPromise;
                const link = await resolveWebLink(host, all, scraperId, rid, query, ctx);

                if (!link) return { status: 502, body: "could not resolve this link right now" };

                const { fetch: fetchImpl } = await makeVpnAwareFetch(host, PLUGIN_ID, (ctx.client as { session?: unknown }).session);

                const relayHeaders = linkRelayHeaders(link);
                let playlist: string;
                try {
                    const upstream = await fetchImpl(link.url, { headers: upstreamHeaders(link.referrer, relayHeaders) });
                    if (!upstream.ok) return { status: 502, body: `upstream playlist fetch failed (${upstream.status})` };
                    playlist = await upstream.text();
                } catch (cause) {
                    console.warn(`[web-links] could not fetch playlist for ${scraperId}/${rid}:`, cause);
                    return { status: 502, body: "could not fetch the playlist" };
                }

                return {
                    status: 200,
                    headers: { "content-type": "application/vnd.apple.mpegurl", "cache-control": "no-store" },
                    body: rewritePlaylist(playlist, link.url, link.referrer, relayHeaders)
                };
            }
        },
        {
            method: "GET",
            path: "/plugin/web-links/segment",
            async handle(ctx) {
                const encodedUrl = String(ctx.query.get("u") || "");
                let target: string;
                try {
                    target = Buffer.from(encodedUrl, "base64url").toString("utf8");
                } catch {
                    return { status: 400, body: "bad segment url" };
                }
                if (!/^https?:\/\//.test(target)) return { status: 400, body: "bad segment url" };

                const encodedRef = String(ctx.query.get("ref") || "");
                const referrer = encodedRef ? Buffer.from(encodedRef, "base64url").toString("utf8") : undefined;
                const relayHeaders = decodeRelayHeaders(String(ctx.query.get("hdr") || ""));

                const { fetch: fetchImpl } = await makeVpnAwareFetch(host, PLUGIN_ID, (ctx.client as { session?: unknown }).session);
                const range = ctx.headers.range;

                try {
                    const upstream = await fetchImpl(target, {
                        headers: {
                            ...upstreamHeaders(referrer, relayHeaders),
                            ...(typeof range === "string" ? { Range: range } : {})
                        }
                    });
                    const buffer = Buffer.from(await upstream.arrayBuffer());
                    // Some CDNs (vidrift's relay) label video segments text/html to
                    // dodge hotlink checks. stremio-tv injects its device script into
                    // every text/html plugin response, which corrupts the bytes, so
                    // the type is decided from the bytes when the label says html.
                    let type = upstream.headers.get("content-type") || "application/octet-stream";
                    if (/text\/html/i.test(type) && buffer.length > 8) {
                        const box = buffer.subarray(4, 8).toString("latin1");
                        if (buffer[0] === 0x47) type = "video/mp2t";
                        else if (/^(ftyp|styp|moof|moov)$/.test(box)) type = "video/mp4";
                        else if (buffer[0] !== 0x3c && buffer[0] !== 0x20 && buffer[0] !== 0x0a) type = "application/octet-stream";
                    }
                    const headers: Record<string, string> = {
                        "content-type": type,
                        "cache-control": "no-store",
                        "accept-ranges": "bytes"
                    };
                    const contentRange = upstream.headers.get("content-range");
                    if (contentRange) headers["content-range"] = contentRange;

                    return { status: upstream.status, headers, body: buffer };
                } catch (cause) {
                    console.warn(`[web-links] segment fetch failed for ${target}:`, cause);
                    return { status: 502, body: "could not fetch segment" };
                }
            }
        },
        {
            /*
                A MASTER PLAYLIST'S OWN VARIANT, FETCHED AND REWRITTEN THE
                SAME WAY THE TOP-LEVEL PLAYLIST WAS.

                Reached only from a `variantEndpoint()` link inside a
                rewritten master (see `rewritePlaylist`) -- never handed out
                directly. Sibling of `/plugin/web-links/segment` in the same
                directory, on purpose: a relative segment reference INSIDE
                the rewritten body below resolves against THIS route's own
                URL, landing back on `segment` correctly without either
                route needing to know the other's shape.
            */
            method: "GET",
            path: "/plugin/web-links/variant",
            async handle(ctx) {
                const encodedUrl = String(ctx.query.get("u") || "");
                let target: string;
                try {
                    target = Buffer.from(encodedUrl, "base64url").toString("utf8");
                } catch {
                    return { status: 400, body: "bad variant url" };
                }
                if (!/^https?:\/\//.test(target)) return { status: 400, body: "bad variant url" };

                const encodedRef = String(ctx.query.get("ref") || "");
                const referrer = encodedRef ? Buffer.from(encodedRef, "base64url").toString("utf8") : undefined;
                const relayHeaders = decodeRelayHeaders(String(ctx.query.get("hdr") || ""));

                const { fetch: fetchImpl } = await makeVpnAwareFetch(host, PLUGIN_ID, (ctx.client as { session?: unknown }).session);

                let playlist: string;
                try {
                    const upstream = await fetchImpl(target, { headers: upstreamHeaders(referrer, relayHeaders) });
                    if (!upstream.ok) return { status: 502, body: `upstream variant fetch failed (${upstream.status})` };
                    playlist = await upstream.text();
                } catch (cause) {
                    console.warn(`[web-links] could not fetch variant ${target}:`, cause);
                    return { status: 502, body: "could not fetch the variant" };
                }

                return {
                    status: 200,
                    headers: { "content-type": "application/vnd.apple.mpegurl", "cache-control": "no-store" },
                    body: rewritePlaylist(playlist, target, referrer, relayHeaders)
                };
            }
        }
    ];

    async function extraStreamsFor(type: string, id: string, session?: unknown): Promise<{ from?: unknown; value: ExtraStream }[]> {
        const all = await scrapersPromise;
        const enabled = all.filter((s) => scraperEnabled(s.id));
        if (enabled.length === 0) return [];

        const { fetch: fetchImpl, proxyUrl } = await makeVpnAwareFetch(host, PLUGIN_ID, session);
        // Title isn't handed to a plugin's extraStreamsFor today -- fall
        // back to the raw id as the search term until stremio-tv threads
        // one through; a scraper that needs richer metadata can fetch it
        // itself via `id`.
        const query = parseQuery(type, id, id);
        const sessionId = (session as { id?: string } | undefined)?.id;

        const perScraper = await Promise.all(
            enabled.map(async (scraper) => ({ scraper, links: await runScraper(scraper, query, fetchImpl, proxyUrl) }))
        );

        /*
            BEST RESOLUTION FIRST. A scraper that measured its link sets
            `height`; those rows lead, tallest first, and the rest keep the
            order they came in (sort is stable), so the viewer sees which
            scraper actually has 1080p without playing each one.
        */
        const ranked = perScraper
            .flatMap(({ scraper, links }) => links.map((link) => ({ scraper, link })))
            .sort((a, b) => (b.link.height ?? 0) - (a.link.height ?? 0));

        return ranked.map(({ scraper, link }) => {
            return {
                /*
                    The row's "who" line is the addon's manifest name, and
                    for every web link that used to be the plugin's own
                    ("Web Links") -- which says nothing about WHICH scraper
                    found it. Named in full, quality part included: two
                    links from one scraper differ only by it. The id stays
                    the plugin's, because the core splits its column by id.
                */
                from: {
                    base: "",
                    manifest: {
                        id: PLUGIN_ID,
                        name: [scraper.name, link.quality].filter(Boolean).join(" \u00b7 "),
                        types: [type]
                    }
                },
                value: {
                    url: link.resolveId
                        ? resolveEndpoint(scraper.id, link.resolveId, link.resolveKind, query, sessionId)
                        : link.url,
                    name: link.quality,
                    title: link.title,
                    description: [link.size, ...(link.labels ?? [])].filter(Boolean).join(" · ") || undefined,
                    // Read back by `streamColumn` to order, head and badge the row.
                    behaviorHints: {
                        webLinkSite: scraper.name.split(" \u00b7 ")[0],
                        ...(link.server ? { webLinkServer: link.server } : {}),
                        ...(link.height ? { webLinkHeight: link.height } : {}),
                        ...(link.audio?.length ? { webLinkAudio: link.audio } : {})
                    }
                } satisfies ExtraStream
            };
        });
    }

    return {
        id: PLUGIN_ID,
        name: "Web Links",
        version: pluginVersion(),
        apiVersion: "1.1.0",
        routes: () => routes,
        extraStreamsFor,
        streamColumn: (input) => streamColumn(host, input),
        settingsLink: { label: "Web Links", href: "/plugin/web-links" },
        configDir
    };
};

/**
 * THE "WEB LINKS" COLUMN on stremio-tv's "select quality" screen, drawn here
 * (plugin API 1.1.0) -- stremio-tv only places it and supplies each row's
 * `/play` link. Best measured resolution first (`webLinkHeight`, from
 * `WebLink.height`), the rest in the order they came. Each row is headed by
 * the scraper and server, in bold -- not the scraper's "up to" or the
 * resolution list, which the tag and settings page already say. Its title
 * drops the trailing site name (the
 * heading already says it) and there is no verdict line, since every row
 * here is the same kind of thing: a direct link, checked when played. The
 * last line is the audio language(s) (`webLinkAudio`, from `WebLink.audio`).
 * Classes are stremio-tv's own row styles.
 */
export function streamColumn(host: PluginHost, input: StreamColumnInput): StreamColumn | null {
    if (!input.rows.length) return null;
    const escape = host.render.escape;
    const heightOf = (row: StreamColumnRow) => Number(row.stream.behaviorHints?.webLinkHeight) || 0;
    const rows = [...input.rows]
        .sort((a, b) => heightOf(b) - heightOf(a))
        .map((row) => {
            const hints = row.stream.behaviorHints ?? {};
            const who = row.from.manifest.name || row.from.manifest.id;
            const site = typeof hints.webLinkSite === "string" ? hints.webLinkSite : (who.split(" \u00b7 ")[0] ?? "");
            const server = typeof hints.webLinkServer === "string" ? hints.webLinkServer : "";
            const head = server && server !== site ? `${site} \u00b7 ${server}` : site;
            const title = row.stream.title ?? "";
            const what = site && title.endsWith(` \u00b7 ${site}`) ? title.slice(0, -(site.length + 3)) : title;
            const height = heightOf(row);
            const tags = [
                height ? `<b class="tag">${escape(height >= 2160 ? "4K" : `${height}p`)}</b>` : `<b class="tag">? quality</b>`,
                row.stream.description ? `<b class="tag">${escape(row.stream.description)}</b>` : ""
            ].join("");
            const audio = Array.isArray(hints.webLinkAudio) ? hints.webLinkAudio.filter((a): a is string => typeof a === "string") : [];
            return `<a class="row good" href="${escape(row.href)}"><span class="who who-full"><b>${escape(head)}</b></span>
<span class="what">${escape(what)}</span>
<span class="tags">${tags}</span>
<span class="what">Audio: ${audio.length ? escape(audio.join(", ")) : "not stated"}</span></a>`;
        })
        .join("\n");

    // `.routing` is what the sheet is positioned against; without it the sheet lands on the nav bar.
    const routing = input.vpn
        ? `<section class="routing">${host.vpnBadge(input.vpn, "links")}${host.vpnSheet(input.vpn, input.vpnAction, input.back, "links")}</section>`
        : "";
    return { heading: "Web links", html: `${routing}<div class="rows">${rows}</div>` };
}

/** Read from `plugin.json` beside the compiled file, the one place the
 *  version is written, so the code can never claim a different one. */
function pluginVersion(): string | undefined {
    try {
        return JSON.parse(readFileSync(new URL("./plugin.json", import.meta.url), "utf8")).version;
    } catch {
        return undefined;
    }
}

export default createPlugin;

/** Accepts `owner/repo` and the forms people paste instead: a full
 *  https://github.com/owner/repo[.git][/tree/main/...] URL, `github.com/owner/repo`,
 *  or git@github.com:owner/repo.git. */
export function parseGithubRepo(input: string): { owner: string; repo: string } | null {
    const path = input
        .trim()
        .replace(/^git@github\.com:/i, "")
        .replace(/^(https?:\/\/)?(www\.)?github\.com\//i, "");
    const [owner, rawRepo] = path.split(/[/?#]/);
    const repo = (rawRepo || "").replace(/\.git$/i, "");

    return owner && repo && /^[\w.-]+$/.test(owner) && /^[\w.-]+$/.test(repo) ? { owner, repo } : null;
}
