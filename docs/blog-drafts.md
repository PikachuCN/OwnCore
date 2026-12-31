# 私有 Markdown 草稿与插件管理

## 第一次写稿

新建 Windows 开发体验实例后，用主人身份解锁。选择 **应用 → 我的博客 → 新建草稿**，填入标题和 Markdown，点 **保存草稿** 或按 Ctrl+S / ⌘S。手机从底部 **博客** 进入，点 **返回草稿** 切换文章。每次保存都会产生一条修订。标题可重复，标题筛选只在当前列表内进行。

**未保存的输入只保存在当前页面。** 普通切页、切换文章、关闭页面或退出时会提示。浏览器可能限制关闭提示。其他标签页退出、会话过期、撤权或进程异常结束时，未保存内容可能丢失。编辑器不会自动保存到磁盘或浏览器存储。粘贴超限内容时先缩短或分篇，再手动保存。

两个窗口编辑同一版时，先保存者成功。另一窗口会保留输入。点 **对照新版** 查看两份正文，选择 **继续编辑** 保留本地内容，选择 **采用新版** 并确认可放弃本地修改。需要保留两份时点 **另存为新稿**，它会分配新的文章 ID。连接中断导致保存结果未知时，先在另一个窗口核实服务器是否已收到，再决定是否重试。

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
| 最新版 | `GET /api/blog/v1/drafts/{articleId}` | 摘要字段及 `markdown` |
| 追加修订 | `PUT /api/blog/v1/drafts/{articleId}` | 200 和保存回执 |
| 历史版 | `GET /api/blog/v1/drafts/{articleId}/revisions/{revision}` | 指定的完整修订 |

写入体严格包含 `title`、`markdown`、`expectedRevision`。见[有效请求](contracts/blog-draft-write.v1.json)与[拒绝样例](contracts/blog-draft-write.invalid.v1.json)。回执含 `articleId`、`revision`、`savedAtUtc`。文章 ID 为 `art_` 加 32 位小写十六进制非零 GUID。新建传 0，第一版为 1，修改传当前正整数修订号。时间为 UTC。文章 ID 只是定位信息。

标题是非空白单行文本，最多 200 个 UTF-16 码元，不允许控制字符和 Unicode 行、段分隔符。正文可为空，最多 262144 个 UTF-16 码元，不允许 NUL。服务器按收到的字符串原样保存，保留空白和换行。浏览器文本框输入换行使用 LF。Markdown 始终以纯文本显示。

要求受信任的主人身份和本人完整资源范围。文章读、写分别要求 `blog.draft.read` 和 `blog.draft.write`，列表和历史读取同样按实际归属过滤。插件目录要求 `system.diagnostics.read`。这些权限均不可授予 Agent。Cookie 写入需要当前会话的防伪令牌。无身份返回 401，无权返回 403，找不到或归属不符返回 404，修订不符返回 409。请求体超过 2 MiB 返回 413，非 JSON 返回 415，未知、缺失、重复字段、非法版本和内容返回 422。错误不回显稿件。

## 备份和验证

独立库位于实例数据目录的 `blog/blog.db`。全量一致备份包括 `db/blog.db` 和 `export/blog.export.json`，存在旧库的停用模块仍参与受控维护。JSON 格式版本 1 含 `schemaVersion`、`articles`、`revisions`，按文章 ID、修订号排列。当前版本、归属、唯一性和连续性在维护时核对。恢复还会核对模块、校验表和实际文件的对应关系，拒绝遗漏模块或错配文件。快照恢复与纯 JSON 重建只能使用独立空目录。为避免泄露，备份应与私稿同等保护。

升级前保存原程序、配置和经验证的匹配备份。回退时用原程序和升级前备份在新空目录恢复，重新配置本机凭据，按文章 ID、修订号和原始内容核对。旧版无法读取新增模块，应另行保留升级后的库和备份。不要用旧程序直接打开升级后的数据目录。

执行完整基线后，可分别运行以下检查。最后一行的参数指向从升级前版本锁定构建的对应 DLL。未指定时会明确跳过跨版本回退。

```sh
dotnet run --project tests/OwnCore.Verifier -c Release --no-build --no-restore -- --suite blog
node scripts/tests/test-blog-workspace.mjs
node scripts/tests/test-blog-operations.mjs --baseline-host "$PREVIOUS_HOST_DLL"
```

浏览器套件使用临时回环实例和独立 Chromium 配置，支持 `--package-root` 指定解压后的体验目录及 `--screenshots-dir` 指定合成画面输出目录。详见[插件目录](plugins-and-distributed.md)和[架构决策](decisions/ADR-014-bundled-blog-and-plugin-directory.md)。
