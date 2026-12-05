const GH = "https://api.github.com";
const UA = "ghact-webui";

interface Env {
  ASSETS: Fetcher;
  /** CF 机密：GitHub PAT（需要 repo 权限） */
  ghact_ghpat: string;
  /** CF 机密：登录用户名 */
  ghact_username: string;
  /** CF 机密：登录密码 */
  ghact_password: string;
  /** CF 机密：GH 邮箱（预留） */
  ghact_ghmail?: string;
  /** CF 机密：GH 用户名（预留） */
  ghact_ghusername?: string;
}

type Creds = { user: string; pass: string; pat: string };

/** 读取机密；开发环境未绑定时回退到变量/空值，避免直接崩 */
function readCreds(env: Env): Creds {
  const e = env as unknown as Record<string, string | undefined>;
  return {
    user: (e.ghact_username || "").trim(),
    // 用 echo | wrangler secret put 写入会带结尾换行，必须 trim 否则比对恒失败
    pass: (e.ghact_password || "").trim(),
    pat: (e.ghact_ghpat || "").trim(),
  };
}

function json(data: unknown, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { "content-type": "application/json; charset=utf-8" },
  });
}

/** HTTP Basic Auth 校验（固定容忍前导 `user:`） */
function basicAuthOK(request: Request, c: Creds): boolean {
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
  const u = decoded.slice(0, i);
  const p = decoded.slice(i + 1);
  return u === c.user && p === c.pass;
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

    // ---- 前端页面与静态资源：不鉴权，直接返回 ----
    if (!path.startsWith("/api/")) {
      const assetPath = path === "/" ? "/index.html" : path;
      return env.ASSETS.fetch(new Request(new URL(assetPath, url), request));
    }

    const creds = readCreds(env);

    // 机密缺失时给出明确提示，而不是静默放行
    if (!creds.user || !creds.pass) {
      return json(
        { error: "服务端未配置账号机密（ghact_username / ghact_password）", code: "no_secret" },
        503,
      );
    }

    // 所有 /api/* 均需 Basic Auth；不返回 WWW-Authenticate，避免浏览器弹原生登录框
    if (!basicAuthOK(request, creds)) {
      return json({ error: "未授权，请重新登录", code: "unauthorized" }, 401);
    }

    // ---- 会话校验 / 当前身份（不回显任何机密值）----
    if (path === "/api/me") {
      return json({ ok: true, user: creds.user, hasPat: !!creds.pat });
    }

    if (!creds.pat) {
      return json({ error: "服务端未设置 ghact_ghpat 机密", code: "no_pat" }, 503);
    }
    const pat = creds.pat;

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
        },
      );
      if (r.status === 204) return json({ ok: true });
      if (r.status === 200) return json({ ok: true, detail: await r.json() });
      return json({ error: `GitHub: ${r.status}`, detail: await r.text() }, r.status);
    }

    return json({ error: "not found" }, 404);
  },
} satisfies ExportedHandler<Env>;
