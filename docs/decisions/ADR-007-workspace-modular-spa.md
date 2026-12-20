# ADR-007：个人工作台模块化静态 SPA 与同源托管边界

- **状态**：已采纳（Accepted）
- **背景**：个人工作台需要独立于后端内核演进、支持轻量克制的暖色界面与多语言切换，同时在生产与容器部署中保持单进程、同源安全且零外部运行时依赖。
- **决策**：
  1. 技术栈锁定 `React + TypeScript (strict) + Vite + pnpm + 原生 CSS & CSS Variables`，前后端依赖策略分治（前端允许按需引入成熟轻量组件，禁用重型企业后台模板与重型编辑器）。
  2. 前端同样模块化：`src/shell/` 负责布局、暖色 Design Tokens、认证状态、原生 Fetch 客户端（统一 CSRF/取消/超时/409 冲突，零 `localStorage` 凭证、零私密正文日志）、`zh-CN`/`en-US` 国际化框架、编译期模块注册表与 `navigationIntents.ts`；各业务模块位于 `src/modules/<module>/` 并代码分割懒加载，严禁跨模块 import 内部文件或传递整篇记录。
  3. 生产环境通过 Docker 多阶段构建输出纯静态资源由 `OwnCore.Host` 同源托管（最终镜像零 Node.js），SPA fallback 严禁吞掉 `/api/**` 的真实 `401/403/404` 响应；开发态使用 Vite 本机代理。
  4. 独立执行 `tsc --noEmit` 纳入自动化验证，并记录首屏 JS/CSS 体积与分包结果。
- **替代方案与取舍**：
  - 拒绝“零构建纯原生 JS”：缺乏静态类型契约检查，状态复杂化后易脆。
  - 拒绝“Blazor / Razor Pages”：将前端强耦合至 ASP.NET Core 进程与 C# 类型体系。
  - 拒绝“独立 Node SSR 进程（Next.js / Nuxt）”：增加多进程部署复杂度并破坏同源 `SameSite=Strict` Cookie 安全边界。
  - 取舍：前端引入了经 `pnpm-lock.yaml` 锁定的构建工具链，但运行期彻底保持零 Node.js 与断网可用。
