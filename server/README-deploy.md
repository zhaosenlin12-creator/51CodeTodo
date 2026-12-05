# FreeportHub 同步服务端 · 宝塔部署说明

零依赖（只用 Node.js 内置模块），**不需要 npm install、不需要编译**。推荐宝塔面板 Node 项目 + PM2 常驻。

> 客户端安全限制：只允许 `https://` 地址，或本机回环 `http://127.0.0.1` / `http://localhost` 联调；**公网直连 `http://IP:端口` 会被客户端拒绝**，所以公网必须走下面第四节的域名 + HTTPS 反向代理。

## 一、环境要求
- 服务器已装宝塔面板；
- Node.js ≥ 18（宝塔「软件商店」安装 Node.js 版本管理器，装一个 18/20/22 即可）；
- 端口：默认 **3170**。约定使用 ≥3100 的端口（避开服务器上已占用的 3000 等常见端口），也可在配置里改成其他空闲端口；走反向代理时对外只需放行 80/443，3170 仅本机回环使用、不必对公网开放。
- 环境变量一览：

| 变量 | 默认 | 说明 |
| --- | --- | --- |
| `PORT` | `3170` | 监听端口，1–65535 整数 |
| `HOST` | `0.0.0.0` | 走 Nginx 反代建议设为 `127.0.0.1`，只监听回环 |
| `ACCESS_TOKEN` | 空（开放） | 访问令牌；**公网必须设置** |
| `DATA_DIR` | `./data` | board.json 所在目录，一般不改 |

## 二、上传与启动（PM2）
1. 把整个 `server/` 目录上传到服务器，例如 `/www/wwwroot/freeporthub-sync/`（不要上传 `data/`、`node_modules/`、日志文件；`data/` 首次启动会自动创建）。
2. 宝塔「终端」进入目录：
   ```bash
   cd /www/wwwroot/freeporthub-sync
   ```
3. 设置强访问令牌，防止任何人读写。两种启动方式二选一：

   **方式 A：ecosystem 配置常驻（推荐）**
   编辑自带的 `ecosystem.config.js`，把 `ACCESS_TOKEN` 占位符换成自己的强随机令牌，按需改 `PORT`、`HOST`，然后：
   ```bash
   pm2 start ecosystem.config.js
   pm2 save
   ```

   **方式 B：前台临时验证（关窗即停）**
   ```bash
   ACCESS_TOKEN=换成你自己的强密码 PORT=3170 HOST=127.0.0.1 node index.js
   ```

4. 开机自启（首次部署执行一次）：`pm2 startup`，按它给出的命令复制执行，再 `pm2 save`。
5. 查看日志：`pm2 logs freeporthub-sync`；重启：`pm2 restart freeporthub-sync`。

> **令牌强度**：建议 16 位以上随机串，可用 `openssl rand -base64 24` 生成；客户端与服务端必须完全一致。**不设置 `ACCESS_TOKEN` 则任何人都能读写，公网绝对不要这样跑。** 令牌优先通过请求头 `x-access-token` 传递；`?token=` 查询参数会留在 Nginx/服务器访问日志里，仅用于联调，不要在公网日常使用。

## 二·补、同一台服务器部署第二个团队（一个实例 = 一个团队）

服务端**一个实例只存一块板子**（`data/board.json`），没有“团队/空间”概念，所以**换团队就要换一个实例**：不用再买服务器，在原来那台机器上另起一个进程即可。

1. 复制一份代码目录，避免和第一个团队共用：
   ```bash
   cp -r /www/wwwroot/freeporthub-sync /www/wwwroot/freeporthub-sync-team2
   cd /www/wwwroot/freeporthub-sync-team2
   rm -rf data           # 千万别把第一个团队的数据带过去
   ```
2. 改 `ecosystem.config.js`，第二个团队的必改项：
   ```js
   name: "freeporthub-sync-team2",
   env: {
     HOST: "127.0.0.1",
     PORT: "3171",                    // 不能和第一个团队（3170）撞
     ACCESS_TOKEN: "新的强随机令牌",   // 各团队令牌必须不同
     DATA_DIR: "./data",              // 相对本目录，天然隔离
   }
   ```
   启动：`pm2 start ecosystem.config.js && pm2 save`。
3. 宝塔新建一个站点（例如 `team2.example.com`），反向代理到 `http://127.0.0.1:3171`，申请 SSL 并强制 HTTPS。
4. 客户端「设置 → 团队同步」填：服务器地址 `https://team2.example.com`、令牌（= 第二个实例的 `ACCESS_TOKEN`）、昵称 → 点「加入团队」。
5. 验证：`curl -H "x-access-token: 新令牌" https://team2.example.com/health` 返回 `{"ok":true,"rev":0}`。

要点：
- **数据隔离**靠端口 + 目录 + 令牌三样，任何一样复用都可能串数据；
- 一个团队一个域名/子域名是最省心的，域名不够可以一个域名不同子路径反代（`/team2/` → 3171），但客户端地址要带这段路径，容易填错，不推荐；
- 同一团队多人使用：所有人填**同一个地址 + 同一个令牌**，各自填自己的昵称；同一昵称重复加入会回到同一个成员身份，不要两人共用一个昵称。

## 三、本机验证
```bash
curl http://127.0.0.1:3170/health
# 带令牌：curl -H "x-access-token: 你的密码" http://127.0.0.1:3170/health
```
返回 `{"ok":true,"rev":0}` 即正常；设置了令牌时漏填/错填返回 `401`。

## 四、宝塔站点 + HTTPS（公网唯一推荐方式）
1. 准备一个解析到本机服务器的域名；宝塔「网站」→ 添加站点（纯静态即可，不用建 PHP/数据库）。
2. 站点设置 →「反向代理」→ 添加：
   - 代理名称：`freeporthub`
   - 目标 URL：`http://127.0.0.1:3170`
   - 发送域名：`$host`
3. 站点设置 →「SSL」→ Let's Encrypt 申请证书（宝塔通常自动续签），开启「强制 HTTPS」。
4. 安全组/宝塔防火墙只放行 80/443；3170 不对公网开放，配合 `HOST=127.0.0.1` 双保险。

参考的 Nginx 片段（宝塔界面配置等价，仅供理解）：
```nginx
location / {
    proxy_pass http://127.0.0.1:3170;
    proxy_set_header Host $host;
    proxy_set_header X-Real-IP $remote_addr;
}
```

## 五、客户端填写（设置页 → 团队同步）
| 设置项 | 填什么 |
| --- | --- |
| 服务器地址 | `https://你的域名`（不带路径；反代到 443 免写端口，非标准端口再补 `:端口`） |
| 访问令牌 | 与服务端 `ACCESS_TOKEN` 完全一致 |
| 昵称 | 自己的显示名（1–24 字），填好点「加入团队」拿到成员身份 |
| 同步开关 | 开启后每 30 秒自动推送/拉取，也可点「立即同步」手动触发 |

本机联调：服务端 `node index.js` 起在 127.0.0.1:3170，客户端地址填 `http://127.0.0.1:3170`（仅此一种 http 被允许）。

## 六、数据与备份
- 全部团队数据在 `data/board.json`（单文件、临时文件 + rename 原子写入，崩溃不写坏）。
- 备份：宝塔「计划任务」每天把 `board.json` 复制/打包到其他目录（或异地），按日期保留多份历史；复制瞬间服务端正在写也不会拷到半截文件（原子 rename）。
- 恢复：停掉 PM2（`pm2 stop freeporthub-sync`），用备份覆盖 `data/board.json`，再 `pm2 start`。
- 注意：`board.json` 损坏时服务端会返回 500 并拒绝用空板覆盖，避免把现有数据静默冲掉；此时用备份恢复，不要直接删文件。

## 六·补、管理后台（/admin）

服务端自带一个零依赖的网页后台，和同步接口同域名同端口，**Nginx 反代不用改配置**。

### 开启

在 `ecosystem.config.js` 的 `env` 里加两行（或改已有值），然后重启：

```js
ADMIN_USER: "admin",
ADMIN_PASSWORD: "换成你自己的强密码",
```

```bash
pm2 delete freeporthub-sync-xxx
pm2 start ecosystem.config.js
pm2 save
```

> `ADMIN_PASSWORD` 留空时后台整体关闭（访问 `/admin` 返回 404），默认就是关闭状态。

### 访问

`https://你的域名/admin` → 输入上面配置的用户名/密码。

能做的事：
- **成员**：改名、移除（移除后其任务仍保留，只是不再出现在成员列表）
- **任务**：单条删除（写墓碑，所有客户端下次同步一起删）、或一键清空全部任务（保留成员）
- **重置团队**：成员 + 任务全清、rev 归零（用于上线前清测试数据）

### 安全说明

- 后台口令与团队 `ACCESS_TOKEN` **完全独立**，页面/接口都不会回显令牌；
- 会话 Cookie 为 `HttpOnly + SameSite=Strict + HMAC 签名`，8 小时过期；写操作要求 `x-csrf` 头（双提交校验），防跨站伪造；
- 登录按 IP 限速：5 分钟内 6 次失败后返回 429；
- 后台如果是**给客户用**（IP 会变），不要加 IP 白名单；改为在 Nginx 给 `location = /admin/login` 加 `limit_req`（与 IP 无关的限速）。仅当后台只由固定办公 IP 使用时，才考虑：
  ```nginx
  location /admin {
      allow 你的固定IP;
      deny all;
      proxy_pass http://127.0.0.1:3171;
      proxy_set_header Host $host;
  }
  ```

### 注意

- 「清空任务」写的是墓碑，客户端同步后本地也会删；但**客户端本地还留着、且从未同步过的任务**，会在下次同步被重新推上来（服务端无法分辨），需要在那台设备上删掉；
- 「重置团队」后所有人需要重新「加入团队」（成员记录没了）；
- 后台改的是 `data/board.json`，与客户端推送走同一套 `updatedAt + rev` 合并规则，不会出现互相覆盖。

## 七、接口速查
所有接口在设置了 `ACCESS_TOKEN` 后都要鉴权（含 GET），带头 `x-access-token: 令牌`，或 URL 加 `?token=`（仅联调）。

| 方法 | 路径 | 请求体 | 返回 |
| --- | --- | --- | --- |
| GET | `/health` | — | `{ok:true, rev}` |
| POST | `/join` | `{nickname}` | `{memberId, nickname, joinedAt}`（同昵称重复加入返回已有成员） |
| GET | `/members` | — | `{members:[...]}` 成员列表 |
| GET | `/board?since=N` | — | `{rev, members, tasks[]}`，N 为上次收到的 rev，增量拉取 |
| POST | `/push` | `{memberId, changes[]}` | `{rev, accepted, rejected}` |

`change` 两种形态：
- `{op:"upsert", task:{serverId, title, note, customerName, status, assignee, owner, dueAt, updatedAt, rev}}`
- `{op:"delete", serverId, updatedAt}`（删除写墓碑，不物理移除）

合并规则：按 `updatedAt` 比较，更旧的更新不覆盖；同刻以 `rev` 大者为准（最后写入胜出）。

状态码：`200` 成功；`400` 参数/JSON 非法；`401` 未授权；`404` 接口不存在；`413` 请求体超过 1MB；`500` 服务端错误（如数据文件损坏）。
