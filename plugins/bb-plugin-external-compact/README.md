# External Compact

Compress a cooled-off bb thread **outside** the provider session: Gemini
summarizes the history via AI Studio, and the conversation continues in a new
thread, so the expensive model never re-reads the old context. When Gemini is
unavailable, a small model of the thread's own provider does it instead. Repeated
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
| `fallbackToThreadProvider` | When Gemini is unavailable, compact Codex threads with `gpt-6.1-terra` and Claude Code threads with `claude-haiku-5-5`, through the connection set up in that CLI, within its limits (default on) |
| `autoArchiveSource` | Archive the source thread after a successful compact (default off; the source is never deleted) |

## How it works

1. The plugin reads the thread's event log through the bb SDK: messages, plans,
   commands, file changes, tool calls and failed turns. Messages are kept whole;
   tool fields over 4,000 characters are shortened in the middle with a visible
   marker. After a context clear, only later events count.
2. Only history added since the last external compaction is summarized. Each
   request holds up to ~800k estimated tokens (340k for Codex) and produces one
   summary block, so a longer history produces several. Over 32 full requests
   (~25.6M tokens for Gemini) the plugin refuses with `too_large`.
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
   thread's provider, model and `reasoningLevel`. Its first message holds your
   own messages, the chain and links to the source threads; the next compaction reads the chain
   from there. For `acp-devin` with an unknown model or `reasoningLevel`, the
   plugin refuses (`spawn_failed`) before reading or sending the history.

On an invalid key, 401, 403, 429, 5xx or a network failure the next key is tried;
other 400s and 404 are not retried. A 503 means the model itself is overloaded, so
the key stays: up to two retries after 5 and 20 seconds. An exhausted quota pauses
the key for this model only, so voice plugins keep using it. A summary cut off by
the output limit is an error (`truncated`), never a result.

### Your messages

Your messages are copied into the new thread by code, word for word, so the
summarizer cannot drop or reword them. The list grows with each compaction and is
never merged. It gets up to 10% of the model's context window, on top of the
chain's share. Over that, long messages are shortened in the middle with a visible
marker first; then the oldest ones after the very first are replaced by a count
and links to their threads. Messages from agents and bb are only summarized, and
nothing checks the first summary of the agent's work for omissions.

### Fallback

With no Gemini key left (`no_keys`) or no answer from any of them
(`rate_limited`), the plugin moves to the thread's own provider and stays there
until the compaction ends; summaries already made are kept. Other errors do not
switch models. Threads of other providers have no fallback and get the Gemini
error.

The request runs through the `codex` or `claude` CLI on the thread's machine,
with the login and endpoint that CLI is configured with (a proxy, if you set one),
in an empty temporary directory, without saving a session. Command, file and web
tools are turned off, and so are MCP servers: for Codex each one is disabled by
name, and if their list cannot be read the request is not sent. A failed CLI call is `cli_failed`.

Keys only ever travel in the `x-goog-api-key` request header — never in logs,
errors, or RPC output.

## UI

- **Thread action** «Compact via external provider» in the thread menu (lifecycle
  group) and the same command in the composer palette. Both open a confirmation
  dialog naming the services and models that may receive the history — no action
  without the owner's explicit «Продолжить».
- **Cache badge** «⏳ compact?» on the thread row when the thread's prompt cache
  has expired (`usage.compactionOfferAt` in the past). Polls `threads.context`
  at most once per 60s and only for idle/error threads.
- Progress and result surface as toasts; the success toast names the model that
  made the summaries and has an «Открыть»
  button navigating to the continuation thread.

## Checks

```bash
npx tsc --noEmit
npx vitest run
```
