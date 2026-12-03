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

  // 均匀亮背景（灰度 ~180）
  for (let y = 0; y < H; y++) {
    for (let x = 0; x < W; x++) {
      const i = (y * W + x) * 4;
      master.data[i] = 180;
      master.data[i + 1] = 180;
      master.data[i + 2] = 180;
      master.data[i + 3] = 255;
    }
  }

  // 拼图块带圆角/缺口轮廓（非全矩形，测试 alpha mask）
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

function jsonRes(body, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

function installMockFetch(handlers) {
  const calls = [];
  globalThis.fetch = async (url, init = {}) => {
    const u = String(url);
    const body = typeof init.body === "string" ? JSON.parse(init.body) : undefined;
    calls.push({ url: u, method: init.method ?? "GET", body, headers: init.headers, signal: init.signal });
    for (const [match, fn] of handlers) {
      if (typeof match === "string" ? u.endsWith(match) : match.test(u)) {
        return fn({ url: u, method: init.method ?? "GET", body, headers: init.headers, signal: init.signal, calls });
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

describe("re-verify saved account (code only)", () => {
  it("skips all prompts for 1 saved password account and jumps straight to 6-digit code box", async () => {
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
      ["/auth/captcha", () => jsonRes({ code: 0, data: cap })],
      ["/auth/captcha/verify", () => jsonRes({ code: 0, data: { passed: true, id: "verified_cap" } })],
      [
        "/auth/login",
        ({ body }) => {
          assert.equal(body.account, "13800138000");
          assert.equal(body.password, "secret-password");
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

    // 单账号：ask() 直接返回 null，不弹账号密码框
    assert.equal(await reverify.ask({}), null);
    // prompts 非空，确保 host.js 传 inputs 对象而非 undefined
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
    assert.equal(result.metadata.account, "13800138000");
    assert.equal(result.metadata.password, "secret-password");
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
      [
        "/auth/sms-code",
        ({ body }) => {
          assert.equal(body.phone, "13912345678");
          return jsonRes({ code: 0, data: {} });
        },
      ],
      [
        "/auth/phone-login",
        ({ body }) => {
          assert.equal(body.phone, "13912345678");
          assert.equal(body.code, "112233");
          return jsonRes({ code: 0, data: { token: freshToken } });
        },
      ],
      ["/keys", () => jsonRes({ code: 0, data: { list: [{ id: "k2", status: "active" }] } })],
      ["/keys/k2/secret", () => jsonRes({ code: 0, data: { secret: "sk-live-otp" } })],
      ["/me", () => jsonRes({ code: 0, data: { id: 42, username: "user_b" } })],
    ]);

    const plugin = await ModelBestAuthPlugin({ directory: dir });
    const reverify = plugin.auth.methods[1];

    const q = await reverify.ask({});
    assert.equal(q.type, "select");
    assert.equal(q.key, "savedKey");
    assert.equal(q.options.length, 2);
    // 已过期的排在第一位
    assert.equal(q.options[0].value, "modelbest#2");
    assert.match(q.options[0].label, /user_b.*139\*\*\*\*5678.*已过期/);
    assert.equal(await reverify.ask({ savedKey: "modelbest#2" }), null);

    const flow = await reverify.authorize({ savedKey: "modelbest#2" });
    assert.equal(flow.method, "code");
    const result = await flow.callback("112233");
    assert.equal(result.type, "success");
    assert.equal(result.refresh, "otp-code");
    assert.equal(result.metadata.loginMode, "otp");
    assert.equal("password" in result.metadata, false);
    assert.equal(result.uid, "42");
  });

  it("reuses fresh pending challenge from background refresh instead of sending a second conflicting SMS", async () => {
    const dir = makeTempDir();
    const freshToken = makeJwt(Math.floor(Date.now() / 1000) + 7 * 86400);
    const saved = {
      type: "oauth",
      access: "expired",
      refresh: "account-password",
      expires: Date.now() - 1000,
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
          data: {
            step_up_required: true,
            challenge_token: "ch_from_refresh",
            verification_channel: "phone",
            notification_status: "queued",
          },
        }),
      ],
      [
        "/auth/password-login/verify",
        ({ body }) => {
          if (body.code === "000000") return jsonRes({ code: 20005, message: "验证码错误或已过期" });
          assert.equal(body.challenge_token, "ch_from_refresh");
          assert.equal(body.code, "888999");
          return jsonRes({ code: 0, data: { token: freshToken } });
        },
      ],
      ["/keys", () => jsonRes({ code: 0, data: { list: [{ id: "k1" }] } })],
      ["/keys/k1/secret", () => jsonRes({ code: 0, data: { secret: "sk-live-reused" } })],
      ["/me", () => jsonRes({ code: 0, data: { id: 7, username: "user_c" } })],
    ]);

    const plugin = await ModelBestAuthPlugin({ directory: dir });

    // 1. 后台 refresh 触发二验，抛 expired 并缓存 challenge_token
    await assert.rejects(() => plugin.auth.refresh(saved), (e) => e.signIn === "expired");
    assert.equal(calls.filter((c) => c.url.endsWith("/auth/login")).length, 1);

    // 2. 用户立刻点快速重验：应复用 ch_from_refresh，不再发第二次 /auth/login
    const reverify = plugin.auth.methods[1];
    const flow1 = await reverify.authorize({});
    assert.equal(flow1.method, "code");
    assert.match(flow1.instructions, /已沿用/);
    assert.equal(calls.filter((c) => c.url.endsWith("/auth/login")).length, 1);

    // 3. 故意输错一次验证码：不应触发死 session 上的 resend，也不应清空未过期的 challenge
    const bad = await flow1.callback("000000");
    assert.equal(bad.type, "failed");
    assert.equal(calls.filter((c) => c.url.endsWith("/auth/password-login/resend")).length, 0);

    // 4. 点「重试」再次 authorize，仍复用同一个 challenge，输入正确码直接成功
    const flow2 = await reverify.authorize({});
    assert.equal(calls.filter((c) => c.url.endsWith("/auth/login")).length, 1);
    const ok = await flow2.callback("888999");
    assert.equal(ok.type, "success");
    assert.equal(ok.access, freshToken);
  });

  it("supports explicit resend keyword inside callback and reuses resent challenge on retry", async () => {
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
    const calls = installMockFetch([
      ["/auth/captcha", () => jsonRes({ code: 0, data: cap })],
      ["/auth/captcha/verify", () => jsonRes({ code: 0, data: { passed: true, id: "cap_ok" } })],
      [
        "/auth/login",
        () => jsonRes({
          code: 0,
          data: { step_up_required: true, challenge_token: "ch_1", verification_channel: "email" },
        }),
      ],
      ["/auth/password-login/resend", () => jsonRes({ code: 0, data: { resent: true } })],
      ["/auth/password-login/verify", () => jsonRes({ code: 0, data: { token: freshToken } })],
      ["/keys", () => jsonRes({ code: 0, data: { list: [{ id: "k1" }] } })],
      ["/keys/k1/secret", () => jsonRes({ code: 0, data: { secret: "sk-live-r" } })],
      ["/me", () => jsonRes({ code: 0, data: { id: 8, username: "user_r" } })],
    ]);

    const plugin = await ModelBestAuthPlugin({ directory: dir });
    const reverify = plugin.auth.methods[1];

    const flow1 = await reverify.authorize({});
    const resendRes = await flow1.callback("resend");
    assert.equal(resendRes.type, "failed");
    assert.match(resendRes.error, /已重新发送/);
    assert.equal(calls.filter((c) => c.url.endsWith("/auth/password-login/resend")).length, 1);

    // 点重试复用重发后的 challenge，不额外调 /auth/login
    const flow2 = await reverify.authorize({});
    assert.equal(calls.filter((c) => c.url.endsWith("/auth/login")).length, 1);
    const ok = await flow2.callback("999888");
    assert.equal(ok.type, "success");
  });

  it("clears cached challenge when backend reports challenge session invalidated", async () => {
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
    installMockFetch([
      ["/auth/captcha", () => jsonRes({ code: 0, data: cap })],
      ["/auth/captcha/verify", () => jsonRes({ code: 0, data: { passed: true, id: "cap_ok" } })],
      [
        "/auth/login",
        () => {
          loginCount++;
          return jsonRes({
            code: 0,
            data: { step_up_required: true, challenge_token: `ch_${loginCount}`, verification_channel: "email" },
          });
        },
      ],
      [
        "/auth/password-login/verify",
        ({ body }) => {
          if (body.challenge_token === "ch_1") return jsonRes({ code: 20010, message: "验证流程已失效，请重新登录" });
          return jsonRes({ code: 0, data: { token: freshToken } });
        },
      ],
      ["/keys", () => jsonRes({ code: 0, data: { list: [{ id: "k1" }] } })],
      ["/keys/k1/secret", () => jsonRes({ code: 0, data: { secret: "sk-live-new" } })],
      ["/me", () => jsonRes({ code: 0, data: { id: 9, username: "user_9" } })],
    ]);

    const plugin = await ModelBestAuthPlugin({ directory: dir });
    const reverify = plugin.auth.methods[1];

    const flow1 = await reverify.authorize({});
    const failed = await flow1.callback("123456");
    assert.equal(failed.type, "failed");
    assert.match(failed.error, /重新发送新验证码/);

    // challenge 已清空，下一次 authorize 会重新发 /auth/login 拿到 ch_2
    const flow2 = await reverify.authorize({});
    assert.equal(loginCount, 2);
    const ok = await flow2.callback("654321");
    assert.equal(ok.type, "success");
  });
});

describe("OTP login, refresh options, usage, checkin, and models", () => {
  it("auto-completes OTP login when trusted env returns data.code directly", async () => {
    const freshToken = makeJwt(Math.floor(Date.now() / 1000) + 7 * 86400);
    const cap = makeCaptchaFixture(100, 30);
    installMockFetch([
      ["/auth/captcha", () => jsonRes({ code: 0, data: cap })],
      ["/auth/captcha/verify", () => jsonRes({ code: 0, data: { passed: true, id: "cap_ok" } })],
      ["/auth/email-code", () => jsonRes({ code: 0, data: { code: "246810" } })],
      [
        "/auth/email-login",
        ({ body }) => {
          assert.equal(body.email, "dev@example.com");
          assert.equal(body.code, "246810");
          return jsonRes({ code: 0, data: { token: freshToken } });
        },
      ],
      ["/keys", () => jsonRes({ code: 0, data: { list: [{ id: "k1" }] } })],
      ["/keys/k1/secret", () => jsonRes({ code: 0, data: { secret: "sk-live-auto" } })],
      ["/me", () => jsonRes({ code: 0, data: { id: 12, username: "dev_user" } })],
    ]);

    const plugin = await ModelBestAuthPlugin({});
    const otpMethod = plugin.auth.methods[2];
    assert.equal(otpMethod.prompts[0].validate("bad"), "请输入有效的 11 位中国大陆手机号或邮箱地址");
    assert.equal(otpMethod.prompts[0].validate("dev@example.com"), null);

    const flow = await otpMethod.authorize({ account: "dev@example.com" });
    assert.equal(flow.method, "auto");
    const res = await flow.callback();
    assert.equal(res.type, "success");
    assert.equal(res.metadata.loginMode, "otp");
    assert.equal("password" in res.metadata, false);
  });

  it("skips background refresh for OTP accounts and when skip_stepup_bg_refresh option is enabled", async () => {
    const calls = installMockFetch([]);
    const plugin = await ModelBestAuthPlugin({
      magpie: { option: (_p, k) => k === "skip_stepup_bg_refresh" },
    });

    // OTP 账号不发后台网络请求
    await assert.rejects(
      () => plugin.auth.refresh({ type: "oauth", access: "x", metadata: { account: "13800138000", loginMode: "otp" } }),
      (e) => e.signIn === "expired",
    );

    // 已知需要二验且用户开启开关的账密账号也不发后台网络请求
    await assert.rejects(
      () => plugin.auth.refresh({
        type: "oauth",
        access: "x",
        metadata: { account: "13800138000", password: "pw", requiresStepUp: true },
      }),
      (e) => e.signIn === "expired",
    );

    assert.equal(calls.length, 0);
  });

  it("returns inactive instead of throwing expired when checkin has no console token", async () => {
    const calls = installMockFetch([]);
    const plugin = await ModelBestAuthPlugin({});
    const res = await plugin.auth.checkin(async () => ({ type: "api", key: "sk-live-only" }));
    assert.equal(res.outcome, "inactive");
    assert.equal(calls.length, 0);
  });

  it("shows console session expiry warning in usage when < 48h left", async () => {
    const soonExp = Date.now() + 12 * 3600_000;
    const token = makeJwt(Math.floor(soonExp / 1000));
    installMockFetch([
      ["/billing/account", () => jsonRes({ code: 0, data: { balance: 1200 } })],
      ["/rewards", () => jsonRes({ code: 0, data: { daily_checkin_points: 50, claimed_today: true } })],
      ["/billing/credit-packages", () => jsonRes({ code: 0, data: { list: [], other_available_balance: 1200 } })],
      ["/me", () => jsonRes({ code: 0, data: { username: "user_demo" } })],
    ]);

    const plugin = await ModelBestAuthPlugin({});
    const u = await plugin.auth.usage(async () => ({
      type: "oauth",
      access: token,
      expires: soonExp,
      metadata: { consoleToken: token, consoleExpires: soonExp },
    }));

    assert.equal(u.user, "user_demo");
    const sessionWin = u.windows.find((w) => w.name === "控制台会话");
    assert.ok(sessionWin, "expected console session warning window");
    assert.equal(sessionWin.aside, true);
    assert.match(sessionWin.display, /小时/);
  });

  it("auto-discovers new chat models while excluding non-chat models", async () => {
    installMockFetch([
      [
        "/v1/models",
        () => jsonRes({
          data: [
            { id: "MiniCPM-V-4.7-35B-A3B", context_window: 256000, max_output_tokens: 16384 },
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

    assert.ok(models["MiniCPM-V-4.7-35B-A3B"]);
    assert.equal(models["MiniCPM-V-4.7-35B-A3B"].limit.output, 16384);
    assert.ok(models["MiniCPM-V-5.0-Pro"], "new chat model should be auto-discovered");
    assert.equal(models["MiniCPM-V-5.0-Pro"].limit.context, 512000);
    assert.equal(models["MiniCPM-OCR-1.0"], undefined);
    assert.equal(models["VoxCPM2"], undefined);
    assert.equal(models["MiniCPM-o-4.5-Realtime"], undefined);
  });

  it("masks phone, email, and username properly", () => {
    assert.equal(_internal.maskAccount("13800138000"), "138****8000");
    assert.equal(_internal.maskAccount("alice@example.com"), "al***@example.com");
    assert.equal(_internal.maskAccount("a@b.cn"), "a***@b.cn");
  });
});
