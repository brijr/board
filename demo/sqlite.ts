/**
 * What Board uses of `bun:sqlite`, on top of sql.js, which is the same SQLite built for places without Bun.
 * It only ever lives in memory.
 */
import initSqlJs, { type SqlJs, type SqlJsDatabase, type SqlJsStatement, type SqlValue } from "sql.js/dist/sql-wasm-browser.js";
import wasm from "sql.js/dist/sql-wasm-browser.wasm";

let sqlite: SqlJs | undefined;

/** Once, before the first database is opened. */
export async function loadSqlite(): Promise<void> {
  // It takes this for a browser and asks where it is, to look for the file next to it
  (globalThis as { location?: unknown }).location ??= { href: "https://demo.invalid/" };
  sqlite ??= await initSqlJs({
    // It would fetch the file and compile it, and only what was uploaded with the code may run here
    instantiateWasm: (imports, done) => {
      void WebAssembly.instantiate(wasm, imports).then((instance) => done(instance));
      return {};
    },
  });
}

type Param = SqlValue | undefined | boolean;
const value = (v: Param): SqlValue => (v === undefined ? null : typeof v === "boolean" ? Number(v) : v);

/** By place, or by name when it is one object. */
function bound(params: Array<Param | Record<string, Param>>): SqlValue[] | Record<string, SqlValue> {
  const [first] = params;
  if (params.length === 1 && first !== null && typeof first === "object" && !(first instanceof Uint8Array)) {
    return Object.fromEntries(Object.entries(first).map(([name, v]) => [name, value(v)]));
  }
  return (params as Param[]).map(value);
}

class Statement {
  constructor(
    private db: SqlJsDatabase,
    private statement: SqlJsStatement
  ) {}

  private with<T>(params: Param[], run: () => T): T {
    try {
      if (params.length > 0) this.statement.bind(bound(params));
      return run();
    } finally {
      this.statement.reset();
    }
  }

  all(...params: Param[]): unknown[] {
    return this.with(params, () => {
      const rows: unknown[] = [];
      while (this.statement.step()) rows.push(this.statement.getAsObject());
      return rows;
    });
  }

  get(...params: Param[]): unknown {
    return this.with(params, () => (this.statement.step() ? this.statement.getAsObject() : null));
  }

  run(...params: Param[]): { changes: number } {
    return this.with(params, () => {
      this.statement.step();
      return { changes: this.db.getRowsModified() };
    });
  }
}

export class Database {
  private db: SqlJsDatabase;
  private statements = new Map<string, Statement>();
  private depth = 0;

  /** `saved` is what `serialize` gave. The name and the options are those of a file, and here there is none. */
  constructor(_path = ":memory:", _options?: object, saved?: Uint8Array) {
    if (!sqlite) throw new Error("Call loadSqlite first.");
    this.db = new sqlite.Database(saved);
  }

  static deserialize(saved: Uint8Array): Database {
    return new Database(":memory:", undefined, saved);
  }

  exec(sql: string): void {
    this.db.exec(sql);
  }

  query(sql: string): Statement {
    let statement = this.statements.get(sql);
    if (!statement) this.statements.set(sql, (statement = new Statement(this.db, this.db.prepare(sql))));
    return statement;
  }

  transaction<A extends unknown[], R>(run: (...args: A) => R): (...args: A) => R {
    return (...args) => {
      const name = `t${this.depth}`;
      this.db.exec(this.depth++ === 0 ? "BEGIN" : `SAVEPOINT ${name}`);
      try {
        const result = run(...args);
        this.db.exec(this.depth === 1 ? "COMMIT" : `RELEASE ${name}`);
        return result;
      } catch (err) {
        this.db.exec(this.depth === 1 ? "ROLLBACK" : `ROLLBACK TO ${name}; RELEASE ${name}`);
        throw err;
      } finally {
        this.depth--;
      }
    };
  }

  /** The whole database as one file. sql.js lets go of its statements for this. */
  serialize(): Uint8Array {
    this.statements.clear();
    const file = this.db.export();
    this.db.exec("PRAGMA foreign_keys = ON;");
    return file;
  }

  /** Its memory isn't given back by itself. */
  close(): void {
    this.statements.clear();
    this.db.close();
  }
}
