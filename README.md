# magpie-modelbest

[English](#english) · [中文](#中文)

---

## 中文

ModelBest（面壁智能 MiniCPM）的 [magpie](https://usemagpie.ai) / OpenCode 供应商插件。

**服务端纯 HTTP 完成登录，不需要浏览器，Docker 容器里直接可用。** 支持账号密码登录、免密手机/邮箱验证码登录；**已登录过的账号 7 天到期重登时，点「已登录账号重验（仅填验证码）」直接填 6 位验证码即可，不用再输一遍账号和密码。**

```
user_xxxxxx                    积分
1250 / 1500 积分 · 剩余 83.3%
  ● 今日已签到                 自动签到
```

### 安装

```bash
magpie plugin add samir2015dzh/magpie-modelbest
magpie plugin login modelbest            # 首次登录选「ModelBest 账号登录（密码）」或「手机 / 邮箱验证码登录（不存密码）」
magpie provider test modelbest
magpie quota
```

应用里：插件 → 添加插件 → 在 `ModelBest 面壁智能` 那一行登录 → 给这个供应商打开「自动签到」。

### 四种登录 / 续期方式

| 方式 | 适用场景 | 是否存密码 | 积分 / 自动签到 | 到期续期体验 |
| --- | --- | --- | --- | --- |
| **ModelBest 账号登录（密码）** | 首次登录，且账号未强制二验时可全静默续期 | 是 | 支持 | 未开二验全自动静默续；开了二验可点下方「已登录账号重验」 |
| **已登录账号重验（仅填验证码）** | **每周 7 天到期后的日常续期（推荐）** | 沿用已有 | 支持 | **单账号直接弹 6 位验证码框（免输账密）**；多账号点一下选账号再填码 |
| **手机 / 邮箱验证码登录（不存密码）** | 本身就每次要二验、不想在本地存密码的账号 | **否** | 支持 | 走原生 `/auth/sms-code` / `/auth/email-code`，到期同样一键走「已登录账号重验」 |
| **直接填 API key（不存密码）** | 只需要推理、不关心积分与签到 | **否** | 仅填控制台 token 时支持 | API key 长期有效；控制台 token 需每 7 天手动更新 |

### 为什么控制台会话 7 天过期 & 插件如何优化

magpie 一般装在服务器或容器里，没有浏览器可借。ModelBest 的积分和签到只认控制台会话（7 天 JWT），**没有 refresh 接口**（`/auth/refresh`、`/auth/token/refresh`、`/auth/renew`、`/auth/session/refresh`、`/auth/token` 一律 404），`/me` 也不换发，只能重新登录换新 token，且登录强制滑块（`captcha_enabled: true`）。

插件在服务端全自动完成以下流程：

1. `POST /auth/captcha` 取背景图和拼图块（含精确 `tile_y` 与 PNG 透明轮廓）
2. 沿 `tile_y` 用轮廓内外亮度差 + 边缘梯度定位缺口（纯 JS 求解，无需浏览器，单次命中率 95%+）
3. `POST /auth/captcha/verify` 换一次性 `captcha_id`
4. `POST /auth/login`（或 `/auth/sms-code`、`/auth/email-code`）换 console token
5. `GET /keys` → `GET /keys/{id}/secret` 自动取出 API key（没有则 `POST /projects/{id}/keys` 自动创建）

### 二次验证与每周快速续期

开启了二次验证（或登录来源变化触发 `step_up_required`）的账号无法在后台无人值守填码，因此控制台会话每 7 天需要人工输一次 6 位验证码。为了把操作压到最低：

1. **免输账号密码**：点「重新登录」→ 选 **「已登录账号重验（仅填验证码）」**，插件自动从 `plugin-auth.json` 读取已登录账号（多账号会先让你点一下选哪个），自动过滑块发码，**直接弹出 6 位验证码输入框**。
2. **复用刚发出的验证码，不发冲突短信**：如果后台到期前试登刚触发过一次验证码（3 分钟内），此时点重验会直接沿用那条 `challenge_token`，不会再发第二条冲突短信；输错数字点「重试」也不会乱发重发请求。
3. **支持输入 `resend` / `重发`**：如果确实没收到验证码，在验证码框里输入 `resend`（或 `重发`）提交，插件会立即补发新码并缓存，再点「重试」直接填入新码即可。
4. **可信环境免弹框**：如果服务端判定当前环境可信并在响应里直接返回 `data.code`，插件会自动验掉，连验证码框都不会弹。
5. **临期提醒与防打扰开关**：
   - 控制台会话剩余不足 48 小时时，用量卡片会多显示一行「控制台会话」到期倒计时，方便提前顺手续期，不断自动签到。
   - 不希望二验账号在到期前由后台主动触发短信，可在 magpie 供应商设置里打开 **「二验账号不后台自动试登」**（使用「手机 / 邮箱验证码登录」的账号默认就不会在后台发码）。

### 凭据存在哪

`~/.config/magpie/plugin-auth.json`（权限 600），和 magpie 存其它供应商登录信息是同一个文件。

- 选「ModelBest 账号登录（密码）」会在本地保存账号密码以支持静默续期或免账密重验。
- 不想在本地存密码，可以改用 **「手机 / 邮箱验证码登录（不存密码）」**（完整支持积分、签到与免账密重验），或 **「直接填 API key（不存密码）」**（仅推理，补控制台 token 后可查积分/签到）。

### 思考（reasoning）实测

后端把 `reasoning_effort` 当**开关**用，不是档位：

| 请求里加什么 | 结果 |
| --- | --- |
| 什么都不加 | 看模型默认：`MiniCPM5-*` 默认就思考，`V-4.6` / `V-4.5` 默认不思考 |
| `reasoning_effort: "none"` | 关 |
| `reasoning_effort: "minimal" / "low" / "medium" / "high"` | 开，**四个档位推理量完全一样**（都跑满预算） |
| `chat_template_kwargs: {enable_thinking: true}` | 开，同上 |
| `enable_thinking: true` / `thinking: {type:"enabled"}` | 无效，被忽略 |
| `MiniCPM-OCR-Jev` 上的任何 effort | 无效，这个模型完全不认 |

所以 magpie 里的低/中/高三档选哪个都一样：选任一档 = 开思考，不选 = 用模型默认。

**简单问题实测都正常**（正文照常给出）：

| 模型 | 不给参数 | 给 high |
| --- | --- | --- |
| `MiniCPM5-1B` | 已在思考，正文 77 字 | 思考 177 字，正文 50 字 |
| `MiniCPM5-2B` | 已在思考，正文 45 字 | 思考 66 字，正文 37 字 |
| `MiniCPM-V-4.6` | 不思考，正文 79 字 | 思考 105 字，正文 50 字 |

**但难题下它们可能停不下来**：思考会把 `max_tokens` 全吃光，`finish_reason: length`、正文为空。`V-4.7-1B`、`V-4.6`、`V-4.5` 用奥数题都复现过（256/1024/4096 三档全是空正文），`V-4.7-35B-A3B` 则能正常收尾（1826 reasoning tokens + 193 字回答）。这是模型本身的行为，不是插件能修的——遇到空回复就把思考档位取消，或者换 35B。

### 模型

内置七个 chat 模型的精调元数据，并按账号从 `GET /v1/models` 实时刷新（后端新上线的 chat 模型也会自动纳入）：

| 模型 | 上下文 | 思考档位 | 说明 |
| --- | --- | --- | --- |
| `MiniCPM-V-4.7-35B-A3B` | 256k | 低/中/高 | 免费，视觉、视频、工具调用，思考最稳 |
| `MiniCPM-V-4.7-1B` | 256k | 低/中/高 | 免费，视觉、视频、工具调用 |
| `MiniCPM-V-4.6` | 256k | 低/中/高 | 视觉、视频、工具调用 |
| `MiniCPM-V-4.5` | 40k | 低/中/高 | 视觉、视频、工具调用 |
| `MiniCPM5-2B` | 128k | 低/中/高 | 文本，默认就思考 |
| `MiniCPM5-1B` | 128k | 低/中/高 | 文本、工具调用，默认就思考 |
| `MiniCPM-OCR-Jev` | 32k | 无 | 视觉、文件输入，不认 reasoning 参数 |

默认过滤：`MiniCPM-OCR-1.0`（`document_parse`）、`VoxCPM2`（语音合成）、`MiniCPM-o-4.5-Realtime`（实时通道），都不走 chat completions。

最大输出：后端除 `MiniCPM-o-4.5-Realtime`（4096）外一律报 `max_output_tokens: 0`，插件填 8192 是保守默认，不是真实上限，可以在 magpie 的模型设置页直接改。

### 限制

- 开启二次验证（`step_up_required`）或使用免密验证码登录的账号无法在后台静默完成 6 位码校验，控制台会话每 7 天需要人工点一次「已登录账号重验（仅填验证码）」并填 6 位码；未开二验的账密账号可完全静默续期。
- 控制台改版可能让滑块求解失效，表现是「滑块没解出来」或「人机验证未通过」。
- 积分总量只统计当前有效的额度包，已过期的不计入分母。

### 自测

```bash
node --test index.test.mjs                       # 离线单测（覆盖免账密重验、OTP 登录、缓存复用、滑块等）
node verify.mjs                                  # 静态检查 + 在线接口探活
node _login_sim.mjs                              # 在线测试滑块求解命中率
MB_ACCOUNT=... MB_PASSWORD=... node verify.mjs   # 真账号跑完整钩子（可选）
```

### 依赖

`vendor/jpeg-js`（0.4.4）和 `vendor/pngjs`（7.0.0），纯 JS、无构建、MIT，已提交进仓库，从 git 安装不需要 `npm install`。只用来解验证码图片。全流程只有 HTTP，没有浏览器、没有外部二进制。

---

## English

ModelBest (面壁智能 / MiniCPM) provider plugin for [magpie](https://usemagpie.ai) and OpenCode.

**Pure server-side HTTP — no browser required, works in Docker.** Supports password login, passwordless phone/email OTP login, and **one-click code-only re-verification for already signed-in accounts** (no need to re-type username and password when the 7-day console JWT expires).

### Install

```bash
magpie plugin add samir2015dzh/magpie-modelbest
magpie plugin login modelbest
magpie provider test modelbest
magpie quota
```

### Sign-in & Renewal Methods

1. **ModelBest Account (Password)** — Full server-side login; silently renews every 7 days on accounts without mandatory 2FA.
2. **Re-verify Saved Account (Code Only)** — Reads saved account credentials from `plugin-auth.json`, skips username/password prompts (0 prompts for a single saved account, 1-click picker for multiple accounts), solves the slider captcha automatically, and jumps straight to the 6-digit verification code input. Reuses fresh pending challenges (within 3 minutes) so background refresh never causes conflicting duplicate SMS codes, and accepts `resend` in the code input to request a new code cleanly.
3. **Phone / Email Code (No Password)** — Uses native `/auth/sms-code` + `/auth/phone-login` or `/auth/email-code` + `/auth/email-login` without ever storing a password on disk. Works with **Re-verify Saved Account (Code Only)** on subsequent renewals.
4. **Paste API Key (No Password)** — Inference-only fallback (`sk-live-…`), with an optional console token for credits and daily check-in.

### Options & Expiry Hint

- **Usage card expiry warning**: Displays a subtle console-session countdown when `< 48h` remains before expiry.
- **Skip background refresh for 2FA accounts** (`skip_stepup_bg_refresh` in provider options): Prevents background login attempts from triggering unexpected SMS/email codes for accounts that previously required 2FA.

### Tests

```bash
node --test index.test.mjs
node verify.mjs
```

## License

MIT
