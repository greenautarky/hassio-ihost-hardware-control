import fs from "fs";

/** Minimal logger surface, injected so the class is testable without log4js/options.json. */
export interface DbLogger {
    info(...args: unknown[]): void;
    error(...args: unknown[]): void;
}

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

        if (fs.existsSync(this.filePath)) {
            this.devices = this.load();
        }
    }

    /**
     * Read db.json. A file left behind by a power loss (NUL-filled, truncated, empty)
     * must never crash the add-on: the watchdog would restart it forever (Odoo #2316).
     */
    private load(): KeyValue {
        const raw = fs.readFileSync(this.filePath, { encoding: "utf8" });
        try {
            const parsed = JSON.parse(raw);
            if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
                return parsed as KeyValue;
            }
            throw new Error(`top-level value is ${Array.isArray(parsed) ? "an array" : typeof parsed}, expected an object`);
        } catch (err) {
            const reason = err instanceof Error ? err.message : String(err);
            const asidePath = `${this.filePath}.corrupt-${new Date().toISOString().replace(/[:.]/g, "-")}`;
            try {
                fs.renameSync(this.filePath, asidePath);
                this.log.error(`[Database] CORRUPT ${this.filePath} (${raw.length} chars): ${reason}; moved to ${asidePath}, starting with an empty database`);
            } catch (mvErr) {
                const mvReason = mvErr instanceof Error ? mvErr.message : String(mvErr);
                this.log.error(`[Database] CORRUPT ${this.filePath} (${raw.length} chars): ${reason}; could NOT move it aside (${mvReason}), starting with an empty database anyway`);
            }
            return {};
        }
    }

    /** Atomic replace: write a temp file, fsync it, rename over db.json, fsync the dir. */
    private write() {
        const dbValue = JSON.stringify(this.devices);
        const tmpPath = `${this.filePath}.tmp`;
        const fd = fs.openSync(tmpPath, "w");
        try {
            fs.writeSync(fd, dbValue);
            fs.fsyncSync(fd);
        } finally {
            fs.closeSync(fd);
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
