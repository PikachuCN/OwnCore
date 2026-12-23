# OwnCore C2.5 Windows 开发体验指南

> **重要定位说明**：本指南与打包产物为 **C2.5 开发体验包**（基于正式 `OwnCore.Host` 与正式 `OwnCore.Workspace`，依赖本机已安装的 `.NET 10` 运行时与 `Node.js`），**不是**阶段 C4 的零依赖自包含 `OwnCore.DemoLauncher` 体验包。生产 `OwnCore.Host` 不包含任何模拟身份旁路或演示后门。

---

## 1. 实际前置条件（Windows）

- **操作系统**：Windows 10 / 11（x64，自带 Windows PowerShell 5.1）。
- **.NET 运行时**：已安装 **.NET 10 ASP.NET Core / .NET Runtime**（可由 `.NET SDK 11.0.101` 或 `.NET 10 Desktop/ASP.NET Core Runtime` 提供；启动脚本会自动核验 `Microsoft.AspNetCore.App 10.*`）。
- **Node.js**：已安装 **Node.js 24+**（推荐 `24.13.1`，用于运行双 Agent 真实 HTTP 合成场景脚本 `c25-agent-walkthrough.mjs`）。
- **浏览器**：任意现代桌面浏览器（Edge / Chrome / Firefox）。

---

## 2. 校验体验包完整性（SHA-256）

获取 `owncore-c25-win-dev-<shortSha>.zip` 与同目录 `SHA256SUMS` 后，在 PowerShell 中执行：

```powershell
Get-FileHash -Algorithm SHA256 .\owncore-c25-win-dev-<shortSha>.zip
Get-Content .\SHA256SUMS
```

核对哈希一致后，解压到任意本地目录（支持含中文或空格路径）。

---

## 3. 启动隔离的 C2.5 本地实例

- **从解压后的体验包**：双击 `启动-C2.5开发体验.cmd`，或在 PowerShell 中运行：
  ```powershell
  powershell -NoProfile -ExecutionPolicy Bypass -File .\scripts\dev-c25-start.ps1
  ```
- **从源码仓库直接运行**：先执行一次构建，再运行 `.\scripts\dev-c25-start.ps1`（或加 `-Build` 自动构建前后端）。

启动脚本的隔离与安全保证：
1. **严格回环监听**：仅绑定 `http://127.0.0.1:5080`（可通过 `-Port` 改本地端口，拒绝非回环地址）。
2. **独立隔离目录**：全部配置、数据库、凭据摘要、日志均写在独立 `instances/dev-c25/` 下，**绝不复用真实配置或真实数据**。
3. **随机演示口令**：首次初始化生成密码学高熵随机 Owner 口令，仅保存在仅当前用户可读的 `instances/dev-c25/secrets/owner-credential.secret` 中，通过 `OWNCORE_OWNER_CREDENTIAL_FILE` 环境变量注入；**绝不通过命令行参数、URL、日志或浏览器持久存储传存**。
4. **安全重置**：如需清空体验实例重来，运行 `.\scripts\dev-c25-start.ps1 -Reset`（脚本会先核验 `.owncore-dev-c25-marker` 标记，仅删除 `instances/dev-c25/`）。

---

## 4. 主人亲自体验步骤（WS-01 体验观察路线）

### 步骤 A：解锁并体验暖白松绿多层工作台与四端适配
1. 在浏览器打开 `http://127.0.0.1:5080`，输入启动窗口显示的本机随机 Owner 口令解锁。
2. 解锁后进入暖白松绿正式工作台 **首页 (`#/`)**：
   - 左栏常驻多层导航（默认显示空间名 `我的空间`，未配置服务端空间名时不暴露目录路径，`OwnCore` 署名低调位于页脚与 `空间设置 → 关于与空间信息`）：
     - `首页`
     - `我的空间 → 记忆中心`（可展开/折叠：`待我审核`、`当前记忆与检索`、`空间与授权`）
     - 底部 `管理 → 空间设置`（`访问与安全`、`关于与空间信息`）
   - 右侧顶栏仅保留当前层级面包屑与工具（`搜索`、`待审`、`English`、`主人 · 锁定退出`）。
   - 可随时调整浏览器窗口尺寸体验响应式布局：`1920` 宽屏三栏同看、`1024` 方屏左栏+主体、`834` 窄平板折叠抽屉（支持 `Esc` 关闭并恢复焦点）、`414 / 390` 独立手机任务首页与底部触控栏。

### 步骤 B：创建两个合成 Agent 并签发独立凭据
1. 在左侧底部展开 **空间设置 → 访问与安全 (`#/settings/access`，旧路由 `#/identities` 同步兼容)**。
2. 分别创建两个合成 Agent（宿主资源范围保持默认「未额外收窄」）：
   - **Agent A（助理 A）**：勾选 `system.capabilities.read`、`memory.read`、`memory.propose`、`memory.source.read`。
   - **Agent B（项目外助理 B）**：同样勾选 `system.capabilities.read`、`memory.read`、`memory.propose`、`memory.source.read`。
3. 分别为 Agent A、Agent B 签发一枚凭据，复制一次性明文 Bearer Token 妥善暂存（刷新后不再展示）。

### 步骤 C：创建共享空间并仅授权给 Agent A
1. 点击进入 **记忆中心 → 空间与授权 (`#/memory/spaces`)**。
2. 新建一个共享空间（例如名称 `项目 Apollo`，类型 `共享空间`，受众 `显式授权共享`，写入策略 `人工审核`），点击「复制空间 ID」记录 `spc_...`。
3. 在「授予或更新主体权限」中选择 **Agent A**，选择 `允许 Allow`，勾选 **读结论** 与 **提议写入** 并保存（**不要**授权给 Agent B）。

### 步骤 D：运行双 Agent 真实 HTTP 合成演练脚本
双击 `运行-C2.5双Agent演练.cmd`（或运行 `powershell -NoProfile -ExecutionPolicy Bypass -File .\scripts\dev-c25-walkthrough.ps1`）：
1. 按提示输入服务地址（默认 `http://127.0.0.1:5080`）、空间 ID、Agent A Token 与 Agent B Token（经 `stdin` 读入，绝不进入命令行参数或日志）。
2. **阶段 1 自动验证**：
   - Agent A 独立 HTTP 提议一条附带 `owner_only` 原文摘录 S1 的候选记忆（返回 `201 pending`）；
   - 未审核前 Agent A 指定空间召回与泛搜均**不可见**该提议；
   - 未授权的 Agent B 显式查询该空间返回 **`403 SPACE_ACCESS_DENIED`**，泛搜不含目标，越权提议返回 **`403`**。
3. **浏览器单条审核与来源核对**：
   - 回到浏览器 **总览 (`#/`)**，可看到「处理待审核（1）」，点击进入 **记忆中心 → 待审核 (`#/memory/pending`)**；
   - 查看是谁提出（Agent A）、落在哪个空间、活跃授权数，展开查看 S1 来源状态（`原文可见 · 仅主人可见（默认）`）与原文摘录；
   - 可测试编辑正文后先点「预览最终生效结果」再「确认采纳」（若并发修改导致 409，草稿会被完整保留并可一键保留草稿刷新预览）；也可额外新建一条提议体验「否决提议」。
4. **阶段 2 自动验证**（演练脚本按回车继续）：
   - Agent A 真实 HTTP 召回命中主人已核实结论，同时 `owner_only` 来源对 Agent A 返回 `availability: "restricted"` 且 `excerpt: null`（结论与原文权限分离）；
   - Agent B 仍被 `403` 拒绝且泛搜零泄露。
5. **浏览器撤权与清理旧详情**：
   - 回到 **记忆中心 → 空间与授权 (`#/memory/spaces`)**，点击撤销 Agent A 的授权；
   - 页面立即清空旧预览与敏感缓存，且可在页面下方「即时验证撤权效果」核实服务端返回 `403 SPACE_ACCESS_DENIED`；切回 **当前记忆 (`#/memory/current`)** 可确认记忆在主人视角仍完整保留（明确区分 **「该助理看不到」** 与 **「记忆已删除」**）。
6. **阶段 3 自动验证**（演练脚本按回车继续）：
   - Agent A 显式查询该空间返回 **`403 SPACE_ACCESS_DENIED`**；
   - Agent A 泛搜（省略 `spaceIds`）返回 `200 OK` 且结果中**不含目标记忆**。
7. **阶段 4（可选）：区分吊销 401 与网络错误**：
   - 在「身份与凭据」单独吊销 Agent A 凭据后运行演练脚本阶段 4（或 `check-auth`），返回明确分类 **`CREDENTIAL_REVOKED_OR_INVALID (401)`**（退出码 `4`）；
   - 停止服务或指向未监听本地端口运行 `check-auth`，返回明确分类 **`NETWORK_ERROR`**（退出码 `3`）。

### 步骤 E：手动录入、409 草稿保留、重启持久化与中英切换检查
1. **手动录入与检索**：在 **当前记忆 (`#/memory/current`)** 点击「+ 手动录入记忆」保存一条含中文与来源的记录，随后测试单字、双字、英文关键词离线检索及来源软删除状态。
2. **409 保留草稿**：两个浏览器标签页打开同一记忆的「追加修订」，标签页 1 提交成功后，在标签页 2 编辑草稿并提交，验证返回 `409 REVISION_CONFLICT` 且编辑框内草稿完整保留，支持一键基于最新版本重新提交。
3. **重启持久化**：按 `Ctrl+C` 停止启动窗口，再次运行 `启动-C2.5开发体验.cmd`（不加 `-Reset`），重新解锁后核对已创建的空间、记忆、Agent 身份与未撤销凭据全部持久化保留，旧浏览器会话 Cookie 因重启自动失效需重新解锁。
4. **界面中英切换不改正文**：点击顶栏 `English` / `简体中文`，验证所有菜单、标签、按钮切换为对应语言，而记忆正文与来源原文摘录保持原样零改写。

---

## 5. 已知边界与回退说明

- 本轮不提前包含 C3/C4 能力（不含 Purge Ledger 彻底删除账本、回滚 V3 / 未来延期取消、批量审批策略、跨空间派生或 C4 自包含 `OwnCore.DemoLauncher`）。
- 体验全程仅在隔离目录 `instances/dev-c25/` 运行；如需清理，使用 `.\scripts\dev-c25-start.ps1 -Reset` 或直接删除体验包解压目录。正式数据回退始终采用前一已验收版本与配套备份恢复至干净空目录，绝不覆盖源数据。
