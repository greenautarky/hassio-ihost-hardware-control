import fs from "fs";

/** Minimal logger surface, injected so the class is testable without log4js/options.json. */
export interface DbLogger {
    info(...args: unknown[]): void;
    error(...args: unknown[]): void;
}

const MAX_CORRUPT_COPIES = 3;

export default class Database {

    private filePath: string;
    public devices: KeyValue = {};

    constructor(dirPath: string, filePath: string, private log: DbLogger = console) {
        this.log.info(`[Database] dirPath = `, dirPath);
        this.log.info(`[Database] filePath = `, filePath);

        if (!fs.existsSync(dirPath)) {
            fs.mkdirSync(dirPath, { recursive: true });
        }
        this.filePath = `${dirPath}/${filePath}`;

        this.devices = this.load();
    }

    /** Parse a state file; returns null (and the reason) unless it holds a JSON object. */
    private tryParse(path: string): { value: KeyValue | null; reason: string; chars: number } {
        let raw: string;
        try {
            raw = fs.readFileSync(path, { encoding: "utf8" });
        } catch (err) {
            return { value: null, reason: `unreadable: ${err instanceof Error ? err.message : String(err)}`, chars: 0 };
        }
        try {
            const parsed = JSON.parse(raw);
            if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
                return { value: parsed as KeyValue, reason: "", chars: raw.length };
            }
            return { value: null, reason: `top-level value is ${Array.isArray(parsed) ? "an array" : typeof parsed}, expected an object`, chars: raw.length };
        } catch (err) {
            return { value: null, reason: err instanceof Error ? err.message : String(err), chars: raw.length };
        }
    }

    /**
     * Read db.json. A file left behind by a power loss (NUL-filled, truncated, empty)
     * must never crash the add-on: the watchdog would restart it forever (Odoo #2316).
     * Order: db.json -> db.json.bak (last good copy) -> empty defaults.
     */
    private load(): KeyValue {
        const bakPath = `${this.filePath}.bak`;
        // A leftover temp file is an interrupted write that never replaced db.json: drop it.
        try { fs.rmSync(`${this.filePath}.tmp`, { force: true }); } catch { /* best effort */ }

        let problem = "";
        if (fs.existsSync(this.filePath)) {
            const r = this.tryParse(this.filePath);
            if (r.value) {
                return r.value;
            }
            problem = `${this.filePath} (${r.chars} chars): ${r.reason}`;
            const asidePath = `${this.filePath}.corrupt-${new Date().toISOString().replace(/[:.]/g, "-")}`;
            let moved = `moved to ${asidePath}`;
            try {
                fs.renameSync(this.filePath, asidePath);
                this.pruneCorruptCopies();
            } catch (mvErr) {
                moved = `could NOT move it aside (${mvErr instanceof Error ? mvErr.message : String(mvErr)})`;
            }
            problem += `; ${moved}`;
        }

        if (fs.existsSync(bakPath)) {
            const r = this.tryParse(bakPath);
            if (r.value) {
                if (problem) {
                    this.log.error(`[Database] CORRUPT ${problem}; restored the last good copy ${bakPath} (loses only changes made after that copy was taken)`);
                } else {
                    this.log.error(`[Database] ${this.filePath} is missing; restored the last good copy ${bakPath}`);
                }
                return r.value;
            }
            this.log.error(`[Database] last good copy ${bakPath} is unusable too (${r.reason})`);
        }
        if (problem) {
            this.log.error(`[Database] CORRUPT ${problem}; no usable last good copy, starting with an empty database (entities are re-created with the same ids; only saved runtime state such as the last LED colour is lost)`);
        }
        return {};
    }

    /** Keep at most MAX_CORRUPT_COPIES quarantined files, newest first (names sort by timestamp). */
    private pruneCorruptCopies() {
        const dir = this.filePath.substring(0, this.filePath.lastIndexOf("/")) || ".";
        const prefix = `${this.filePath.substring(this.filePath.lastIndexOf("/") + 1)}.corrupt-`;
        try {
            const names = fs.readdirSync(dir).filter((f) => f.startsWith(prefix)).sort().reverse();
            for (const name of names.slice(MAX_CORRUPT_COPIES)) {
                fs.rmSync(`${dir}/${name}`, { force: true });
            }
        } catch (err) {
            this.log.error(`[Database] could not prune old corrupt copies: ${err instanceof Error ? err.message : String(err)}`);
        }
    }

    /**
     * Atomic replace: write a temp file, fsync it, keep the previous good file as
     * db.json.bak (hard link, atomic), rename over db.json, fsync the dir.
     */
    private write() {
        const dbValue = JSON.stringify(this.devices);
        const tmpPath = `${this.filePath}.tmp`;
        const fd = fs.openSync(tmpPath, "w");
        try {
            // writeFileSync loops until all bytes are written; writeSync may stop short without an error.
            fs.writeFileSync(fd, dbValue);
            fs.fsyncSync(fd);
        } finally {
            fs.closeSync(fd);
        }
        // Remember the last good version, but only if the current file really is one.
        if (fs.existsSync(this.filePath) && this.tryParse(this.filePath).value) {
            // Best effort: a missing backup must not stop the save itself.
            try {
                const bakTmp = `${this.filePath}.bak.tmp`;
                fs.rmSync(bakTmp, { force: true });
                fs.linkSync(this.filePath, bakTmp);
                fs.renameSync(bakTmp, `${this.filePath}.bak`);
            } catch (err) {
                this.log.error(`[Database] could not keep a backup copy of ${this.filePath}: ${err instanceof Error ? err.message : String(err)}`);
            }
        }
        fs.renameSync(tmpPath, this.filePath);
        // Make the rename itself durable. Not fatal: the data file is already complete.
        try {
            const dirFd = fs.openSync(this.filePath.substring(0, this.filePath.lastIndexOf("/")) || ".", "r");
            try {
                fs.fsyncSync(dirFd);
            } finally {
                fs.closeSync(dirFd);
            }
        } catch (err) {
            this.log.error(`[Database] directory fsync failed after writing ${this.filePath}: ${err instanceof Error ? err.message : String(err)}`);
        }
    }

    public save(device: KeyValue) {
        const deviceid = device.deviceid;
        if (!deviceid) return;

        this.devices[deviceid] = device;
        this.write();
    }
}
