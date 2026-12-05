import { describe, it, expect } from "vitest";
import worker from "../src/index";

const env = {
  ASSETS: { fetch: async () => new Response("<html>ok</html>", { status: 200 }) },
  ghact_username: "admin",
  ghact_password: "s3cret",
  ghact_ghpat: "ghp_test",
} as any;

const basic = (u: string, p: string) =>
  "Basic " + btoa(`${u}:${p}`);

describe("ghact-webui", () => {
  it("根路径不需要鉴权，直接返回页面", async () => {
    const res = await worker.fetch(new Request("https://x.example.com/"), env, {} as any);
    expect(res.status).not.toBe(401);
  });

  it("/api/* 无凭证返回 401 且不携带 WWW-Authenticate（不弹浏览器原生框）", async () => {
    const res = await worker.fetch(new Request("https://x.example.com/api/me"), env, {} as any);
    expect(res.status).toBe(401);
    expect(res.headers.get("WWW-Authenticate")).toBeNull();
  });

  it("/api/me 凭证正确时返回用户与 PAT 状态", async () => {
    const res = await worker.fetch(
      new Request("https://x.example.com/api/me", {
        headers: { authorization: basic("admin", "s3cret") },
      }),
      env,
      {} as any,
    );
    expect(res.status).toBe(200);
    const body = (await res.json()) as any;
    expect(body.ok).toBe(true);
    expect(body.user).toBe("admin");
    expect(body.hasPat).toBe(true);
  });

  it("凭证错误返回 401", async () => {
    const res = await worker.fetch(
      new Request("https://x.example.com/api/me", {
        headers: { authorization: basic("admin", "wrong") },
      }),
      env,
      {} as any,
    );
    expect(res.status).toBe(401);
  });

  it("未配置账号机密时返回 503 而不是静默放行", async () => {
    const noEnv = { ...env, ghact_username: "", ghact_password: "" };
    const res = await worker.fetch(
      new Request("https://x.example.com/api/me", {
        headers: { authorization: basic("admin", "s3cret") },
      }),
      noEnv,
      {} as any,
    );
    expect(res.status).toBe(503);
  });
});
