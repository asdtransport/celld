const tables: string[] = [
  `CREATE TABLE IF NOT EXISTS apps (name TEXT PRIMARY KEY, description TEXT, prefix TEXT NOT NULL, managed INTEGER NOT NULL DEFAULT 1, desired_nodes INTEGER NOT NULL DEFAULT 2, node_image TEXT, health_path TEXT NOT NULL DEFAULT '/', created_by TEXT, created_at INTEGER NOT NULL DEFAULT (unixepoch()));`,
  `CREATE TABLE IF NOT EXISTS deployments (id TEXT PRIMARY KEY, app TEXT NOT NULL, kind TEXT NOT NULL, status TEXT NOT NULL, version TEXT, previous_version TEXT, source TEXT, log TEXT, actor TEXT, started_at INTEGER NOT NULL DEFAULT (unixepoch()), finished_at INTEGER);`,
  `CREATE INDEX IF NOT EXISTS deployments_app ON deployments(app, started_at);`,
  `CREATE TABLE IF NOT EXISTS routes (host TEXT PRIMARY KEY, app TEXT NOT NULL, created_at INTEGER NOT NULL DEFAULT (unixepoch()));`,
  `CREATE TABLE IF NOT EXISTS audit (id INTEGER PRIMARY KEY AUTOINCREMENT, at INTEGER NOT NULL DEFAULT (unixepoch()), actor TEXT NOT NULL, action TEXT NOT NULL, target TEXT NOT NULL, outcome TEXT NOT NULL, detail TEXT);`,
  `CREATE TABLE IF NOT EXISTS api_tokens (id TEXT PRIMARY KEY, name TEXT NOT NULL, hash TEXT NOT NULL UNIQUE, role TEXT NOT NULL, created_by TEXT NOT NULL, created_at INTEGER NOT NULL DEFAULT (unixepoch()), expires_at INTEGER, last_used_at INTEGER, revoked_at INTEGER);`,
  `CREATE TABLE IF NOT EXISTS app_sources (app TEXT PRIMARY KEY, repo TEXT NOT NULL, ref TEXT NOT NULL DEFAULT 'main', path TEXT NOT NULL DEFAULT '', token TEXT, auto_deploy INTEGER NOT NULL DEFAULT 0, webhook_secret TEXT NOT NULL, checks INTEGER NOT NULL DEFAULT 1, last_commit TEXT, updated_at INTEGER NOT NULL DEFAULT (unixepoch()));`,
  `CREATE TABLE IF NOT EXISTS mover_endpoints (id TEXT PRIMARY KEY, name TEXT NOT NULL UNIQUE, provider TEXT NOT NULL, config TEXT NOT NULL, prefix TEXT NOT NULL DEFAULT '', created_by TEXT, created_at INTEGER NOT NULL DEFAULT (unixepoch()));`,
  `CREATE TABLE IF NOT EXISTS mover_jobs (id TEXT PRIMARY KEY, name TEXT NOT NULL, kind TEXT NOT NULL DEFAULT 'sync', app TEXT, consistent INTEGER NOT NULL DEFAULT 0, src_endpoint TEXT NOT NULL, src_prefix TEXT NOT NULL DEFAULT '', dst_endpoint TEXT NOT NULL, dst_prefix TEXT NOT NULL DEFAULT '', mode TEXT NOT NULL DEFAULT 'copy', compare TEXT NOT NULL DEFAULT 'quick', include TEXT, exclude TEXT, concurrency INTEGER NOT NULL DEFAULT 8, verify INTEGER NOT NULL DEFAULT 1, every_minutes INTEGER, enabled INTEGER NOT NULL DEFAULT 1, next_run_at INTEGER, created_by TEXT, created_at INTEGER NOT NULL DEFAULT (unixepoch()));`,
  `CREATE TABLE IF NOT EXISTS mover_runs (id TEXT PRIMARY KEY, job TEXT, label TEXT NOT NULL, status TEXT NOT NULL, dry_run INTEGER NOT NULL DEFAULT 0, stats TEXT, log TEXT, actor TEXT, started_at INTEGER NOT NULL DEFAULT (unixepoch()), finished_at INTEGER);`,
  `CREATE INDEX IF NOT EXISTS mover_runs_job ON mover_runs(job, started_at);`,
  `CREATE TABLE IF NOT EXISTS targets (id TEXT PRIMARY KEY, name TEXT NOT NULL UNIQUE, provider TEXT NOT NULL, config TEXT NOT NULL, created_by TEXT, created_at INTEGER NOT NULL DEFAULT (unixepoch()));`,
  `CREATE TABLE IF NOT EXISTS app_targets (app TEXT NOT NULL, target TEXT NOT NULL, worker_name TEXT NOT NULL, hostname TEXT, access INTEGER NOT NULL DEFAULT 1, allow TEXT, health_path TEXT NOT NULL DEFAULT '/api/health', resources TEXT, access_aud TEXT, url TEXT, last_version TEXT, last_deploy_at INTEGER, updated_at INTEGER NOT NULL DEFAULT (unixepoch()), PRIMARY KEY (app, target));`,
  `CREATE TABLE IF NOT EXISTS app_secrets (app TEXT PRIMARY KEY, migrate_token TEXT NOT NULL, created_at INTEGER NOT NULL DEFAULT (unixepoch()));`,
  `CREATE TABLE IF NOT EXISTS pr_previews (app TEXT PRIMARY KEY, parent TEXT NOT NULL, pr INTEGER NOT NULL, head_sha TEXT, head_ref TEXT, title TEXT, author TEXT, comment_id INTEGER, status TEXT NOT NULL, deployment TEXT, host TEXT, created_at INTEGER NOT NULL DEFAULT (unixepoch()), updated_at INTEGER NOT NULL DEFAULT (unixepoch()));`,
  `CREATE INDEX IF NOT EXISTS pr_previews_parent ON pr_previews(parent, pr);`,
  // ---- compliance ----
  `CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY, value TEXT NOT NULL, updated_by TEXT, updated_at INTEGER NOT NULL DEFAULT (unixepoch()));`,
  `CREATE TABLE IF NOT EXISTS scans (id TEXT PRIMARY KEY, app TEXT NOT NULL, deployment TEXT, version TEXT, trigger TEXT NOT NULL, source TEXT, source_kind TEXT, commit_sha TEXT, status TEXT NOT NULL, summary TEXT, findings TEXT, sbom TEXT, gate TEXT, actor TEXT, created_at INTEGER NOT NULL DEFAULT (unixepoch()));`,
  `CREATE INDEX IF NOT EXISTS scans_app ON scans(app, created_at);`,
  `CREATE TABLE IF NOT EXISTS waivers (id TEXT PRIMARY KEY, app TEXT NOT NULL DEFAULT '*', kind TEXT NOT NULL, ref TEXT NOT NULL, reason TEXT NOT NULL, expires_at INTEGER, created_by TEXT NOT NULL, created_at INTEGER NOT NULL DEFAULT (unixepoch()), revoked_at INTEGER, revoked_by TEXT);`,
  `CREATE TABLE IF NOT EXISTS intel_cache (key TEXT PRIMARY KEY, value TEXT NOT NULL, fetched_at INTEGER NOT NULL DEFAULT (unixepoch()));`,
  `CREATE TABLE IF NOT EXISTS evidence_exports (id TEXT PRIMARY KEY, period_from INTEGER NOT NULL, period_to INTEGER NOT NULL, sha256 TEXT NOT NULL, format TEXT NOT NULL, created_by TEXT NOT NULL, created_at INTEGER NOT NULL DEFAULT (unixepoch()));`,
];
export const DDL = tables.join("\n");

// Columns added after a table first shipped. applySchema adds whichever are missing, so an
// upgraded server keeps its data and gains the new fields.
export const COLUMNS: [table: string, column: string, decl: string][] = [
  ["mover_jobs", "bw_limit_mbps", "INTEGER"],
  ["mover_jobs", "max_delete_pct", "INTEGER NOT NULL DEFAULT 50"],
  ["app_sources", "previews", "INTEGER NOT NULL DEFAULT 0"],
  ["app_sources", "preview_domain", "TEXT"],
  ["app_sources", "preview_nodes", "INTEGER NOT NULL DEFAULT 1"],
  ["app_sources", "preview_forks", "INTEGER NOT NULL DEFAULT 0"],
];
export function applySchema(db: { exec(sql: string): void; query(sql: string): { all(): unknown[] } }) {
  db.exec(DDL);
  for (const [t, c, decl] of COLUMNS) {
    const cols = (db.query(`PRAGMA table_info(${t})`).all() as { name: string }[]).map((r) => r.name);
    if (!cols.includes(c)) db.exec(`ALTER TABLE ${t} ADD COLUMN ${c} ${decl}`);
  }
}
