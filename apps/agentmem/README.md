# agentmem (celld)

Durable memory for platform agents: one Durable Object per ticket, per client and per agent run, cleaned up by alarms. The full design, API and guarantees are documented in the Cloudflare build (agentmem.derekethandavis.com); this folder is the same code with a celld-only `wrangler.jsonc` (no routes/account/env keys).

- Bindings: 4 SQLite Durable Object classes + KV `KEYS` (`key:{sha256(apiKey)}` → `{tenant,name}`).
- Auth: `Authorization: Bearer am_…`.
- celld notes: no edge cache, so KV `cacheTtl` and the Cache API are no-ops (KV reads are strongly consistent on celld instead).
- Prove: `node scripts/prove.mjs https://agentmem.dataassit.com <am_key>`.
