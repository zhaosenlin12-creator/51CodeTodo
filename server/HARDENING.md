# FreeportHub 同步服务 · 加固手册（非 root 运行 + 每日备份）

本手册对应两件事，都是**服务器操作**，按顺序执行即可；每一步都给了验证命令和回滚方式。

---

## 一、把同步服务改成非 root 用户运行

现状：`pm2-root` 以 root 跑所有 Node 服务 → 一旦同步服务被拿到 RCE，等于整机沦陷。
目标：新建受限用户 `fphub`，只跑 `freeporthub-sync-*` 这一个应用；其它应用（51codetodo-sync、competition、游戏那套）保持原样不动。

> 为什么值得做：这是唯一对外暴露（有公网域名）的 Node 服务，权限面缩小后，即使被攻破也只能读写它自己目录里的文件。

### 1. 建用户

```bash
id fphub >/dev/null 2>&1 || useradd -r -m -s /bin/bash fphub
id fphub
```

### 2. 目录归属交给 fphub

```bash
cd /www/wwwroot/freeport.codebn.cn
chown -R fphub:fphub /www/wwwroot/freeport.codebn.cn
ls -ld . data
```

### 3. 先停掉 root 下的这个应用（其它应用不要动）

```bash
pm2 delete freeporthub-sync-freeport
pm2 save
pm2 list          # 只剩 51codetodo-sync / competition / pm2-logrotate
```

### 4. 用 fphub 身份启动

```bash
su - fphub
export PATH=/www/server/nodejs/v20.19.6/bin:$PATH
cd /www/wwwroot/freeport.codebn.cn
node -v                                  # 必须是 v20.19.6
pm2 start ecosystem.config.js
pm2 list
pm2 save
```

### 5. 装开机自启（fphub 自己的服务）

`pm2 startup` 会打印一行，复制到 **root** 身份执行（`su` 退出后）：

```bash
pm2 startup
# 例：
# sudo env PATH=$PATH:/www/server/nodejs/v20.19.6/bin /www/server/nodejs/v20.19.6/lib/node_modules/pm2/bin/pm2 startup systemd -u fphub --hp /home/fphub
```

执行完回到 fphub：

```bash
pm2 save
exit
systemctl is-enabled pm2-fphub      # enabled
```

### 6. 验证

```bash
curl -s -H "x-access-token: 你的令牌" https://freeport.codebn.cn/health    # {"ok":true,...}
su - fphub -c 'export PATH=/www/server/nodejs/v20.19.6/bin:$PATH; pm2 list'
ps -o user=,cmd= -C node | grep freeporthub                               # 属主应为 fphub
```

### 7. 回滚（出问题 30 秒恢复）

```bash
su - fphub -c 'export PATH=/www/server/nodejs/v20.19.6/bin:$PATH; pm2 delete freeporthub-sync-freeport; pm2 save'
cd /www/wwwroot/freeport.codebn.cn && pm2 start ecosystem.config.js && pm2 save
```

### 8. 日常注意

- 以后用宝塔「文件」上传/编辑这个目录后，文件属主会变成 `www`。跑一次修复即可：
  ```bash
  chown -R fphub:fphub /www/wwwroot/freeport.codebn.cn
  ```
- 改 `ecosystem.config.js` 后同样要 `pm2 delete` + `pm2 start ecosystem.config.js` + `pm2 save`（在 fphub 身份下）。

---

## 二、每日自动备份（本地 + 异地）

数据只有 `data/board.json` 一个文件，备份极轻。

### 1. 本地备份脚本

仓库自带 `scripts/backup-board.sh`，上传到服务器（或直接复制下面的内容建一个）：

```bash
mkdir -p /www/scripts
cat > /www/scripts/backup-board.sh <<'EOF'
#!/bin/sh
set -e
SRC_DIR=${1:-/www/wwwroot/freeport.codebn.cn}
DST_DIR=${2:-/www/backup/freeporthub}
KEEP_DAYS=${3:-14}
mkdir -p "$DST_DIR"
STAMP=$(date +%Y%m%d-%H%M%S)
if [ -f "$SRC_DIR/data/board.json" ]; then
  tar czf "$DST_DIR/board-$STAMP.tar.gz" -C "$SRC_DIR" data/board.json data/audit.log 2>/dev/null \
    || tar czf "$DST_DIR/board-$STAMP.tar.gz" -C "$SRC_DIR" data/board.json
  echo "backup ok: $DST_DIR/board-$STAMP.tar.gz"
else
  echo "skip: $SRC_DIR/data/board.json not found"
fi
find "$DST_DIR" -name 'board-*.tar.gz' -mtime +$KEEP_DAYS -delete
EOF
chmod 750 /www/scripts/backup-board.sh
```

手动跑一次确认：

```bash
/www/scripts/backup-board.sh
ls -lh /www/backup/freeporthub | tail -3
```

### 2. 挂到宝塔计划任务

宝塔 → 计划任务 → 添加任务：

- 任务类型：Shell 脚本
- 任务名称：`freeporthub-backup`
- 执行周期：每天 03:10
- 脚本内容：
  ```bash
  /www/scripts/backup-board.sh >> /www/backup/freeporthub/cron.log 2>&1
  ```

### 3. 异地（强烈建议至少选一种）

**A. 宝塔自带对象存储**：计划任务里「备份到」选阿里云 OSS / 腾讯 COS / 七牛，把 `/www/backup/freeporthub` 目录同步上去（最省事，图形化）。

**B. rsync 到另一台机器**：

```bash
rsync -az --delete /www/backup/freeporthub/ user@另一台机器:/backup/freeporthub/
```
配 SSH 免密后同样放进计划任务。

**C. 拉回本地**：在 Windows 上用 `scp` 或 WinSCP 定时拉 `/www/backup/freeporthub/latest*.tar.gz`。

### 4. 恢复

```bash
cd /www/wwwroot/freeport.codebn.cn
su - fphub -c 'export PATH=/www/server/nodejs/v20.19.6/bin:$PATH; pm2 stop freeporthub-sync-freeport'
tar xzf /www/backup/freeporthub/board-YYYYMMDD-HHMMSS.tar.gz -C /www/wwwroot/freeport.codebn.cn
chown -R fphub:fphub /www/wwwroot/freeport.codebn.cn/data
su - fphub -c 'export PATH=/www/server/nodejs/v20.19.6/bin:$PATH; pm2 start freeporthub-sync-freeport'
curl -s -H "x-access-token: 你的令牌" https://freeport.codebn.cn/health
```

---

## 三、审计日志

后台的每一次动作都会写进 `data/audit.log`（JSON 行，5MB 自动切一份 `.1`）：

```
{"ts":"2026-12-05T09:00:20.014Z","ip":"1.2.3.4","user":"admin","action":"login","target":"","result":"ok"}
{"ts":"...","ip":"1.2.3.4","user":"admin","action":"member-delete","target":"m_xxx","result":"ok"}
```

动作名：`login` / `login-fail` / `logout` / `member-rename` / `member-delete` / `task-delete` / `reset-tasks` / `reset-all`。

- 网页后台底部「最近操作（审计）」直接可见最近 50 条；
- 原始文件：`/www/wwwroot/freeport.codebn.cn/data/audit.log`；
- 该文件在运维备份里会一起打包，别删。

---

## 四、加固后的自检清单

| 项 | 命令 | 期望 |
| --- | --- | --- |
| 服务在线 | `curl -s -H "x-access-token: 令牌" https://域名/health` | `{"ok":true,...}` |
| 非 root 运行 | `ps -o user=,cmd= -C node \| grep freeporthub` | `fphub` |
| 开机自启 | `systemctl is-enabled pm2-fphub` | `enabled` |
| 备份可用 | `/www/scripts/backup-board.sh` | `backup ok: ...` |
| 审计有记录 | 后台登录一次后看页面「最近操作」 | 有 `login` 行 |
| 后台仍受限 | 未登录 `curl -s -o /dev/null -w '%{http_code}' https://域名/admin/api/board` | `401` |
