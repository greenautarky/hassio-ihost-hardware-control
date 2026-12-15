// Regression test for Odoo #2316: a db.json left by a power loss must not crash the add-on.
// Runs against the compiled build: `npm run build && npm test`.
const test = require("node:test");
const assert = require("node:assert");
const fs = require("fs");
const path = require("path");
const Database = require("../dist/db/database").default;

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

test("save() writes atomically: valid JSON, no leftover .tmp", () => {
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
