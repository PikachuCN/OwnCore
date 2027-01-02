# 私有文章管理与 Markdown 写作

## 从文章管理进入写作

登录后后选择 **应用 → 我的博客**。手机点底部 **博客**。入口是文章管理，点标题、**编辑** 或 **新建草稿** 进入写作。写作时点 **‹ 文章管理** 返回。文章和目录仅自己可见。

**第一次归类**　**全部文章** 汇集所有文章，**未分类** 收纳尚未指定分类的文章。两个系统视图的名称和图标固定，不能移除。点名称旁的 **⋯** 查看说明和操作。可先在 **未分类** 新建草稿，返回后勾选它，点 **新建首个分类**。创建后仍需点 **批量归类**，选择目标并确认。单篇也可以从文章的 **⋯ → 移动到分类** 操作。

右键点分类树或目录卡片之间的空白处，可新建顶层分类或刷新。右键点文章列表空白处，可在当前范围新建草稿或刷新。空白菜单不作用于勾选项。触屏和键盘可直接使用工具栏或 **⋯**。

| 想做什么 | 操作 |
| --- | --- |
| 找到目录 | 左树打开 **全部文章**、**未分类** 或子分类。桌面可双击右侧目录、使用 **进入** 或面包屑，手机用 **分类目录** 抽屉。**含下级** 默认勾选，取消后只列本层。目录计数包含下级，不随关键词变化 |
| 找一篇文章 | 输入标题片段或关键词片段。目录内搜索会保留目录范围，点 **全库搜索** 扩大到全部目录。再用标签、关键词、候选状态交叉筛选。手机点 **筛选** 展开。**清除筛选** 保留目录和排序 |
| 翻页和排序 | 每页 20、50 或 100 篇。多页可点数字、首页、末页或输入页码跳转。按修改时间、创建时间、标题或修订号排序，同值按文章 ID。点标题离开列表后，返回时恢复查询、页码和滚动位置。刚编辑的文章换页后，可点 **定位文章**。末页消失会回到最近有效页 |
| 整理目录 | 在目标层点 **新建分类** 或 **新建子分类**。在真实分类下新建文章时，首次保稿或存版时直接放入该分类，目录变化会让首次提交停下，保留输入。可明确选择 **保存到未分类** 后再归类。**管理分类** 可改名、换图标、移动、合并或移除 |
| 整理多篇 | 勾选单篇或 **选择本页**，翻页可以继续选。操作栏分别显示跨页和本页篇数。**批量归类** 或 **追加标签** 均需确认，最多选 1000 篇。切换目录、过滤条件或手动刷新时清除选择。遇到版本冲突，整批保留原状，刷新后重选 |
| 整理词条 | 在 **属性** 中输入标签或关键词，按 Enter 可继续添加。**标签与关键词** 可按使用篇数核对并全库改名或移除。两者分开，最后一次使用被移除后词条从目录消失 |

在分类树、文件夹或文章行点 **⋯**，也可右键或按 Shift+F10、菜单键。用上下键、Home、End 选择操作，Esc 返回触发位置。分类上按 F2 可直接改名。分类图标从内置图标中选取，绑定分类 ID，随时可恢复默认。文章菜单可直接编辑、打开属性、移动、加标签或前往导出。右键操作只针对当前行，批量操作仍使用勾选后的工具栏。选中文本或在输入框内右键时保留浏览器菜单。详见[公共控件](workspace-post-controls.md)。

**移除分类保留全部文章。** 直属文章进入未分类，子分类上移一层。合并会将直属文章和子分类移入目标，再移除原分类。树最多 16 层，禁止移入自身或下级。相同上级下不可重名，移除或合并若导致冲突，先改名再操作。管理分类不会改变固定链接或已选版本。

## 文章属性、选版和单篇导出

可在列表点 **属性**，也可在首次保稿后的编辑器点 **文章属性**。属性需单独保存。每篇有一个分类、最多 32 个平级标签和 32 个关键词。名称最多 64 个 UTF-16 码元，摘要最多 2000 个。创建时间取首次保稿或存版的时间，旧文章沿用第一条修订的时间。列表的修改时间取工作稿与属性更新时间中较晚者。

- **作者署名**　可留空、选本人、输入自定义名称，或选择有权查看的启用中 Agent。关联署名记录稳定 ID 和当时的显示名。改名、停用不会改动已有署名，停用后不能新建关联。署名不改变实际写入者、文章归属和授权。
- **文章发布时间**　可留空、选择过去或未来的日期和时分，也可以清空。按[空间设置](workspace-settings.md)中的默认时区录入和显示，保存为 UTC。夏令时跳过或重复的时刻不能直接录入，可切换到 UTC 后指定。切换时区和修改其他属性时保留原始时刻。它不改变创建时间，也不安排定时发布。

- **Slug 和固定链接**　Slug 最多 96 个字母、数字、短横线或下划线。站内路径例如 `travel/spring/`、`notes/river.html`，总长最多 256 个码元，分段按 Slug 规则验证。固定链接留空且有 Slug 时导出 `slug/`，两者都空就不指定网址。标题、目录和网址各自独立。同一用户的草稿与候选稿都为其文章保留所占的地址。
- **候选稿**　先在编辑器保存一个版本并保存需要的属性，再点 **选定已存版本 N**。候选固定该版标题、正文和当时的属性，包括署名、发布时间及分类名路径。后续保稿、存版、改名或移动都不改变它。再次选定会替换候选，**取消选版** 只清除候选。
- **导出**　在属性里选择最新已存版本搭配当前属性，或选择冻结的候选稿，浏览器下载 `art_…-r修订号-v属性版本.md`，同题文章的文件名不同。只有工作稿时不能选版或导出。工作稿与已存版本有差异时会提示，导出不含工作稿的新输入。尚未保稿、有冲突或版本过期时先处理再导出。若开头已识别到 YAML 或 Hexo JSON 文件头，明确确认才能生成替换头的副本。原稿中的旧字段始终保留在库内，导出副本不合并这些旧字段。普通分隔线、围栏代码和正文换行原样保留。
- **文件边界**　采用 [Hexo Front Matter](https://hexo.io/docs/front-matter) 常用字段。UTF-8 文件用 `---` 分隔 YAML 和已保存的 Markdown。写入 `layout: post`、`published: false`、`disableNunjucks: true`、`title`、`updated`、`excerpt`、从父到子的 `categories`、平级 `tags`，有值时写入 `author`、`date`、`permalink` 和 `slug`。额外记录 `created`、`keywords`。`author` 只含显示名，`date` 为 UTC 时间。单篇文件不附加主体 ID、实例路径、凭据或其他修订。所有者写在正文或属性里的内容也会随文件导出，请妥善保管。此操作不会部署、推送 Git 或调用云端服务。

## 写作

| 想做什么 | 操作 |
| --- | --- |
| 写一篇文章 | 填标题，按 Enter 进入正文。在空行输入 `/`，用方向键和 Enter 选标题、列表、引用、代码等。也可以点左侧加号或文末的 **插入块** |
| 调整结构 | 点六点手柄转换类型、插入、移动或删除。也可拖动，或在文字块按 Alt+↑ / ↓。Tab 与 Shift+Tab 跳过插入和拖动按钮。Alt+Insert 打开插入菜单，Alt+F10 打开块操作，Esc 回到光标处。手机点手柄后用加号或箭头 |
| 拆分、合并 | Enter 拆分，空列表项再按 Enter 退出。普通文字块开头按 Backspace 合并，末尾按 Delete 向后合并。代码块内 Enter 换行，Ctrl+Enter 在下方继续 |
| 标记文字 | 在一个文字块里选取一段，用浮动工具栏或 Ctrl+B / I / K 加粗、倾斜或插入网页链接。粘贴只取纯文本 |
| 撤回操作 | 工具栏的撤销、重做，或 Ctrl+Z、Ctrl+Shift+Z。macOS 使用 ⌘。编辑会话的撤销记录和服务端修订分开 |
| 切换视图 | **源码** 直接改 Markdown。**预览** 私下阅读。**专注** 收起工作台导航，再点一次或按 Esc 返回。打开文章、切视图和单纯阅读都不提交修改 |

表格、脚注、图片和复杂嵌套等可按原文保留。点原文块入口在源码中编辑。预览只排版支持的子集，网页链接不会跳转，图片和脚本不会执行或从外网加载。超过 2500 个块的文档保留全文，用源码编辑。详见[原文切片与渲染规则](decisions/ADR-015-portable-blog-editing.md)。

## 保存、对照与找回

- **自动保稿**　停笔约 1.5 秒后更新服务端同一份工作稿。无标题也可以保稿。看到 **草稿已自动保存** 后，关闭再打开可继续编辑。初次保稿后历史为零，停笔次数不会改变版本数。组合输入、斜杠命令或内容超限时暂缓提交。
- **保存版本**　填好标题，点 **保存版本** 或按 Ctrl+S / ⌘S。即使草稿已自动保存，只要标题或正文与最新版本有差异，就会新增一个永久版本，显示 **已存为版本 N**。重复保存相同内容不增版。在自动保存过程中按快捷键，会等前一个请求结束，再按当时的输入存版。之后继续写的内容留在工作稿。
- **断网**　当前页保留输入。恢复连接后会尝试核对，也可点 **重试保存**。即使稿件已经写入而回执丢失，同一页重试仍使用原 ID。
- **冲突**　两个窗口同时改同一版，先保存者成功。另一窗口保留输入并停止自动重试。点 **对照新版** 后可继续编辑，或确认采用新版。需要保留两份时点 **另存为新稿**。
- **历史版本**　选择一个版本阅读或与当前稿对照。点 **恢复到工作稿**，确认后才会覆盖工作稿和本窗口尚未保存的输入。恢复保留全部历史、当前属性、分类和候选。如要将恢复结果留为新版本，再点 **保存版本**。相同内容不能重复恢复。恢复期间有其他写入时按冲突处理。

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

旧客户端仍可显式创建和追加永久版本。工作台仅通过 v1 读取历史摘要和指定修订。没有永久版本的文章在 v1 列表中不可见，读最新版返回 404，历史摘要为空。工作稿与最新版不同时，旧客户端追加会收到 409，防止覆盖较新的工作稿。重复提交同一内容和当前修订号返回原版本。

| 操作 | 路径 | 成功结果 |
|---|---|---|
| 查看插件 | `GET /api/system/v1/plugins` | 宿主程序集版本、必需身份服务标识和模块注册信息 |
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

要求受信任的登录身份和本人完整资源范围。文章读、写分别要求 `blog.draft.read` 和 `blog.draft.write`，列表和历史读取同样按实际归属过滤。插件目录要求 `system.diagnostics.read`。这些权限均不可授予 Agent。Cookie 写入需要当前会话的防伪令牌。无身份返回 401，无权返回 403，找不到或归属不符返回 404，修订不符返回 409。请求体超过 2 MiB 返回 413，非 JSON 返回 415，未知、缺失、重复字段、非法版本和内容返回 422。错误不回显稿件。

## HTTP v2 文章管理

相对路径统一位于 `/api/blog/v2/library`。请求体见[版本化样例](contracts/blog-library.v2.json)。查询与导出采用 POST，搜索文本不放在 URL 中。所有响应均为 `no-store`。读取需要当前用户完整范围和 `blog.draft.read`，修改还需要 `blog.draft.write`。Cookie 会话的 POST、PUT 均需防伪令牌。禁止传入身份字段、重复字段、未声明的查询参数或不完整的请求体。

| 方法和相对路径 | 请求、结果和冲突条件 |
| --- | --- |
| `POST /query` | 先按所有者范围和条件筛选，再稳定排序、计数、定位和分页。页码从 1 开始。返回 `page`、`pageSize`、`total`、`catalogVersion`、`locatedPage` 和本页 `items`。每行仅含 ID、工作稿标题、工作稿令牌、修订号、属性版本、分类 ID、标签、创建与修改时间、候选修订号 |
| `GET /catalog` | 返回 `version`、`treeVersion`、总数、未分类数、带直属篇数与可空图标键的分类和词条使用数，无文章 ID 清单或正文。工作台翻页时复用同版本目录 |
| `POST /categories` | `create / rename / icon / move / merge / remove`，传入 `expectedCatalogVersion`。`icon` 操作用内置键换图标，传 null 恢复默认。父目录为空表示根目录。合并用 `parentId` 指定目标。返回变更篇数和相关分类 ID |
| `POST /terms` | `tag / keyword`，按精确词条指定 `value`，`replacement` 为空值时移除。核对 `expectedCatalogVersion` |
| `POST /batch` | `move / addTags`。用 `expectedTreeVersion` 加非空 `items` 数组，逐项带 `articleId`、`revision`、`workVersion` 和 `version`。为兼容旧请求，省略工作稿令牌仅在修订号与工作稿令牌相等且非零时可用。文章和输入标签不得重复。任一项拒绝则回滚。已在目标位置或已有的标签不会重复写入 |
| `POST /articles/{id}` | 在指定分类内以 `draft` 和 `folder` 原子创建第一版。`draft` 使用 v1 新建体，`folder` 给出分类 ID 与树版本。201 返回 v1 回执 |
| `GET /articles/{id}` | 当前属性、创建与修改时间、`revision`、`workVersion`、`hasUnversionedChanges`、`versionTitle`、`version`、`treeVersion`、可空的 `selectedRevision` 与 `selectedVersion`。无正文 |
| `PUT /articles/{id}` | 以 `expectedVersion` 和 `expectedTreeVersion` 保存可编辑属性。只推进属性版本。旧请求省略 `author` 或传 null 保留原值，显式 `{ "kind": "none", "displayName": "", "principalId": null }` 清除署名 |
| `PUT /articles/{id}/selection` | 用 `expectedRevision`、`expectedVersion` 与 `selected` 选定或清除。操作推进属性版本，候选保留选定前的属性版本号和当时的修改时间 |
| `POST /articles/{id}/export` | `source` 为 `draft` 或 `selection`，分别导出最新已存正文配现有属性或冻结的候选。`expectedRevision` 指向相应正文，`expectedVersion` 始终为当前属性版本。只读返回 `fileName`、`content`。检测到已有头先返回 409，确认后以 `replaceHeader: true` 重试 |

`categoryId: null` 查全部，`uncategorized` 查未分类，真实 ID 形式为 `cat_` 加 32 位小写十六进制非零 GUID。`includeDescendants` 控制是否含下级。`search` 为标题或关键词字面子串，SQLite 内置大小写转换适用于 ASCII。标签和关键词下拉条件按原词精确匹配。`status` 为 `all / draft / selected`，分别指全部、无候选、已有候选。`sort` 为 `updated / created / title / revision`，方向 `asc / desc`。可选定位值 `locateId` 不扩大查询范围，范围内无此文章时 `locatedPage` 为 null。未知分类返回 404，过期版本返回 409，非法参数返回 422。具体设计见 [ADR-016](decisions/ADR-016-blog-library.md)。

## HTTP v3 工作稿和署名

工作台使用[工作稿契约](contracts/blog-working-draft.v3.json)。鉴权、正文上限、防伪和错误响应沿用上述规则。保稿和手动存版均需当前用户完整范围及博客读写能力。正文请求体为 `title`、`markdown`、`expectedWorkVersion`、`folder`。首次传 0 并使用客户端生成的稳定文章 ID。仅首次可传 `folder` 对象指定 `categoryId` 和 `expectedTreeVersion`，其他情况传 null。

| 方法和路径 | 语义 |
| --- | --- |
| `GET /api/blog/v3/drafts/{id}` | 读唯一工作稿，含标题、正文、文章 ID、`workVersion`、`revision`、`savedAtUtc` 和是否与最新永久版有差异的 `hasUnversionedChanges` |
| `PUT /api/blog/v3/drafts/{id}` | 原位保稿，允许空标题。不写历史 |
| `POST /api/blog/v3/drafts/{id}/versions` | 主动存版，要求有效标题。以最新永久版为比较基准，标题或正文有差异才追加 |
| `GET /api/blog/v3/authors` | 返回当前所有者可见的 `kind`、`principalId` 和 `displayName`。读 Agent 名单另需身份管理能力。新增关联必须匹配目录快照，自定义署名用 `custom` 和空 ID，最多 120 个 UTF-16 码元 |

两种写入成功均返回 200 和不含标题与正文的回执。实际保稿和增版都会推进工作稿令牌。重复保存无变化的工作稿不推进令牌。旧令牌返回 409，即使正文恰好相同也不能跳过检查。回执丢失时先按原 ID 核对工作稿内容、令牌和修订，再决定是否重送。见 [ADR-017](decisions/ADR-017-blog-working-drafts.md)。

## 备份和验证

独立库位于实例数据目录的 `blog/blog.db`。全量一致备份包括 `db/blog.db` 和 `export/blog.export.json`。结构化导出 v1 保留归属和有序修订，v2 增加 `library`，v3 增加独立的 `workingDrafts`、署名和分类图标。首次启用时，第 3 次迁移逐篇用原来的末版初始化工作稿，保留原 ID、所有旧修订、属性版本和候选。旧版计划日期沿用为发布时间。旧稿没有署名，分类使用默认图标。停用模块只按原库实际版本只读导出，不执行常规迁移。

恢复时核对模块、校验表、实际文件、工作稿一一对应关系、归属和修订链。既支持快照恢复，也支持不带数据库文件的 JSON 重建。两条路径均需独立空目录。备份与私稿应同等保护。

升级前保存原程序、配置和经验证的匹配备份。回退时用原程序和升级前备份在新空目录恢复，重新配置本机凭据，按文章 ID、修订号和原始内容核对。另行保留升级后的库和备份。不要用旧程序直接打开升级后的数据目录。

执行完整基线后，可分别运行以下检查。`V1_HOST_DLL` 指向旧版写作程序，`V2_HOST_DLL` 指向已有文章管理、尚未分离工作稿的版本。使用各自的锁定构建与同目录依赖。

```sh
dotnet run --project tests/OwnCore.Verifier -c Release --no-build --no-restore -- --suite blog
node --test scripts/tests/test-blog-document-unit.mjs scripts/tests/test-blog-render-unit.mjs
node scripts/tests/test-blog-workspace.mjs
node scripts/tests/test-blog-library.mjs
node scripts/tests/test-blog-drafts.mjs
node scripts/tests/test-blog-tools.mjs
node scripts/tests/test-blog-scale.mjs
node scripts/tests/test-blog-writing.mjs --baseline-host "$V2_HOST_DLL"
node scripts/tests/test-blog-operations.mjs --baseline-host "$V1_HOST_DLL" --writing-upgrade
node scripts/tests/test-blog-operations.mjs --baseline-host "$V2_HOST_DLL" --library-upgrade
```

`test-blog-library.mjs` 另需 Python 3 和 PyYAML 独立解析实际下载，可用 `PYTHON` 指定解释器。工作稿、规模及旧库升级检查使用 Node 24 的 `node:sqlite`。规模检查在两个新实例分别建立 300、1000 篇合成稿件，仅在停服且验证临时标记后统一时间以测试并列排序，最终检查每条正文及修订。浏览器套件使用临时回环实例和独立 Chromium 配置，支持 `--package-root` 指定解压后的体验目录及 `--screenshots-dir` 指定合成画面输出目录。详见[插件目录](plugins-and-distributed.md)和[架构决策](decisions/ADR-014-bundled-blog-and-plugin-directory.md)。
