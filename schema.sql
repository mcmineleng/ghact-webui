-- ghact-webui 模板表（D1 / SQLite）
-- 部署后执行一次：wrangler d1 execute ghact-tpl --remote --file=./schema.sql
CREATE TABLE IF NOT EXISTS templates (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  repo        TEXT    NOT NULL,               -- 仓库全名，如 owner/repo
  file        TEXT    NOT NULL,               -- workflow 文件名，如 ci.yml
  template    TEXT    NOT NULL DEFAULT '{}',  -- 输入值 JSON 对象
  created_at  TEXT    NOT NULL DEFAULT (datetime('now')),
  updated_at  TEXT    NOT NULL DEFAULT (datetime('now'))
);

-- 同一仓库同一文件只允许一份模板（保存即覆盖）
CREATE UNIQUE INDEX IF NOT EXISTS idx_templates_repo_file ON templates (repo, file);
