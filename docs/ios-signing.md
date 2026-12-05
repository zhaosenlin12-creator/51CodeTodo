# iOS 长期分发：签名与发布指南

> 结论先说：**免费 Apple ID 自签只有 7 天有效期，不能用于交付客户/同事长期使用。**
> 长期使用只有一条路 —— 加入 **Apple Developer Program（99 美元/年）**，然后二选一：
> **TestFlight**（推荐，不用收集设备 UDID）或 **Ad Hoc**（不经过苹果服务，但要登记设备）。

---

## 一、为什么必须买账号

| 方式 | 有效期 | 需要电脑装？ | 名额 | 适合 |
| --- | --- | --- | --- | --- |
| 免费 Apple ID 自签（Sideloadly/爱思） | **7 天** | 要（每 7 天重签） | 每人 3 个 App | 自己临时试用 |
| **Ad Hoc**（付费账号） | 1 年（证书到期前重签） | 不要，发 IPA 即可装 | 每年最多 **100 台**设备（UDID 要登记） | 小团队内部固定设备 |
| **TestFlight**（付费账号） | 每个构建 **90 天**（发新构建续期） | 不要，装 TestFlight App 后点邀请 | 内部 100 人 / 外部 10000 人 | **交付客户、长期维护** |
| App Store | 长期 | 不要 | 无限制 | 公开上架（要审核） |

本项目 Bundle ID 是 `com.pome.todo`，**创建 App ID 和证书时必须与它一致**，否则签名装不上。

---

## 二、需要准备什么（采购 + 配置，一次性）

### 1. 加入开发者计划

1. 打开 <https://developer.apple.com/programs/enroll/>
2. 用你自己的 Apple ID 登录 → 选 **Individual**（个人）最快，1–2 天审核；Company 需要 D-U-N-S 编码
3. 付 **$99/年**（个人开发者账号可以给自己的 App 签名分发，不需要公司资质）

### 2. 创建 App ID

1. 登录 <https://developer.apple.com/account/resources/identifiers>
2. 「+」→ **App IDs** → App → 描述随意（如 FreeportHub）
3. **Bundle ID 填 `com.pome.todo`**（Explicit）
4. 能力只勾默认即可（本项目不用推送/Apple 登录）

### 3. 创建分发证书（.cer → .p12）

1. Mac 上打开「钥匙串访问」→ 证书助理 → 从证书颁发机构请求证书 → 存到磁盘（`.certSigningRequest`）
   - 没有 Mac 的话：用第三方在线工具生成 CSR 也行，但后续导出 .p12 建议有 Mac
2. developer.apple.com → Certificates → 「+」→ **Apple Distribution**（或 iOS Distribution）→ 上传 CSR → 下载 `.cer`
3. 双击 `.cer` 导入钥匙串 → 在钥匙串里找到「Apple Distribution: 你的名字」→ 右键**导出**为 `.p12`，设置一个密码

### 4. （仅 Ad Hoc 需要）登记设备 UDID

1. iPhone 连 Mac → Finder → 点设备 → 点「序列号」旁的文字切换成 **UDID** → 右键复制
2. developer.apple.com → Devices → 「+」→ 粘贴 UDID
3. 每台要装的设备都要登记，**上限 100 台/年**，删了不返还名额

### 5. 创建 Provisioning Profile

- **TestFlight / App Store**：Profiles → 「+」→ **App Store** → 选刚建的 App ID 和证书 → 下载 `.mobileprovision`
- **Ad Hoc**：Profiles → 「+」→ **Ad Hoc** → 选 App ID、证书、要包含的设备 → 下载 `.mobileprovision`

### 6. （TestFlight 用）在 App Store Connect 建 App + API Key

1. <https://appstoreconnect.apple.com> → My Apps → 「+」→ New App → 平台 iOS、Bundle ID 选 `com.pome.todo`、名称 `FreeportHub`
2. Users and Access → **Integrations → App Store Connect API** → 生成 Key（权限 **App Manager**）→ 下载 `AuthKey_XXXX.p8`
3. 记下 **Key ID** 和页面顶部的 **Issuer ID**

---

## 三、把材料放进 GitHub Secrets

把文件转成 base64（在本机执行，输出整段复制走）：

```bash
base64 -i cert.p12 | pbcopy                 # macOS
base64 -w0 cert.p12                          # Linux
certutil -encode cert.p12 cert.b64           # Windows（取中间那段）
```

然后在仓库 **Settings → Secrets and variables → Actions** 添加：

| Secret | 内容 | 必填 |
| --- | --- | --- |
| `APPLE_CERT_P12_BASE64` | 分发证书 .p12 的 base64 | ✅ 签名必需 |
| `APPLE_CERT_PASSWORD` | 导出 .p12 时设的密码 | ✅ |
| `APPLE_PROFILE_BASE64` | .mobileprovision 的 base64 | ✅ |
| `APPLE_TEAM_ID` | 开发者账号 Team ID（Membership 页面） | 建议 |
| `APPLE_SIGNING_IDENTITY` | 证书名，如 `Apple Distribution: Your Name (TEAMID)`；只有一张证书时可留空 | 可选 |
| `ASC_KEY_ID` | App Store Connect API Key ID | TestFlight 上传用 |
| `ASC_ISSUER_ID` | Issuer ID | TestFlight 上传用 |
| `ASC_KEY_P8_BASE64` | `AuthKey_XXXX.p8` 的 base64 | TestFlight 上传用 |

> 只要填了 `APPLE_CERT_P12_BASE64`，工作流就会自动**签名构建**；没填则退回「未签名 IPA」（只适合自己用签名工具装）。

---

## 四、出包

Actions → `release-build` → Run workflow：

| 输入 | 值 |
| --- | --- |
| `tag` | 版本号，如 `v0.1.9` |
| `ios` | ✅ |
| `ios_export_method` | **TestFlight 用 `release-testing`**；装到自己/已登记设备用 `debugging` |
| `upload` | ✅（传 Release） |

产物：`FreeportHub-<版本>-ios-signed.ipa`；如果配了 `ASC_*`，会**自动上传到 TestFlight**（之后在 App Store Connect → TestFlight 里点「提交审核」，内部测试可秒过）。

> 注：Tauri CLI 目前只支持 `debugging / release-testing / app-store-connect` 三种导出方式，**没有 ad-hoc**。
> 如果一定要 Ad Hoc（不经过苹果服务器分发），需要额外用 `xcodebuild -exportArchive -exportOptionsPlist`（method=`ad-hoc`）导出，可以后续按需补上，但绝大多数场景 TestFlight 更省事。

---

## 五、客户怎么装

### TestFlight（推荐）

1. 客户 iPhone 装 App Store 里的 **TestFlight**
2. 你在 App Store Connect → TestFlight → 外部测试 → 建测试组 → 填客户 Apple ID 邮箱 → 发邀请
3. 客户点邮件里的链接 → TestFlight 里「安装」
4. 以后每次发新版：跑一次工作流 → TestFlight 里自动出现新构建 → 客户点更新

### Ad Hoc

把签名好的 `.ipa` 直接发文件（微信/iCloud/链接），客户用「文件」App 或爱思安装（**已签名，不需要再签**）。注意：客户设备 UDID 必须已在描述文件里。

---

## 六、常见问题

| 问题 | 说明 |
| --- | --- |
| 证书 1 年到期 | 到期前重新签发新证书 → 换 Secret → 重跑工作流；已装 App 不会突然失效，但新构建要新证书 |
| TestFlight 构建 90 天过期 | 重新跑一次工作流上传即可，客户无感（点更新） |
| 装到设备报「完整性」 | 描述文件没包含该设备 UDID（Ad Hoc），或证书与描述文件不匹配 |
| 报 `No signing certificate "iOS Distribution" found` | 证书没导入成功 / `APPLE_SIGNING_IDENTITY` 写了但名字不完全一致 |
| 上传 TestFlight 报 401 | `ASC_KEY_ID` / `ASC_ISSUER_ID` / `.p8` 不匹配，或 Key 权限不够（要 App Manager） |
| 想换 Bundle ID | 不建议：`com.pome.todo` 变了，老用户数据目录也随之变化 |

---

## 七、没有开发者账号时的临时方案（不推荐长期）

用 Sideloadly / 爱思助手「IPA 签名」，用自己的免费 Apple ID 给 `FreeportHub-*-ios-unsigned.ipa` 签名后安装：

- 有效期 7 天，到期图标变灰，重签覆盖即可（数据保留）
- 每台设备最多 3 个自签 App
- **无法交付客户**：一周后对方就不能用了

> 如果只是自己测，这个够用；要交付就必须走第一节的账号。
