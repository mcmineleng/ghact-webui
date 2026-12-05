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
  if (h.startsWith("Basic ")) {
    let decoded = "";
    try {
      decoded = atob(h.slice(6));
    } catch {
      return false;
    }
    const i = decoded.indexOf(":");
    if (i < 0) return false;
    if (decoded.slice(0, i) === user && decoded.slice(i + 1) === pass) return true;
  }
  // 查询参数凭证回退：仅用于浏览器原生下载（<a href download> 无法自定义
  // Authorization 头，且现代浏览器会剥离 URL userinfo，故用显式查询参数传递）。
  // 普通 API 调用仍走 Basic 头，这里只是给下载链接开一条原生可达的路。
  const u = new URL(request.url);
  const qu = u.searchParams.get("__u") || "";
  const qp = u.searchParams.get("__p") || "";
  if (qu || qp) return qu === user && qp === pass;
  return false;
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
    // 注意：API 前缀有两个 —— /api/*（本机接口）与 /github_api/*（PAT 透明代理），
    // 二者都必须落到下面的鉴权 + 路由逻辑，绝不能被当成静态资源丢给 ASSETS。
    const isApi = path.startsWith("/api/") || path.startsWith("/github_api");
    // 非 API 一律直接交给静态资源服务。注意：run_worker_first:true 下不能再把
    // "/" 手动改写成 "/index.html"，否则资源服务会对 /index.html 做规范化 307
    // 回 "/"，和这里的重写形成重定向环（ERR_TOO_MANY_REDIRECTS）。
    // 资源服务自身会解析目录的 index.html，原样透传请求即可。
    if (!isApi) {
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
      return json({ ok: true, user: creds.user, ghUser: creds.ghUser || "", hasPat: true });
    }

    // ---- /api/resolve ：通用重定向解析（不限于 GitHub）----
    // 入参：?url=<绝对URL>&max=<最大跳数，默认5，上限10>
    // 行为：逐跳跟随 3xx，直到拿到非 3xx 响应为止；把最终 URL 以 JSON 回给前端。
    //   3xx 跟随时不带 Authorization（跨到签名存储等第三方时，带鉴权头会被拒）。
    // 出参：{ url, status, hops, chain[] } ；超限/缺参/非法协议返回 400/502。
    if (path === "/api/resolve") {
      const raw = url.searchParams.get("url") || "";
      let max = parseInt(url.searchParams.get("max") || "5", 10);
      if (!Number.isFinite(max) || max < 1) max = 1;
      if (max > 10) max = 10;
      if (!raw) return json({ error: "缺少 url 参数", code: "bad_request" }, 400);

      let cur: string;
      try {
        const u = new URL(raw);
        // 只允许 http(s)，避免被拿去打 file: / gopher: 之类
        if (u.protocol !== "http:" && u.protocol !== "https:") {
          return json({ error: "仅支持 http/https 协议", code: "bad_request" }, 400);
        }
        cur = u.toString();
      } catch {
        return json({ error: "url 非法", code: "bad_request" }, 400);
      }

      const chain: { status: number; location: string }[] = [];
      const anon = new Headers();
      anon.set("user-agent", UA);
      anon.set("accept", "*/*");

      for (let i = 0; i <= max; i++) {
        let r: Response;
        try {
          // redirect:"manual" 自己逐跳处理，才能每跳决定是否带鉴权头
          r = await fetch(cur, { headers: anon, redirect: "manual" });
        } catch (e: any) {
          return json(
            { error: `解析失败: ${String(e?.message || e)}`, url: cur, hops: i, chain },
            502
          );
        }
        const st = r.status;
        if (st === 301 || st === 302 || st === 303 || st === 307 || st === 308) {
          const loc = r.headers.get("location");
          if (!loc) {
            return json({ error: "重定向响应缺少 Location", status: st, url: cur, hops: i, chain }, 502);
          }
          // Location 可能是相对路径，按当前 URL 解析成绝对地址
          let next: string;
          try {
            next = new URL(loc, cur).toString();
          } catch {
            return json({ error: "Location 非法: " + loc, status: st, url: cur, hops: i, chain }, 502);
          }
          const nu = new URL(next);
          if (nu.protocol !== "http:" && nu.protocol !== "https:") {
            return json({ error: "重定向目标协议不受支持: " + nu.protocol, status: st, url: cur, hops: i, chain }, 502);
          }
          chain.push({ status: st, location: next });
          cur = next;
          // 303 语义上强制 GET，这里本就不发 body，统一按 GET 继续即可
          continue;
        }
        // 拿到非 3xx —— 解析结束
        return json({ url: cur, status: st, hops: chain.length, chain }, 200);
      }

      // 跑满 max 跳仍在重定向：判定为重定向环 / 跳数过多
      return json(
        { error: `超过最大重定向次数 ${max}（可能存在重定向环）`, code: "too_many_redirects", url: cur, hops: chain.length, chain },
        502
      );
    }

    // ---- /github_api/* ：带 PAT 的透明反向代理到 api.github.com ----
    // 前端负责拼路径、解析响应、拉列表/日志等一切脏活；
    // 后端只做三件事：鉴权已过 → 注入 PAT → method/headers/body/status 原样透传。
    // 不做重定向，worker 代发代收；不是 SSE，需要实时由前端自行轮询。
    if (path === "/github_api" || path.startsWith("/github_api/")) {
      const sub = path.slice("/github_api".length); // 可能 "" 或 "/..."
      const target = new URL(`https://api.github.com${sub || ""}`);
      target.search = url.search; // 原样透传 query

      // 透传前端 headers，只替换鉴权头 + 兜底 UA；剔除 hop-by-hop / host
      // 注意：accept-encoding 必须剔除——浏览器默认发 gzip/br/zstd，原样透传会让
      // GitHub 回压缩内容、workerd 再解压，body 与 content-encoding 对不上导致解析失败。
      // 让 Worker 的 fetch 自行用 gzip 协商，响应永远拿到解压后的干净字节。
      const hop = new Set([
        "host",
        "authorization",
        "content-length",
        "transfer-encoding",
        "connection",
        "keep-alive",
        "proxy-authenticate",
        "proxy-authorization",
        "te",
        "trailers",
        "upgrade",
        "accept-encoding",
        "cf-connecting-ip",
        "cf-ipcountry",
        "cf-ray",
        "cf-visitor",
        "cdn-loop",
        "x-forwarded-for",
        "x-forwarded-proto",
      ]);
      const fwd = new Headers();
      request.headers.forEach((v, k) => {
        if (!hop.has(k.toLowerCase())) fwd.set(k, v);
      });
      fwd.set("authorization", `Bearer ${creds.pat}`);
      if (!fwd.has("user-agent")) fwd.set("user-agent", UA);
      if (!fwd.has("accept")) fwd.set("accept", "application/vnd.github+json");
      // 与旧手写 gh() 保持一致，固定 API 版本，避免默认版本行为差异
      if (!fwd.has("x-github-api-version")) fwd.set("x-github-api-version", "2022-11-28");

      // GET/HEAD 无 body；其余原样流式透传
      const hasBody = request.method !== "GET" && request.method !== "HEAD";
      const targetURL = target.toString();
      // 构造一个「不带鉴权头」的 header 集：GitHub 日志/产物端点会 302 跳转到
      // Azure/GH 的 SAS 签名 URL，签名走 URL 自带鉴权；若把 Authorization: Bearer
      // 一起透传过去，blob 存储会优先按头鉴权 → 401 / BlobNotFound。故跟随时必须剥离。
      const anonHeaders = new Headers(fwd);
      anonHeaders.delete("authorization");

      // __resolve=1：只解析重定向目标、不跟随。产物 zip 端点用 PAT 会 302 到
      // 一个签名 URL（github-cloud / azure 存储），该 URL 走 URL 自带签名鉴权、
      // 无需任何 PAT，陌生设备也能直接下。这里把该 URL 以 JSON 交回前端，
      // 前端再用 <a href download> 让浏览器原生下载，凭证完全不必进 URL。
      const wantResolve = url.searchParams.has("__resolve");
      if (wantResolve) {
        // 去掉 __resolve 等前端私有参数，别透传给 GitHub
        const clean = new URL(targetURL);
        clean.searchParams.delete("__resolve");
        try {
          const rr = await fetch(clean.toString(), {
            method: request.method,
            headers: fwd,
            redirect: "manual",
          });
          const loc = rr.headers.get("location");
          if (
            (rr.status === 301 ||
              rr.status === 302 ||
              rr.status === 303 ||
              rr.status === 307 ||
              rr.status === 308) &&
            loc
          ) {
            return json({ location: loc }, 200);
          }
          // 没跳转：可能是 404（过期/不存在）或直接 200，如实回传状态
          return json({ error: "未获得重定向地址", status: rr.status }, rr.status);
        } catch (e: any) {
          return json({ error: `resolve: ${String(e?.message || e)}` }, 502);
        }
      }

      try {
        // 先不自动跟随重定向，自己处理 3xx，才能在下一段按目标决定是否带 auth
        const first = await fetch(targetURL, {
          method: request.method,
          headers: fwd,
          body: hasBody ? request.body : undefined,
          redirect: "manual",
          // @ts-ignore CF 特有：流式上传
          duplex: hasBody ? "half" : undefined,
        });

        // 处理 302/307 等跳转到签名 URL 的情况（日志、产物下载）
        let r = first;
        if (
          first.status === 301 ||
          first.status === 302 ||
          first.status === 303 ||
          first.status === 307 ||
          first.status === 308
        ) {
          const loc = first.headers.get("location");
          if (loc) {
            // 签名 URL 可能已带 query，原样取用，不再拼前端 query
            r = await fetch(loc, {
              method: "GET",
              headers: anonHeaders,
              redirect: "follow",
            });
          }
        }

        // 响应头原样回传，剔除 hop-by-hop 与会被重新计算的长度/编码头
        const rh = new Headers();
        const skipRes = new Set([
          "content-encoding",
          "content-length",
          "transfer-encoding",
          "connection",
          "keep-alive",
        ]);
        r.headers.forEach((v, k) => {
          if (!skipRes.has(k.toLowerCase())) rh.set(k, v);
        });

        // 诊断：非 2xx 时把「转发到的 URL / 上游状态 / 上游响应体摘要」塞进响应头，
        // 成功路径保持 100% 透明，只有出错时前端才能读出真实原因（一次部署即可定位）。
        if (!r.ok) {
          let upstream = "";
          try {
            upstream = (await r.clone().text()).slice(0, 300);
          } catch {
            /* ignore */
          }
          rh.set("x-ghact-target", targetURL);
          rh.set("x-ghact-status", String(r.status));
          rh.set("x-ghact-upstream", upstream.replace(/[\r\n]+/g, " ").slice(0, 200));
        }
        return new Response(r.body, { status: r.status, statusText: r.statusText, headers: rh });
      } catch (e: any) {
        return json({ error: `proxy: ${String(e?.message || e)}`, target: targetURL }, 502);
      }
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

    return json({ error: "not found" }, 404);
  },
} satisfies ExportedHandler<Env>;
