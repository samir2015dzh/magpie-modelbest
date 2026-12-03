import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it, afterEach } from "node:test";
import pngjs from "./vendor/pngjs/lib/png.js";
import { ModelBestAuthPlugin, _internal } from "./index.mjs";
import { decode, findGap } from "./slider.mjs";

const origFetch = globalThis.fetch;
const tempDirs = [];

function makeTempDir() {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), "magpie-mb-test-"));
  tempDirs.push(d);
  return d;
}

function makeJwt(expSec) {
  const h = Buffer.from(JSON.stringify({ alg: "HS256", typ: "JWT" })).toString("base64url");
  const p = Buffer.from(JSON.stringify({ exp: expSec })).toString("base64url");
  return `${h}.${p}.sig`;
}

// 构造一张合成的 PNG 背景图和透明拼图块，用于离线测试滑块与登录流程
function makeCaptchaFixture(gapX = 120, gapY = 40) {
  const W = 200;
  const H = 100;
  const tw = 30;
  const th = 30;
  const master = new pngjs.PNG({ width: W, height: H });
  const tile = new pngjs.PNG({ width: tw, height: th });

  for (let y = 0; y < H; y++) {
    for (let x = 0; x < W; x++) {
      const i = (y * W + x) * 4;
      master.data[i] = 180;
      master.data[i + 1] = 180;
      master.data[i + 2] = 180;
      master.data[i + 3] = 255;
    }
  }

  for (let ty = 0; ty < th; ty++) {
    for (let tx = 0; tx < tw; tx++) {
      const inCore = tx >= 4 && tx < tw - 4 && ty >= 4 && ty < th - 4;
      const inTab = tx >= tw - 4 && ty >= 10 && ty < 20;
      const opaque = inCore || inTab;
      const ti = (ty * tw + tx) * 4;
      tile.data[ti] = 180;
      tile.data[ti + 1] = 180;
      tile.data[ti + 2] = 180;
      tile.data[ti + 3] = opaque ? 255 : 0;
      if (opaque) {
        const mi = ((gapY + ty) * W + (gapX + tx)) * 4;
        master.data[mi] = 60;
        master.data[mi + 1] = 60;
        master.data[mi + 2] = 60;
      }
    }
  }

  return {
    id: "cap_1",
    tile_x: 10,
    tile_y: gapY,
    tile_width: tw,
    tile_height: th,
    master_b64: "data:image/png;base64," + pngjs.PNG.sync.write(master).toString("base64"),
    tile_b64: "data:image/png;base64," + pngjs.PNG.sync.write(tile).toString("base64"),
  };
}

function jsonRes(body, status = 200, extraHeaders = {}) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json", ...extraHeaders },
  });
}

function installMockFetch(handlers) {
  const calls = [];
  globalThis.fetch = async (url, init = {}) => {
    const u = String(url);
    const body = typeof init.body === "string" ? (() => { try { return JSON.parse(init.body); } catch { return init.body; } })() : undefined;
    const headers = new Headers(init.headers);
    calls.push({ url: u, method: init.method ?? "GET", body, headers, signal: init.signal });
    for (const [match, fn] of handlers) {
      if (typeof match === "string" ? u.endsWith(match) : match.test(u)) {
        return fn({ url: u, method: init.method ?? "GET", body, headers, signal: init.signal, calls });
      }
    }
    throw new Error(`unexpected fetch: ${u}`);
  };
  return calls;
}

afterEach(() => {
  globalThis.fetch = origFetch;
  while (tempDirs.length) {
    fs.rmSync(tempDirs.pop(), { recursive: true, force: true });
  }
});

describe("slider solver", () => {
  it("locates exact gap using tile alpha mask and tileY", () => {
    const cap = makeCaptchaFixture(123, 37);
    const master = decode(cap.master_b64);
    const tile = decode(cap.tile_b64);
    const hit = findGap(master, tile.w, tile.h, { tile, tileY: cap.tile_y });
    assert.ok(Math.abs(hit.x - 123) <= 1, `expected x≈123, got ${hit.x}`);
    assert.ok(Math.abs(hit.y - 37) <= 1, `expected y≈37, got ${hit.y}`);
  });

  it("keeps backward compatibility when called with 3 args", () => {
    const cap = makeCaptchaFixture(95, 25);
    const master = decode(cap.master_b64);
    const tile = decode(cap.tile_b64);
    const hit = findGap(master, tile.w, tile.h);
    assert.ok(hit.x >= 85 && hit.x <= 105, `expected x near 95, got ${hit.x}`);
  });
});

describe("re-verify saved account (code only) & WAF cookie affinity", () => {
  it("skips prompts for 1 saved account, carries WAF cookies + stable UA, and jumps to 6-digit code box", async () => {
    const dir = makeTempDir();
    const expiredToken = makeJwt(Math.floor(Date.now() / 1000) - 60);
    const freshToken = makeJwt(Math.floor(Date.now() / 1000) + 7 * 86400);
    fs.writeFileSync(
      path.join(dir, "plugin-auth.json"),
      JSON.stringify({
        modelbest: {
          type: "oauth",
          access: expiredToken,
          refresh: "account-password",
          expires: Date.now() - 60_000,
          apiKey: "sk-live-old",
          accountId: "user_demo",
          metadata: {
            account: "13800138000",
            password: "secret-password",
            consoleToken: expiredToken,
            consoleExpires: Date.now() - 60_000,
          },
        },
      }),
    );

    const cap = makeCaptchaFixture(110, 35);
    const calls = installMockFetch([
      ["/auth/captcha", () => jsonRes({ code: 0, data: cap }, 200, { "set-cookie": "HWWAFSESID=abc123; path=/" })],
      [
        "/auth/captcha/verify",
        ({ headers }) => {
          assert.match(headers.get("cookie") ?? "", /HWWAFSESID=abc123/);
          assert.match(headers.get("user-agent") ?? "", /^magpie-modelbest\//);
          return jsonRes({ code: 0, data: { passed: true, id: "verified_cap" } });
        },
      ],
      [
        "/auth/login",
        ({ body, headers }) => {
          assert.equal(body.account, "13800138000");
          assert.equal(body.password, "secret-password");
          assert.match(headers.get("cookie") ?? "", /HWWAFSESID=abc123/);
          return jsonRes({
            code: 0,
            data: {
              step_up_required: true,
              challenge_token: "ch_abc",
              verification_channel: "phone",
              notification_status: "queued",
            },
          });
        },
      ],
      [
        "/auth/password-login/verify",
        ({ body }) => {
          assert.equal(body.challenge_token, "ch_abc");
          assert.equal(body.code, "654321");
          return jsonRes({ code: 0, data: { token: freshToken } });
        },
      ],
      ["/keys", () => jsonRes({ code: 0, data: { list: [{ id: "k1", status: "active" }] } })],
      ["/keys/k1/secret", () => jsonRes({ code: 0, data: { secret: "sk-live-fresh" } })],
      ["/me", () => jsonRes({ code: 0, data: { id: 9001, username: "user_demo" } })],
    ]);

    const plugin = await ModelBestAuthPlugin({ directory: dir });
    const reverify = plugin.auth.methods[1];

    assert.equal(await reverify.ask({}), null);
    assert.ok(reverify.prompts.length >= 1);

    const flow = await reverify.authorize({});
    assert.equal(flow.method, "code");
    assert.equal(flow.opened, true);
    assert.match(flow.instructions, /138\*\*\*\*8000/);

    const result = await flow.callback("654321");
    assert.equal(result.type, "success");
    assert.equal(result.access, freshToken);
    assert.equal(result.apiKey, "sk-live-fresh");
    assert.equal(result.accountId, "user_demo");
    assert.equal(result.uid, "9001");
    assert.equal(result.metadata.requiresStepUp, true);
    assert.equal(calls.filter((c) => c.url.endsWith("/auth/login")).length, 1);
  });

  it("shows a select list for 2+ saved accounts ordered by earliest expiry and re-verifies OTP account without password", async () => {
    const dir = makeTempDir();
    const soonExp = Date.now() - 10_000;
    const laterExp = Date.now() + 5 * 86400_000;
    const freshToken = makeJwt(Math.floor(Date.now() / 1000) + 7 * 86400);

    fs.writeFileSync(
      path.join(dir, "plugin-auth.json"),
      JSON.stringify({
        modelbest: {
          type: "oauth",
          access: "old1",
          refresh: "account-password",
          expires: laterExp,
          accountId: "user_a",
          metadata: { account: "alice@example.com", password: "pw", consoleExpires: laterExp },
        },
        "modelbest#2": {
          type: "oauth",
          access: "old2",
          refresh: "otp-code",
          expires: soonExp,
          accountId: "user_b",
          metadata: { account: "13912345678", loginMode: "otp", consoleExpires: soonExp },
        },
      }),
    );

    const cap = makeCaptchaFixture(100, 30);
    installMockFetch([
      ["/auth/captcha", () => jsonRes({ code: 0, data: cap })],
      ["/auth/captcha/verify", () => jsonRes({ code: 0, data: { passed: true, id: "cap_ok" } })],
      ["/auth/sms-code", ({ body }) => { assert.equal(body.phone, "13912345678"); return jsonRes({ code: 0, data: {} }); }],
      ["/auth/phone-login", ({ body }) => { assert.equal(body.code, "112233"); return jsonRes({ code: 0, data: { token: freshToken } }); }],
      ["/keys", () => jsonRes({ code: 0, data: { list: [{ id: "k2", status: "active" }] } })],
      ["/keys/k2/secret", () => jsonRes({ code: 0, data: { secret: "sk-live-otp" } })],
      ["/me", () => jsonRes({ code: 0, data: { id: 42, username: "user_b" } })],
    ]);

    const plugin = await ModelBestAuthPlugin({ directory: dir });
    const reverify = plugin.auth.methods[1];

    const q = await reverify.ask({});
    assert.equal(q.type, "select");
    assert.equal(q.options[0].value, "modelbest#2");
    assert.equal(await reverify.ask({ savedKey: "modelbest#2" }), null);

    const flow = await reverify.authorize({ savedKey: "modelbest#2" });
    const result = await flow.callback("112233");
    assert.equal(result.type, "success");
    assert.equal(result.refresh, "otp-code");
    assert.equal("password" in result.metadata, false);
  });

  it("reuses fresh pending challenge from background refresh, deduplicates backoff retries, and handles typo vs expired challenge", async () => {
    const dir = makeTempDir();
    const freshToken = makeJwt(Math.floor(Date.now() / 1000) + 7 * 86400);
    const saved = {
      type: "oauth",
      access: "expired_jwt_1",
      refresh: "account-password",
      expires: Date.now() - 1000,
      apiKey: "sk-live-still-good",
      accountId: "user_c",
      metadata: { account: "13611112222", password: "pw", consoleExpires: Date.now() - 1000 },
    };
    fs.writeFileSync(path.join(dir, "plugin-auth.json"), JSON.stringify({ modelbest: saved }));

    const cap = makeCaptchaFixture(105, 32);
    const calls = installMockFetch([
      ["/auth/captcha", () => jsonRes({ code: 0, data: cap })],
      ["/auth/captcha/verify", () => jsonRes({ code: 0, data: { passed: true, id: "cap_ok" } })],
      [
        "/auth/login",
        () => jsonRes({
          code: 0,
          data: { step_up_required: true, challenge_token: "ch_from_refresh", verification_channel: "phone", notification_status: "queued" },
        }),
      ],
      [
        "/auth/password-login/verify",
        ({ body }) => {
          if (body.code === "000000") return jsonRes({ code: 20005, message: "验证码错误或已过期" });
          assert.equal(body.challenge_token, "ch_from_refresh");
          return jsonRes({ code: 0, data: { token: freshToken } });
        },
      ],
      ["/keys", () => jsonRes({ code: 0, data: { list: [{ id: "k1" }] } })],
      ["/keys/k1/secret", () => jsonRes({ code: 0, data: { secret: "sk-live-reused" } })],
      ["/me", () => jsonRes({ code: 0, data: { id: 7, username: "user_c" } })],
    ]);

    const plugin = await ModelBestAuthPlugin({ directory: dir });
    assert.equal(plugin.auth.refreshLead, 6 * 3600 * 1000);

    // 1. 默认 keep_inference_on_console_expiry=true：refresh 遇二验不抛 signIn:"expired"（不断推理）
    await assert.rejects(() => plugin.auth.refresh(saved), (e) => e.signIn === undefined);
    assert.equal(calls.filter((c) => c.url.endsWith("/auth/login")).length, 1);

    // 2. 30 分钟退避再次调 refresh 同一份 expired_jwt_1：直接短路，不再打 /auth/login，绝不连发短信
    await assert.rejects(() => plugin.auth.refresh(saved), (e) => e.signIn === undefined);
    assert.equal(calls.filter((c) => c.url.endsWith("/auth/login")).length, 1);

    // 3. 用户点快速重验：复用 ch_from_refresh
    const reverify = plugin.auth.methods[1];
    const flow1 = await reverify.authorize({});
    assert.match(flow1.instructions, /已沿用/);
    assert.equal(calls.filter((c) => c.url.endsWith("/auth/login")).length, 1);

    // 4. 输错码不触发死 session resend，不清空未过期 challenge
    const bad = await flow1.callback("000000");
    assert.equal(bad.type, "failed");
    assert.equal(calls.filter((c) => c.url.endsWith("/auth/password-login/resend")).length, 0);

    // 5. 点重试填对码直接成功
    const flow2 = await reverify.authorize({});
    assert.equal(calls.filter((c) => c.url.endsWith("/auth/login")).length, 1);
    const ok = await flow2.callback("888999");
    assert.equal(ok.type, "success");
  });

  it("supports explicit resend and clears cached challenge when session invalidated", async () => {
    const dir = makeTempDir();
    const freshToken = makeJwt(Math.floor(Date.now() / 1000) + 7 * 86400);
    fs.writeFileSync(
      path.join(dir, "plugin-auth.json"),
      JSON.stringify({
        modelbest: {
          type: "oauth",
          access: "expired",
          refresh: "account-password",
          expires: Date.now() - 1000,
          metadata: { account: "user@example.com", password: "pw" },
        },
      }),
    );

    const cap = makeCaptchaFixture(100, 30);
    let loginCount = 0;
    const calls = installMockFetch([
      ["/auth/captcha", () => jsonRes({ code: 0, data: cap })],
      ["/auth/captcha/verify", () => jsonRes({ code: 0, data: { passed: true, id: "cap_ok" } })],
      [
        "/auth/login",
        () => {
          loginCount++;
          return jsonRes({ code: 0, data: { step_up_required: true, challenge_token: `ch_${loginCount}`, verification_channel: "email" } });
        },
      ],
      ["/auth/password-login/resend", () => jsonRes({ code: 0, data: { resent: true } })],
      [
        "/auth/password-login/verify",
        ({ body }) => {
          if (body.challenge_token === "ch_1") return jsonRes({ code: 20010, message: "验证流程已失效，请重新登录" });
          return jsonRes({ code: 0, data: { token: freshToken } });
        },
      ],
      ["/keys", () => jsonRes({ code: 0, data: { list: [{ id: "k1" }] } })],
      ["/keys/k1/secret", () => jsonRes({ code: 0, data: { secret: "sk-live-r" } })],
      ["/me", () => jsonRes({ code: 0, data: { id: 8, username: "user_r" } })],
    ]);

    const plugin = await ModelBestAuthPlugin({ directory: dir });
    const reverify = plugin.auth.methods[1];

    const flow1 = await reverify.authorize({});
    const resendRes = await flow1.callback("resend");
    assert.equal(resendRes.type, "failed");
    assert.equal(calls.filter((c) => c.url.endsWith("/auth/password-login/resend")).length, 1);

    // ch_1 被服务端报「验证流程已失效」，清缓存后重试会重跑 /auth/login 拿 ch_2
    const flow2 = await reverify.authorize({});
    const dead = await flow2.callback("123456");
    assert.equal(dead.type, "failed");
    assert.match(dead.error, /重新发送新验证码/);

    const flow3 = await reverify.authorize({});
    assert.equal(loginCount, 2);
    const ok = await flow3.callback("654321");
    assert.equal(ok.type, "success");
  });
});

describe("inference-preserving keep-alive, 401 key self-healing, actions, and multi-protocol models", () => {
  it("keeps inference online on console 401 when keep_inference_on_console_expiry is on, and marks expired when off", async () => {
    installMockFetch([
      ["/billing/account", () => jsonRes({ code: 10001, message: "token expired" }, 401)],
      ["/rewards", () => jsonRes({ code: 10001, message: "token expired" }, 401)],
      ["/billing/credit-packages", () => jsonRes({ code: 10001, message: "token expired" }, 401)],
      ["/me", () => jsonRes({ code: 10001, message: "token expired" }, 401)],
    ]);

    const auth = {
      type: "oauth",
      access: "dead-jwt",
      apiKey: "sk-live-valid",
      accountId: "user_keep",
      metadata: { account: "13800138000", loginMode: "otp" },
    };
    const getAuth = async () => auth;

    // 默认开启 keep_inference_on_console_expiry=true：usage/checkin/refresh 都不抛 signIn:"expired"，且 usage 显式标 signIn:"kept"
    const pluginKeep = await ModelBestAuthPlugin({ magpie: { cardActions: true } });
    const u = await pluginKeep.auth.usage(getAuth);
    assert.equal(u.signIn, "kept");
    assert.match(u.error, /对话推理仍正常在线/);
    assert.equal(u.actions.some((a) => a.id === "open_console"), true);
    const ck = await pluginKeep.auth.checkin(getAuth);
    assert.equal(ck.outcome, "failed");
    assert.match(ck.message, /对话推理仍正常在线/);
    await assert.rejects(() => pluginKeep.auth.refresh(auth), (e) => e.signIn === undefined);

    // 关闭开关后，恢复传统行为：抛出 signIn:"expired"
    const pluginStrict = await ModelBestAuthPlugin({
      magpie: { option: (_p, k) => (k === "keep_inference_on_console_expiry" ? false : false) },
    });
    await assert.rejects(() => pluginStrict.auth.usage(getAuth), (e) => e.signIn === "expired");
    await assert.rejects(() => pluginStrict.auth.checkin(getAuth), (e) => e.signIn === "expired");
    await assert.rejects(() => pluginStrict.auth.refresh(auth), (e) => e.signIn === "expired");
  });

  it("self-heals rotated API key on 401 in loader.fetch (for both OpenAI Bearer and Anthropic x-api-key)", async () => {
    const validJwt = makeJwt(Math.floor(Date.now() / 1000) + 5 * 86400);
    let storedAuth = {
      type: "oauth",
      access: validJwt,
      expires: Date.now() + 5 * 86400_000,
      apiKey: "sk-live-stale",
      metadata: { account: "13800138000", consoleToken: validJwt, consoleExpires: Date.now() + 5 * 86400_000 },
    };
    let setCalls = 0;

    const calls = installMockFetch([
      ["/keys", () => jsonRes({ code: 0, data: { list: [{ id: "k_new", status: "active" }] } })],
      ["/keys/k_new/secret", () => jsonRes({ code: 0, data: { secret: "sk-live-healed" } })],
      [
        "/v1/messages",
        ({ headers }) => {
          assert.equal(headers.get("anthropic-version"), "2023-06-01");
          // 即使宿主只注了 Authorization: Bearer，loader.fetch 也应自动补齐 x-api-key 并在重试时同步刷新两处
          if (headers.get("x-api-key") === "sk-live-stale") {
            assert.equal(headers.get("authorization"), "Bearer sk-live-stale");
            return jsonRes({ error: { message: "invalid api key" } }, 401);
          }
          assert.equal(headers.get("x-api-key"), "sk-live-healed");
          assert.equal(headers.get("authorization"), "Bearer sk-live-healed");
          return jsonRes({ id: "msg_1", content: [{ type: "text", text: "ok" }] }, 200);
        },
      ],
    ]);

    const plugin = await ModelBestAuthPlugin({
      client: {
        auth: {
          set: async ({ body }) => {
            setCalls++;
            storedAuth = body;
          },
        },
      },
    });

    const opts = await plugin.auth.loader(async () => storedAuth);
    assert.equal(typeof opts.fetch, "function");
    const res = await opts.fetch("https://api.modelbest.cn/v1/messages", {
      method: "POST",
      headers: { authorization: "Bearer sk-live-stale", "content-type": "application/json" },
      body: JSON.stringify({ model: "MiniCPM-V-4.7-35B-A3B", messages: [] }),
    });

    assert.equal(res.status, 200);
    assert.equal(setCalls, 1);
    assert.equal(storedAuth.apiKey, "sk-live-healed");
    assert.equal(calls.filter((c) => c.url.endsWith("/v1/messages")).length, 2);
  });

  it("marks x-magpie-sign-in=expired on unhealable 401 in loader.fetch", async () => {
    installMockFetch([
      ["/v1/chat/completions", () => jsonRes({ error: { message: "bad key" } }, 401)],
    ]);

    const plugin = await ModelBestAuthPlugin({});
    const opts = await plugin.auth.loader(async () => ({ type: "api", key: "sk-live-dead" }));
    const res = await opts.fetch("https://api.modelbest.cn/v1/chat/completions", {
      method: "POST",
      headers: { authorization: "Bearer sk-live-dead" },
      body: "{}",
    });
    assert.equal(res.status, 401);
    assert.equal(res.headers.get("x-magpie-sign-in"), "expired");
  });

  it("supports usage card actions (open_console, open_recharges, sync_key)", async () => {
    const validJwt = makeJwt(Math.floor(Date.now() / 1000) + 5 * 86400);
    let saved = {
      type: "oauth",
      access: validJwt,
      apiKey: "sk-live-old",
      metadata: { consoleToken: validJwt, consoleExpires: Date.now() + 5 * 86400_000 },
    };
    installMockFetch([
      ["/keys", () => jsonRes({ code: 0, data: { list: [{ id: "k9", status: "active" }] } })],
      ["/keys/k9/secret", () => jsonRes({ code: 0, data: { secret: "sk-live-synced" } })],
    ]);

    const plugin = await ModelBestAuthPlugin({
      client: { auth: { set: async ({ body }) => { saved = body; } } },
    });

    const r1 = await plugin.auth.action(async () => saved, "modelbest", { id: "open_console" });
    assert.equal(r1.url, "https://platform.modelbest.cn/console");

    const r2 = await plugin.auth.action(async () => saved, "modelbest", { id: "open_recharges" });
    assert.equal(r2.url, "https://platform.modelbest.cn/console/recharges");

    const r3 = await plugin.auth.action(async () => saved, "modelbest", { id: "sync_key" });
    assert.match(r3.message, /已从控制台同步/);
    assert.equal(saved.apiKey, "sk-live-synced");

    const r4 = await plugin.auth.action(async () => saved, "modelbest", { id: "sync_key" });
    assert.match(r4.message, /已是最新/);
  });

  it("fuses public /api/models protocols (also), capabilities, pricing, and filters non-chat models", async () => {
    installMockFetch([
      [
        "/api/models",
        () => jsonRes({
          code: 0,
          data: [
            {
              id: "MiniCPM-V-4.7-35B-A3B",
              protocols: ["openai", "anthropic"],
              capabilities: { vision: true, input_video: true, function_call: true, deep_thinking: true },
              context_window: 256000,
              max_output_tokens: 0,
              is_free: true,
              input_pricing: "0",
              output_pricing: "0",
            },
            {
              id: "MiniCPM5-2B",
              protocols: ["openai", "anthropic", "responses"],
              capabilities: { input_text: true },
              context_window: 128000,
              is_free: false,
              input_pricing: "0.15",
              output_pricing: "0.3",
            },
            {
              id: "MiniCPM-V-5.0-Pro",
              protocols: ["openai", "anthropic", "responses"],
              capabilities: { vision: true, function_call: true, deep_thinking: true },
              context_window: 512000,
              max_output_tokens: 32768,
              is_free: true,
              input_pricing: "0",
              output_pricing: "0",
            },
            { id: "MiniCPM-OCR-1.0", protocols: ["document_parse"], capabilities: { document_parse: true } },
            { id: "VoxCPM2", protocols: ["openai"], capabilities: { speech_synthesis: true } },
            { id: "MiniCPM-o-4.5-Realtime", protocols: ["openai"], capabilities: { realtime_dialog: true } },
          ],
        }),
      ],
      [
        "/v1/models",
        () => jsonRes({
          data: [
            { id: "MiniCPM-V-4.7-35B-A3B", context_window: 256000, max_output_tokens: 16384 },
            { id: "MiniCPM5-2B", context_window: 128000, max_output_tokens: 0 },
            { id: "MiniCPM-V-5.0-Pro", context_window: 512000, max_output_tokens: 32768 },
            { id: "MiniCPM-OCR-1.0" },
            { id: "VoxCPM2" },
            { id: "MiniCPM-o-4.5-Realtime" },
          ],
        }),
      ],
    ]);

    const plugin = await ModelBestAuthPlugin({});
    const cfg = {};
    await plugin.config(cfg);
    const models = await plugin.provider.models(cfg.provider.modelbest, {
      auth: { type: "api", key: "sk-live-test" },
    });

    assert.deepEqual(models["MiniCPM-V-4.7-35B-A3B"].also, ["@ai-sdk/anthropic"]);
    assert.equal(models["MiniCPM-V-4.7-35B-A3B"].limit.output, 16384);
    assert.deepEqual(models["MiniCPM5-2B"].also, ["@ai-sdk/anthropic", "@ai-sdk/openai"]);
    assert.deepEqual(models["MiniCPM5-2B"].cost, { input: 0.15, output: 0.3 });

    const m5 = models["MiniCPM-V-5.0-Pro"];
    assert.ok(m5);
    assert.equal(m5.free, true);
    assert.equal(m5.capabilities.reasoning, true);
    assert.equal(m5.capabilities.toolcall, true);
    assert.equal(m5.capabilities.input.image, true);
    assert.deepEqual(m5.also, ["@ai-sdk/anthropic", "@ai-sdk/openai"]);

    assert.equal(models["MiniCPM-OCR-1.0"], undefined);
    assert.equal(models["VoxCPM2"], undefined);
    assert.equal(models["MiniCPM-o-4.5-Realtime"], undefined);
  });

  it("auto-completes OTP login when trusted env returns data.code directly", async () => {
    const freshToken = makeJwt(Math.floor(Date.now() / 1000) + 7 * 86400);
    const cap = makeCaptchaFixture(100, 30);
    installMockFetch([
      ["/auth/captcha", () => jsonRes({ code: 0, data: cap })],
      ["/auth/captcha/verify", () => jsonRes({ code: 0, data: { passed: true, id: "cap_ok" } })],
      ["/auth/email-code", () => jsonRes({ code: 0, data: { code: "246810" } })],
      ["/auth/email-login", () => jsonRes({ code: 0, data: { token: freshToken } })],
      ["/keys", () => jsonRes({ code: 0, data: { list: [{ id: "k1" }] } })],
      ["/keys/k1/secret", () => jsonRes({ code: 0, data: { secret: "sk-live-auto" } })],
      ["/me", () => jsonRes({ code: 0, data: { id: 12, username: "dev_user" } })],
    ]);

    const plugin = await ModelBestAuthPlugin({});
    const otpMethod = plugin.auth.methods[2];
    const flow = await otpMethod.authorize({ account: "dev@example.com" });
    assert.equal(flow.method, "auto");
    const res = await flow.callback();
    assert.equal(res.type, "success");
    assert.equal(res.metadata.loginMode, "otp");
  });

  it("reports spent amount & used% (not remaining) in usage window and omits resetsAt on console session warning", async () => {
    const soonExp = Date.now() + 12 * 3600_000;
    const token = makeJwt(Math.floor(soonExp / 1000));
    installMockFetch([
      ["/billing/account", () => jsonRes({ code: 0, data: { balance: 1250 } })],
      ["/rewards", () => jsonRes({ code: 0, data: { daily_checkin_points: 50, claimed_today: true } })],
      [
        "/billing/credit-packages",
        () => jsonRes({
          code: 0,
          data: {
            list: [{ status: "ACTIVE", original_amount: 1500, remaining_amount: 1250 }],
            other_available_balance: 0,
          },
        }),
      ],
      ["/me", () => jsonRes({ code: 0, data: { username: "user_demo" } })],
    ]);

    const plugin = await ModelBestAuthPlugin({ magpie: { cardActions: true } });
    const ck = await plugin.auth.checkin(async () => ({ type: "api", key: "sk-live-only" }));
    assert.equal(ck.outcome, "inactive");

    const u = await plugin.auth.usage(async () => ({
      type: "oauth",
      access: token,
      expires: soonExp,
      metadata: { consoleToken: token, consoleExpires: soonExp },
    }));

    const creditWin = u.windows.find((w) => w.name === "积分");
    assert.equal(creditWin.amount, 250);
    assert.equal(creditWin.limit, 1500);
    assert.ok(Math.abs(creditWin.used - (250 / 1500) * 100) < 0.01);
    assert.match(creditWin.display, /1250 \/ 1500 积分 · 剩余 83\.3%/);

    const sessionWin = u.windows.find((w) => w.name === "控制台会话");
    assert.ok(sessionWin);
    assert.equal(sessionWin.resetsAt, undefined);
    assert.ok(u.actions.find((a) => a.id === "sync_key"));
  });

  it("persists optional consoleToken in API-key method metadata via authorize()", async () => {
    const expSec = Math.floor(Date.now() / 1000) + 7 * 86400;
    const jwt = makeJwt(expSec);
    const plugin = await ModelBestAuthPlugin({});
    const apiMethod = plugin.auth.methods.find((m) => m.type === "api");
    assert.equal(typeof apiMethod.authorize, "function");

    const r1 = await apiMethod.authorize({ apiKey: "sk-live-abc", consoleToken: jwt });
    assert.equal(r1.type, "success");
    assert.equal(r1.key, "sk-live-abc");
    assert.equal(r1.metadata.consoleToken, jwt);
    assert.equal(r1.metadata.consoleExpires, expSec * 1000);

    const r2 = await apiMethod.authorize({ apiKey: "sk-live-only", consoleToken: "" });
    assert.equal(r2.type, "success");
    assert.equal(r2.key, "sk-live-only");
    assert.equal(r2.metadata, undefined);
  });

  it("avoids placement=top on plugin options (workaround for Magpie .top height:46px collision)", async () => {
    const plugin = await ModelBestAuthPlugin({});
    assert.ok(plugin.auth.options.length >= 2);
    for (const opt of plugin.auth.options) {
      assert.notEqual(opt.placement, "top", `option ${opt.key} must not set placement: "top"`);
    }
  });

  it("masks phone, email, and username properly", () => {
    assert.equal(_internal.maskAccount("13800138000"), "138****8000");
    assert.equal(_internal.maskAccount("alice@example.com"), "al***@example.com");
    assert.equal(_internal.maskAccount("a@b.cn"), "a***@b.cn");
  });
});
