// magpie 供应商插件：ModelBest / 面壁智能（MiniCPM）
//
// 推理走 https://api.modelbest.cn/v1（OpenAI 兼容）；积分与签到走控制台
// https://platform.modelbest.cn/api（Bearer = 网页里的 map_token）。
//
// magpie 通常跑在服务器或容器里，那里没有浏览器可以借，所以登录只能在服务端完成：
// 1. 账号密码登录：自动过滑块 → 换 console token → 顺手取/建 API key；
//    账号开了二次验证时弹框收 6 位码；未开二验的账号到期自动静默续期。
// 2. 已登录账号快速重验（仅填验证码）：直接读取 magpie 保存的已有账号凭据，
//    跳过账号和密码输入框，直接发码并弹 6 位验证码框（单账号 0 表单直达验证码）。
// 3. 手机 / 邮箱验证码登录（不存密码）：走原生 /auth/sms-code 或 /auth/email-code，
//    本地不落明文密码，7 天到期后同样支持一键快速重验。
import fs from "node:fs";
import path from "node:path";
import { decode, findGap } from "./slider.mjs";

const PROVIDER = "modelbest";
const API = "https://api.modelbest.cn/v1";
const CONSOLE = "https://platform.modelbest.cn/api";
const UA = "magpie-modelbest/0.6.0";
const LOGIN_TRIES = 6;
const CHALLENGE_TTL_MS = 3 * 60 * 1000;
const CONSOLE_WARN_MS = 48 * 60 * 60 * 1000;

// 模型快照（/api/models 与 /v1/models）。
//
// reasoning 是实测出来的：后端认 reasoning_effort，但把它当开关用——
// minimal/low/medium/high 效果完全一样，none 或不给就看模型默认（MiniCPM5-* 默认就思考，
// V-4.6/V-4.5 默认不思考）。除了 OCR-Jev 完全不认这个参数，其余模型都给档位。
//
// 注意：难题下这些模型可能停不下来，把 max_tokens 全耗在思考里、正文返回空
// （V-4.7-1B / V-4.6 / V-4.5 用奥数题都复现过；简单问题正常）。这是模型行为，不是插件能修的。
//
// 只收 chat 模型：MiniCPM-OCR-1.0 只有 document_parse 协议，VoxCPM2 是语音合成，
// MiniCPM-o-4.5-Realtime 走实时通道。
const THINK = { low: {}, medium: {}, high: {} };
const NON_CHAT_PATTERNS = [/ocr-1\.0/i, /voxcpm/i, /realtime/i];
const MODELS = {
  "MiniCPM-V-4.7-35B-A3B": {
    ctx: 256000, image: true, video: true, toolcall: true, reasoning: true, variants: THINK, free: true,
  },
  "MiniCPM-V-4.7-1B": {
    ctx: 256000, image: true, video: true, toolcall: true, reasoning: true, variants: THINK, free: true,
  },
  "MiniCPM-V-4.6": {
    ctx: 256000, image: true, video: true, toolcall: true, reasoning: true, variants: THINK, cost: [0.2, 1.6],
  },
  "MiniCPM-V-4.5": {
    ctx: 40000, image: true, video: true, toolcall: true, reasoning: true, variants: THINK, cost: [0.2, 1.6],
  },
  "MiniCPM5-2B": { ctx: 128000, reasoning: true, variants: THINK, cost: [0.15, 0.3] },
  "MiniCPM5-1B": { ctx: 128000, reasoning: true, variants: THINK, toolcall: true, cost: [0.1, 0.2] },
  // 唯一不认 reasoning_effort 的模型：加了也没反应，别给档位
  "MiniCPM-OCR-Jev": { ctx: 32000, image: true, file: true },
};

// 入口只导出插件函数，辅助函数放 _internal，否则 magpie 会把每个导出函数都当插件跑
const modelOf = (id) => {
  const m = MODELS[id] ?? {};
  const images = !!m.image;
  return {
    id,
    name: id,
    limit: { context: m.ctx ?? 128000, output: m.out ?? 8192 },
    capabilities: {
      reasoning: !!m.reasoning,
      toolcall: !!m.toolcall,
      attachment: !!(m.image || m.video || m.file),
      input: { text: true, image: images, video: !!m.video, pdf: !!m.file },
    },
    modalities: { input: ["text", ...(images ? ["image"] : []), ...(m.video ? ["video"] : [])] },
    cost: { input: m.cost?.[0] ?? 0, output: m.cost?.[1] ?? 0 },
    ...(m.variants ? { variants: { ...m.variants } } : {}),
    ...(m.free ? { free: true } : {}),
  };
};

const isChatModel = (id, live) => {
  if (!id || NON_CHAT_PATTERNS.some((re) => re.test(id))) return false;
  const proto = String(live?.protocol ?? live?.type ?? live?.model_type ?? "").toLowerCase();
  if (proto && /document_parse|tts|audio|speech|realtime|embedding/.test(proto)) return false;
  return true;
};

// ---------- 账号格式与脱敏 ----------

const isPhone = (v) => /^1[3-9]\d{9}$/.test(String(v ?? "").trim());
const isEmail = (v) => /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(String(v ?? "").trim());
const otpKindOf = (account) => (isPhone(account) ? "phone" : isEmail(account) ? "email" : "");
const isResendWord = (v) => /^(r|resend|重发|重新发送)$/i.test(String(v ?? "").trim());

function maskAccount(account) {
  const s = String(account ?? "").trim();
  if (!s) return "";
  if (isPhone(s)) return `${s.slice(0, 3)}****${s.slice(-4)}`;
  const at = s.indexOf("@");
  if (at > 0) {
    const local = s.slice(0, at);
    const keep = local.length <= 2 ? local.slice(0, 1) : local.slice(0, 2);
    return `${keep}***${s.slice(at)}`;
  }
  if (s.length <= 4) return `${s[0]}***`;
  return `${s.slice(0, 2)}***${s.slice(-2)}`;
}

function expiryHint(expires, now = Date.now()) {
  if (!Number.isFinite(expires) || expires <= 0) return "";
  const left = expires - now;
  if (left <= 0) return "已过期";
  const hours = Math.ceil(left / 3600e3);
  if (hours < 24) return `剩余约 ${hours} 小时`;
  return `剩余约 ${Math.ceil(hours / 24)} 天`;
}

// ---------- 控制台 ----------

function tokenExp(token) {
  try {
    const p = JSON.parse(Buffer.from(token.split(".")[1], "base64url").toString());
    return typeof p.exp === "number" ? p.exp * 1000 : 0;
  } catch {
    return 0;
  }
}

// oauth 账号 token 在 access；填 key 降级登录的账号在 metadata.consoleToken
const consoleTokenOf = (auth) =>
  (auth?.type === "oauth" ? auth.access : auth?.metadata?.consoleToken || auth?.consoleToken) || "";
const apiKeyOf = (auth) => (auth?.type === "oauth" ? auth.apiKey : auth?.key) || "";

function consoleExpiresOf(auth, token) {
  const meta = auth?.metadata ?? {};
  const fromMeta = Number(meta.consoleExpires || 0);
  if (fromMeta > 0) return fromMeta;
  const fromAuth = auth?.type === "oauth" ? Number(auth?.expires || 0) : 0;
  if (fromAuth > 0) return fromAuth;
  return token ? tokenExp(token) : 0;
}

async function cpost(pathName, body, token, signal) {
  const res = await fetch(CONSOLE + pathName, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "accept-language": "zh-CN",
      ...(token ? { authorization: `Bearer ${token}` } : {}),
    },
    body: JSON.stringify(body ?? {}),
    ...(signal ? { signal } : {}),
  });
  return { status: res.status, json: await res.json().catch(() => null) };
}

async function consoleGet(token, pathName, init) {
  const res = await fetch(CONSOLE + pathName, {
    ...init,
    headers: {
      authorization: `Bearer ${token}`,
      "content-type": "application/json",
      "accept-language": "zh-CN",
      ...(init?.headers ?? {}),
    },
  });
  const body = await res.json().catch(() => null);
  // 控制台对失效会话既可能回 401，也可能回 HTTP 200 + code 10001
  if (res.status === 401 || body?.code === 10001) {
    throw Object.assign(new Error("ModelBest 控制台登录已失效，请点「已登录账号重验（仅填验证码）」续期"), { signIn: "expired" });
  }
  if (!res.ok || (body && body.code !== 0)) throw new Error(body?.message || `控制台回答 ${res.status}`);
  return body?.data;
}

// API key 也由插件自己搞定，用户不用去控制台复制
async function apiKeyFrom(token, signal) {
  const init = signal ? { signal } : undefined;
  const keys = await consoleGet(token, "/keys", init); // token 失效会在这里抛 signIn: expired，别吞掉
  const list = keys?.list ?? (Array.isArray(keys) ? keys : []);
  const usable = list.find((k) => k?.status !== "disabled") ?? list[0];
  if (usable?.id) {
    const secret = await consoleGet(token, `/keys/${usable.id}/secret`, init).catch(() => null);
    if (secret?.secret) return secret.secret;
  }
  const me = await consoleGet(token, "/me", init).catch(() => null);
  const projectId = me?.default_project_id;
  if (!projectId) throw new Error("这个账号下没有可用的 API key，也拿不到默认项目，请先去控制台建一个");
  const created = await cpost(`/projects/${projectId}/keys`, { name: "magpie" }, token, signal);
  const secret = created.json?.data?.secret ?? created.json?.data?.key;
  if (!secret) throw new Error(`自动创建 API key 失败：${created.json?.message ?? "未知原因"}`);
  return secret;
}

// ---------- 滑块 ----------

async function solveCaptcha(signal) {
  for (let i = 0; i < 3; i++) {
    const { json } = await cpost("/auth/captcha", {}, undefined, signal);
    const cap = json?.data;
    if (!cap?.master_b64 || !cap?.tile_b64) continue;
    const tile = decode(cap.tile_b64);
    const hit = findGap(decode(cap.master_b64), tile.w, tile.h, { tile, tileY: cap.tile_y });
    if (hit.x < 0) continue;
    // go-captcha 的 confirm 给的是拼图最终 left（绝对坐标），不是拖拽位移
    const v = await cpost("/auth/captcha/verify", { id: cap.id, x: hit.x, y: cap.tile_y }, undefined, signal);
    if (v.json?.code === 0 && v.json?.data?.passed && v.json.data.id) return v.json.data.id;
  }
  throw new Error("滑块没解出来，稍后重试");
}

// ---------- 密码登录（可能要求二次验证）与手机/邮箱验证码登录 ----------

/**
 * 第一步：解滑块 + POST /auth/login。
 * 返回 { token } 或 { kind: "stepup", challengeToken, channel, notified }。
 * 二次验证时服务端已经发了一条验证码，这里不用再调 resend。
 *
 * 注意 data.code：控制台前端把它标成「当前环境验证码」，服务端在信任这个登录环境时
 * 会把验证码直接回给客户端（省得用户去看手机）。有它就不用弹框。
 */
async function beginPasswordLogin(account, password, signal) {
  let last = "";
  for (let i = 0; i < LOGIN_TRIES; i++) {
    const captchaId = await solveCaptcha(signal).catch((e) => {
      if (signal?.aborted) throw e;
      return null;
    });
    if (!captchaId) continue;
    const { json } = await cpost("/auth/login", { account, password, captcha_id: captchaId }, undefined, signal);
    if (json?.code === 0) {
      const d = json.data ?? {};
      if (d.token) return { token: d.token };
      if (d.step_up_required && d.challenge_token) {
        // 服务端把验证码直接给了（可信环境）：自己验掉，用户看不到这一步
        if (/^\d{6}$/.test(String(d.code ?? ""))) {
          const auto = await verifyStepUp(d.challenge_token, String(d.code), signal).catch(() => null);
          if (auto) return { token: auto, autoStepUp: true };
          // 猜错了就退回让用户填，别把人卡死
        }
        return {
          kind: "stepup",
          challengeToken: d.challenge_token,
          channel: d.verification_channel === "phone" ? "手机" : "邮箱",
          notified: d.notification_status !== "failed",
        };
      }
    }
    last = json?.message ?? `code ${json?.code}`;
    if (json?.code !== 20013) break; // 20013 = 人机验证未通过，换张图继续
  }
  throw new Error(`ModelBest 登录失败：${last}`);
}

// 密码登录第二步（仅在要求二次验证时）：6 位验证码换 token
async function verifyStepUp(challengeToken, code, signal) {
  const { json } = await cpost("/auth/password-login/verify", { challenge_token: challengeToken, code }, undefined, signal);
  if (json?.code === 0 && json.data?.token) return json.data.token;
  const err = new Error(json?.message || "验证码不对，再试一次");
  if (json?.code != null) err.apiCode = json.code;
  throw err;
}

// 密码登录二次验证重发
async function resendStepUp(challengeToken, signal) {
  const { json } = await cpost("/auth/password-login/resend", { challenge_token: challengeToken }, undefined, signal);
  if (json?.code !== 0) throw new Error(json?.message || "重发验证码失败");
  return json?.data ?? null;
}

/**
 * 原生手机/邮箱验证码登录第一步：解滑块 + POST /auth/sms-code 或 /auth/email-code（不需密码）。
 * 返回 { token, autoOtp: true } 或 { kind: "phone"|"email", channel, account, notified: true }。
 */
async function beginOtpLogin(account, signal) {
  const trimmed = String(account ?? "").trim();
  const kind = otpKindOf(trimmed);
  if (!kind) throw new Error("请输入有效的 11 位手机号或邮箱地址");

  const endpoint = kind === "phone" ? "/auth/sms-code" : "/auth/email-code";
  const channel = kind === "phone" ? "手机" : "邮箱";
  let last = "";

  for (let i = 0; i < LOGIN_TRIES; i++) {
    const captchaId = await solveCaptcha(signal).catch((e) => {
      if (signal?.aborted) throw e;
      return null;
    });
    if (!captchaId) continue;
    const payload = kind === "phone"
      ? { phone: trimmed, captcha_id: captchaId }
      : { email: trimmed, captcha_id: captchaId };
    const { json } = await cpost(endpoint, payload, undefined, signal);
    if (json?.code === 0) {
      const d = json.data ?? {};
      // 可信环境直接返回 6 位码时自动登录，省掉弹框
      if (/^\d{6}$/.test(String(d.code ?? ""))) {
        const auto = await verifyOtpLogin(kind, trimmed, String(d.code), signal).catch(() => null);
        if (auto) return { token: auto, autoOtp: true };
      }
      return { kind, channel, account: trimmed, notified: true };
    }
    last = json?.message ?? `code ${json?.code}`;
    if (json?.code !== 20013) break;
  }
  throw new Error(`发送${channel}验证码失败：${last}`);
}

// 原生手机/邮箱验证码登录第二步：6 位验证码换 token
async function verifyOtpLogin(kind, account, code, signal) {
  const endpoint = kind === "phone" ? "/auth/phone-login" : "/auth/email-login";
  const payload = kind === "phone" ? { phone: account, code } : { email: account, code };
  const { json } = await cpost(endpoint, payload, undefined, signal);
  if (json?.code === 0 && json.data?.token) return json.data.token;
  const err = new Error(json?.message || "验证码不对，再试一次");
  if (json?.code != null) err.apiCode = json.code;
  throw err;
}

// 判断验证失败是否属于 challenge 会话本身已失效（注意 ModelBest 输错码也会报「验证码错误或已过期」，
// 那种情况应保留未超时的 pending 缓存，方便用户直接点「重试」改输正确数字，而不必多发一条短信）
function isChallengeExpiredError(err) {
  const msg = String(err?.message ?? "");
  return /验证流程|重新登录|challenge|session.*expired|not found/i.test(msg);
}

// token → 一整套凭据（顺便把 API key 与用户 uid/username 也取好）
async function credentialFromLogin(token, signal) {
  const apiKey = await apiKeyFrom(token, signal);
  const expires = tokenExp(token);
  const me = await consoleGet(token, "/me", signal ? { signal } : undefined).catch(() => null);
  const uid = me?.id != null ? String(me.id) : me?.user_id != null ? String(me.user_id) : "";
  return { token, apiKey, expires, username: me?.username, uid };
}

function successOf(c, opts = {}) {
  const loginMode = opts.loginMode || (opts.password ? "password" : "otp");
  const meta = {
    account: opts.account,
    ...(opts.password ? { password: opts.password } : {}),
    loginMode,
    ...(opts.requiresStepUp ? { requiresStepUp: true } : {}),
    consoleToken: c.token,
    consoleExpires: c.expires,
  };
  return {
    type: "success",
    access: c.token,
    refresh: loginMode === "otp" ? "otp-code" : "account-password", // 有值才会被写进 plugin-auth.json
    expires: c.expires,
    apiKey: c.apiKey,
    ...(c.username ? { accountId: c.username } : {}),
    ...(c.uid ? { uid: c.uid } : {}),
    metadata: meta,
  };
}

// ---------- 已登录账号读取（支持重启后直接读 plugin-auth.json） ----------

function normalizeSavedAccount(key, entry) {
  if (!entry || typeof entry !== "object") return null;
  const meta = entry.metadata && typeof entry.metadata === "object" ? entry.metadata : {};
  const account = String(meta.account ?? "").trim();
  const password = String(meta.password ?? "");
  if (!account) return null;
  const loginMode = meta.loginMode === "otp" || (!password && otpKindOf(account)) ? "otp" : "password";
  if (loginMode === "password" && !password) return null;
  if (loginMode === "otp" && !otpKindOf(account)) return null;
  const token = consoleTokenOf(entry);
  return {
    key,
    account,
    password,
    loginMode,
    accountId: String(entry.accountId ?? "").trim(),
    uid: String(entry.uid ?? "").trim(),
    expires: consoleExpiresOf(entry, token),
    requiresStepUp: !!meta.requiresStepUp,
  };
}

function readSavedAccountsFromDir(directory, fallbackMap) {
  let source = null;
  if (typeof directory === "string" && directory) {
    const authFile = path.join(directory, "plugin-auth.json");
    try {
      const raw = fs.readFileSync(authFile, "utf8");
      const parsed = JSON.parse(raw);
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        source = parsed;
      }
    } catch {
      // 文件尚未创建或不可读时，退回内存镜像
    }
  }

  const out = [];
  if (source) {
    for (const [k, v] of Object.entries(source)) {
      if (k !== PROVIDER && !k.startsWith(`${PROVIDER}#`)) continue;
      const item = normalizeSavedAccount(k, v);
      if (item) out.push(item);
    }
  } else if (fallbackMap && fallbackMap.size) {
    for (const [k, v] of fallbackMap.entries()) {
      const item = normalizeSavedAccount(k, v);
      if (item) out.push(item);
    }
  }

  // 把已过期/最快到期的排前面，多账号时点第一个就能续最急的
  out.sort((a, b) => (a.expires || 0) - (b.expires || 0));
  return out;
}

function formatSavedOption(saved) {
  const masked = maskAccount(saved.account);
  const title = saved.accountId ? `${saved.accountId} (${masked})` : masked;
  const exp = expiryHint(saved.expires);
  const mode = saved.loginMode === "otp" ? "免密验证码" : "已存账密";
  const parts = [mode, exp].filter(Boolean);
  return {
    label: exp ? `${title} · ${exp}` : title,
    value: saved.key,
    hint: parts.join(" · "),
  };
}

// ---------- 插件 ----------

export const ModelBestAuthPlugin = async ({ client, directory, magpie } = {}) => {
  // 无 directory（如 OpenCode 或单测）时的内存兜底镜像
  const seenAuths = new Map();
  // 短时缓存刚刚发出的 challenge / OTP 会话，避免后台 refresh 或输错码后重复发冲突短信
  const pendingChallenges = new Map();

  const rememberAuth = (auth) => {
    if (!auth || typeof auth !== "object") return;
    const account = String(auth?.metadata?.account ?? "").trim();
    if (!account) return;
    const key = magpie?.account?.(PROVIDER) || `${PROVIDER}#${account.toLowerCase()}`;
    seenAuths.set(key, auth);
  };

  const savedAccounts = () => readSavedAccountsFromDir(directory, seenAuths);

  const getFreshPending = (account, expectedKind) => {
    const k = String(account ?? "").trim().toLowerCase();
    const p = pendingChallenges.get(k);
    if (!p) return null;
    if (Date.now() - p.at >= CHALLENGE_TTL_MS) {
      pendingChallenges.delete(k);
      return null;
    }
    if (expectedKind && p.kind !== expectedKind) return null;
    return p;
  };

  const setPending = (account, entry) => {
    const k = String(account ?? "").trim().toLowerCase();
    pendingChallenges.set(k, { ...entry, at: Date.now() });
  };

  const clearPending = (account) => {
    pendingChallenges.delete(String(account ?? "").trim().toLowerCase());
  };

  const makeCodeFlow = ({ account, password, loginMode, challenge, reused }) => {
    const masked = maskAccount(account);
    const agoSec = Math.max(1, Math.round((Date.now() - (challenge.at ?? Date.now())) / 1000));
    const who = masked ? `（${masked}）` : "";
    let instructions;
    if (reused) {
      instructions = `已沿用约 ${agoSec} 秒前发到你${challenge.channel}${who}的验证码，直接输入 6 位数字即可（没收到可输入 resend 重发）`;
    } else if (challenge.notified !== false) {
      instructions = `验证码已发到你的${challenge.channel}${who}，请输入 6 位数字（没收到可输入 resend 重发）`;
    } else {
      instructions = `验证码可能没发出去（${challenge.channel}${who}），请输入收到的 6 位码，或输入 resend 重发`;
    }

    return {
      url: "",
      opened: true,
      method: "code",
      instructions,
      async callback(code, { signal } = {}) {
        const typed = String(code ?? "").trim();

        // 允许用户直接输入 resend / 重发 获取新码，并缓存下来给下一次「重试」直接用
        if (isResendWord(typed)) {
          clearPending(account);
          try {
            if (challenge.kind === "stepup" && challenge.challengeToken) {
              try {
                await resendStepUp(challenge.challengeToken, signal);
                setPending(account, { ...challenge, notified: true });
              } catch {
                // 旧 challenge 已失效时重新发起一次密码登录发新码
                if (!password) throw new Error("原验证会话已过期，请点「重试」重新发码");
                const again = await beginPasswordLogin(account, password, signal);
                if (again.token) {
                  const cred = await credentialFromLogin(again.token, signal);
                  const res = successOf(cred, { account, password, loginMode: "password", requiresStepUp: false });
                  rememberAuth({ ...res, type: "oauth" });
                  return res;
                }
                setPending(account, { ...again, account });
              }
            } else {
              const again = await beginOtpLogin(account, signal);
              if (again.token) {
                const cred = await credentialFromLogin(again.token, signal);
                const res = successOf(cred, { account, loginMode: "otp" });
                rememberAuth({ ...res, type: "oauth" });
                return res;
              }
              setPending(account, again);
            }
            return { type: "failed", error: `已重新发送验证码到你的${challenge.channel}${who}，请点「重试」并直接输入新收到的 6 位数字` };
          } catch (e) {
            return { type: "failed", error: `重发验证码失败：${e?.message ?? e}` };
          }
        }

        if (!/^\d{6}$/.test(typed)) {
          return { type: "failed", error: "需要 6 位数字验证码（如需重发请输入 resend）" };
        }

        try {
          const token = challenge.kind === "stepup"
            ? await verifyStepUp(challenge.challengeToken, typed, signal)
            : await verifyOtpLogin(challenge.kind, account, typed, signal);
          clearPending(account);
          const cred = await credentialFromLogin(token, signal);
          const res = successOf(cred, {
            account,
            password,
            loginMode,
            requiresStepUp: challenge.kind === "stepup",
          });
          rememberAuth({ ...res, type: "oauth" });
          return res;
        } catch (e) {
          // 只有确认 challenge 过期/失效时才清缓存；普通输错数字保留缓存，避免「重试」时再发一条冲突短信
          if (isChallengeExpiredError(e)) {
            clearPending(account);
            return { type: "failed", error: `${e?.message || "验证码已过期"}，请点「重试」重新发送新验证码` };
          }
          return { type: "failed", error: `${e?.message || "验证码不对"}（请点「重试」重新输入，或输入 resend 重发）` };
        }
      },
    };
  };

  const startPasswordFlow = async (account, password, { signal, reusePending = false } = {}) => {
    const trimmed = String(account ?? "").trim();
    if (!trimmed || !password) throw new Error("需要账号和密码才能登录");

    if (reusePending) {
      const cached = getFreshPending(trimmed, "stepup");
      if (cached) {
        return makeCodeFlow({ account: trimmed, password, loginMode: "password", challenge: cached, reused: true });
      }
    }

    const first = await beginPasswordLogin(trimmed, password, signal);
    if (first.token) {
      clearPending(trimmed);
      return {
        url: "",
        opened: true,
        method: "auto",
        instructions: "正在完成登录…",
        async callback(_code, { signal: cbSignal } = {}) {
          const cred = await credentialFromLogin(first.token, cbSignal);
          const res = successOf(cred, { account: trimmed, password, loginMode: "password", requiresStepUp: false });
          rememberAuth({ ...res, type: "oauth" });
          return res;
        },
      };
    }

    const entry = { ...first, account: trimmed, at: Date.now() };
    setPending(trimmed, entry);
    return makeCodeFlow({ account: trimmed, password, loginMode: "password", challenge: entry, reused: false });
  };

  const startOtpFlow = async (account, { signal, reusePending = false } = {}) => {
    const trimmed = String(account ?? "").trim();
    const kind = otpKindOf(trimmed);
    if (!kind) throw new Error("请输入有效的 11 位手机号或邮箱地址");

    if (reusePending) {
      const cached = getFreshPending(trimmed, kind);
      if (cached) {
        return makeCodeFlow({ account: trimmed, loginMode: "otp", challenge: cached, reused: true });
      }
    }

    const first = await beginOtpLogin(trimmed, signal);
    if (first.token) {
      clearPending(trimmed);
      return {
        url: "",
        opened: true,
        method: "auto",
        instructions: "正在完成登录…",
        async callback(_code, { signal: cbSignal } = {}) {
          const cred = await credentialFromLogin(first.token, cbSignal);
          const res = successOf(cred, { account: trimmed, loginMode: "otp" });
          rememberAuth({ ...res, type: "oauth" });
          return res;
        },
      };
    }

    const entry = { ...first, account: trimmed, at: Date.now() };
    setPending(trimmed, entry);
    return makeCodeFlow({ account: trimmed, loginMode: "otp", challenge: entry, reused: false });
  };

  return {
    config: async (cfg) => {
      cfg.provider ??= {};
      cfg.provider[PROVIDER] ??= {
        name: "ModelBest 面壁智能",
        npm: "@ai-sdk/openai-compatible",
        api: API,
        models: Object.fromEntries(Object.keys(MODELS).map((id) => [id, modelOf(id)])),
      };
    },

    auth: {
      provider: PROVIDER,
      options: [
        {
          key: "skip_stepup_bg_refresh",
          label: "二验账号不后台自动试登",
          labels: { zh: "二验账号不后台自动试登", en: "Skip background refresh for 2FA accounts" },
          description: "开启后，已知需要验证码的账号在 7 天到期前不再后台发登录请求，避免非预期时间收到验证码短信；到期后点「已登录账号重验（仅填验证码）」即可",
          descriptions: {
            zh: "开启后，已知需要验证码的账号在 7 天到期前不再后台发登录请求，避免非预期时间收到验证码短信；到期后点「已登录账号重验（仅填验证码）」即可",
            en: "Skip background login attempts before expiry for accounts that previously required 2FA, avoiding unexpected SMS/email codes; renew via Re-verify Saved Account.",
          },
          default: false,
          placement: "top",
        },
      ],
      methods: [
        {
          // 用 oauth 类型绕开 api 类型强制要填 API key 的输入框：
          // opened + 空 url 让 magpie 什么都不打开，登录全在服务端完成。
          type: "oauth",
          label: "ModelBest 账号登录（密码）",
          labels: { zh: "ModelBest 账号登录（密码）", en: "ModelBest Account (Password)" },
          prompts: [
            {
              type: "text",
              key: "account",
              message: "ModelBest 账号（手机号或邮箱）",
              messages: { zh: "ModelBest 账号（手机号或邮箱）", en: "ModelBest account (phone or email)" },
              placeholder: "登录 platform.modelbest.cn 用的账号",
            },
            {
              type: "password",
              key: "password",
              message: "ModelBest 密码",
              messages: { zh: "ModelBest 密码", en: "ModelBest password" },
            },
          ],
          async authorize(inputs, { signal } = {}) {
            const { account, password } = inputs ?? {};
            return startPasswordFlow(account, password, { signal, reusePending: false });
          },
        },
        {
          // 已登录账号快速重验：单账号跳过所有账密表单，直接发码并弹 6 位验证码框；
          // 多账号只需点一下按钮选账号；同时保留非空 prompts 以便 host.js 透传 inputs 与兼容 OpenCode。
          type: "oauth",
          label: "已登录账号重验（仅填验证码）",
          labels: { zh: "已登录账号重验（仅填验证码）", en: "Re-verify Saved Account (Code Only)" },
          prompts: [
            {
              type: "text",
              key: "account",
              message: "已登录账号（留空默认重验唯一已登录账号）",
              messages: { zh: "已登录账号（留空默认重验唯一已登录账号）", en: "Saved account (leave empty to use the only saved account)" },
              placeholder: "手机号或邮箱",
            },
          ],
          async ask(inputs = {}) {
            const list = savedAccounts();
            if (list.length === 1) return null;
            if (list.length > 1) {
              if (inputs.savedKey) return null;
              return {
                type: "select",
                key: "savedKey",
                message: "选择要重新验证的已登录账号（免输账密，直接收验证码）",
                messages: {
                  zh: "选择要重新验证的已登录账号（免输账密，直接收验证码）",
                  en: "Select a saved account to re-verify (code only)",
                },
                options: list.map(formatSavedOption),
              };
            }
            // 没有任何已保存账号时平滑兜底：输入手机号/邮箱走免密验证码登录，非手机号/邮箱再补密码
            if (!("account" in inputs)) {
              return {
                type: "text",
                key: "account",
                message: "未找到已登录账号，请输入手机号或邮箱（将直接发送验证码）",
                messages: {
                  zh: "未找到已登录账号，请输入手机号或邮箱（将直接发送验证码）",
                  en: "No saved account found — enter phone or email to sign in with a code",
                },
                placeholder: "138xxxx1234 或 name@example.com",
              };
            }
            const typed = String(inputs.account ?? "").trim();
            if (typed && !otpKindOf(typed) && !("password" in inputs)) {
              return {
                type: "password",
                key: "password",
                message: "ModelBest 密码",
                messages: { zh: "ModelBest 密码", en: "ModelBest password" },
              };
            }
            return null;
          },
          async authorize(inputs, { signal } = {}) {
            const list = savedAccounts();
            const wantedKey = String(inputs?.savedKey ?? "").trim();
            const wantedAccount = String(inputs?.account ?? "").trim();

            let target = null;
            if (wantedKey) {
              target = list.find((a) => a.key === wantedKey) ?? null;
            } else if (wantedAccount) {
              target = list.find((a) => a.account.toLowerCase() === wantedAccount.toLowerCase()) ?? null;
            } else if (list.length >= 1) {
              target = list[0];
            }

            if (target) {
              if (target.loginMode === "password" && target.password) {
                return startPasswordFlow(target.account, target.password, { signal, reusePending: true });
              }
              return startOtpFlow(target.account, { signal, reusePending: true });
            }

            // 兜底：0 已存账号时直接用刚输入的内容完成首次登录
            if (wantedAccount) {
              if (inputs?.password) {
                return startPasswordFlow(wantedAccount, inputs.password, { signal, reusePending: false });
              }
              if (otpKindOf(wantedAccount)) {
                return startOtpFlow(wantedAccount, { signal, reusePending: false });
              }
              throw new Error("请输入 11 位手机号或邮箱，或改用「ModelBest 账号登录（密码）」");
            }

            throw new Error("还没有已登录过的账号，请先用「ModelBest 账号登录」或「手机 / 邮箱验证码登录」登录一次");
          },
        },
        {
          // 原生手机/邮箱验证码登录：完全不存明文密码，7 天后同样可走「已登录账号重验（仅填验证码）」
          type: "oauth",
          label: "手机 / 邮箱验证码登录（不存密码）",
          labels: { zh: "手机 / 邮箱验证码登录（不存密码）", en: "Phone / Email Code (No Password)" },
          prompts: [
            {
              type: "text",
              key: "account",
              message: "手机号或邮箱（不存密码，直接发验证码）",
              messages: {
                zh: "手机号或邮箱（不存密码，直接发验证码）",
                en: "Phone number or email (no password stored)",
              },
              placeholder: "138xxxx1234 或 name@example.com",
              validate(value) {
                if (!otpKindOf(value)) return "请输入有效的 11 位中国大陆手机号或邮箱地址";
                return null;
              },
            },
          ],
          async authorize(inputs, { signal } = {}) {
            return startOtpFlow(inputs?.account, { signal, reusePending: true });
          },
        },
        {
          type: "api",
          label: "直接填 API key（不存密码）",
          labels: { zh: "直接填 API key（不存密码）", en: "Paste API Key (No Password)" },
          placeholder: "sk-live-…",
          prompts: [
            {
              type: "password",
              key: "consoleToken",
              message: "控制台 token（可选，用于积分与签到）",
              messages: {
                zh: "控制台 token（可选，用于积分与签到）",
                en: "Console token (optional, for credits and daily check-in)",
              },
              placeholder: "已登录网页 F12 里 localStorage.map_token",
            },
          ],
        },
      ],

      // magpie 在 expires 前自动调用。
      // - 验证码登录账号 / 开启「二验账号不后台自动试登」的二验账号：不发后台登录请求，避免半夜收短信。
      // - 密码登录账号：尝试静默续期；如果触发二验，把 challenge_token 短时缓存 3 分钟，
      //   用户收到短信后立刻点「已登录账号重验（仅填验证码）」即可直接填入收到的码，不重发冲突短信。
      async refresh(auth) {
        rememberAuth(auth);
        const meta = auth?.metadata ?? {};
        const account = String(meta.account ?? "").trim();

        if (meta.loginMode === "otp" || !meta.password) {
          throw Object.assign(
            new Error(
              account
                ? "控制台 7 天会话已到期，点「已登录账号重验（仅填验证码）」填 6 位码即可续期"
                : "没有可用的账号凭据，无法自动续期，请重新登录插件",
            ),
            { signIn: "expired" },
          );
        }

        if (!account) {
          throw Object.assign(new Error("没有可用的账号密码，无法自动续期，请重新登录插件"), { signIn: "expired" });
        }

        if (meta.requiresStepUp && magpie?.option?.(PROVIDER, "skip_stepup_bg_refresh") === true) {
          throw Object.assign(
            new Error("已跳过二验账号后台试登，请点「已登录账号重验（仅填验证码）」续期"),
            { signIn: "expired" },
          );
        }

        let first;
        try {
          first = await beginPasswordLogin(account, meta.password);
        } catch (e) {
          throw Object.assign(new Error(`自动续期失败：${e.message}`), { signIn: "expired" });
        }
        if (!first.token) {
          setPending(account, { ...first, account });
          throw Object.assign(
            new Error("这个账号续期需要二次验证，点「已登录账号重验（仅填验证码）」填入收到的 6 位码即可"),
            { signIn: "expired" },
          );
        }
        clearPending(account);
        const c = await credentialFromLogin(first.token);
        const updated = {
          access: c.token,
          expires: c.expires,
          apiKey: c.apiKey,
          ...(c.uid ? { uid: c.uid } : {}),
          metadata: {
            ...meta,
            loginMode: "password",
            requiresStepUp: false,
            consoleToken: c.token,
            consoleExpires: c.expires,
          },
        };
        rememberAuth({ ...auth, ...updated, type: "oauth" });
        return updated;
      },

      async loader(getAuth) {
        const auth = await getAuth();
        rememberAuth(auth);
        const key = apiKeyOf(auth);
        return key ? { baseURL: API, apiKey: key } : { baseURL: API };
      },

      async usage(getAuth) {
        const auth = await getAuth();
        rememberAuth(auth);
        const token = consoleTokenOf(auth);
        if (!token) return { plan: "积分", error: "还没登录控制台：积分与签到读不到", windows: [] };

        const [account, rewards, packs, me] = await Promise.all([
          consoleGet(token, "/billing/account"),
          consoleGet(token, "/rewards"),
          consoleGet(token, "/billing/credit-packages"),
          consoleGet(token, "/me").catch(() => null),
        ]);
        const balance = Number(account?.balance ?? 0);
        const daily = Number(rewards?.daily_checkin_points ?? 0);
        const claimed = !!rewards?.claimed_today;

        const active = (packs?.list ?? []).filter((p) => p.status === "ACTIVE" || Number(p.remaining_amount) > 0);
        const loose = Number(packs?.other_available_balance ?? 0);
        const left = active.reduce((s, p) => s + Number(p.remaining_amount || 0), 0) + loose;
        const total = active.reduce((s, p) => s + Number(p.original_amount || 0), 0) + loose;

        let soonest = null;
        for (const p of active) {
          const at = Date.parse(p.expires_at ?? "");
          if (!Number.isFinite(at) || Number(p.remaining_amount) <= 0) continue;
          if (!soonest || at < soonest.at) soonest = { at, amount: Number(p.remaining_amount) };
        }

        const window = { name: "积分", unit: "积分" };
        if (total > 0) {
          Object.assign(window, {
            amount: left,
            limit: total,
            display: `${left} / ${total} 积分 · 剩余 ${((left / total) * 100).toFixed(1)}%`,
          });
        } else {
          Object.assign(window, { balance, display: `剩余 ${balance} 积分` });
        }
        if (soonest) {
          window.runsOutAt = new Date(soonest.at).toISOString();
          window.runsOut = soonest.amount;
        }

        const windows = [
          window,
          { name: "每日签到", display: claimed ? "今日已签到" : `今日未签到（+${daily}）`, aside: true },
        ];

        // 控制台 7 天会话临近到期（< 48h）时给出温和提醒，方便提前一键重验
        const exp = consoleExpiresOf(auth, token);
        const leftMs = exp > 0 ? exp - Date.now() : 0;
        if (leftMs > 0 && leftMs <= CONSOLE_WARN_MS) {
          windows.push({
            name: "控制台会话",
            display: `${expiryHint(exp)}（可点「已登录账号重验」免账密续期）`,
            resetsAt: new Date(exp).toISOString(),
            aside: true,
          });
        }

        return {
          plan: "积分",
          user: me?.username || undefined,
          balance: `${balance} 积分`,
          windows,
        };
      },

      async checkin(getAuth) {
        const auth = await getAuth();
        rememberAuth(auth);
        const token = consoleTokenOf(auth);
        if (!token) {
          return { outcome: "inactive", message: "未登录控制台，无法签到（可改用账号/验证码登录，或补充控制台 token）" };
        }
        const before = await consoleGet(token, "/rewards");
        if (before?.claimed_today) return { outcome: "done", message: `今日已签到（${before.reward_date}）` };
        const r = await consoleGet(token, "/rewards/daily-checkins", { method: "POST", body: "{}" });
        if (r?.claimed) {
          return {
            outcome: "claimed",
            credit: Number(r.reward_points ?? 0),
            message: `签到 +${r.reward_points ?? 0} 积分，余额 ${r.balance} 积分`,
          };
        }
        return { outcome: "done", message: `今日已领取（${r?.reward_date ?? before?.reward_date}）` };
      },
    },

    provider: {
      id: PROVIDER,
      async models(provider, { auth } = {}) {
        rememberAuth(auth);
        const key = apiKeyOf(auth);
        if (!key) return provider.models;
        const res = await fetch(`${API}/models`, { headers: { authorization: `Bearer ${key}`, "x-title": UA } });
        if (!res.ok) return provider.models;
        const { data } = await res.json().catch(() => ({}));
        if (!Array.isArray(data)) return provider.models;
        const listed = Object.fromEntries(data.map((m) => [m.id, m]));
        const out = {};
        // 已有精调元数据的模型按原样合并实时窗口上限
        for (const [id, base] of Object.entries(provider.models ?? {})) {
          const live = listed[id];
          if (!live) continue;
          out[id] = {
            ...base,
            limit: {
              context: live.context_window || base.limit?.context,
              output: live.max_output_tokens || base.limit?.output,
            },
          };
        }
        // 前向兼容：后端新上线的对话模型自动纳入（跳过明确的 OCR-1.0 / TTS / Realtime 等非 chat 模型）
        for (const live of data) {
          const id = live?.id;
          if (!id || out[id] || !isChatModel(id, live)) continue;
          const base = modelOf(id);
          out[id] = {
            ...base,
            limit: {
              context: live.context_window || base.limit.context,
              output: live.max_output_tokens || base.limit.output,
            },
          };
        }
        return Object.keys(out).length ? out : provider.models;
      },
    },
  };
};

export const _internal = {
  MODELS,
  modelOf,
  isChatModel,
  isPhone,
  isEmail,
  otpKindOf,
  maskAccount,
  expiryHint,
  tokenExp,
  solveCaptcha,
  beginPasswordLogin,
  verifyStepUp,
  resendStepUp,
  beginOtpLogin,
  verifyOtpLogin,
  apiKeyFrom,
  consoleGet,
  readSavedAccountsFromDir,
};
