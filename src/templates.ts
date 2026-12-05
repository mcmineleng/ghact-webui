import type { D1Database } from "@cloudflare/workers-types";

export interface TplRow {
  id: number;
  repo: string;
  file: string;
  template: string;
  created_at: string;
  updated_at: string;
}

/** 确保表存在：D1 绑定可用但库是空的时候自动建表，省去手动执行 schema.sql */
export async function ensureTable(db: D1Database): Promise<void> {
  await db
    .prepare(
      `CREATE TABLE IF NOT EXISTS templates (
         id INTEGER PRIMARY KEY AUTOINCREMENT,
         repo TEXT NOT NULL,
         file TEXT NOT NULL,
         template TEXT NOT NULL DEFAULT '{}',
         created_at TEXT NOT NULL DEFAULT (datetime('now')),
         updated_at TEXT NOT NULL DEFAULT (datetime('now'))
       )`,
    )
    .run();
  await db
    .prepare(
      `CREATE UNIQUE INDEX IF NOT EXISTS idx_templates_repo_file ON templates (repo, file)`,
    )
    .run();
}

export async function listTemplates(db: D1Database): Promise<TplRow[]> {
  const { results } = await db
    .prepare("SELECT id, repo, file, template, created_at, updated_at FROM templates ORDER BY updated_at DESC")
    .all<TplRow>();
  return results ?? [];
}

/** 同一 repo+file 只保留一份：存在则覆盖 template 并刷新 updated_at */
export async function saveTemplate(
  db: D1Database,
  repo: string,
  file: string,
  template: string,
): Promise<TplRow> {
  await ensureTable(db);
  const existing = await db
    .prepare("SELECT id FROM templates WHERE repo = ? AND file = ?")
    .bind(repo, file)
    .first<{ id: number }>();

  if (existing) {
    await db
      .prepare("UPDATE templates SET template = ?, updated_at = datetime('now') WHERE id = ?")
      .bind(template, existing.id)
      .run();
  } else {
    await db
      .prepare("INSERT INTO templates (repo, file, template) VALUES (?, ?, ?)")
      .bind(repo, file, template)
      .run();
  }

  const row = await db
    .prepare("SELECT id, repo, file, template, created_at, updated_at FROM templates WHERE repo = ? AND file = ?")
    .bind(repo, file)
    .first<TplRow>();
  return row!;
}

export async function deleteTemplate(db: D1Database, id: number): Promise<boolean> {
  const { meta } = await db.prepare("DELETE FROM templates WHERE id = ?").bind(id).run();
  return (meta?.changes ?? 0) > 0;
}
