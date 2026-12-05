import { DurableObject } from "cloudflare:workers";

interface Env {
  CONFIG: DurableObjectNamespace;
  ASSETS: Fetcher;
}

type Config = {
  pat: string;
  username: string;
  email: string;
  passwd: string;
};

const GH = "https://api.github.com";
const UA = "gh-dispatch-panel";

/** ============ Durable Object：唯一配置实例 ============ */
export class ConfigStore extends DurableObject<Env> {
  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    ctx.blockConcurrencyWhile(async () => {
      this.ctx.storage.sql.exec(
        `CREATE TABLE IF NOT EXISTS cfg (k TEXT PRIMARY KEY, v TEXT NOT NULL)`
      );
    });
  }

  private readAll(): Partial<Config> {
    const rows = this.ctx.storage.sql
      .exec<{ k: string; v: string }>("SELECT k, v FROM cfg")
      .toArray();
    const out: any = {};
    for (const r of rows) out[r.k] = r.v;
    return out;
  }

  async get(): Promise<Partial<Config>> {
    return this.readAll();
  }

  /** 是否已完成首次初始化（有用户名 + 密码即视为完成） */
  async isInitialized(): Promise<boolean> {
    const c = this.readAll();
    return !!c.passwd && !!c.username;
  }

  async set(key: keyof Config, value: string): Promise<void> {
    this.ctx.storage.sql.exec(
      `INSERT INTO cfg (k, v) VALUES (?, ?)
       ON CONFLICT(k) DO UPDATE SET v = excluded.v`,
      key,
      value
    );
  }

  async setMany(patch: Partial<Config>): Promise<void> {
    for (const [k, v] of Object.entries(patch)) {
      if (typeof v === "string") await this.set(k as keyof Config, v);
    }
  }

  /** 首次初始化：只接收一次密码，两次确认由前端完成 */
  async initialize(user: string, pass: string): Promise<{ ok: boolean; error?: string }> {
    if (await this.isInitialized()) return { ok: false, error: "已初始化" };
    if (!user || !pass) return { ok: false, error: "用户名和密码不能为空" };
    if (!/^[A-Za-z0-9_-]{3,32}$/.test(user))
      return { ok: false, error: "用户名需为 3–32 位字母、数字、_ 或 -" };
    await this.set("username", user);
    await this.set("passwd", pass);
    await this.set("pat", "");
    await this.set("email", "");
    return { ok: true };
  }

  async verify(user: string, pass: string): Promise<boolean> {
    const c = this.readAll();
    if (!c.username || !c.passwd) return false;
    return c.username === user && c.passwd === pass;
  }
}

/** ============ 工具函数 ============ */
function json(data: unknown, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { "content-type": "application/json; charset=utf-8" },
  });
}

/** 解析 HTTP Basic 凭证；无 Authorization 头时返回 null（不触发浏览器原生弹窗） */
function parseBasic(request: Request): { user: string; pass: string } | null {
  const h = request.headers.get("Authorization") || "";
  if (!h.startsWith("Basic ")) return null;
  try {
    const decoded = atob(h.slice(6));
    const i = decoded.indexOf(":");
    if (i < 0) return null;
    return { user: decoded.slice(0, i), pass: decoded.slice(i + 1) };
  } catch {
    return null;
  }
}

/** 鉴权失败：返回 401 JSON，且不携带 WWW-Authenticate，避免浏览器弹出原生登录框 */
function unauthorized() {
  return json({ error: "未授权", code: "unauthorized" }, 401);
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
function parseInputs(yaml: string): Array<{
  name: string;
  description: string;
  required: boolean;
  default: string;
  type: string;
  options: string[];
}> {
  const lines = yaml.split(/\r?\n/);

  // 1) 定位 on.workflow_dispatch 块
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

  // 2) 截到下一个同级或更浅的 key
  let end = lines.length;
  for (let i = start + 1; i < lines.length; i++) {
    const l = lines[i];
    if (l.trim() && l.match(/^\s*/)![0].length <= baseIndent) {
      end = i;
      break;
    }
  }
  const block = lines.slice(start + 1, end);

  // 3) 找到 inputs: 行，确定其缩进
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

  const inputs: Array<{
    name: string;
    description: string;
    required: boolean;
    default: string;
    type: string;
    options: string[];
  }> = [];

  let cur: (typeof inputs)[number] | null = null;
  let nameIndent = -1;
  let inOptions = false;

  for (let i = inpIdx + 1; i < block.length; i++) {
    const raw = block[i];
    if (!raw.trim() || /^\s*#/.test(raw)) continue;
    const indent = (raw.match(/^\s*/) as RegExpMatchArray)[0].length;
    if (indent <= inpIndent) break; // 出了 inputs 范围

    // 列表项：- xxx（属于 options）
    const listM = raw.match(/^\s*-\s*(.+?)\s*$/);
    if (listM && inOptions && cur) {
      cur.options.push(listM[1].replace(/^["']|["']$/g, ""));
      continue;
    }

    const kv = raw.match(/^\s*([\w.-]+)\s*:\s*(.*)$/);
    if (!kv) continue;
    const key = kv[1];
    const val = kv[2].replace(/^["']|["']$/g, "").trim();

    // 判定是不是一个新的 input 名
    if (nameIndent === -1 || indent <= nameIndent) {
      cur = {
        name: key,
        description: "",
        required: false,
        default: "",
        type: "string",
        options: [],
      };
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
        // 兼容内联写法 options: [a, b, c]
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

  // 4) 给 choice 类型补默认值（GitHub 默认取第一个选项）
  for (const inp of inputs) {
    if (inp.type === "choice" && !inp.default && inp.options.length) {
      inp.default = inp.options[0];
    }
  }

  return inputs;
}

/** ============ 主 Worker ============ */
export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url);
    const path = url.pathname;

    // 前端资源（页面、静态文件）不鉴权，直接返回；鉴权只作用于 /api/*
    if (!path.startsWith("/api/")) {
      if (path === "/" || path === "/index.html") {
        return env.ASSETS.fetch(new Request(new URL("/index.html", url), request));
      }
      return env.ASSETS.fetch(request);
    }

    const id = env.CONFIG.idFromName("global");
    const stub = env.CONFIG.get(id) as unknown as ConfigStore;

    const initialized = await stub.isInitialized();
    const cfg = await stub.get();

    // ---- 初始化状态与首次设置：只依赖 initialized，不需要凭证 ----
    if (path === "/api/config" && request.method === "GET") {
      const cred = parseBasic(request);
      const authed = cred ? await stub.verify(cred.user, cred.pass) : false;
      return json({
        initialized,
        authenticated: authed,
        username: authed ? cfg.username || "" : "",
        email: authed ? cfg.email || "" : "",
        hasPat: authed ? !!cfg.pat : false,
      });
    }

    if (path === "/api/init") {
      if (request.method !== "POST") return json({ error: "method not allowed" }, 405);
      if (initialized) return json({ ok: false, error: "已初始化" }, 400);
      const body = (await request.json()) as { username?: string; passwd?: string };
      const r = await stub.initialize((body.username || "").trim(), body.passwd || "");
      return json(r, r.ok ? 200 : 400);
    }

    // ---- 以下所有 API 均需 Basic Auth（由前端从 localStorage 带上）----
    const cred = parseBasic(request);
    if (!cred || !(await stub.verify(cred.user, cred.pass))) return unauthorized();

    if (path === "/api/config" && request.method === "POST") {
      const body = (await request.json()) as Partial<Config>;
      const patch: Partial<Config> = {};
      if (body.pat) patch.pat = body.pat;
      if (typeof body.username === "string" && body.username.trim()) {
        const u = body.username.trim();
        if (!/^[A-Za-z0-9_-]{3,32}$/.test(u))
          return json({ error: "用户名需为 3–32 位字母、数字、_ 或 -" }, 400);
        patch.username = u;
      }
      if (typeof body.email === "string") patch.email = body.email;
      if (body.passwd) {
        if (body.passwd.length < 6) return json({ error: "密码至少 6 位" }, 400);
        patch.passwd = body.passwd;
      }
      await stub.setMany(patch);
      return json({ ok: true });
    }

    const pat = cfg.pat || "";
    if (!pat) return json({ error: "尚未设置 PAT，请到设置页填写" }, 400);

    // ---- 仓库列表 ----
    if (path === "/api/repos") {
      const q = url.searchParams.get("q") || "";
      const r = await gh("/user/repos?per_page=100&sort=updated", pat);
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
      const r = await gh(`/repos/${owner}/${repo}/actions/workflows`, pat);
      if (!r.ok) return json({ error: `GitHub: ${r.status}` }, r.status);
      const data = (await r.json()) as any;
      return json({
        workflows: data.workflows.map((w: any) => ({
          id: w.id,
          name: w.name,
          path: w.path,
          state: w.state,
        })),
      });
    }

    // ---- workflow 详情（解析 inputs）----
    const mDetail = path.match(/^\/api\/repos\/([^/]+)\/([^/]+)\/workflow$/);
    if (mDetail) {
      const [, owner, repo] = mDetail;
      const file = url.searchParams.get("file") || "";
      const r = await gh(`/repos/${owner}/${repo}/actions/workflows/${file}`, pat);
      if (!r.ok) return json({ error: `GitHub: ${r.status}` }, r.status);
      const info = (await r.json()) as any;
      const c = await gh(`/repos/${owner}/${repo}/contents/${info.path}`, pat, {
        headers: { accept: "application/vnd.github.raw+json" },
      });
      const yaml = c.ok ? await c.text() : "";
      return json({ name: info.name, path: info.path, inputs: parseInputs(yaml) });
    }

    // ---- 触发 ----
    const mRun = path.match(/^\/api\/repos\/([^/]+)\/([^/]+)\/run$/);
    if (mRun && request.method === "POST") {
      const [, owner, repo] = mRun;
      const body = (await request.json()) as {
        file: string;
        ref?: string;
        inputs?: Record<string, string>;
      };
      const ref = body.ref || "main";
      const r = await gh(
        `/repos/${owner}/${repo}/actions/workflows/${body.file}/dispatches`,
        pat,
        {
          method: "POST",
          body: JSON.stringify({ ref, inputs: body.inputs || {} }),
        }
      );
      if (r.status === 204) return json({ ok: true });
      if (r.status === 200) return json({ ok: true, detail: await r.text() });
      return json({ error: `GitHub: ${r.status}`, detail: await r.text() }, r.status);
    }

    return json({ error: "not found" }, 404);
  },
} satisfies ExportedHandler<Env>;
