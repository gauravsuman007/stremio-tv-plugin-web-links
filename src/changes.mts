/**
 * What an update did to the loaded scrapers: which moved from which version to
 * which, and what appeared or went away. Grouped by the version step, because
 * one package carries a couple of dozen scrapers under one version and a line
 * each would push the page off the screen.
 */

export type VersionSnapshot = Map<string, { name: string; version: string }>;

export interface ScraperChanges {
    updated: Array<{ from: string; to: string; names: string[] }>;
    added: Array<{ version: string; names: string[] }>;
    removed: string[];
}

export function snapshotOf(rows: Array<{ id: string; name: string; version?: string }>): VersionSnapshot {
    return new Map(rows.map((row) => [row.id, { name: row.name, version: row.version ?? "" }]));
}

export function changesBetween(before: VersionSnapshot, after: VersionSnapshot): ScraperChanges {
    const updated = new Map<string, ScraperChanges["updated"][number]>();
    const added = new Map<string, ScraperChanges["added"][number]>();

    for (const [id, now] of after) {
        const was = before.get(id);

        if (!was) {
            const group = added.get(now.version) ?? { version: now.version, names: [] };
            group.names.push(now.name);
            added.set(now.version, group);
        } else if (was.version !== now.version) {
            const key = `${was.version}>${now.version}`;
            const group = updated.get(key) ?? { from: was.version, to: now.version, names: [] };
            group.names.push(now.name);
            updated.set(key, group);
        }
    }

    return {
        updated: [...updated.values()],
        added: [...added.values()],
        removed: [...before].filter(([id]) => !after.has(id)).map(([, was]) => was.name)
    };
}

const v = (version: string): string => (version ? `v${version}` : "unversioned");

export function changeLines(changes: ScraperChanges): Array<{ label: string; names: string[] }> {
    return [
        ...changes.updated.map((g) => ({ label: `Updated ${g.names.length}, ${v(g.from)} → ${v(g.to)}:`, names: g.names })),
        ...changes.added.map((g) => ({ label: `Added ${g.names.length}, ${v(g.version)}:`, names: g.names })),
        ...(changes.removed.length ? [{ label: `Removed ${changes.removed.length}:`, names: changes.removed }] : [])
    ];
}
