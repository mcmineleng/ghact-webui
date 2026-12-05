-- ghact-webui 模板表（D1 / SQLite）
-- repo   : 仓库全名，如 owner/repo
-- file   : workflow 文件路径，如 .github/workflows/ci.yml
-- template: 模板内容，JSON 对象 { inputName: value, ... }
CREATE TABLE IF NOT EXISTS templates (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  repo       TEXT    NOT NULL,
  file       TEXT    NOT NULL,
  template   TEXT    NOT NULL DEFAULT '{}',
  created_at TEXT    NOT NULL DEFAULT (datetime('now')),
  updated_at TEXT    NOT NULL DEFAULT (datetime('now'))
);

CREATE INDEX IF NOT EXISTS idx_templates_repo_file ON templates (repo, file);
