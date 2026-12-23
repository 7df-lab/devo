# Choosing a provider and model

The same model can be available through several accounts or gateways. Use
the full `provider/model` route when the provider matters.

## Desktop

Open the model picker and filter by provider. Each result includes its provider
and route. Search for a display name, model ID or full route. Use the arrow
keys and Enter to select a result. The current choice is marked in the list.

Use **All models** to see providers that need setup. A first-time connection
can open the provider's setup flow. For an existing connection, **Manage
providers** opens its settings so you can check the endpoint and credentials.
Selecting a setup action leaves the current model unchanged.

## Terminal

Open `/model` and search for a full route such as `work/gpt-6-luna`.
An exact route takes priority even when a connected gateway exposes that
same string as its own model ID. A short model name still favors configured
providers. If the catalog finishes loading during a search, an exact match
can become the default until you move the selection yourself.

## How new models appear

Opening either picker checks [models.dev](https://models.dev/api.json) for
compatible public models. When you are signed in to Codex, Devo also asks
your saved Codex connection which models you can use. Search for
`openai-codex/` to see those routes. The same model under `openai/` uses
the OpenAI API connection and may have different limits or reasoning levels.

Devo normally rechecks the public directory after an hour and the Codex
account list after a minute. A failed refresh keeps the last successful
results for the same account in the running server. Reopen the picker to
retry. Check the connection and sign in again if access has expired.
With `catalog.offline = true`, neither source makes a network request.
Refreshing leaves your saved models and default selection unchanged.

## Local gateway example

For a gateway serving the OpenAI Chat Completions API on the same machine,
add a custom provider with ID `local`, base URL
`http://127.0.0.1:8317/v1`, wire API `openai_chat_completions` and the
model ID advertised by the gateway. Use the authentication required by
that gateway. Keep credentials out of commands and project files.

With `gpt-6-luna` configured, a short connection check is

```sh
devo --model local/gpt-6-luna prompt --format jsonl "Reply with one short greeting."
```

Inspect the selected route in `session.started` and the final result status.
When a catalog entry specifies `request_model`, Devo sends that model ID to
the provider. For example, `work/fast` can select a catalog entry whose
request model is `vendor/model-v2`. Both the interactive session and
`devo prompt` honor this mapping. The gateway controls upstream routing.

## Reasoning effort

For an OpenAI-compatible model, configure only the effort levels the
gateway supports. For example, these fields belong inside a model entry.

```json
{
  "reasoning_capability": { "levels": ["low", "medium", "high"] },
  "default_reasoning_effort": "high"
}
```

You can select an effort in the terminal with `/effort`. A provider using
the newer `reasoning` and `thinking_level_map` fields can also send a
recognized effort without a legacy capability declaration. An explicit
`"reasoning_capability": "unsupported"` disables that fallback. A gateway
may accept an effort parameter without reporting how it handled it.
