# devo-core

## Model data sources

Devo combines user configuration with the public [models.dev](https://models.dev/api.json)
directory and, for signed-in Codex connections, the account's model directory.
Both remote sources stay in memory. No model list is embedded or restored
from a disk snapshot.

Public metadata is refreshed at startup and on demand through
`model/catalog/refresh`, respecting `catalog.refresh_interval_hours` unless forced.
Failed refreshes retain the same process's last successful directory. A fresh
offline process has only configured providers/models, not an offline public catalog.

User configuration is layered from `$DEVO_HOME/providers.json` and
`custom-providers.json`, workspace `.devo` equivalents, and explicit overrides.
Connections pin endpoint, wire API and model IDs; remote metadata cannot silently
change their request routing. Credentials stay separate in `auth.json`.
models.dev SDK packages without a supported adapter are omitted, not guessed.
Known SDK endpoint defaults belong to their adapters, not a separate catalog.
In the TUI, explicit API-key login pins a usable template's `base_url` and
`wire_api`; startup auth synchronization never chooses an endpoint. Selecting
a catalog model on that Connection saves its route, not its public metadata.
Opening a model picker through Native `model/catalog/refresh` also refreshes
the enabled OAuth Codex connection at its saved endpoint. Startup refresh
only fetches the public source. The account directory has a separate 60-second
freshness window shared with `provider/discover`. A forced refresh bypasses
both timers. A failure in one source still allows the other to update.
Only a matching profile, endpoint, credential and account can reuse the last
successful Codex directory. Discovery never saves inventory or changes a default.
An explicit selection can save the route and its reasoning settings. Saving
a Codex default through Native preferences also retains the selected model's
input limits and modalities for the first turn after a restart.

## Offline or local source

```toml
[catalog]
offline = true
# Optional explicit local models.dev-format source, usable offline.
# source = "/path/to/models.dev-api.json"
refresh_on_startup = true
refresh_interval_hours = 1
```

Offline mode blocks catalog and provider-discovery network requests. An explicit
local source is an input, not an automatically maintained cache.

## Migration and tradeoffs

Existing configuration files are preserved. Sparse legacy connections that relied
on built-in endpoint defaults must be explicitly reconnected or configured with
an endpoint. Old `cache/models.dev-api.json`, `cache/models.dev-meta.json` and
provider snapshot files are ignored, not deleted. There is no build-time catalog
regeneration step. Live metadata and stable configured routes take priority over
first-run offline browsing.
