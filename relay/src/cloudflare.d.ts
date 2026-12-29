/** The little of Cloudflare that this uses, so checking it needs no package. */
declare module "cloudflare:workers" {
  export interface Storage {
    get<T>(key: string): Promise<T | undefined>;
    put(key: string, value: unknown): Promise<void>;
    delete(key: string): Promise<boolean>;
    deleteAll(): Promise<void>;
    getAlarm(): Promise<number | null>;
    setAlarm(at: number): Promise<void>;
  }
  /** One that exists once in the world for each name, and takes its calls in turn. */
  export abstract class DurableObject<Env = unknown> {
    constructor(ctx: { storage: Storage }, env: Env);
    protected ctx: { storage: Storage };
    protected env: Env;
  }
  export interface Objects<T> {
    getByName(name: string): T;
  }
  export interface RateLimit {
    limit(by: { key: string }): Promise<{ success: boolean }>;
  }
}
