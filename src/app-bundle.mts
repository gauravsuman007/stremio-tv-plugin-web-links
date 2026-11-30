/**
 * The Android app's copy of the installed scrapers. A scraper package may ship
 * `app/manifest.json` + a script (`dist/app/` in its repo, so the ordinary
 * import and Update bring it here). The app downloads it from THIS server and
 * runs each link's `resolve()` itself, so the video never crosses the relay.
 */
import { createHash } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import { basename, join } from "node:path";

export interface AppBundle {
    package: string;
    bridge: number;
    version?: string;
    sha256: string;
    scrapers: { id: string; name?: string; direct: boolean; reason?: string }[];
    script: string;
}

/** Every installed package's bundle whose script matches its own checksum. */
export function appBundles(configDir: string): AppBundle[] {
    const root = join(configDir, "scrapers");
    let packages: string[];
    try {
        packages = readdirSync(root, { withFileTypes: true })
            .filter((entry) => entry.isDirectory() && /^[a-z0-9-]{1,64}$/.test(entry.name))
            .map((entry) => entry.name)
            .sort();
    } catch {
        return [];
    }

    const bundles: AppBundle[] = [];
    for (const name of packages) {
        try {
            const dir = join(root, name, "app");
            const manifest = JSON.parse(readFileSync(join(dir, "manifest.json"), "utf8"));
            const script = readFileSync(join(dir, basename(String(manifest.file))), "utf8");
            if (createHash("sha256").update(script).digest("hex") !== manifest.sha256 || !Array.isArray(manifest.scrapers)) continue;
            bundles.push({ package: name, bridge: Number(manifest.bridge), version: manifest.version, sha256: manifest.sha256, scrapers: manifest.scrapers, script });
        } catch {
            /* no app bundle in this package */
        }
    }
    return bundles;
}
