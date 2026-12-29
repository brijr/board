/** Only what the demo uses, so the rest of Board type-checks without installing what is in demo/package.json. */
declare module "sql.js/dist/sql-wasm-browser.js" {
  export type SqlValue = string | number | bigint | Uint8Array | null;
  export interface SqlJsStatement {
    bind(params: SqlValue[] | Record<string, SqlValue>): boolean;
    step(): boolean;
    getAsObject(): Record<string, SqlValue>;
    reset(): void;
  }
  export interface SqlJsDatabase {
    exec(sql: string): unknown;
    prepare(sql: string): SqlJsStatement;
    getRowsModified(): number;
    export(): Uint8Array;
    close(): void;
  }
  export interface SqlJs {
    Database: new (saved?: Uint8Array) => SqlJsDatabase;
  }
  export default function initSqlJs(options: {
    instantiateWasm(imports: WebAssembly.Imports, done: (instance: WebAssembly.Instance) => void): object;
  }): Promise<SqlJs>;
}

declare module "*.wasm" {
  const compiled: WebAssembly.Module;
  export default compiled;
}

/** Made by scripts/build-demo.ts. */
declare module "*/pictures.json" {
  const pictures: Record<string, { id: string; mime: string; width: number; height: number }>;
  export default pictures;
}

declare module "*/logos.json" {
  const logos: Record<string, import("../src/shared/logos").ProjectLogo>;
  export default logos;
}
