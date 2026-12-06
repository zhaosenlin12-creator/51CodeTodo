"use strict";
/**
 * FreeportHub 团队同步 · 管理后台
 *
 * 零依赖，挂在 /admin 路径下（走同一个 Node 端口，Nginx 反代无需改配置）。
 * 环境变量：
 *   ADMIN_USER     登录用户名，默认 admin
 *   ADMIN_PASSWORD 登录密码；为空 = 后台关闭（访问 /admin 返回 404）
 *   ADMIN_SECRET   会话签名密钥，可选；默认由 ADMIN_PASSWORD + ACCESS_TOKEN 派生
 *
 * 安全设计：
 *   - 会话 Cookie 为 HttpOnly + SameSite=Strict，HMAC 签名，8 小时过期；
 *   - 所有写操作要求 x-csrf 头（与 Cookie 双提交），防跨站伪造；
 *   - 登录失败按 IP 限速（5 分钟 6 次）；
 *   - 页面与接口都不回显 ACCESS_TOKEN；后台口令与团队令牌完全独立。
 */

const crypto = require("crypto");
const fs = require("fs");
const path = require("path");

const COOKIE = "ph_admin";
const CSRF_COOKIE = "ph_csrf";
const TTL_MS = 8 * 60 * 60 * 1000;
const MAX_ATTEMPTS = 6;
const WINDOW_MS = 5 * 60 * 1000;

const ADMIN_USER = process.env.ADMIN_USER || "admin";
const ADMIN_PASSWORD = process.env.ADMIN_PASSWORD || "";
const ADMIN_SECRET =
  process.env.ADMIN_SECRET ||
  crypto
    .createHash("sha256")
    .update(String(ADMIN_PASSWORD) + "|" + String(process.env.ACCESS_TOKEN || "") + "|freeporthub-admin")
    .digest("hex");

const attempts = new Map(); // ip -> { count, first }
const sessions = new Map(); // sid -> expMs（登出即删，重启后全部失效）

function pruneSessions() {
  const now = Date.now();
  for (const [sid, exp] of sessions) {
    if (exp <= now) sessions.delete(sid);
  }
}

function enabled() {
  return ADMIN_PASSWORD.length > 0;
}

function sign(payload) {
  return crypto.createHmac("sha256", ADMIN_SECRET).update(payload).digest("base64url");
}

const AUDIT_MAX_BYTES = 5 * 1024 * 1024;

function audit(ctx, req, user, action, target, result) {
  try {
    const dir = ctx.dataDir || path.join(__dirname, "data");
    fs.mkdirSync(dir, { recursive: true });
    const file = path.join(dir, "audit.log");
    try {
      const st = fs.statSync(file);
      if (st.size > AUDIT_MAX_BYTES) fs.renameSync(file, file + ".1");
    } catch (_) {}
    const line =
      JSON.stringify({
        ts: new Date().toISOString(),
        ip: clientIp(req),
        user: user || "-",
        action: action,
        target: target || "",
        result: result || "ok",
      }) + "\n";
    fs.appendFileSync(file, line, "utf8");
  } catch (_) {}
}

function readAudit(ctx, limit) {
  try {
    const file = path.join(ctx.dataDir || path.join(__dirname, "data"), "audit.log");
    const raw = fs.readFileSync(file, "utf8");
    const lines = raw.split("\n").filter(Boolean);
    const out = [];
    for (let i = lines.length - 1; i >= 0 && out.length < limit; i--) {
      try {
        out.push(JSON.parse(lines[i]));
      } catch (_) {}
    }
    return out;
  } catch (_) {
    return [];
  }
}

function ownProp(obj, key) {
  return !!obj && typeof obj === "object" && Object.prototype.hasOwnProperty.call(obj, key);
}

function eq(a, b) {
  if (typeof a !== "string" || typeof b !== "string" || a.length !== b.length) return false;
  return crypto.timingSafeEqual(Buffer.from(a), Buffer.from(b));
}

function cookies(req) {
  const out = {};
  const raw = req.headers.cookie;
  if (!raw) return out;
  for (const part of raw.split(";")) {
    const i = part.indexOf("=");
    if (i < 0) continue;
    out[part.slice(0, i).trim()] = decodeURIComponent(part.slice(i + 1).trim());
  }
  return out;
}

function isHttps(req) {
  if (req.socket && req.socket.encrypted) return true;
  const host = String(req.headers.host || "");
  // 本机回环调试不加 Secure，其余一律加（反代没传 X-Forwarded-Proto 也不会漏）
  if (/^(127\.0\.0\.1|localhost|\[::1\])(:\d+)?$/.test(host)) return false;
  return true;
}

function cookie(name, value, req, extra) {
  const bits = [name + "=" + encodeURIComponent(value), "Path=/admin", "SameSite=Strict"];
  if (extra) bits.push(extra);
  if (isHttps(req)) bits.push("Secure");
  return bits.join("; ");
}

function session(req) {
  const raw = cookies(req)[COOKIE];
  if (!raw) return null;
  const parts = raw.split("|");
  if (parts.length !== 5) return null;
  const [user, exp, csrf, sid, sig] = parts;
  if (!/^\d+$/.test(exp) || Number(exp) < Date.now()) return null;
  if (!eq(sig, sign(user + "|" + exp + "|" + csrf + "|" + sid))) return null;
  if (!eq(user, ADMIN_USER)) return null;
  if (!sessions.has(sid)) return null;
  return { user: user, csrf: csrf, sid: sid };
}

function clientIp(req) {
  // Nginx 的 $remote_addr 会写进 x-real-ip；X-Forwarded-For 客户端可以伪造，
  // 因此只取最后一段（由离我们最近的反代追加），并优先采用 x-real-ip。
  const real = String(req.headers["x-real-ip"] || "").trim();
  if (real) return real;
  const chain = String(req.headers["x-forwarded-for"] || "")
    .split(",")
    .map((v) => v.trim())
    .filter(Boolean);
  if (chain.length) return chain[chain.length - 1];
  return (req.socket && req.socket.remoteAddress) || "unknown";
}

function loginBlocked(ip) {
  const rec = attempts.get(ip);
  if (!rec) return false;
  if (Date.now() - rec.first > WINDOW_MS) {
    attempts.delete(ip);
    return false;
  }
  return rec.count >= MAX_ATTEMPTS;
}

function noteFailure(ip) {
  const rec = attempts.get(ip);
  if (!rec || Date.now() - rec.first > WINDOW_MS) {
    attempts.set(ip, { count: 1, first: Date.now() });
  } else {
    rec.count += 1;
  }
}

function sendJson(res, code, payload) {
  const body = JSON.stringify(payload);
  res.writeHead(code, {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
    "X-Content-Type-Options": "nosniff",
    "Strict-Transport-Security": "max-age=31536000",
  });
  res.end(body);
}

function html(res, code, body) {
  res.writeHead(code, {
    "Content-Type": "text/html; charset=utf-8",
    "Cache-Control": "no-store",
    "X-Frame-Options": "DENY",
    "X-Content-Type-Options": "nosniff",
    "Referrer-Policy": "no-referrer",
    "Strict-Transport-Security": "max-age=31536000",
  });
  res.end(body);
}

function redirect(res, location, extraHeaders) {
  res.writeHead(303, Object.assign({ Location: location, "Cache-Control": "no-store" }, extraHeaders || {}));
  res.end();
}

function readForm(req) {
  return new Promise(function (resolve, reject) {
    let size = 0;
    let settled = false;
    const chunks = [];
    req.on("data", function (chunk) {
      if (settled) return;
      size += chunk.length;
      if (size > 64 * 1024) {
        settled = true;
        chunks.length = 0;
        reject(new Error("表单过大"));
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", function () {
      const out = {};
      const text = Buffer.concat(chunks).toString("utf8");
      for (const pair of text.split("&")) {
        if (!pair) continue;
        const i = pair.indexOf("=");
        const k = decodeURIComponent((i < 0 ? pair : pair.slice(0, i)).replace(/\+/g, " "));
        const v = i < 0 ? "" : decodeURIComponent(pair.slice(i + 1).replace(/\+/g, " "));
        out[k] = v;
      }
      resolve(out);
    });
    req.on("error", reject);
  });
}

const PAGE_STYLE = [
  ":root{",
  "  --bg:#f7f8fa; --card:#ffffff; --line:rgba(17,24,39,.09); --text:#1b1f24;",
  "  --muted:#6b7280; --faint:#9aa3ae; --accent:#2f6feb; --accent-weak:rgba(47,111,235,.10);",
  "  --danger:#d9534f; --danger-weak:rgba(217,83,79,.10); --radius:12px;",
  "  --shadow:0 1px 2px rgba(16,24,40,.05),0 8px 24px rgba(16,24,40,.06);",
  "  color-scheme:light",
  "}",
  "@media (prefers-color-scheme:dark){",
  "  :root{--bg:#101317;--card:#181c21;--line:rgba(255,255,255,.10);--text:#e8ebf0;",
  "        --muted:#98a2b3;--faint:#6b7684;--accent:#5b8ff9;--accent-weak:rgba(91,143,249,.16);",
  "        --danger:#f0736f;--danger-weak:rgba(240,115,111,.14);",
  "        --shadow:0 1px 2px rgba(0,0,0,.4),0 10px 30px rgba(0,0,0,.35);",
  "        color-scheme:dark}",
  "}",
  "*{box-sizing:border-box}",
  "html,body{margin:0;height:100%}",
  "body{",
  "  background:var(--bg);color:var(--text);",
  "  font:14px/1.55 -apple-system,BlinkMacSystemFont,\"Segoe UI\",\"PingFang SC\",\"Microsoft YaHei\",sans-serif;",
  "  -webkit-font-smoothing:antialiased;overscroll-behavior:none",
  "}",
  "button{font:inherit;color:inherit}",
  "[hidden]{display:none!important}",
  "",
  "/* 顶栏：品牌 + 状态 + 退出 */",
  ".bar{",
  "  position:sticky;top:0;z-index:10;display:flex;align-items:center;gap:12px;",
  "  padding:12px 20px;background:color-mix(in srgb,var(--card) 88%,transparent);",
  "  border-bottom:1px solid var(--line);backdrop-filter:saturate(150%) blur(12px)",
  "}",
  ".brand{display:flex;align-items:center;gap:8px;font-size:15px;font-weight:650;letter-spacing:.1px}",
  ".brand .dot{width:8px;height:8px;border-radius:50%;background:var(--accent)}",
  ".brand small{font-weight:500;font-size:12px;color:var(--muted)}",
  ".meta{margin-left:auto;display:flex;align-items:center;gap:10px;font-size:12px;color:var(--muted)}",
  ".meta b{color:var(--text);font-weight:600;font-variant-numeric:tabular-nums}",
  "",
  "/* 主体：F 型，左侧对齐的单列卡片 */",
  "main{max-width:840px;margin:0 auto;padding:18px 16px 56px}",
  ".card{background:var(--card);border:1px solid var(--line);border-radius:var(--radius);box-shadow:var(--shadow);margin-bottom:14px;overflow:hidden}",
  ".card-head{display:flex;align-items:center;gap:10px;padding:12px 16px;border-bottom:1px solid var(--line)}",
  ".card-head h2{margin:0;font-size:13px;font-weight:650;letter-spacing:.2px}",
  ".count{font-size:12px;color:var(--faint);font-variant-numeric:tabular-nums}",
  ".card-head .search{margin-left:auto;width:180px}",
  "input[type=search],input[type=text],input[type=password]{",
  "  width:100%;height:32px;padding:0 10px;border-radius:8px;border:1px solid var(--line);",
  "  background:transparent;color:inherit;font:inherit;outline:none",
  "}",
  "input:focus{border-color:var(--accent);box-shadow:0 0 0 3px var(--accent-weak)}",
  "",
  "/* 列表行：左信息 / 右操作 */",
  ".list{list-style:none;margin:0;padding:0}",
  ".list li{display:flex;align-items:center;gap:12px;padding:11px 16px;border-top:1px solid var(--line)}",
  ".list li:first-child{border-top:0}",
  ".list li:hover{background:color-mix(in srgb,var(--text) 3%,transparent)}",
  ".row-main{min-width:0;flex:1;display:flex;flex-direction:column;gap:2px}",
  ".name{font-size:14px;font-weight:500;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}",
  ".sub{font-size:12px;color:var(--muted);overflow:hidden;text-overflow:ellipsis;white-space:nowrap}",
  ".chip{flex:0 0 auto;font-size:11.5px;padding:2px 8px;border-radius:999px;border:1px solid var(--line);color:var(--muted)}",
  ".chip.on{color:var(--accent);border-color:color-mix(in srgb,var(--accent) 40%,transparent);background:var(--accent-weak)}",
  ".chip.done{color:var(--muted);text-decoration:line-through}",
  ".actions{flex:0 0 auto;display:flex;gap:6px}",
  ".empty{padding:26px 16px;text-align:center;color:var(--faint);font-size:13px}",
  "",
  "/* 按钮 */",
  ".btn{",
  "  height:30px;padding:0 12px;border-radius:8px;border:1px solid var(--line);",
  "  background:transparent;cursor:pointer;font-size:13px;transition:background .15s,border-color .15s,color .15s",
  "}",
  ".btn:hover{background:color-mix(in srgb,var(--text) 6%,transparent)}",
  ".btn:focus-visible{outline:2px solid var(--accent);outline-offset:2px}",
  ".btn.primary{background:var(--accent);border-color:var(--accent);color:#fff}",
  ".btn.primary:hover{filter:brightness(1.06)}",
  ".btn.danger{color:var(--danger);border-color:color-mix(in srgb,var(--danger) 45%,transparent)}",
  ".btn.danger:hover{background:var(--danger-weak)}",
  ".btn.link{border:0;background:transparent;color:var(--muted);padding:0 6px}",
  ".btn.link:hover{color:var(--text);background:transparent}",
  "",
  "/* 危险操作：默认折叠（渐进式披露） */",
  ".danger-box{background:var(--card);border:1px solid var(--line);border-radius:var(--radius);box-shadow:var(--shadow)}",
  ".danger-box > summary{cursor:pointer;list-style:none;padding:12px 16px;font-size:13px;color:var(--muted);display:flex;align-items:center;gap:8px}",
  ".danger-box > summary::-webkit-details-marker{display:none}",
  ".danger-box > summary::before{content:\"\";width:6px;height:6px;border-right:1.5px solid currentColor;border-bottom:1.5px solid currentColor;transform:rotate(-45deg);transition:transform .15s}",
  ".danger-box[open] > summary::before{transform:rotate(45deg)}",
  ".danger-body{padding:0 16px 14px;display:flex;gap:8px;flex-wrap:wrap}",
  "",
  "/* 弹窗（替代浏览器 confirm/prompt） */",
  ".overlay{position:fixed;inset:0;z-index:50;display:flex;align-items:center;justify-content:center;padding:18px;",
  "  background:rgba(15,18,22,.42);backdrop-filter:blur(3px);animation:fade .14s ease-out}",
  ".modal{width:100%;max-width:380px;background:var(--card);border:1px solid var(--line);border-radius:14px;",
  "  box-shadow:0 24px 60px rgba(0,0,0,.28);padding:18px;animation:pop .16s ease-out}",
  ".modal h3{margin:0 0 6px;font-size:15px;font-weight:650}",
  ".modal p{margin:0 0 14px;font-size:13px;color:var(--muted);line-height:1.6;word-break:break-word}",
  ".modal .modal-actions{display:flex;justify-content:flex-end;gap:8px;margin-top:16px}",
  ".modal .err{margin:8px 0 0;font-size:12.5px;color:var(--danger)}",
  "@keyframes fade{from{opacity:0}to{opacity:1}}",
  "@keyframes pop{from{opacity:0;transform:translateY(6px) scale(.99)}to{opacity:1;transform:none}}",
  "",
  "/* 轻提示 */",
  ".toast{position:fixed;left:50%;top:14px;transform:translateX(-50%) translateY(-8px);z-index:60;",
  "  padding:8px 14px;border-radius:10px;font-size:13px;background:var(--card);border:1px solid var(--line);",
  "  box-shadow:var(--shadow);opacity:0;pointer-events:none;transition:opacity .18s,transform .18s}",
  ".toast.show{opacity:1;transform:translateX(-50%)}",
  ".toast.ok{color:var(--accent)}",
  ".toast.bad{color:var(--danger)}",
  "",
  "/* 登录页 */",
  ".login-wrap{min-height:100%;display:flex;align-items:center;justify-content:center;padding:24px}",
  ".login{width:100%;max-width:340px;background:var(--card);border:1px solid var(--line);border-radius:14px;",
  "  box-shadow:var(--shadow);padding:24px}",
  ".login h1{margin:0 0 4px;font-size:17px;font-weight:650}",
  ".login p.hint{margin:0 0 18px;font-size:12.5px;color:var(--muted)}",
  ".login label{display:block;margin:12px 0 6px;font-size:12px;color:var(--muted)}",
  ".login .btn.primary{width:100%;height:38px;margin-top:18px}",
  ".login .err{margin:12px 0 0;font-size:12.5px;color:var(--danger)}",
  "",
  "@media (max-width:560px){",
  "  main{padding:14px 12px 48px}",
  "  .card-head{flex-wrap:wrap}",
  "  .card-head .search{margin-left:0;width:100%}",
  "  .list li{flex-wrap:wrap}",
  "  .actions{width:100%;justify-content:flex-end}",
  "}",
  "",
  "/* 状态筛选 + 分页（任务卡） */",
  ".filters{display:flex;gap:6px;flex-wrap:wrap;padding:10px 16px;border-bottom:1px solid var(--line)}",
  ".chip-btn{height:28px;padding:0 10px;border-radius:999px;border:1px solid var(--line);background:transparent;color:var(--muted);font-size:12.5px;cursor:pointer}",
  ".chip-btn b{margin-left:4px;font-weight:600;font-variant-numeric:tabular-nums}",
  ".chip-btn:hover{background:color-mix(in srgb,var(--text) 6%,transparent)}",
  ".chip-btn.on{color:var(--accent);border-color:color-mix(in srgb,var(--accent) 45%,transparent);background:var(--accent-weak)}",
  ".pager{display:flex;align-items:center;justify-content:flex-end;gap:10px;padding:10px 16px;border-top:1px solid var(--line);font-size:12.5px;color:var(--muted)}",
  ".pager button[disabled]{opacity:.4;cursor:default}"
].join("\n");

function loginPage(message) {
  return (
    "<!doctype html><html lang=\"zh-CN\"><head><meta charset=\"utf-8\">" +
    "<meta name=\"viewport\" content=\"width=device-width,initial-scale=1\">" +
    "<title>FreeportHub 团队管理</title><style>" + PAGE_STYLE + "</style></head><body>" +
    "<div class=\"login-wrap\"><form class=\"login\" method=\"post\" action=\"/admin/login\">" +
    "<h1>FreeportHub 团队管理</h1>" +
    "<p class=\"hint\">用管理账号登录，管理成员与任务</p>" +
    "<label>用户名</label><input name=\"user\" autocomplete=\"username\" required autofocus>" +
    "<label>密码</label><input name=\"password\" type=\"password\" autocomplete=\"current-password\" required>" +
    "<button class=\"btn primary\" type=\"submit\">登录</button>" +
    (message ? "<p class=\"err\">" + message + "</p>" : "") +
    "</form></div></body></html>"
  );
}

const PANEL_JS = [
  "(function () {",
  "  \"use strict\";",
  "",
  "  var csrfCookie = document.cookie.split(\"; \").find(function (p) { return p.indexOf(\"ph_csrf=\") === 0; });",
  "  var csrf = csrfCookie ? decodeURIComponent(csrfCookie.slice(8)) : \"\";",
  "  var PAGE_SIZE = 20;",
  "  var state = { board: null, q: \"\", filter: \"all\", page: 1, modalOpen: false };",
  "",
  "  function $(id) { return document.getElementById(id); }",
  "",
  "  function esc(v) {",
  "    return String(v == null ? \"\" : v).replace(/[&<>\"']/g, function (c) {",
  "      return { \"&\": \"&amp;\", \"<\": \"&lt;\", \">\": \"&gt;\", '\"': \"&quot;\", \"'\": \"&#39;\" }[c];",
  "    });",
  "  }",
  "",
  "  function fmtTime(iso) {",
  "    if (!iso) return \"\";",
  "    var d = new Date(iso);",
  "    if (isNaN(d.getTime())) return String(iso).replace(\"T\", \" \").slice(0, 16);",
  "    var p = function (n) { return n < 10 ? \"0\" + n : \"\" + n; };",
  "    return (d.getMonth() + 1) + \"-\" + p(d.getDate()) + \" \" + p(d.getHours()) + \":\" + p(d.getMinutes());",
  "  }",
  "",
  "  var STATUS = { pending: \"待办\", in_progress: \"进行中\", waiting: \"等待中\", completed: \"已完成\" };",
  "  var FILTERS = [",
  "    { key: \"all\", label: \"全部\" },",
  "    { key: \"pending\", label: \"待办\" },",
  "    { key: \"in_progress\", label: \"进行中\" },",
  "    { key: \"waiting\", label: \"等待中\" },",
  "    { key: \"completed\", label: \"已完成\" }",
  "  ];",
  "  var ACTION_TEXT = {",
  "    login: \"登录\",",
  "    \"login-fail\": \"登录失败\",",
  "    logout: \"退出登录\",",
  "    \"member-rename\": \"改名\",",
  "    \"member-delete\": \"移除成员\",",
  "    \"task-delete\": \"删除任务\",",
  "    \"reset-tasks\": \"清空任务\",",
  "    \"reset-all\": \"重置团队\"",
  "  };",
  "",
  "  var toastTimer = null;",
  "  function toast(text, tone) {",
  "    var el = $(\"toast\");",
  "    el.textContent = text;",
  "    el.className = \"toast show \" + (tone || \"ok\");",
  "    clearTimeout(toastTimer);",
  "    toastTimer = setTimeout(function () { el.className = \"toast\"; }, 2400);",
  "  }",
  "",
  "  /* ---------- 应用内弹窗 ---------- */",
  "  function modal(opts) {",
  "    return new Promise(function (resolve) {",
  "      var overlay = $(\"overlay\"), title = $(\"m-title\"), desc = $(\"m-desc\"),",
  "          input = $(\"m-input\"), okBtn = $(\"m-ok\"), cancelBtn = $(\"m-cancel\"), err = $(\"m-err\");",
  "",
  "      state.modalOpen = true;",
  "      title.textContent = opts.title || \"\";",
  "      desc.textContent = opts.desc || \"\";",
  "      desc.hidden = !opts.desc;",
  "      err.hidden = true;",
  "      okBtn.textContent = opts.okText || \"确定\";",
  "      okBtn.className = \"btn \" + (opts.danger ? \"danger\" : \"primary\");",
  "      input.hidden = !opts.input;",
  "      if (opts.input) {",
  "        input.value = opts.value || \"\";",
  "        input.placeholder = opts.placeholder || \"\";",
  "        input.maxLength = opts.maxLength || 24;",
  "      }",
  "      overlay.hidden = false;",
  "      if (opts.input) setTimeout(function () { input.focus(); input.select(); }, 30);",
  "      else setTimeout(function () { okBtn.focus(); }, 30);",
  "",
  "      function close(result) {",
  "        overlay.hidden = true;",
  "        state.modalOpen = false;",
  "        document.removeEventListener(\"keydown\", onKey, true);",
  "        okBtn.removeEventListener(\"click\", onOk);",
  "        cancelBtn.removeEventListener(\"click\", onCancel);",
  "        overlay.removeEventListener(\"mousedown\", onBackdrop);",
  "        resolve(result);",
  "      }",
  "      function onOk() {",
  "        if (opts.input) {",
  "          var v = input.value.trim();",
  "          if (!v) { err.textContent = \"不能为空\"; err.hidden = false; input.focus(); return; }",
  "          close(v);",
  "        } else {",
  "          close(true);",
  "        }",
  "      }",
  "      function onCancel() { close(opts.input ? null : false); }",
  "      function onKey(e) {",
  "        if (e.key === \"Escape\") { e.stopPropagation(); onCancel(); }",
  "        else if (e.key === \"Enter\" && (!opts.input || document.activeElement === input)) { e.preventDefault(); onOk(); }",
  "      }",
  "      function onBackdrop(e) { if (e.target === overlay) onCancel(); }",
  "",
  "      okBtn.addEventListener(\"click\", onOk);",
  "      cancelBtn.addEventListener(\"click\", onCancel);",
  "      overlay.addEventListener(\"mousedown\", onBackdrop);",
  "      document.addEventListener(\"keydown\", onKey, true);",
  "    });",
  "  }",
  "",
  "  /* ---------- 渲染 ---------- */",
  "  function renderMembers(members) {",
  "    if (!members.length) {",
  "      $(\"members\").innerHTML = '<li class=\"empty\">还没有人加入。把服务器地址和令牌发给成员即可。</li>';",
  "      return;",
  "    }",
  "    $(\"members\").innerHTML = members.map(function (m) {",
  "      return '<li>'",
  "        + '<div class=\"row-main\">'",
  "        + '<span class=\"name\">' + esc(m.nickname) + '</span>'",
  "        + '<span class=\"sub\">' + fmtTime(m.joinedAt) + ' 加入 · ' + esc(m.memberId) + '</span>'",
  "        + '</div>'",
  "        + '<div class=\"actions\">'",
  "        + '<button class=\"btn\" data-act=\"rename\" data-id=\"' + esc(m.memberId) + '\">改名</button>'",
  "        + '<button class=\"btn danger\" data-act=\"del-member\" data-id=\"' + esc(m.memberId) + '\">移除</button>'",
  "        + '</div>'",
  "        + '</li>';",
  "    }).join(\"\");",
  "  }",
  "",
  "  function aliveTasks(tasks) {",
  "    return (tasks || []).filter(function (t) { return !t.deleted; });",
  "  }",
  "",
  "  function updateFilterCounts(alive) {",
  "    var counts = { all: alive.length, pending: 0, in_progress: 0, waiting: 0, completed: 0 };",
  "    alive.forEach(function (t) { if (counts[t.status] !== undefined) counts[t.status] += 1; });",
  "    FILTERS.forEach(function (f) {",
  "      var el = $(\"f-\" + f.key);",
  "      if (el) el.textContent = counts[f.key] || 0;",
  "      var btn = document.querySelector('[data-filter=\"' + f.key + '\"]');",
  "      if (btn) btn.className = \"chip-btn\" + (state.filter === f.key ? \" on\" : \"\");",
  "    });",
  "  }",
  "",
  "  function renderTasks(tasks, members) {",
  "    var byId = {};",
  "    members.forEach(function (m) { byId[m.memberId] = m.nickname; });",
  "",
  "    var alive = aliveTasks(tasks);",
  "    updateFilterCounts(alive);",
  "",
  "    var list = alive;",
  "    if (state.filter !== \"all\") {",
  "      list = list.filter(function (t) { return t.status === state.filter; });",
  "    }",
  "    var q = state.q.trim().toLowerCase();",
  "    if (q) {",
  "      list = list.filter(function (t) {",
  "        return [t.title, t.customerName, t.note, byId[t.owner] || \"\"].join(\" \").toLowerCase().indexOf(q) >= 0;",
  "      });",
  "    }",
  "",
  "    var pages = Math.max(1, Math.ceil(list.length / PAGE_SIZE));",
  "    if (state.page > pages) state.page = pages;",
  "    var start = (state.page - 1) * PAGE_SIZE;",
  "    var slice = list.slice(start, start + PAGE_SIZE);",
  "",
  "    $(\"task-count\").textContent = String(list.length);",
  "",
  "    if (!slice.length) {",
  "      $(\"tasks\").innerHTML = '<li class=\"empty\">'",
  "        + (list.length ? \"本页没有数据\" : (q || state.filter !== \"all\" ? \"没有符合条件的任务\" : \"暂无任务。成员在客户端新建后会同步到这里。\"))",
  "        + '</li>';",
  "    } else {",
  "      $(\"tasks\").innerHTML = slice.map(function (t) {",
  "        var sub = [t.customerName, byId[t.owner] || t.owner, t.dueAt ? \"到期 \" + t.dueAt : \"\"]",
  "          .filter(Boolean).map(esc).join(\" · \");",
  "        var label = STATUS[t.status] || t.status || \"\";",
  "        var chipClass = t.status === \"completed\" ? \"chip done\" : (t.status === \"in_progress\" ? \"chip on\" : \"chip\");",
  "        return '<li>'",
  "          + '<div class=\"row-main\">'",
  "          + '<span class=\"name\">' + esc(t.title || \"(无标题)\") + '</span>'",
  "          + '<span class=\"sub\">' + (sub || \"—\") + '</span>'",
  "          + '</div>'",
  "          + '<span class=\"' + chipClass + '\">' + esc(label) + '</span>'",
  "          + '<div class=\"actions\">'",
  "          + '<button class=\"btn danger\" data-act=\"del-task\" data-id=\"' + esc(t.serverId) + '\">删除</button>'",
  "          + '</div>'",
  "          + '</li>';",
  "      }).join(\"\");",
  "    }",
  "",
  "    var pager = $(\"pager\");",
  "    if (pager) {",
  "      pager.hidden = list.length <= PAGE_SIZE;",
  "      $(\"pager-text\").textContent = \"第 \" + state.page + \" / \" + pages + \" 页 · 共 \" + list.length + \" 条\";",
  "      $(\"prev\").disabled = state.page <= 1;",
  "      $(\"next\").disabled = state.page >= pages;",
  "    }",
  "  }",
  "",
  "  function renderAudit(entries) {",
  "    if (!entries || !entries.length) {",
  "      $(\"audit\").innerHTML = '<li class=\"empty\">暂无操作记录（登录、改名、删除等动作会记在这里）</li>';",
  "      return;",
  "    }",
  "    $(\"audit\").innerHTML = entries.map(function (e) {",
  "      var label = ACTION_TEXT[e.action] || e.action;",
  "      var extra = [fmtTime(e.ts), e.ip, e.target].filter(Boolean).join(\" · \");",
  "      return '<li>'",
  "        + '<div class=\"row-main\">'",
  "        + '<span class=\"name\">' + esc(label) + (e.result === \"denied\" ? ' <span class=\"chip\">被拒</span>' : \"\") + '</span>'",
  "        + '<span class=\"sub\">' + esc(extra) + '</span>'",
  "        + '</div>'",
  "        + '</li>';",
  "    }).join(\"\");",
  "  }",
  "",
  "  function showError(message) {",
  "    var text = \"加载失败：\" + (message || \"未知错误\");",
  "    $(\"rev\").textContent = \"-\";",
  "    $(\"member-count\").textContent = \"-\";",
  "    $(\"task-count\").textContent = \"-\";",
  "    $(\"members\").innerHTML = '<li class=\"empty\">' + esc(text) + '</li>';",
  "    $(\"tasks\").innerHTML = '<li class=\"empty\">' + esc(text) + '</li>';",
  "    toast(text, \"bad\");",
  "  }",
  "",
  "  function render(board) {",
  "    state.board = board;",
  "    var members = board.members || [];",
  "    var tasks = board.tasks || [];",
  "    $(\"rev\").textContent = board.rev;",
  "    $(\"member-count\").textContent = members.length;",
  "    renderMembers(members);",
  "    renderTasks(tasks, members);",
  "  }",
  "",
  "  /* ---------- 请求 ---------- */",
  "  function api(path, body) {",
  "    return fetch(\"/admin/api/\" + path, {",
  "      method: \"POST\",",
  "      headers: { \"content-type\": \"application/json\", \"x-csrf\": csrf },",
  "      body: JSON.stringify(body || {})",
  "    }).then(function (r) {",
  "      if (r.status === 401) { location.href = \"/admin\"; throw new Error(\"登录已过期\"); }",
  "      return r.json().then(function (j) {",
  "        if (!r.ok) throw new Error((j && j.error) || (\"HTTP \" + r.status));",
  "        return j;",
  "      });",
  "    });",
  "  }",
  "",
  "  function load() {",
  "    return fetch(\"/admin/api/board\", { headers: { \"x-csrf\": csrf } })",
  "      .then(function (r) {",
  "        if (r.status === 401) { location.href = \"/admin\"; return null; }",
  "        if (!r.ok) throw new Error(\"HTTP \" + r.status);",
  "        return r.json();",
  "      })",
  "      .then(function (b) { if (b) render(b); })",
  "      .catch(function (e) { showError(e && e.message ? e.message : String(e)); });",
  "  }",
  "",
  "  function loadAudit() {",
  "    return fetch(\"/admin/api/audit?limit=30\", { headers: { \"x-csrf\": csrf } })",
  "      .then(function (r) { return r.ok ? r.json() : { entries: [] }; })",
  "      .then(function (d) { renderAudit(d.entries); })",
  "      .catch(function () {});",
  "  }",
  "",
  "  /* ---------- 交互 ---------- */",
  "  document.addEventListener(\"click\", function (ev) {",
  "    var filterBtn = ev.target.closest ? ev.target.closest(\"button[data-filter]\") : null;",
  "    if (filterBtn) {",
  "      state.filter = filterBtn.getAttribute(\"data-filter\");",
  "      state.page = 1;",
  "      if (state.board) renderTasks(state.board.tasks || [], state.board.members || []);",
  "      return;",
  "    }",
  "",
  "    var btn = ev.target.closest ? ev.target.closest(\"button[data-act]\") : null;",
  "    if (!btn) return;",
  "    var act = btn.getAttribute(\"data-act\");",
  "    var id = btn.getAttribute(\"data-id\");",
  "    var board = state.board || { members: [], tasks: [] };",
  "",
  "    if (act === \"rename\") {",
  "      var m = board.members.filter(function (x) { return x.memberId === id; })[0] || {};",
  "      modal({",
  "        title: \"修改昵称\",",
  "        desc: \"改完立即生效，成员客户端下次同步即可看到。\",",
  "        input: true,",
  "        value: m.nickname || \"\",",
  "        placeholder: \"1-24 个字\",",
  "        okText: \"保存\"",
  "      }).then(function (name) {",
  "        if (!name) return;",
  "        api(\"member-rename\", { memberId: id, nickname: name })",
  "          .then(function () { toast(\"已改名\"); return load(); })",
  "          .catch(function (e) { toast(\"改名失败：\" + e.message, \"bad\"); });",
  "      });",
  "      return;",
  "    }",
  "",
  "    if (act === \"del-member\") {",
  "      var mm = board.members.filter(function (x) { return x.memberId === id; })[0] || {};",
  "      modal({",
  "        title: \"移除成员\",",
  "        desc: \"「\" + (mm.nickname || id) + \"」将从成员列表移除，其任务保留。对方若仍保留令牌，仍可继续同步。\",",
  "        okText: \"移除\",",
  "        danger: true",
  "      }).then(function (yes) {",
  "        if (!yes) return;",
  "        api(\"member-delete\", { memberId: id })",
  "          .then(function () { toast(\"已移除\"); return load(); })",
  "          .catch(function (e) { toast(\"移除失败：\" + e.message, \"bad\"); });",
  "      });",
  "      return;",
  "    }",
  "",
  "    if (act === \"del-task\") {",
  "      var t = (board.tasks || []).filter(function (x) { return x.serverId === id; })[0] || {};",
  "      modal({",
  "        title: \"删除任务\",",
  "        desc: \"「\" + (t.title || id) + \"」会写入删除标记，所有客户端下次同步后一起消失。\",",
  "        okText: \"删除\",",
  "        danger: true",
  "      }).then(function (yes) {",
  "        if (!yes) return;",
  "        api(\"task-delete\", { serverId: id })",
  "          .then(function () { toast(\"已删除\"); return load(); })",
  "          .catch(function (e) { toast(\"删除失败：\" + e.message, \"bad\"); });",
  "      });",
  "      return;",
  "    }",
  "  });",
  "",
  "  var prev = $(\"prev\");",
  "  if (prev) prev.addEventListener(\"click\", function () {",
  "    if (state.page > 1) { state.page -= 1; if (state.board) renderTasks(state.board.tasks || [], state.board.members || []); }",
  "  });",
  "  var next = $(\"next\");",
  "  if (next) next.addEventListener(\"click\", function () {",
  "    state.page += 1;",
  "    if (state.board) renderTasks(state.board.tasks || [], state.board.members || []);",
  "  });",
  "",
  "  var resetTasks = $(\"reset-tasks\");",
  "  if (resetTasks) resetTasks.addEventListener(\"click\", function () {",
  "    modal({",
  "      title: \"清空全部任务\",",
  "      desc: \"成员保留，任务全部写入删除标记。客户端同步后会一起清空。\",",
  "      okText: \"清空\",",
  "      danger: true",
  "    }).then(function (yes) {",
  "      if (!yes) return;",
  "      api(\"reset\", { scope: \"tasks\" })",
  "        .then(function () { toast(\"任务已清空\"); return load(); })",
  "        .catch(function (e) { toast(\"操作失败：\" + e.message, \"bad\"); });",
  "    });",
  "  });",
  "",
  "  var resetAll = $(\"reset-all\");",
  "  if (resetAll) resetAll.addEventListener(\"click\", function () {",
  "    modal({",
  "      title: \"重置整个团队\",",
  "      desc: \"成员和任务全部清空，rev 归零。所有人需要重新「加入团队」。此操作不可撤销。\",",
  "      okText: \"确认重置\",",
  "      danger: true",
  "    }).then(function (yes) {",
  "      if (!yes) return;",
  "      api(\"reset\", { scope: \"all\" })",
  "        .then(function () { toast(\"团队已重置\"); return load(); })",
  "        .catch(function (e) { toast(\"操作失败：\" + e.message, \"bad\"); });",
  "    });",
  "  });",
  "",
  "  var search = $(\"q\");",
  "  if (search) {",
  "    search.addEventListener(\"input\", function () {",
  "      state.q = search.value;",
  "      state.page = 1;",
  "      if (state.board) renderTasks(state.board.tasks || [], state.board.members || []);",
  "    });",
  "  }",
  "",
  "  document.addEventListener(\"visibilitychange\", function () {",
  "    if (!document.hidden && !state.modalOpen) { load(); loadAudit(); }",
  "  });",
  "",
  "  // 首次渲染筛选按钮",
  "  FILTERS.forEach(function (f) {",
  "    var el = $(\"f-\" + f.key);",
  "    if (el) el.textContent = \"0\";",
  "  });",
  "  load();",
  "  loadAudit();",
  "  setInterval(function () {",
  "    if (!state.modalOpen && !document.hidden) { load(); loadAudit(); }",
  "  }, 15000);",
  "})();"
].join("\n");

function panelPage(user) {
  return (
    "<!doctype html><html lang=\"zh-CN\"><head><meta charset=\"utf-8\">" +
    "<meta name=\"viewport\" content=\"width=device-width,initial-scale=1\">" +
    "<title>FreeportHub 团队管理</title><style>" + PAGE_STYLE + "</style></head><body>" +
    "<header class=\"bar\">" +
    "<div class=\"brand\"><span class=\"dot\"></span>FreeportHub<small>团队管理</small></div>" +
    "<div class=\"meta\"><span>rev <b id=\"rev\">-</b></span></div>" +
    "<form method=\"post\" action=\"/admin/logout\" style=\"margin:0\"><button class=\"btn\" type=\"submit\">退出</button></form>" +
    "</header>" +
    "<main>" +
    "<section class=\"card\">" +
    "<div class=\"card-head\"><h2>成员</h2><span class=\"count\" id=\"member-count\">-</span></div>" +
    "<ul class=\"list\" id=\"members\"></ul>" +
    "</section>" +
    "<section class=\"card\">" +
    "<div class=\"card-head\"><h2>任务</h2><span class=\"count\" id=\"task-count\">-</span>" +
    "<input class=\"search\" id=\"q\" type=\"search\" placeholder=\"搜索标题 / 客户 / 负责人\" aria-label=\"搜索任务\"></div>" +
    "<div class=\"filters\">" +
    "<button class=\"chip-btn on\" data-filter=\"all\">全部 <b id=\"f-all\">0</b></button>" +
    "<button class=\"chip-btn\" data-filter=\"pending\">待办 <b id=\"f-pending\">0</b></button>" +
    "<button class=\"chip-btn\" data-filter=\"in_progress\">进行中 <b id=\"f-in_progress\">0</b></button>" +
    "<button class=\"chip-btn\" data-filter=\"waiting\">等待中 <b id=\"f-waiting\">0</b></button>" +
    "<button class=\"chip-btn\" data-filter=\"completed\">已完成 <b id=\"f-completed\">0</b></button>" +
    "</div>" +
    "<ul class=\"list\" id=\"tasks\"></ul>" +
    "<div class=\"pager\" id=\"pager\" hidden>" +
    "<button class=\"btn\" id=\"prev\">上一页</button><span id=\"pager-text\"></span>" +
    "<button class=\"btn\" id=\"next\">下一页</button>" +
    "</div>" +
    "</section>" +
    "<details class=\"danger-box\">" +
    "<summary>危险操作</summary>" +
    "<div class=\"danger-body\">" +
    "<button class=\"btn danger\" id=\"reset-tasks\">清空全部任务（保留成员）</button>" +
    "<button class=\"btn danger\" id=\"reset-all\">重置整个团队（成员+任务）</button>" +
    "<details class=\"danger-box\">" +
    "<summary>最近操作（最近 30 条）</summary>" +
    "<ul class=\"list\" id=\"audit\"></ul>" +
    "</details>" +
    "</div></details>" +
    "<p class=\"sub\" style=\"margin:14px 4px;color:var(--faint)\">以 " + user + " 登录 · 每 15 秒自动刷新 · 令牌与后台口令互不相同</p>" +
    "</main>" +
    "<div class=\"overlay\" id=\"overlay\" hidden>" +
    "<div class=\"modal\" role=\"dialog\" aria-modal=\"true\" aria-labelledby=\"m-title\">" +
    "<h3 id=\"m-title\"></h3><p id=\"m-desc\"></p>" +
    "<input id=\"m-input\" type=\"text\" hidden>" +
    "<p class=\"err\" id=\"m-err\" hidden></p>" +
    "<div class=\"modal-actions\"><button class=\"btn\" id=\"m-cancel\">取消</button>" +
    "<button class=\"btn primary\" id=\"m-ok\">确定</button></div>" +
    "</div></div>" +
    "<div class=\"toast\" id=\"toast\"></div>" +
    "<script>" + PANEL_JS + "</script></body></html>"
  );
}

function handle(req, res, ctx) {
  const url = ctx.url;
  if (!enabled()) return sendJson(res, 404, { error: "接口不存在" });

  const path = url.pathname;
  const current = session(req);

  if (req.method === "GET" && path === "/admin") {
    return html(res, 200, current ? panelPage(current.user) : loginPage(""));
  }

  if (req.method === "POST" && path === "/admin/login") {
    return readForm(req).then(function (form) {
      const ip = clientIp(req);
      if (loginBlocked(ip)) return html(res, 429, loginPage("尝试过于频繁，请稍后再试"));
      const okUser = eq(String(form.user || ""), ADMIN_USER);
      const okPass = eq(String(form.password || ""), ADMIN_PASSWORD);
      if (!okUser || !okPass) {
        noteFailure(ip);
        audit(ctx, req, String(form.user || "").slice(0, 32), "login-fail", "", "denied");
        return html(res, 401, loginPage("用户名或密码不正确"));
      }
      attempts.delete(ip);
      audit(ctx, req, ADMIN_USER, "login", "", "ok");
      pruneSessions();
      const csrfToken = crypto.randomBytes(16).toString("hex");
      const sid = crypto.randomBytes(12).toString("hex");
      const exp = Date.now() + TTL_MS;
      sessions.set(sid, exp);
      const payload = ADMIN_USER + "|" + exp + "|" + csrfToken + "|" + sid;
      const value = payload + "|" + sign(payload);
      return redirect(res, "/admin", {
        "Set-Cookie": [
          cookie(COOKIE, value, req, "HttpOnly"),
          cookie(CSRF_COOKIE, csrfToken, req),
        ],
      });
    }).catch(function () {
      return html(res, 400, loginPage("登录请求格式不正确"));
    });
  }

  if (req.method === "POST" && path === "/admin/logout") {
    if (current && current.sid) sessions.delete(current.sid);
    if (current) audit(ctx, req, current.user, "logout", "", "ok");
    return redirect(res, "/admin", {
      "Set-Cookie": [
        cookie(COOKIE, "", req, "HttpOnly; Max-Age=0"),
        cookie(CSRF_COOKIE, "", req, "Max-Age=0"),
      ],
    });
  }

  if (path.indexOf("/admin/api/") === 0) {
    if (!current) return sendJson(res, 401, { error: "未授权" });
    if (req.method === "POST") {
      const header = String(req.headers["x-csrf"] || "");
      if (!eq(header, current.csrf)) return sendJson(res, 403, { error: "CSRF 校验失败，请刷新页面" });
    }
    return handleApi(req, res, ctx, path, current);
  }

  return sendJson(res, 404, { error: "接口不存在" });
}

function handleApi(req, res, ctx, path, session) {
  const boardView = function (board) {
    return {
      rev: board.rev,
      members: Object.values(board.members),
      tasks: Object.values(board.tasks),
    };
  };

  if (req.method === "GET" && path === "/admin/api/board") {
    const board = ctx.loadBoard();
    return sendJson(res, 200, boardView(board));
  }

  if (req.method === "GET" && path === "/admin/api/audit") {
    const raw = Number(ctx.url.searchParams.get("limit") || "50");
    const limit = Number.isFinite(raw) ? Math.min(Math.max(Math.floor(raw), 1), 300) : 50;
    return sendJson(res, 200, { entries: readAudit(ctx, limit) });
  }

  if (req.method !== "POST") return sendJson(res, 404, { error: "接口不存在" });

  return ctx.readBody(req).then(function (body) {
    return ctx.withWrite(function () {
      const board = ctx.loadBoard();

      if (path === "/admin/api/member-delete") {
        const id = String(body.memberId || "");
        if (!ownProp(board.members, id)) return sendJson(res, 404, { error: "成员不存在" });
        delete board.members[id];
        ctx.saveBoard(board);
        audit(ctx, req, session.user, "member-delete", id, "ok");
        return sendJson(res, 200, { ok: true });
      }

      if (path === "/admin/api/member-rename") {
        const id = String(body.memberId || "");
        const nickname = String(body.nickname || "")
          .replace(/[\x00-\x1f\x7f]/g, "")
          .trim()
          .slice(0, 24);
        if (!ownProp(board.members, id)) return sendJson(res, 404, { error: "成员不存在" });
        if (!nickname) return sendJson(res, 400, { error: "昵称不能为空" });
        board.members[id] = Object.assign({}, board.members[id], { nickname: nickname });
        ctx.saveBoard(board);
        audit(ctx, req, session.user, "member-rename", id + " -> " + nickname, "ok");
        return sendJson(res, 200, { ok: true });
      }

      if (path === "/admin/api/task-delete") {
        const serverId = String(body.serverId || "");
        const existing = ownProp(board.tasks, serverId) ? board.tasks[serverId] : null;
        if (!existing || existing.deleted) return sendJson(res, 404, { error: "任务不存在或已删除" });
        board.rev += 1;
        board.tasks[serverId] = Object.assign({}, existing, {
          deleted: true,
          rev: board.rev,
          updatedAt: new Date().toISOString(),
        });
        ctx.saveBoard(board);
        audit(ctx, req, session.user, "task-delete", existing.title || serverId, "ok");
        return sendJson(res, 200, { ok: true, rev: board.rev });
      }

      if (path === "/admin/api/reset") {
        const scope = String(body.scope || "tasks");
        if (scope === "all") {
          const fresh = { rev: 0, members: {}, tasks: {} };
          ctx.saveBoard(fresh);
          audit(ctx, req, session.user, "reset-all", "", "ok");
          return sendJson(res, 200, { ok: true, rev: 0 });
        }
        const now = new Date().toISOString();
        for (const key of Object.keys(board.tasks)) {
          if (board.tasks[key].deleted) continue;
          board.rev += 1;
          board.tasks[key] = Object.assign({}, board.tasks[key], {
            deleted: true,
            rev: board.rev,
            updatedAt: now,
          });
        }
        ctx.saveBoard(board);
        audit(ctx, req, session.user, "reset-tasks", "", "ok");
        return sendJson(res, 200, { ok: true, rev: board.rev });
      }

      return sendJson(res, 404, { error: "接口不存在" });
    });
  }).catch(function (err) {
    // 请求体过大 / JSON 非法 / 客户端中断：一律回结构化错误，绝不让 Promise 拒绝逃逸
    const status = err && typeof err.status === "number" ? err.status : 400;
    const message = err && err.message ? String(err.message) : "请求处理失败";
    if (!res.writableEnded && !res.destroyed) sendJson(res, status, { error: message });
  });
}

module.exports = { enabled: enabled, handle: handle };
