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
  ":root{color-scheme:light dark}",
  "*{box-sizing:border-box}",
  "body{margin:0;font:14px/1.6 -apple-system,'Segoe UI','Microsoft YaHei',sans-serif;background:#f6f7f9;color:#1b1f24}",
  "@media (prefers-color-scheme:dark){body{background:#14171b;color:#e6e9ee}}",
  "header{display:flex;align-items:center;gap:12px;padding:14px 20px;border-bottom:1px solid rgba(128,128,128,.25)}",
  "header h1{font-size:16px;margin:0;flex:1}",
  "main{padding:16px 20px 60px;max-width:1100px;margin:0 auto}",
  "section{margin-bottom:22px;border:1px solid rgba(128,128,128,.25);border-radius:10px;overflow:hidden}",
  "section > h2{font-size:13px;margin:0;padding:10px 14px;background:rgba(128,128,128,.10);font-weight:600}",
  "table{width:100%;border-collapse:collapse;font-size:13px}",
  "th,td{text-align:left;padding:8px 12px;border-top:1px solid rgba(128,128,128,.18);vertical-align:top}",
  "th{font-weight:600;color:#6b7280;font-size:12px;white-space:nowrap}",
  "@media (prefers-color-scheme:dark){th{color:#9aa4b2}}",
  ".muted{color:#8b95a3;font-size:12px}",
  "button{font:inherit;padding:5px 10px;border-radius:7px;border:1px solid rgba(128,128,128,.4);background:transparent;color:inherit;cursor:pointer}",
  "button:hover{background:rgba(128,128,128,.12)}",
  "button.danger{border-color:#d9534f;color:#d9534f}",
  "button.primary{background:#2f6feb;border-color:#2f6feb;color:#fff}",
  "button.primary:hover{background:#265dc7}",
  "input{font:inherit;padding:6px 9px;border-radius:7px;border:1px solid rgba(128,128,128,.4);background:transparent;color:inherit}",
  "form.login{max-width:340px;margin:12vh auto;padding:24px;border:1px solid rgba(128,128,128,.25);border-radius:12px;background:rgba(255,255,255,.6)}",
  "@media (prefers-color-scheme:dark){form.login{background:rgba(255,255,255,.04)}}",
  "form.login label{display:block;margin:12px 0 6px;font-size:12px;color:#6b7280}",
  "form.login input{width:100%}",
  "form.login button{width:100%;margin-top:18px;padding:10px}",
  ".err{color:#d9534f;margin-top:12px;font-size:13px}",
  ".row{display:flex;gap:8px;align-items:center;flex-wrap:wrap}",
].join("\n");

function loginPage(message) {
  return (
    "<!doctype html><html lang=\"zh-CN\"><head><meta charset=\"utf-8\">" +
    "<meta name=\"viewport\" content=\"width=device-width,initial-scale=1\">" +
    "<title>FreeportHub 团队管理</title><style>" + PAGE_STYLE + "</style></head><body>" +
    "<form class=\"login\" method=\"post\" action=\"/admin/login\">" +
    "<h1 style=\"font-size:16px;margin:0 0 4px\">FreeportHub 团队管理</h1>" +
    "<p class=\"muted\" style=\"margin:0\">输入管理账号登录</p>" +
    "<label>用户名</label><input name=\"user\" autocomplete=\"username\" required>" +
    "<label>密码</label><input name=\"password\" type=\"password\" autocomplete=\"current-password\" required>" +
    "<button class=\"primary\" type=\"submit\">登录</button>" +
    (message ? "<p class=\"err\">" + message + "</p>" : "") +
    "</form></body></html>"
  );
}

const PANEL_JS = [
  "var csrf = document.cookie.split('; ').find(function(p){return p.indexOf('ph_csrf=')===0;});",
  "csrf = csrf ? decodeURIComponent(csrf.slice(8)) : '';",
  "function api(path, body){",
  "  return fetch('/admin/api/' + path, {method:'POST', headers:{'content-type':'application/json','x-csrf':csrf}, body: JSON.stringify(body || {})})",
  "    .then(function(r){ return r.json().then(function(j){ if(!r.ok) throw new Error(j.error || ('HTTP ' + r.status)); return j; }); });",
  "}",
  "function esc(v){ return String(v == null ? '' : v).replace(/[&<>\"]/g, function(c){ return {'&':'&amp;','<':'&lt;','>':'&gt;','\"':'&quot;'}[c]; }); }",
  "function render(board){",
  "  var members = board.members || [], tasks = (board.tasks || []).filter(function(t){ return !t.deleted; });",
  "  var byId = {}; members.forEach(function(m){ byId[m.memberId] = m.nickname; });",
  "  document.getElementById('rev').textContent = board.rev;",
  "  document.getElementById('mcount').textContent = members.length;",
  "  document.getElementById('tcount').textContent = tasks.length;",
  "  var mh = members.map(function(m){",
  "    return '<tr><td>' + esc(m.nickname) + '</td><td class=\"muted\">' + esc(m.memberId) + '</td><td class=\"muted\">' + esc((m.joinedAt||'').replace('T',' ').slice(0,19)) + '</td>' +",
  "      '<td><div class=\"row\"><button data-act=\"rename\" data-id=\"' + esc(m.memberId) + '\" data-name=\"' + esc(m.nickname) + '\">改名</button>' +",
  "      '<button class=\"danger\" data-act=\"del-member\" data-id=\"' + esc(m.memberId) + '\" data-name=\"' + esc(m.nickname) + '\">移除</button></div></td></tr>';",
  "  }).join('') || '<tr><td colspan=\"4\" class=\"muted\">暂无成员</td></tr>';",
  "  document.getElementById('members').innerHTML = mh;",
  "  var th = tasks.map(function(t){",
  "    return '<tr><td>' + esc(t.title || '(无标题)') + '<div class=\"muted\">' + esc(t.customerName || '') + '</div></td>' +",
  "      '<td class=\"muted\">' + esc(t.status || '') + '</td><td class=\"muted\">' + esc(byId[t.owner] || (t.owner || '')) + '</td>' +",
  "      '<td class=\"muted\">' + esc(t.dueAt || '') + '</td>' +",
  "      '<td><button class=\"danger\" data-act=\"del-task\" data-id=\"' + esc(t.serverId) + '\" data-name=\"' + esc(t.title || '') + '\">删除</button></td></tr>';",
  "  }).join('') || '<tr><td colspan=\"5\" class=\"muted\">暂无任务</td></tr>';",
  "  document.getElementById('tasks').innerHTML = th;",
  "}",
  "function renderAudit(list){",
  "  var rows = (list || []).map(function(e){",
  "    return '<tr><td class=\"muted\">' + esc((e.ts || '').replace('T',' ').slice(0,19)) + '</td>' +",
  "      '<td class=\"muted\">' + esc(e.ip) + '</td><td class=\"muted\">' + esc(e.user) + '</td>' +",
  "      '<td>' + esc(e.action) + '</td><td class=\"muted\">' + esc(e.target) + '</td>' +",
  "      '<td class=\"muted\">' + esc(e.result) + '</td></tr>';",
  "  }).join('') || '<tr><td colspan=\"6\" class=\"muted\">暂无记录</td></tr>';",
  "  document.getElementById('audit').innerHTML = rows;",
  "}",
  "function loadAudit(){",
  "  fetch('/admin/api/audit?limit=50', {headers:{'x-csrf':csrf}}).then(function(r){ return r.ok ? r.json() : {entries:[]}; })",
  "    .then(function(d){ renderAudit(d.entries); }).catch(function(){});",
  "}",
  "function load(){",
  "  fetch('/admin/api/board', {headers:{'x-csrf':csrf}}).then(function(r){",
  "    if (r.status === 401) { location.href = '/admin'; return null; }",
  "    return r.json();",
  "  }).then(function(b){ if (b) { render(b); loadAudit(); } }).catch(function(e){ alert('加载失败：' + e.message); });",
  "}",
  "document.addEventListener('click', function(ev){",
  "  var btn = ev.target.closest('button[data-act]');",
  "  if (!btn) return;",
  "  var act = btn.getAttribute('data-act'), id = btn.getAttribute('data-id'), name = btn.getAttribute('data-name');",
  "  if (act === 'rename') {",
  "    var next = prompt('新的昵称（1-24 字）', name);",
  "    if (!next) return;",
  "    api('member-rename', {memberId:id, nickname:next}).then(load).catch(function(e){ alert('改名失败：' + e.message); });",
  "    return;",
  "  }",
  "  if (act === 'del-member') {",
  "    if (!confirm('移除成员「' + name + '」？他的任务会保留，但不再出现在成员列表。')) return;",
  "    api('member-delete', {memberId:id}).then(load).catch(function(e){ alert('移除失败：' + e.message); });",
  "    return;",
  "  }",
  "  if (act === 'del-task') {",
  "    if (!confirm('删除任务「' + name + '」？所有客户端下次同步会一起删掉。')) return;",
  "    api('task-delete', {serverId:id}).then(load).catch(function(e){ alert('删除失败：' + e.message); });",
  "    return;",
  "  }",
  "});",
  "document.getElementById('reset-tasks').addEventListener('click', function(){",
  "  if (!confirm('清空全部任务（保留成员）？此操作会写入墓碑，所有客户端同步后一起清空。')) return;",
  "  api('reset', {scope:'tasks'}).then(load).catch(function(e){ alert('操作失败：' + e.message); });",
  "});",
  "document.getElementById('reset-all').addEventListener('click', function(){",
  "  if (!confirm('重置整个团队（成员 + 任务全部清空，rev 归零）？确定要这么做吗？')) return;",
  "  api('reset', {scope:'all'}).then(load).catch(function(e){ alert('操作失败：' + e.message); });",
  "});",
  "load();",
  "setInterval(load, 15000);",
].join("\n");

function panelPage(user) {
  return (
    "<!doctype html><html lang=\"zh-CN\"><head><meta charset=\"utf-8\">" +
    "<meta name=\"viewport\" content=\"width=device-width,initial-scale=1\">" +
    "<title>FreeportHub 团队管理</title><style>" + PAGE_STYLE + "</style></head><body>" +
    "<header><h1>FreeportHub 团队管理</h1>" +
    "<span class=\"muted\">当前 rev <b id=\"rev\">-</b> · 成员 <b id=\"mcount\">-</b> · 任务 <b id=\"tcount\">-</b></span>" +
    "<form method=\"post\" action=\"/admin/logout\"><button type=\"submit\">退出登录</button></form></header>" +
    "<main>" +
    "<section><h2>成员</h2><table><thead><tr><th>昵称</th><th>成员 ID</th><th>加入时间</th><th>操作</th></tr></thead><tbody id=\"members\"></tbody></table></section>" +
    "<section><h2>任务</h2><table><thead><tr><th>标题 / 客户</th><th>状态</th><th>负责人</th><th>到期</th><th>操作</th></tr></thead><tbody id=\"tasks\"></tbody></table></section>" +
    "<section><h2>最近操作（审计）</h2><table><thead><tr><th>时间</th><th>来源 IP</th><th>账号</th><th>动作</th><th>对象</th><th>结果</th></tr></thead><tbody id=\"audit\"></tbody></table></section>" +
    "<section><h2>危险操作</h2><div style=\"padding:14px\" class=\"row\">" +
    "<button id=\"reset-tasks\" class=\"danger\">清空全部任务（保留成员）</button>" +
    "<button id=\"reset-all\" class=\"danger\">重置整个团队（成员+任务）</button>" +
    "</div></section>" +
    "<p class=\"muted\">以 " + user + " 身份登录 · 页面每 15 秒自动刷新 · 令牌与后台口令互不相同</p>" +
    "</main><script>" + PANEL_JS + "</script></body></html>"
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
