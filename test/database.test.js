// Regression test for Odoo #2316: a db.json left by a power loss must not crash the add-on.
// Runs against the compiled build: `npm run build && npm test`.
const test = require("node:test");
const assert = require("node:assert");
const fs = require("fs");
const path = require("path");
// DB_MODULE lets the same tests run against the pre-fix code (red proof).
const Database = require(process.env.DB_MODULE || "../dist/db/database").default;

const quiet = { info() {}, error() {} };
const scratch = path.join(__dirname, ".scratch");
fs.mkdirSync(scratch, { recursive: true });
const mkdir = () => fs.mkdtempSync(path.join(scratch, "hwc-db-"));

const corrupt = {
    "NUL-filled (power loss)": Buffer.alloc(12488, 0),
    "empty": Buffer.alloc(0),
    "truncated": Buffer.from('{"10000002_select":{"deviceid":"10000'),
    "array": Buffer.from("[]"),
};

for (const [name, bytes] of Object.entries(corrupt)) {
    test(`unreadable db.json (${name}) starts empty and keeps the file aside`, () => {
        const dir = mkdir();
        fs.writeFileSync(path.join(dir, "db.json"), bytes);
        const errors = [];
        const db = new Database(dir, "db.json", { info() {}, error: (...a) => errors.push(a.join(" ")) });
        assert.deepStrictEqual(db.devices, {});
        const aside = fs.readdirSync(dir).filter((f) => f.startsWith("db.json.corrupt-"));
        assert.strictEqual(aside.length, 1, `expected one db.json.corrupt-* file, got ${fs.readdirSync(dir)}`);
        assert.ok(Buffer.from(fs.readFileSync(path.join(dir, aside[0]))).equals(bytes), "evidence file must be byte-identical");
        assert.ok(errors.length >= 1, "recovery must be logged at ERROR");
    });
}

test("valid db.json loads unchanged (must-not-flag)", () => {
    const dir = mkdir();
    const data = { a: { deviceid: "a", entities: [1] } };
    fs.writeFileSync(path.join(dir, "db.json"), JSON.stringify(data));
    const db = new Database(dir, "db.json", quiet);
    assert.deepStrictEqual(db.devices, data);
    assert.deepStrictEqual(fs.readdirSync(dir), ["db.json"]);
});

test("save() result is valid JSON with no leftover .tmp", () => {
    const dir = mkdir();
    const db = new Database(dir, "db.json", quiet);
    db.save({ deviceid: "x", entities: [] });
    assert.deepStrictEqual(JSON.parse(fs.readFileSync(path.join(dir, "db.json"), "utf8")), { x: { deviceid: "x", entities: [] } });
    assert.deepStrictEqual(fs.readdirSync(dir), ["db.json"]);
});

test("unreadable db.json in a read-only dir: no crash, starts empty, logs that it could NOT move it", { skip: process.getuid && process.getuid() === 0 ? "root ignores dir permissions" : false }, () => {
    const dir = mkdir();
    fs.writeFileSync(path.join(dir, "db.json"), Buffer.alloc(64, 0));
    fs.chmodSync(dir, 0o555);
    try {
        const errors = [];
        const db = new Database(dir, "db.json", { info() {}, error: (...a) => errors.push(a.join(" ")) });
        assert.deepStrictEqual(db.devices, {});
        assert.ok(errors.some((e) => e.includes("could NOT move it aside")), errors.join("\n"));
    } finally {
        fs.chmodSync(dir, 0o755);
    }
});

test("interruption between write and rename: old db.json stays intact, next start ignores the stale .tmp", () => {
    const dir = mkdir();
    const db = new Database(dir, "db.json", quiet);
    db.save({ deviceid: "x", entities: ["old"] });
    const good = fs.readFileSync(path.join(dir, "db.json"), "utf8");
    const realRename = fs.renameSync;
    fs.renameSync = (from, to) => {
        if (String(to).endsWith("db.json")) throw new Error("simulated power cut before rename");
        return realRename(from, to);
    };
    try {
        assert.throws(() => db.save({ deviceid: "y", entities: ["new"] }), /simulated power cut/);
    } finally {
        fs.renameSync = realRename;
    }
    assert.strictEqual(fs.readFileSync(path.join(dir, "db.json"), "utf8"), good, "db.json must be untouched by an interrupted save");
    const db2 = new Database(dir, "db.json", quiet);
    assert.deepStrictEqual(db2.devices, JSON.parse(good));
    assert.ok(!fs.existsSync(path.join(dir, "db.json.tmp")), "stale .tmp must be removed at start");
});

test("corrupt db.json with a last good copy: restores db.json.bak, logs at ERROR", () => {
    const dir = mkdir();
    const db = new Database(dir, "db.json", quiet);
    db.save({ deviceid: "x", entities: ["v1"] });
    db.save({ deviceid: "x", entities: ["v2"] }); // .bak now holds v1, db.json holds v2
    fs.writeFileSync(path.join(dir, "db.json"), Buffer.alloc(100, 0));
    const errors = [];
    const db2 = new Database(dir, "db.json", { info() {}, error: (...a) => errors.push(a.join(" ")) });
    assert.deepStrictEqual(db2.devices, { x: { deviceid: "x", entities: ["v1"] } });
    assert.ok(errors.some((e) => e.includes("restored the last good copy")), errors.join("\n"));
});

test("a corrupt .bak is not trusted: starts empty", () => {
    const dir = mkdir();
    fs.writeFileSync(path.join(dir, "db.json"), Buffer.alloc(8, 0));
    fs.writeFileSync(path.join(dir, "db.json.bak"), "{trunc");
    const db = new Database(dir, "db.json", quiet);
    assert.deepStrictEqual(db.devices, {});
});

test("a corrupt db.json never overwrites the last good .bak", () => {
    const dir = mkdir();
    const db = new Database(dir, "db.json", quiet);
    db.save({ deviceid: "x", entities: ["v1"] });
    db.save({ deviceid: "x", entities: ["v2"] });
    fs.writeFileSync(path.join(dir, "db.json"), Buffer.alloc(100, 0));
    const db2 = new Database(dir, "db.json", quiet); // restores v1 in memory
    db2.save({ deviceid: "z", entities: [] });
    assert.deepStrictEqual(JSON.parse(fs.readFileSync(path.join(dir, "db.json.bak"), "utf8")), { x: { deviceid: "x", entities: ["v1"] } }, "bak must still be the last good copy");
});

test("quarantined copies are bounded to 3 (newest kept)", () => {
    const dir = mkdir();
    for (let i = 0; i < 6; i++) {
        fs.writeFileSync(path.join(dir, `db.json.corrupt-2026-01-0${i + 1}T00-00-00-000Z`), "old");
    }
    fs.writeFileSync(path.join(dir, "db.json"), Buffer.alloc(16, 0));
    new Database(dir, "db.json", quiet);
    const left = fs.readdirSync(dir).filter((f) => f.startsWith("db.json.corrupt-")).sort();
    assert.strictEqual(left.length, 3, left.join(","));
    assert.ok(left.some((f) => !f.startsWith("db.json.corrupt-2026-01-0")), "the newly quarantined file must survive pruning");
});

test("a short write (disk almost full) never replaces db.json with a truncated file", () => {
    const dir = mkdir();
    const db = new Database(dir, "db.json", quiet);
    db.save({ deviceid: "x", entities: ["v1"] });
    const realWrite = fs.writeSync;
    // writeSync may write fewer bytes than asked for and only report it as a return value.
    fs.writeSync = (fd, data) => realWrite(fd, String(data).slice(0, 10));
    try {
        db.save({ deviceid: "x", entities: ["v2"] });
    } finally {
        fs.writeSync = realWrite;
    }
    assert.deepStrictEqual(JSON.parse(fs.readFileSync(path.join(dir, "db.json"), "utf8")), { x: { deviceid: "x", entities: ["v2"] } });
});

test("a failing backup copy does not block the save and is logged", () => {
    const dir = mkdir();
    const errors = [];
    const db = new Database(dir, "db.json", { info() {}, error: (...a) => errors.push(a.join(" ")) });
    db.save({ deviceid: "x", entities: ["v1"] });
    const realLink = fs.linkSync;
    fs.linkSync = () => { throw new Error("EPERM: hard links not supported"); };
    try {
        db.save({ deviceid: "x", entities: ["v2"] });
    } finally {
        fs.linkSync = realLink;
    }
    assert.deepStrictEqual(JSON.parse(fs.readFileSync(path.join(dir, "db.json"), "utf8")), { x: { deviceid: "x", entities: ["v2"] } });
    assert.ok(errors.some((e) => e.includes("backup copy")), errors.join("\n"));
});
