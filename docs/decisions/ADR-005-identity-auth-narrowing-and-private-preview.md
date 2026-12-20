# ADR-005：单人多身份安全模型、Host 预投影收窄与私有预览

- **状态**：已采纳（Accepted）
- **背景**：即便首版为单所有者本机部署，系统未来仍将接入受限 Agent、自动化服务与多端设备。若首版采用免鉴权或将完整 Owner 权限透传给下游模块，不仅会引入同机跨站窃密和 Confused Deputy 提权漏洞，也会导致后续所有模块契约推倒重签。
- **决策**：
  1. 单用户不等于单身份：支持 `Owner`/`System`/`Agent`/`Device`/`Service`/`RestrictedTest`；首版实现 `Owner` 与仅在隔离测试实例启用的 `RestrictedTest`。
  2. `AccessContext` 具有 5 个正交维度，内部集合采用 `FrozenSet<string>` 真正不可变；构造器 `internal` 仅开放 `<InternalsVisibleTo Include="OwnCore.Hosting" />`；`OwnCore.Hosting` 仅向业务模块公开只读 `HttpContextAccessReader`，构造与收窄集中在 `internal TrustedAccessContextIssuer` 并仅开放 `<InternalsVisibleTo Include="OwnCore.Host" />`；区分服务端 `ServerProvenance` 与客户端不可信声明 `ClientOriginDeclaration`。
  3. **进入 Blog 前完成权限收窄（Host 预投影推送）**：Host 仅在 `blog` 启用时挂载可信编排端点 `POST /api/blog/previews`，先通过认证、Antiforgery 与能力校验，构造严格收窄上下文与 `MemorySelectionScope` 调用 `IMemoryProjectionReader`，取得内部受控构造的 `ApprovedMemoryProjection` 后，再以仅含 `blog.preview.create` 能力的上下文交付给 Blog；Blog 绝不持有完整 Owner 上下文与 `IMemoryProjectionReader`；请求体 `uiConfirmIntent` 不作授权凭证。
  4. **预览不能成为发布**：首版博客预览为私有快照，仅单事务存 `blog.db`（`prv_<32hex>`），严禁写入 `public/` 或 `wwwroot/`；仅经鉴权 `GET /api/blog/previews/{previewId}` 返回 `HtmlEncode` 转义内容，附加 `Cache-Control: no-store`、`X-Content-Type-Options: nosniff`、`Referrer-Policy: no-referrer` 与严格 CSP，阻断同源 Cookie XSS。
  5. 认证基础设施采用纯 ASP.NET Core 内置 `HttpOnly + SameSite=Strict` Cookie、瞬态 `DataProtection` 密钥与 Antiforgery（覆盖 `/api/auth/unlock` 防 Login CSRF 与全部 Cookie 态写请求）；裸机仅监听 `127.0.0.1`，Docker 容器宿主机仅映射 `127.0.0.1`；日志与异常响应严禁输出凭证、令牌与私密正文。
- **替代方案与取舍**：
  - 拒绝“本机免登录隐式 Owner”：无法端到端验证 `401/403` 且存在跨站窃密风险。
  - 拒绝“将完整 Owner 上下文交给 Blog 再自选收窄”：属于 Confused Deputy 反模式。
  - 拒绝“首版建设 OIDC/多用户 RBAC 平台”：严重过度设计。
  - 取舍：本机首次打开工作台需输入一次解锁口令，换取从第 1 天即具备可验证的真实安全闭环。
