# External Compact

Compress a cooled-off bb thread **outside** the provider session: Gemini
summarizes the history via AI Studio, and the conversation continues in a new
thread, so the expensive model never re-reads the old context. Repeated
compactions keep earlier summaries instead of retelling them. Spec: [docs/specs/external-compact.md](../../docs/specs/external-compact.md).

```bash
bb external-compact <thread-id>   # compact a thread, continue in a new one
bb external-compact status        # keys, model, readiness
```

## Settings

| Setting | What |
|---|---|
| [Shared Gemini keys](../../docs/voice-keys.md) | Manage priority and cooldowns in Gemini STT Live Voice → API keys. |
| `model` | External summarizer model (default `gemini-3.6-flash`) |
| `autoArchiveSource` | Archive the source thread after a successful compact (default off; the source is never deleted) |

## How it works

1. The plugin reads the thread's event log through the bb SDK: messages, plans,
   commands, file changes, tool calls and failed turns. Messages are kept whole;
   tool fields over 4,000 characters are shortened in the middle with a visible
   marker. After a context clear, only later events count.
2. Only history added since the last external compaction is summarized. Each
   request holds up to ~800k estimated tokens and produces one summary block, so
   a longer history produces several. Over ~25.6M tokens the plugin refuses with
   `too_large` before the first request.
3. New blocks go to the end of the summary chain. Earlier blocks are sent for
   reference only and stay as they were.
4. When the chain exceeds 33% of the thread model's context window, adjacent
   blocks of equal depth are merged, oldest group first. The first and last
   blocks are never merged. A merge is kept only if it is shorter and still has
   the exact values of its sources (numbers, paths, names, hashes): losing five
   or more of them and over 20% rejects it. A rejected merge is retried with a
   smaller group. All merges share a three-minute limit and four failed
   attempts; whatever cannot be merged stays as it was.
5. A new thread spawns in the same project and environment with the source
   thread's provider, model and `reasoningLevel`. Its first message holds the
   chain and links to the source threads; the next compaction reads the chain
   from there. For `acp-devin` with an unknown model or `reasoningLevel`, the
   plugin refuses (`spawn_failed`) before reading history or calling Gemini.

On an invalid key, 401, 403, 429, 5xx or a network failure the next key is tried;
other 400s and 404 are not retried. A 503 means the model itself is overloaded, so
the key stays: up to two retries after 5 and 20 seconds. An exhausted quota pauses
the key for this model only, so voice plugins keep using it. A summary cut off by
the output limit is an error (`truncated`), never a result.

Keys only ever travel in the `x-goog-api-key` request header — never in logs,
errors, or RPC output.

## UI

- **Thread action** «Compact via external provider» in the thread menu (lifecycle
  group) and the same command in the composer palette. Both open a confirmation
  dialog warning that the history will be sent to the external summarizer — no action
  without the owner's explicit «Продолжить».
- **Cache badge** «⏳ compact?» on the thread row when the thread's prompt cache
  has expired (`usage.compactionOfferAt` in the past). Polls `threads.context`
  at most once per 60s and only for idle/error threads.
- Progress and result surface as toasts; the success toast has an «Открыть»
  button navigating to the continuation thread.

## Checks

```bash
npx tsc --noEmit
npx vitest run
```
