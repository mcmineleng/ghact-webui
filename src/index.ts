import { D1Database } from "@cloudflare/workers-types";

interface Env {
  ASSETS: Fetcher;
  DB: D1Database;
  ghact_ghpat: string;
  ghact_username: string;
  ghact_password: string;
  ghact_ghmail?: string;
  ghact_ghusername?: string;
}

type Creds = {
  pat: string;
  user: string;
  pass: string;
  mail: string;
  ghUser: string;
};

type InputDef = {
  name: string;
  description: string;
  required: boolean;
  default: string;
  type: string;
  options: string[];
};

const GH = "https://api.github.com";
const UA = "ghact-webui";

/** ============ 机密读取 ============
 * Cloudflare 机密在运行时就是 env 上的普通字符串。
 * 注意：通过 `echo 'x' | wrangler secret put` 写入会带结尾换行，
 * 所以这里统一 trim，避免比对恒失败。
 */
function readCreds(env: Env): Creds {
  return {
    pat: (env.ghact_ghpat || "").trim(),
    user: (env.ghact_username || "").trim(),
    pass: (env.ghact_password || "").trim(),
    mail: (env.ghact_ghmail || "").trim(),
    ghUser: (env.ghact_ghusername || "").trim(),
  };
}

/** ============ 工具函数 ============ */
function json(data: unknown, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { "content-type": "application/json; charset=utf-8" },
  });
}

function basicAuthOK(request: Request, user: string, pass: string) {
  const h = request.headers.get("Authorization") || "";
  if (!h.startsWith("Basic ")) return false;
  let decoded = "";
  try {
    decoded = atob(h.slice(6));
  } catch {
    return false;
  }
  const i = decoded.indexOf(":");
  if (i < 0) return false;
  return decoded.slice(0, i) === user && decoded.slice(i + 1) === pass;
}

async function gh(path: string, pat: string, init?: RequestInit) {
  const res = await fetch(`${GH}${path}`, {
    ...init,
    headers: {
      accept: "application/vnd.github+json",
      authorization: `Bearer ${pat}`,
      "user-agent": UA,
      "x-github-api-version": "2022-11-28",
      ...(init?.body ? { "content-type": "application/json" } : {}),
      ...(init?.headers || {}),
    },
  });
  return res;
}

/** 从 workflow yml 里解析 on.workflow_dispatch.inputs */
function parseInputs(yaml: string): InputDef[] {
  const lines = yaml.split(/\r?\n/);

  let start = -1;
  let baseIndent = 0;
  for (let i = 0; i < lines.length; i++) {
    if (/^\s*workflow_dispatch\s*:\s*$/.test(lines[i])) {
      start = i;
      baseIndent = lines[i].match(/^\s*/)![0].length;
      break;
    }
  }
  if (start === -1) return [];

  let end = lines.length;
  for (let i = start + 1; i < lines.length; i++) {
    const l = lines[i];
    if (l.trim() && l.match(/^\s*/)![0].length <= baseIndent) {
      end = i;
      break;
    }
  }
  const block = lines.slice(start + 1, end);

  let inpIdx = -1;
  let inpIndent = 0;
  for (let i = 0; i < block.length; i++) {
    if (/^(\s*)inputs\s*:\s*$/.test(block[i])) {
      inpIdx = i;
      inpIndent = (block[i].match(/^(\s*)/) as RegExpMatchArray)[1].length;
      break;
    }
  }
  if (inpIdx === -1) return [];

  const inputs: InputDef[] = [];
  let cur: InputDef | null = null;
  let nameIndent = -1;
  let inOptions = false;

  for (let i = inpIdx + 1; i < block.length; i++) {
    const raw = block[i];
    if (!raw.trim() || /^\s*#/.test(raw)) continue;
    const indent = (raw.match(/^\s*/) as RegExpMatchArray)[0].length;
    if (indent <= inpIndent) break;

    const listM = raw.match(/^\s*-\s*(.+?)\s*$/);
    if (listM && inOptions && cur) {
      cur.options.push(listM[1].replace(/^["']|["']$/g, ""));
      continue;
    }

    const kv = raw.match(/^\s*([\w.-]+)\s*:\s*(.*)$/);
    if (!kv) continue;
    const key = kv[1];
    const val = kv[2].replace(/^["']|["']$/g, "").trim();

    if (nameIndent === -1 || indent <= nameIndent) {
      cur = { name: key, description: "", required: false, default: "", type: "string", options: [] };
      inputs.push(cur);
      nameIndent = indent;
      inOptions = false;
      if (val) cur.description = val;
      continue;
    }

    if (!cur) continue;
    inOptions = false;

    switch (key) {
      case "description":
        cur.description = val;
        break;
      case "required":
        cur.required = val === "true";
        break;
      case "default":
        cur.default = val;
        break;
      case "type":
        cur.type = val || "string";
        break;
      case "options":
        inOptions = true;
        if (val.startsWith("[")) {
          cur.options = val
            .replace(/[\[\]]/g, "")
            .split(",")
            .map((s) => s.trim().replace(/^["']|["']$/g, ""))
            .filter(Boolean);
          inOptions = false;
        }
        break;
    }
  }

  for (const inp of inputs) {
    if (inp.type === "choice" && !inp.default && inp.options.length) {
      inp.default = inp.options[0];
    }
  }

  return inputs;
}

/** ============ 模板：与 workflow inputs 对账 ============
 * 规则：
 *  - 模板里缺少某个 input：属正常现象，不告警，原样使用 input 自身的默认值
 *  - 模板里多出某个 input（文件已删除该项）：告警，该项不填入
 *  - 模板里某个值不合法（choice 不在 options 内 boolean 非 true/false）：告警，回落到默认值
 */
function reconcile(inputs: InputDef[], tpl: Record<string, unknown>) {
  const values: Record<string, string> = {};
  const dropped: string[] = []; // 文件中已删除
  const invalid: string[] = []; // 值不合法，已回落默认值

  const known = new Set(inputs.map((i) => i.name));

  for (const [k, v] of Object.entries(tpl)) {
    if (!known.has(k)) {
      dropped.push(k);
      continue;
    }
  }

  for (const inp of inputs) {
    const raw = tpl[inp.name];
    if (raw === undefined || raw === null || raw === "") {
      values[inp.name] = inp.default || "";
      continue;
    }
    const s = String(raw);
    if (inp.type === "choice" && inp.options.length && !inp.options.includes(s)) {
      invalid.push(inp.name);
      values[inp.name] = inp.default || "";
      continue;
    }
    if (inp.type === "boolean" && s !== "true" && s !== "false") {
      invalid.push(inp.name);
      values[inp.name] = inp.default || "false";
      continue;
    }
    values[inp.name] = s;
  }

  return { values, dropped, invalid };
}

function safeParseTemplate(text: string): Record<string, unknown> {
  try {
    const o = JSON.parse(text);
    if (o && typeof o === "object" && !Array.isArray(o)) return o as Record<string, unknown>;
  } catch {
    /* ignore */
  }
  return {};
}

/** ============ 主 Worker ============ */
export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url);
    const path = url.pathname;

    // 前端页面一律放行，不做鉴权（不会触发浏览器原生 Basic Auth 框）
    if (!path.startsWith("/api/")) {
      if (path === "/") return env.ASSETS.fetch(new Request(new URL("/index.html", url), request));
      return env.ASSETS.fetch(request);
    }

    const creds = readCreds(env);
    if (!creds.user || !creds.pass) {
      return json({ error: "管理员尚未在 Cloudflare 控制台配置机密", code: "no_secret" }, 503);
    }

    const authOK = basicAuthOK(request, creds.user, creds.pass);
    if (!authOK) {
      // 刻意不返回 WWW-Authenticate：否则浏览器会弹出原生登录框
      return json({ error: "未授权", code: "unauthorized" }, 401);
    }

    if (!creds.pat) {
      return json({ error: "尚未设置 ghact_ghpat 机密", code: "no_secret" }, 503);
    }

    if (path === "/api/me") {
      return json({ ok: true, user: creds.user, hasPat: true });
    }

    // ---- 模板列表？repo & file ----
    if (path === "/api/templates" && request.method === "GET") {
      const repo = url.searchParams.get("repo") || "";
      const file = url.searchParams.get("file") || "";
      if (!repo || !file) return json({ error: "缺少 repo 或 file" }, 400);
      try {
        const { results } = await env.DB.prepare(
          "SELECT id, repo, file, template, created_at, updated_at FROM templates WHERE repo = ? AND file = ? ORDER BY id DESC",
        )
          .bind(repo, file)
          .all<{ id: number; repo: string; file: string; template: string; created_at: string; updated_at: string }>();
        const templates = (results || []).map((r) => ({
          id: r.id,
          repo: r.repo,
          file: r.file,
          template: safeParseTemplate(r.template),
          created_at: r.created_at,
          updated_at: r.updated_at,
        }));
        return json({ templates });
      } catch (e: any) {
        return json({ error: String(e?.message || e) }, 500);
      }
    }

    // ---- 保存模板 ----
    if (path === "/api/templates" && request.method === "POST") {
      const body = (await request.json().catch(() => null)) as
        | { repo?: string; file?: string; template?: Record<string, unknown> }
        | null;
      if (!body) return json({ error: "请求体不是合法 JSON" }, 400);
      const repo = (body.repo || "").trim();
      const file = (body.file || "").trim();
      if (!repo || !file) return json({ error: "缺少 repo 或 file" }, 400);
      const tpl = body.template && typeof body.template === "object" ? body.template : {};
      const raw = JSON.stringify(tpl);
      try {
        const row = await env.DB.prepare(
          "INSERT INTO templates (repo, file, template, updated_at) VALUES (?, ?, ?, datetime('now')) RETURNING id, repo, file, template, created_at, updated_at",
        )
          .bind(repo, file, raw)
          .first<{ id: number; repo: string; file: string; template: string; created_at: string; updated_at: string }>();
        return json(
          { ok: true, template: { ...row, template: safeParseTemplate(String(row?.template || "{}")) } },
          201,
        );
      } catch (e: any) {
        return json({ error: String(e?.message || e) }, 500);
      }
    }

    // ---- 删除模板 ----
    const mTpl = path.match(/^\/api\/templates\/(\d+)$/);
    if (mTpl && request.method === "DELETE") {
      const id = Number(mTpl[1]);
      try {
        await env.DB.prepare("DELETE FROM templates WHERE id = ?").bind(id).run();
        return json({ ok: true });
      } catch (e: any) {
        return json({ error: String(e?.message || e) }, 500);
      }
    }

    // ---- 仓库列表 ----
    if (path === "/api/repos") {
      const q = url.searchParams.get("q") || "";
      const r = await gh("/user/repos?per_page=100&sort=updated", creds.pat);
      if (!r.ok) return json({ error: `GitHub: ${r.status}` }, r.status);
      let repos = (await r.json()) as any[];
      if (q) repos = repos.filter((x) => x.full_name.toLowerCase().includes(q.toLowerCase()));
      return json({
        repos: repos.map((x) => ({
          full_name: x.full_name,
          private: x.private,
          default_branch: x.default_branch,
          description: x.description,
        })),
      });
    }

    // ---- 某仓库的 workflows ----
    const mWf = path.match(/^\/api\/repos\/([^/]+)\/([^/]+)\/workflows$/);
    if (mWf) {
      const [, owner, repo] = mWf;
      const r = await gh(`/repos/${owner}/${repo}/actions/workflows`, creds.pat);
      if (!r.ok) return json({ error: `GitHub: ${r.status}` }, r.status);
      const data = (await r.json()) as any;
      return json({
        workflows: data.workflows.map((w: any) => ({ id: w.id, name: w.name, path: w.path, state: w.state })),
      });
    }

    // ---- workflow 详情（解析 inputs，并附带可用模板）----
    const mDetail = path.match(/^\/api\/repos\/([^/]+)\/([^/]+)\/workflow$/);
    if (mDetail) {
      const [, owner, repo] = mDetail;
      const file = url.searchParams.get("file") || "";
      const r = await gh(`/repos/${owner}/${repo}/actions/workflows/${file}`, creds.pat);
      if (!r.ok) return json({ error: `GitHub: ${r.status}` }, r.status);
      const info = (await r.json()) as any;
      const c = await gh(`/repos/${owner}/${repo}/contents/${info.path}`, creds.pat, {
        headers: { accept: "application/vnd.github.raw+json" },
      });
      const yaml = c.ok ? await c.text() : "";
      const inputs = parseInputs(yaml);

      let templates: Array<{ id: number; name: string; template: Record<string, unknown> }> = [];
      try {
        const { results } = await env.DB.prepare(
          "SELECT id, template, updated_at FROM templates WHERE repo = ? AND file = ? ORDER BY id DESC",
        )
          .bind(`${owner}/${repo}`, info.path)
          .all<{ id: number; template: string; updated_at: string }>();
        templates = (results || []).map((t) => ({
          id: t.id,
          name: t.updated_at,
          template: safeParseTemplate(t.template),
        }));
      } catch {
        /* 模板读取失败不阻塞主流程 */
      }

      return json({ name: info.name, path: info.path, inputs, templates });
    }

    // ---- 触发 ----
    const mRun = path.match(/^\/api\/repos\/([^/]+)\/([^/]+)\/run$/);
    if (mRun && request.method === "POST") {
      const [, owner, repo] = mRun;
      const body = (await request.json().catch(() => null)) as {
        file?: string;
        ref?: string;
        inputs?: Record<string, string>;
      } | null;
      if (!body?.file) return json({ error: "缺少 file" }, 400);
      const ref = body.ref || "main";
      const r = await gh(`/repos/${owner}/${repo}/actions/workflows/${body.file}/dispatches`, creds.pat, {
        method: "POST",
        body: JSON.stringify({ ref, inputs: body.inputs || {} }),
      });
      if (r.status === 204) return json({ ok: true });
      if (r.status === 200) return json({ ok: true, detail: await r.json() });
      return json({ error: `GitHub: ${r.status}`, detail: await r.text() }, r.status);
    }

    return json({ error: "not found" }, 404);
  },
} satisfies ExportedHandler<Env>;
