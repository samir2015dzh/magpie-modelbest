// 自测：静态检查 + 在线验证滑块/登录/验证码接口与公开模型目录融合
import { ModelBestAuthPlugin, _internal } from "./index.mjs";
import * as mod from "./index.mjs";

console.log("导出面:", Object.entries(mod).map(([k, v]) => `${k}:${typeof v}`).join(", "));

const plugin = await ModelBestAuthPlugin({ client: { auth: { set: async () => {} } } });
console.log("methods:", plugin.auth.methods.map((m) => `${m.type}:${m.label}`).join(" | "));
console.log("options:", plugin.auth.options.map((o) => `${o.key}(default=${o.default})`).join(", "));
console.log("refreshLead(h):", plugin.auth.refreshLead / 3600e3);

// 缺凭据
const empty = async () => ({ type: "oauth", access: "", apiKey: "" });
console.log("空凭据 usage:", JSON.stringify(await plugin.auth.usage(empty)));
console.log("空凭据 checkin:", JSON.stringify(await plugin.auth.checkin(empty)));
console.log("卡片动作 open_console:", JSON.stringify(await plugin.auth.action(empty, "modelbest", { id: "open_console" })));
try {
  await plugin.auth.refresh({ type: "oauth", access: "x", metadata: {} });
} catch (e) {
  console.log("无凭据 refresh →", e.message, "| signIn:", e.signIn);
}

const pwdMethod = plugin.auth.methods[0];
const reverifyMethod = plugin.auth.methods[1];
console.log("reverify 0账号 ask():", JSON.stringify(await reverifyMethod.ask({})));

// 公开目录 /api/models 实时融合与多协议直通检查
console.log("\n[0] 公开 /api/models 融合与多协议直通…");
const cfg = {};
await plugin.config(cfg);
const fused = await plugin.provider.models(cfg.provider.modelbest, {});
for (const [id, m] of Object.entries(fused)) {
  console.log(`    ${id}: ctx=${m.limit.context}, free=${!!m.free}, also=${JSON.stringify(m.also ?? [])}`);
}

// 假账号：应该走到 /auth/login 并被拒，证明滑块在服务端能过
console.log("\n[1] 假账号跑完整登录链（会真解一次滑块）…");
let t0 = Date.now();
try {
  const flow = await pwdMethod.authorize({ account: "probe@example.invalid", password: "wrong-password" });
  console.log("    authorize 返回了:", Object.keys(flow).join(","));
} catch (e) {
  console.log(`    结果 → ${e.message}（${Date.now() - t0}ms）`);
}

// 二次验证接口探活：假 challenge_token，确认接口存在且参数能收
console.log("\n[2] /auth/password-login/verify 探活…");
try {
  await _internal.verifyStepUp("fake-challenge-token", "123456");
  console.log("    居然通过（意料之外）");
} catch (e) {
  console.log("    结果 →", e.message);
}

// 原生邮箱验证码登录接口探活（假邮箱 + 假验证码，不触发发信）
console.log("\n[3] /auth/email-login 探活…");
try {
  await _internal.verifyOtpLogin("email", "probe@example.invalid", "123456");
  console.log("    居然通过（意料之外）");
} catch (e) {
  console.log("    结果 →", e.message);
}

// 真凭据（可选）
const account = process.env.MB_ACCOUNT;
const password = process.env.MB_PASSWORD;
if (account && password) {
  console.log("\n[4] 真账号…");
  t0 = Date.now();
  const first = await _internal.beginPasswordLogin(account, password).catch((e) => ({ error: e.message }));
  if (first.error) console.log("    失败:", first.error);
  else if (first.token) {
    console.log(`    直接拿到 token（${Date.now() - t0}ms），不需要二次验证`);
    const apiKey = await _internal.apiKeyFrom(first.token);
    const auth = { type: "oauth", access: first.token, apiKey, expires: _internal.tokenExp(first.token) };
    const getAuth = async () => auth;
    console.log("    usage:", JSON.stringify(await plugin.auth.usage(getAuth)));
    console.log("    checkin:", JSON.stringify(await plugin.auth.checkin(getAuth)));
  } else {
    console.log(`    要求二次验证：通道=${first.channel}，已发送=${first.notified}`);
    console.log("    插件这时会弹输入框要 6 位验证码");
  }
}
