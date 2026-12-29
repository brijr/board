# Notifications for everybody's Board app

Apple only takes notifications for an app from whoever signed it. For the copy of the iPhone app that TestFlight has, that is Board's own key, which can't be handed out. So this small service has it, and passes on what people's Boards send. It runs as a Cloudflare Worker at `push.board.systems`, and this is all of its code.

A Board with an Apple key of its own never uses it. Neither does one with `"relay": false` in `~/.board/config.json`.

## How it works

1. Board tells the phone that it sends through here. The app only takes the one service it was built for, and gives it the address Apple gave the phone. The service asks Apple whether that is a phone with this app, and hands out a **pass**: that same address, scrambled with a key that only this service has.
2. The phone gives the pass to its Board, together with a key of its own. Board never learns what Apple calls the phone.
3. For a question, Board scrambles the words with the phone's key and sends them here with the pass.
4. The service puts them under fixed words, "Has a question for you.", and gives them to Apple. The phone unscrambles what it gets and shows that instead. If it can't, the fixed words show.
5. What Apple says goes back to Board, which forgets a phone that is gone.

Whoever knows what Apple calls a phone can get a pass for it. That is the phone, and a Board that says it has an Apple key of its own, because such a Board sends without this service.

A pass works for 180 days, and the app gets another one after 30. Turning notifications off, or moving the app to another Board, ends it at once, or as soon as the phone has a connection. The app then also tells Apple that it takes no more, and forgets the key for the words. Once notifications are on again Apple may call the phone something else, and then a Board that knew the old address can't get a pass with it anymore. Apple doesn't promise that. If the address stays the same, such a Board can still make the phone show the fixed words, as often as the limits below allow, and nothing else.

## What it sees and keeps

- **What a question or an answer says:** never. It is scrambled on the computer that Board runs on, and only the phone has the key.
- **What it sees while it passes something on:** what Apple calls the phone, how long the scrambled text is, whether it is a quiet one, whether it is the summary after quiet hours, which Apple keeps longer for a phone that is off, a name without meaning that lets a later notification replace an earlier one, and the network address that asks.
- **What it keeps:** for each phone, under a fingerprint that only the service's own key leads to, how many more notifications it may get and when the last one went out. That is deleted at most 8 hours after the last one. If a pass was taken back, the time that pass was made is kept too, until the pass would have run out, which is at most 180 days.
- **What it doesn't keep:** phones, passes, texts, network addresses. It counts requests per network address, and per phone under that fingerprint, for a minute and in memory. It writes no logs, and those that Cloudflare writes for a Worker are turned off in `wrangler.jsonc`.
- **Cloudflare:** can restore what was deleted for 30 days. As for every domain on it, it also shows its owner a sample of the requests for up to 31 days, and the ones a rule turned away, with the network address of each. What is in them it doesn't show.

Whoever runs the service could change it to see which phone gets something, when, and from which network address. They could not read any of it.

## Limits

| | |
| --- | --- |
| One phone | 200 notifications at once, and 25 more each hour. A busy board needs about 200 in a whole day |
| One phone's passes | 240 requests a minute, whatever comes back |
| One network address | 300 requests and 10 new passes a minute. With IPv6 that is a home's network, a `/64` |
| Many addresses of one owner | 20 new passes a minute for an IPv6 `/48`, and 40 for a provider's `/32` or an IPv4 `/16` |
| New passes for everybody | 300 a minute. That can only hold up new phones |
| One request | 200 ms of computing |
| Apple's signature | made in one place, and again every 45 minutes. Apple allows one in 20 to 60 minutes |

The counts for a minute are Cloudflare's own, and each of its places has its own.

## What it costs

On Cloudflare's $5 plan, without what that includes, in December 2026: about 3 cents a day for a hundred phones with busy boards. The most that somebody could make of it:

| | In a day |
| --- | --- |
| One phone's pass, used as often as it can be | 20 cents at each of Cloudflare's places. A pass needs a real phone with the app |
| Asking for passes for made-up phones | 20 cents at each of Cloudflare's places. Nothing is kept for those |
| Requests that are turned down | $0.32 a million, which nothing in here can stop |

Each place counts for itself, and somebody has to have computers near many of them to use more than one.

$20 is about 60 million requests that come too fast, or 700 every second for a whole day. Only a rule that Cloudflare applies before the service runs can stop those, and what it blocks is free. Such a rule takes a few seconds to act and isn't exact, so it ends a flood and doesn't say what a day can cost at most.

## What it answers

| | |
| --- | --- |
| `POST /v1/pass` `{ token, topic, pass? }` | a pass for a phone, or the one it has while that is good |
| `DELETE /v1/pass` `{ token, pass }` | ends that pass and those before it |
| `POST /v1/send` `{ sealed, quiet?, name?, long? }`, with `Authorization: Bearer <pass>` | sends it. Apple keeps it for 4 hours while the phone is off, and with `long` for 12 |

A refusal has a `reason`, and says in `from` whether it is Apple's or its own. `410` always means that nothing sent with this pass will arrive, `429` and `5xx` that it may later.

## Running it

You need a Cloudflare account with the domain on it, and a key from Apple for this app alone and for production alone, so that it opens nothing else if it ever leaks.

```bash
cd relay
bun first-deploy.ts path/to/AuthKey_ABCDE12345.p8 ABCDE12345 com.yourname.board
```

After the key come your team ID and the app's bundle ID. That makes a `PASS_KEY` too, puts all of it in a `secrets.json` that only you can read, and deletes it again however the deploy ends. It prints names and lengths, and never a value.

Later deploys leave the secrets alone: `bunx wrangler@4 deploy`. For another address, change `routes` in `wrangler.jsonc`, and put it in the config of the Boards that should use it.

The app has to be built for it: `BODO_RELAY = push.board.systems` in `ios/Local.xcconfig`, for the copy that is signed by the team of that key and for no other. Without it a copy never talks to this service.

To see whether Apple takes the key, ask for a pass for a phone that doesn't exist. `BadDeviceToken` is the good answer: Apple knows the key and not the phone.

```bash
curl -s https://push.board.systems/v1/pass -d '{"token":"'$(printf 'a1%.0s' {1..32})'","topic":"com.yourname.board"}'
```

Another `PASS_KEY` ends every pass at once. Each phone gets a new one within a day, when its app is opened.

## Trying it on your computer

`bun local.ts` runs it at `http://127.0.0.1:8787` with a key that nobody has and a stand-in for Apple, which prints what it gets. `wrangler dev` alone has no secrets, and sends nothing. Apple itself only speaks HTTP/2, which wrangler on your computer doesn't. `bun test tests/relay.test.ts` runs all of it without wrangler.
