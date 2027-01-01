# 主题记忆与无模型检索

一篇主题可以同时说明长期做法、适用条件和例外。比如“个人文章怎么开篇”与“正式公文怎么开篇”在不同目录下各有一篇《写作偏好》。使用者能打开整篇阅读，调用方也能先定位目录，再按稳定 ID 获取完整正文。

## 一条记录的边界

工作台继续使用记忆、版本和来源三种已有对象。短句和多段文本共用同一个正文框，不需要选择文档类型。目录位置归属于记忆。移动不会生成内容版本，编辑使用 `expectedLatestRevision` 追加不可变版本。版本不匹配时返回 409，调用方须先核对新版。历史查看使用所选时间点的授权版本，当前列表和详情不一致时需要刷新。

| 字段或视图 | 约束和行为 |
| --- | --- |
| `displayTitle` | 可选。非空时按既有规则规范化，最多 80 个 Unicode 码点。未填写时，界面可用首标题或首句展示，派生文字不写回。 |
| `statement` | 必须包含非空白内容。原字段没有独立的业务字符上限。服务端保留 JSON 解码后的原文，包括缩进、行尾空格和换行。浏览器的多行输入框会将新输入的换行规范为 LF。 |
| `details` | 可选背景，非空时保留排版。主人修订中 `null` 保持原值，显式空字符串清除说明。关键词能匹配此字段，标准召回不返回该字段。 |
| 列表与复核 | 列表摘要折叠空白，最长 96 个 Unicode 码点，含省略号。原有的 160 个 UTF-16 代码单元阈值影响提议复核是否需要展开。两处都不截断存储内容。 |
| 详情 | 多行文本支持标题、无序列表与围栏代码块。首行一级标题与独立标题相同时，阅读视图只显示一次。可切回原文。超过 100,000 个 UTF-16 代码单元或 1,500 行时，直接显示全文原文，避免生成大量 DOM 节点。 |
| HTTP | 沿用宿主的整包字节限制。本地验证的默认上限为 30,000,000 字节，包含 JSON 字段与转义开销。超出时宿主返回 413，Memory 读请求体时映射为 `REQUEST_BODY_TOO_LARGE`。代理可能有更小的限制。失败后保留原稿，不要自动拆分提交。 |

阅读视图仅为块级排版。正文、历史、依据和代码皆作为文本输出，不解释 HTML，不运行脚本，不取回外部图片或链接。没有独立章节、富文本文档或文件上传。现有 V4 库、备份和导出继续使用原字段。导出恢复验证覆盖完整正文、修订和提炼关系。

## 从阅读进入查询

详情保留正文、当前状态、可读来源与原有操作。标题栏的“更多”切换到同一条记忆的二级弹窗。用左右方向键、Home 和 End 切换面板，Esc 或“返回记忆详情”回到先前的阅读位置。

- **版本与召回**显示所选版本的信息。有历史读权时可查看修订链，具备审阅权时可查询真实召回记录。二者只读，修改正文仍需追加修订。
- **可见性模拟**只向有审阅权的用户提供，按选定身份和钥匙范围查询。模拟不会改变授权，也不会记为真实召回。
- **技术详情**集中展示记忆、空间、目录与事实标识，方便定位记录。

`GET /api/memory/items/{memoryId}` 默认仍按权限返回修订链。当前正文可以传 `includeRevisions=false` 省略修订内容，返回的 `revisions` 为空数组，`canReadHistory` 仍表示真实权限。服务端继续校验时间线和访问范围。按时间点查看需先用授权历史核对所选修订。打开“更多”时重新读取并核对当前条目及权限，切换记录或失去访问权后丢弃迟到的结果。

## 从两次短事中提炼方法

在[独立开发实例](c25-dev-experience.md)打开“河岸观察站 / 现场记录 / 潮位观察”。《旧闸水线复查》和《石阶样片补记》分别记下视角和拍摄时间带来的误差。两条短事保留独立有效期、第一版正文与仅主人可见的原话。提议通过已有的 `promotedFromRefs` 引用各自的 `memoryId` 和 `revision`，并复用已有来源 ID。

由此形成的《潮位观察的复核方法》写的是比较方法、适用范围和例外。该空间允许自动接受新增提议，因此样例状态是 `auto_accepted`，不能标作主人已核实。另一条《匿名征文整理建议》位于需要人工确认的空间，保留两条短事引用，审核前不会出现在当前记忆中。样本正文预先编写，服务端没有自动总结、合并或删除原片段的流程。

- 原话可见性独立于结论可见性。共享正文只写可共享的提炼，原话留在来源中。不能从结论的读取权推断摘录读权，也不能把摘录复制成公开正文。
- 主人有历史读权时，可显式请求 `GET /api/memory/items/{memoryId}?includePromotedFromRefs=true`。可选响应字段 `promotedFromRefs` 只列出同空间、尚可定位的版本引用，使用已有的 `MemoryRevisionRefDto`。默认省略。待审提议使用已有完整审核响应的 `promotions`。
- 展开一条依据时，对原记忆重新读取详情、核对空间和历史读权，按指定修订号展示。若无法定位，不能用新版本或缓存原文代替。已纠正、已结束和过期的片段仅供回看。有效性由各条记忆自己的生命周期、时间线和授权决定。
- 现有关联把来源版本连到目标记忆或提议，未对目标的每个后续版本单独建立关系。原片段后来被修订或清除，主题不会自动重写。主人需核对并在必要时修订或终止主题。尚无持续追踪外部文件版本的机制。
- 标准召回不递归展开来源。调用方按记忆 ID 合并重复命中并检查修订号。方法和仍有效的临时例外各有独立价值，不能因存在提炼关系就丢弃原记录，也不能把历史依据再计作当前事实。

## 用已有接口定位正文

1. 保持同一调用身份，读 `GET /api/memory/spaces` 和 `GET /api/memory/directory-tree`。仅用响应中的空间和父子目录组装可见路径。同名目录按空间和目录 ID 区分。
2. 在选定目录调用 `POST /api/memory/recall`，传单一获准的 `spaceIds`、`folderId` 和 `folderScope: "direct"`。如需暂时例外，可在同一获准范围内补查 `lifecycle: "short_term"`，不能拿历史或待审内容补空缺。
3. 用 [可选的 memoryId](contracts/memory-recall-by-id-request.v1.json) 与原范围、目录一起读回。服务端复用已有授权、审计、时间线和单值冲突规则。当前 ID 查询按获准空间取候选和必要的单值同槽记录，再筛选最终结果。双时间查询仍使用历史投影。未传 ID 时保持原检索入口。
4. 比对 ID、空间、目录与修订号。改名可以沿用 ID。移出目录、版本变化、到期、撤权或请求失败时放弃旧候选，不能省略限制重试。没有足够证据时返回空结果。多次 HTTP 调用之间仍可能有变动。

服务端只提供字面匹配。详见[检索工具说明](memory-recall-tool-guide.md)。下述导航和选取规则在合成评测客户端中执行，不改变生产检索排序。

## 复现评测

在源码根目录使用锁定的 SDK、Node.js 24 与 pnpm，先完成工作台和 Release 构建。每条命令成功后继续。

```text
pnpm --dir web/workspace install --frozen-lockfile
pnpm --dir web/workspace run typecheck
pnpm --dir web/workspace run build
dotnet restore OwnCore.sln --locked-mode
dotnet build OwnCore.sln -c Release --no-restore
dotnet run --project tests/OwnCore.Verifier -c Release --no-build --no-restore -- --suite memory-task0020
node --test scripts/tests/test-workspace-task0020-unit.mjs
node --test scripts/tests/test-memory-task0020-seed.mjs
node scripts/tests/test-workspace-task0020.mjs --screenshots-dir artifacts/topic-screens
node scripts/tests/test-memory-task0020-recall.mjs --fts both --out artifacts/topic-recall.json
```

浏览器用例需要本地 Chromium 系浏览器，可通过 `OWNCORE_BROWSER_BIN` 选择。HTTP 评测在两个全新合成实例分别关闭和启用 FTS，使用同一套[问题](../scripts/tests/fixtures/topic-questions.json)。不同实例的 ID 独立生成，用样例编号对齐。旧版演示测试分别指定 `--dataset legacy-14spaces` 或 `--dataset v2`，不能在已有实例上切换数据集。

Windows 上可以从干净提交制作开发包并复跑相同的浏览器用例。包测试会校验 SHA-256，在含中文和空格的新路径实际运行两次启动入口，核对实例状态。传入 `--screenshots-dir` 时还会比较包内前端文件与工作区构建产物，并使用包内 Host 与网页完成读写。

```text
node scripts/core/c25-dev-package.mjs --output-dir artifacts/c25-win-dev
node scripts/tests/test-memory-task0020-package.mjs --dir artifacts/c25-win-dev --screenshots-dir artifacts/packaged-screens
```

| 方法 | 接口调用与取舍 |
| --- | --- |
| 原句 | 整个问题作为一次 `query`，最多取 6 条。 |
| 关键词 | 按 NFKC、小写和中文分词去掉常见虚词，最多选 5 个不同词项。逐词取前 6 条，合并后按标题和正文命中筛选。 |
| 目录加关键词 | 用可见目录名及父路径与词项的匹配分选取最多两个并列首位目录，读取直属候选。候选较多时在目录内逐词查找。没有匹配目录或证据弱时使用同一身份的关键词搜索，另查有效短期例外。选定后逐条按 ID 复查。 |
| 单列的人工目录对照 | 只在有正例的题目上，按人工预期所在的目录读取全体当前直属邻居，不再按答案剔除邻居。它估计已知目录时的覆盖上限及阅读成本，不参与自动选择。 |

关键词和目录法最多保留三条。一般需命中两个不同词项，只有一个词时需命中该词。标题命中或超过一半的词项命中正文才提供基本支持。依次考虑相对得分、同目录互补主题及包含主题标题的临时例外。词汇差异、否定语义、分页上限和跨目录关系仍会造成漏召回或误召回。

`--questions` 可传入另一份 JSON 数组，每条含唯一 `id`、`role`（`writing`、`office`、`travel` 或 `river`）和非空 `question`。省略 `expected` 可只采集结果，空数组表示应无依据。三个自动方法的输入只包含问题和已认证的请求函数，答案不进入[检索逻辑](../scripts/tests/lib/topic-retrieval.mjs)。

输出保留每次调用、样例编号与实际 ID、选中版本和正文。精确命中要求预期与实际集合相同。漏与误按每题集合差累加。`returnedChars` 累计各次响应里的正文码点，含重复返回。`selectedChars` 仅算最终选择的正文。`responseBytes` 包含各次 JSON 响应体的 UTF-8 字节，无 HTTP 头。计数不包含测试准备、授权预检和后续状态变化验证。指标刻画接口选取证据的能力，不能推断模型理解程度。
