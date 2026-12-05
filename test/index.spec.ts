import {
	env,
	createExecutionContext,
	waitOnExecutionContext,
	SELF,
} from "cloudflare:test";
import { describe, it, expect } from "vitest";
import worker from "../src/index";

// For now, you'll need to do something like this to get a correctly-typed
// `Request` to pass to `worker.fetch()`.
const IncomingRequest = Request<unknown, IncomingRequestCfProperties>;

describe("页面访问（无需鉴权）", () => {
	it("根路径直接返回 HTML，不出现 401（单元风格）", async () => {
		const request = new IncomingRequest("http://example.com/");
		const ctx = createExecutionContext();
		const response = await worker.fetch(request, env, ctx);
		await waitOnExecutionContext(ctx);
		expect(response.status).not.toBe(401);
	});

	it("根路径不带 WWW-Authenticate，浏览器不会弹原生登录框（集成风格）", async () => {
		const response = await SELF.fetch("https://example.com/");
		expect(response.headers.get("WWW-Authenticate")).toBeNull();
	});
});

describe("API 鉴权", () => {
	it("未带凭证访问 /api/config 返回 401 JSON 且不触发原生弹窗", async () => {
		const response = await SELF.fetch("https://example.com/api/config");
		expect(response.status).toBe(401);
		expect(response.headers.get("WWW-Authenticate")).toBeNull();
	});
});
