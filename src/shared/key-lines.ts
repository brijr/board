import { setupPrompt } from "./prompt";

export const bearer = (key: string) => `Authorization: Bearer ${key}`;

/** Every curl command in a text, with the key it needs. */
export const withKey = (text: string, key: string) => text.replace(/\bcurl -s(N?) /g, (_, n: string) => `curl -s${n} -H "${bearer(key)}" `);

const isLocalName = (url: string) => new URL(url).hostname.endsWith(".local");
/** For a person, who may have to type it. */
export const easiest = (addresses: string[]) => addresses[0]!;
/** For an agent. Containers and some Linux machines can't look up a .local name. */
export const plainest = (addresses: string[]) => addresses.find((url) => !isLocalName(url)) ?? addresses[0]!;

/** What to give an agent that needs a key. The first one works in all of them. */
export function keyLines(boardUrl: string, key: string) {
  const url = boardUrl.replace(/\/$/, "");
  return {
    any: withKey(setupPrompt(url), key),
    claude: `claude mcp add --transport http board ${url}/mcp --header "${bearer(key)}"`,
    codex: `printf '\\n[mcp_servers.board]\\nurl = "${url}/mcp"\\nhttp_headers = { Authorization = "Bearer ${key}" }\\n' >> ~/.codex/config.toml`,
    json: JSON.stringify({ mcpServers: { board: { type: "http", url: `${url}/mcp`, headers: { Authorization: `Bearer ${key}` } } } }, null, 2),
  };
}

/** What to run on a machine to have its T3 threads on the board. Others on it can see a command's words, but not what is set for it. */
export const joinLine = (boardUrl: string, key: string) => `BOARD_KEY=${key} board join ${boardUrl.replace(/\/$/, "")}`;
