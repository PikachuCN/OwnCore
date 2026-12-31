# 私有 Markdown 草稿与插件管理

## 第一次写稿

用主人身份解锁，选择 **应用 → 我的博客 → 新建草稿**。手机从底部 **博客** 进入，点 **返回草稿** 切换文章。标题可重复，列表按标题筛选，读写始终按文章 ID 定位。

| 想做什么 | 操作 |
| --- | --- |
| 写一篇文章 | 填标题，按 Enter 进入正文。在空行输入 `/`，用方向键和 Enter 选标题、列表、引用、代码等。也可以点左侧加号或文末的 **插入块** |
| 调整结构 | 点六点手柄转换类型、插入、移动或删除。可以拖动，也可以在块里按 Alt+↑ / ↓。手机点手柄后用加号或箭头 |
| 拆分、合并 | Enter 拆分，空列表项再按 Enter 退出。普通文字块开头按 Backspace 合并，末尾按 Delete 向后合并。代码块内 Enter 换行，Ctrl+Enter 在下方继续 |
| 标记文字 | 在一个文字块里选取一段，用浮动工具栏或 Ctrl+B / I / K 加粗、倾斜或插入网页链接。粘贴只取纯文本 |
| 撤回操作 | 工具栏的撤销、重做，或 Ctrl+Z、Ctrl+Shift+Z。macOS 使用 ⌘。编辑会话的撤销记录和服务端修订分开 |
| 切换视图 | **源码** 直接改 Markdown。**预览** 私下阅读。**专注** 收起列表和导航，再点一次或按 Esc 返回。打开文章、切视图和单纯阅读都不提交修改 |

表格、脚注、图片和复杂嵌套等可按原文保留。点原文块入口在源码中编辑。预览只排版支持的子集，网页链接不会跳转，图片和脚本不会执行或从外网加载。超过 2500 个块的文档保留全文，用源码编辑。详见[原文切片与渲染规则](decisions/ADR-015-portable-blog-editing.md)。

## 保存、对照与找回

- **自动保存**　有标题且内容有效时，停笔约 1.5 秒提交到本实例。也可点 **保存草稿** 或按 Ctrl+S / ⌘S。等待 **已保存** 后再关闭。未命名、超限或组合输入中的文字不会当作成功保存。保存中可以继续写，后续变化会另行提交。
- **断网**　当前页保留输入。恢复连接后会尝试核对，也可点 **重试保存**。即使首版已经写入而回执丢失，同一页重试仍使用原 ID。
- **冲突**　两个窗口同时改同一版，先保存者成功。另一窗口保留输入并停止自动重试。点 **对照新版** 后可继续编辑，或确认采用新版。需要保留两份时点 **另存为新稿**。
- **历史版本**　从已保存的文章进入，选取修订阅读，点 **对照** 查看当前稿和所选版本的差异。先处理未存修改。点 **恢复此版本** 并确认，把选中版本的标题和正文追加为新修订。相同内容不重复恢复。期间若有其他写入，仍按冲突处理。

**未保存的输入只在当前页内存里。** 切页、换文或退出前会提示或在写入中拦截。浏览器可能限制关闭提示。其他窗口退出、会话过期、撤权或进程异常结束时，未保存内容可能丢失。

## 启用范围

`OwnCore.Blog` 随主程序编译，版本和启用状态可在 **空间设置 → 插件管理 → 扩展应用** 查看。正式实例和既有体验实例未配置 `blog` 时默认关闭。新体验目录首次启动会明确启用博客、记忆和文件。旧配置保留原值。以下是只启用博客的模块配置片段，保留其余实例设置和凭据，停机后修改，重启生效。

```json
{
  "OwnCore": {
    "Modules": {
      "blog": { "Enabled": true },
      "memory": { "Enabled": false },
      "storage": { "Enabled": false }
    }
  }
}
```

部署环境也可设置 `OwnCore__Modules__blog__Enabled=true`。关闭后目录仍能展示随包应用，业务入口消失，文章 API 返回 404。不会新建数据库、迁移旧库、挂载业务路由或启动后台任务。重新启用同一实例后继续使用原稿。当前只支持 `Enabled`，不支持发布、上传、公开预览和动态安装。

## HTTP v1

| 操作 | 路径 | 成功结果 |
|---|---|---|
| 主人查看插件 | `GET /api/system/v1/plugins` | 宿主程序集版本、必需身份服务标识和模块注册信息 |
| 列表 | `GET /api/blog/v1/drafts` | `items`，每项含文章 ID、修订号、标题、保存时间，无正文 |
| 新建 | `POST /api/blog/v1/drafts` | 201、Location 和保存回执 |
| 指定新 ID 创建 | `POST /api/blog/v1/drafts/{articleId}` | 201，已存在的本人文章返回 409。客户端在首建前分配 ID，重试复用 |
| 最新版 | `GET /api/blog/v1/drafts/{articleId}` | 摘要字段及 `markdown` |
| 追加修订 | `PUT /api/blog/v1/drafts/{articleId}` | 200 和保存回执 |
| 历史摘要 | `GET /api/blog/v1/drafts/{articleId}/revisions` | [items](contracts/blog-revisions.v1.json)，倒序最多 50 条，无正文 |
| 更早的修订 | `GET /api/blog/v1/drafts/{articleId}/revisions/before/{number}` | 严格小于游标，游标为上页最小修订号，大于 1 |
| 历史版 | `GET /api/blog/v1/drafts/{articleId}/revisions/{revision}` | 指定的完整修订 |

写入体严格包含 `title`、`markdown`、`expectedRevision`。见[有效请求](contracts/blog-draft-write.v1.json)与[拒绝样例](contracts/blog-draft-write.invalid.v1.json)。回执含 `articleId`、`revision`、`savedAtUtc`。文章 ID 为 `art_` 加 32 位小写十六进制非零 GUID。新建传 0，第一版为 1，修改传当前正整数修订号。时间为 UTC。文章 ID 只是定位信息。

标题是非空白单行文本，最多 200 个 UTF-16 码元，不允许控制字符和 Unicode 行、段分隔符。正文可为空，最多 262144 个 UTF-16 码元，不允许 NUL。服务器按收到的字符串原样保存，保留空白和换行。浏览器源码视图显示 LF，局部编辑保持其他段落的原始换行。

要求受信任的主人身份和本人完整资源范围。文章读、写分别要求 `blog.draft.read` 和 `blog.draft.write`，列表和历史读取同样按实际归属过滤。插件目录要求 `system.diagnostics.read`。这些权限均不可授予 Agent。Cookie 写入需要当前会话的防伪令牌。无身份返回 401，无权返回 403，找不到或归属不符返回 404，修订不符返回 409。请求体超过 2 MiB 返回 413，非 JSON 返回 415，未知、缺失、重复字段、非法版本和内容返回 422。错误不回显稿件。

## 备份和验证

独立库位于实例数据目录的 `blog/blog.db`。全量一致备份包括 `db/blog.db` 和 `export/blog.export.json`，存在旧库的停用模块仍参与受控维护。JSON 格式版本 1 含 `schemaVersion`、`articles`、`revisions`，按文章 ID、修订号排列。当前版本、归属、唯一性和连续性在维护时核对。恢复还会核对模块、校验表和实际文件的对应关系，拒绝遗漏模块或错配文件。快照恢复与纯 JSON 重建只能使用独立空目录。为避免泄露，备份应与私稿同等保护。

升级前保存原程序、配置和经验证的匹配备份。回退时用原程序和升级前备份在新空目录恢复，重新配置本机凭据，按文章 ID、修订号和原始内容核对。另行保留升级后的库和备份。不要用旧程序直接打开升级后的数据目录。

执行完整基线后，可分别运行以下检查。`PREVIOUS_HOST_DLL` 指向升级前支持博客的锁定构建及其同目录依赖。对不含博客的更早程序，仅运行运维检查并省去 `--writing-upgrade`。

```sh
dotnet run --project tests/OwnCore.Verifier -c Release --no-build --no-restore -- --suite blog
node --test scripts/tests/test-blog-document-unit.mjs scripts/tests/test-blog-render-unit.mjs
node scripts/tests/test-blog-workspace.mjs
node scripts/tests/test-blog-writing.mjs --baseline-host "$PREVIOUS_HOST_DLL"
node scripts/tests/test-blog-operations.mjs --baseline-host "$PREVIOUS_HOST_DLL" --writing-upgrade
```

浏览器套件使用临时回环实例和独立 Chromium 配置，支持 `--package-root` 指定解压后的体验目录及 `--screenshots-dir` 指定合成画面输出目录。详见[插件目录](plugins-and-distributed.md)和[架构决策](decisions/ADR-014-bundled-blog-and-plugin-directory.md)。
