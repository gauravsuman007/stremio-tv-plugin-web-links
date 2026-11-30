import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

test("a package's app bundle is listed and served only when its checksum matches", async () => {
    const { default: createPlugin } = await import("../dist/plugin.mjs");
    const dir = mkdtempSync(join(tmpdir(), "web-links-app-"));
    try {
        const put = (name, script, sha) => {
            const app = join(dir, "scrapers", name, "app");
            mkdirSync(app, { recursive: true });
            writeFileSync(join(app, "b.js"), script);
            writeFileSync(join(app, "manifest.json"), JSON.stringify({ bridge: 1, version: "1.0.0", file: "b.js", sha256: sha, scrapers: [{ id: "a", direct: true }] }));
        };
        put("good", "ok()", createHash("sha256").update("ok()").digest("hex"));
        put("torn", "half", "0".repeat(64));
        const routes = createPlugin({ requestVpnCapability: async () => ({ configured: false }) }, dir).routes();
        const call = (path, params = {}) => routes.find((r) => r.path === `/plugin/web-links/${path}`).handle({ query: new URLSearchParams(params) });

        const { bundles } = JSON.parse((await call("app")).body);
        assert.deepEqual(bundles.map((b) => [b.package, b.script]), [["good", "app.js?package=good"]]);
        assert.equal((await call("app.js", { package: "good" })).body, "ok()");
        assert.equal((await call("app.js", { package: "torn" })).status, 404);
        assert.equal((await call("app.js", { package: "../good" })).status, 404);
    } finally {
        rmSync(dir, { recursive: true, force: true });
    }
});
