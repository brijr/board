/**
 * The demo that anybody can try, on Cloudflare. Every visitor has a board of their own, which nobody else
 * can reach. It lives in memory. What they changed is kept until their hour is over, and then it is gone.
 *
 * In a browser a cookie says whose board it is. The iPhone app makes up an address of its own instead
 * (<something random>-demo.board.systems), since its widget and its Share menu don't share cookies with its page.
 */
import "./bun";
import logos from "../dist/demo-site/logos.json";
import pictures from "../dist/demo-site/pictures.json";
import { edge } from "./edge";
import { loadSqlite } from "./sqlite";
import { Visit } from "./visit";
import { VisitorsBoard } from "./visitor";

export { Door } from "./door";
export default { fetch: edge };

export class Visitor extends VisitorsBoard {
  constructor(...[room, env]: ConstructorParameters<typeof VisitorsBoard>) {
    super(room, env, async (opts) => {
      await loadSqlite();
      return new Visit({ ...opts, pictures, logos });
    });
    // Nothing in here has any business calling anybody
    globalThis.fetch = (async () => {
      throw new Error("Nothing leaves the demo.");
    }) as unknown as typeof fetch;
  }
}
