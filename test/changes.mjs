import test from "node:test";
import assert from "node:assert/strict";
import { changeLines, changesBetween, snapshotOf } from "../dist/changes.mjs";

const rows = (...list) => snapshotOf(list.map(([id, version]) => ({ id, name: id.toUpperCase(), version })));

test("scrapers are grouped by the version step they took", () => {
    const changes = changesBetween(rows(["a", "1.0.0"], ["b", "1.0.0"], ["c", "2.0.0"], ["gone", "1.0.0"]), rows(["a", "1.1.0"], ["b", "1.1.0"], ["c", "2.0.0"], ["new", "1.1.0"]));

    assert.deepEqual(changeLines(changes), [
        { label: "Updated 2, v1.0.0 → v1.1.0:", names: ["A", "B"] },
        { label: "Added 1, v1.1.0:", names: ["NEW"] },
        { label: "Removed 1:", names: ["GONE"] }
    ]);
});

test("nothing changed, nothing listed", () => {
    assert.deepEqual(changeLines(changesBetween(rows(["a", "1.0.0"]), rows(["a", "1.0.0"]))), []);
});
