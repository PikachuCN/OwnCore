# 原始文件与版本

“文件”用于离线存放原件。文本、图片、音频和文档都按收到的字节保存。文件名和目录可以变化，已写入的版本可以再次下载。只有用户可用。工作台不解释、执行或自动加工原件，导入不会产生记忆、来源摘录、转写、OCR 或普通召回结果。

## 启用与体验

普通实例默认未启用。先停止测试实例并保留已有备份，将以下设置合入 `owncore.json` 的 `OwnCore.Modules`，保留已有模块及各自的设置。重启后解锁，在工作台选择“文件”，也可访问 `/#/files`。

```json
{
  "storage": { "Enabled": true }
}
```

Windows 开发体验包已为独立演示实例开启该模块。可按[体验指南](c25-dev-experience.md)导入 `示例文件/2026-12-31/` 里的虚构资料。示例需要手动选择，不会扫描本机目录。容器实例沿用现有 `/app/data` 与 `/app/attachments` 两个持久卷，必须一起保管，详见[部署与运维](deployment.md)。

- 建目录时可从工作台的内置图标中选择。上限为 16 层，不能把目录移到自己或子目录中。
- 在当前目录选“导入文件”，多选或拖放。单批 1–100 项，单项最多 **128 MiB（134,217,728 字节）**，允许空文件。代理另有限制时也须满足代理限制。一次只发送一项，某项失败不撤回已完成项。
- 同名文件再次导入得到独立资源。系统给显示名加序号，例如 `手记 (2).txt`，每个版本仍记原文件名。手工改名或移动遇到重名时需另选名称。比较名称时使用 Unicode NFC 和不变区域性大写。名称最多 255 个 UTF-16 代码单元，拒绝路径分隔符、纯空白、点目录、控制符及双向覆盖符。
- 选择文件时，工作台在后台逐件计算 SHA-256，登记批次后由服务端核对上传的内容。每次校验需要在内存中读取一件完整文件，超限项直接登记失败。可随时停止校验。首次选择时停止不会创建批次。浏览器须支持 Web Crypto 和 Web Worker，请使用本机回环地址或 HTTPS。
- 连接中断后，打开“导入记录”查看逐项结果。先核对“新导入”的目标目录，或“添加新版本”的文件名、所在目录和当前版本。追加版本时还可展开“技术详情”核对目标资源 ID。待传或可重试的失败项须重新选择原名、大小和内容都相同的文件。校验不符时不会上传，可以再次选择。已成功项不能重发。
- 旧批次缺少摘要时，请重新发起导入或添加新版本。若文件已改名、移动或产生了新版本，请打开最新文件核对后重新发起操作。若目录在选择期间变化，工作台会刷新路径并要求再次核对。超限或无效项需更正后另行导入。
- 搜索框按全实例**当前显示名**查找文件，显示它所在的路径。左树数字是目录直接包含的文件数。页首总量按每个版本的逻辑字节数相加，恢复版复用原对象，因此不代表实际占用空间。
- 点击文件查看版本记录，按原名下载。只有“添加新版本”才把新文件关联到已有资源。选历史版后可与当前版或另一个历史版核对时间、字节长度和摘要。恢复 V1 会在已有 V1、V2 后面增加 V3。选择版本、改名、移动都不改写任何旧版字节。

## 身份与接口

`OwnCore.Storage.Contracts` 中的 [OriginalVersionReference v1](contracts/storage-original-version-reference.v1.json) 固定一份原件的一次版本。`resourceId` 与 `versionId` 必须同时匹配，分别是 `res_` 和 `ver_` 加 32 位小写十六进制非空 GUID。实例之间的引用需由调用方明确实例归属。ID、摘要和客户端声明均不授予访问权。

全部接口以 `/api/storage` 开头。模块启用后，Host 依据可信能力目录授予所有者相应能力。服务还会核对所有者主体与服务端范围。六项能力均禁止授予助理。Cookie 的非 GET 请求需携带宿主防伪头，包括文件 PUT 和搜索。JSON 请求为 UTF-8、camelCase，最多 512 KiB，拒绝重复字段或额外字段。分页从 1 开始，每页 30 项。

| 方法与相对路径 | 能力 | 作用 |
| --- | --- | --- |
| `GET /folders`、`GET /files?folderId=…&page=1` | `storage.list` | 目录树和当前目录的文件。省略目录 ID 读根目录。 |
| `POST /search` | `storage.search` | 传 `query` 和可选 `page`。只查询元数据。 |
| `GET /statistics` | `storage.statistics` | 文件数、根目录直接文件数、版本数、逻辑字节数及导入上限。 |
| `POST /folders`、`PATCH /folders/{folderId}` | `storage.write` | 传 `name` 及可选 `parentId`、`iconKey`。修改须传 `expectedRevision`，省略上级或图标保留原值，显式 `null` 使其回到根目录或默认图标。 |
| `GET /files/{resourceId}` | `storage.versions` | 返回资源修订号及由新到旧的版本记录，包含原名、UTC 时刻、长度、SHA-256 和恢复来源。 |
| `PATCH /files/{resourceId}` | `storage.write` | 传 `displayName`、`folderId`（根目录为 `null`）及 `expectedRevision`。 |
| `GET /files/{resourceId}/versions/{versionId}/content` | `storage.download` | 校验归属、长度与摘要后，以 `application/octet-stream`、`attachment`、`nosniff`、`no-store` 返回字节。 |
| `POST /files/{resourceId}/restore` | `storage.write` 和 `storage.versions` | 传 `versionId`、`expectedRevision`，成功时返回新增版本。 |
| `POST /batches`、`PUT /batches/{batchId}/items/{itemId}` | `storage.write` | 先登记元数据，再逐项上传原始二进制流。 |
| `GET /batches?page=1`、`GET /batches/{batchId}` | `storage.list` | 批次概览和原顺序的逐项结果。 |

例如，在根目录登记一个三字节文本，随后向返回的待传项 PUT 三字节 `abc`，不含换行或 JSON 引号。

```json
{
  "folderId": null,
  "items": [
    {
      "originalName": "手记.txt",
      "byteLength": 3,
      "sha256": "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad"
    }
  ]
}
```

工作台为每个限额内的文件提交小写十六进制 `sha256`，从回执的 `expectedSha256` 核对首次选择。为兼容已有 API 调用，服务端允许省略摘要并始终计算实收内容的 SHA-256。省略时无法比对首次选择，工作台会禁止补传该项。追加版本时同样登记批次，但只允许一个项目，传一个已有 `targetResourceId` 和详情返回的 `expectedRevision`，不另选目录。批次的 `pending` 仅表示等待接收。只有 `succeeded` 项会指向已提交的资源和版本，`failed` 项带有原因码。

资源和目录的 `revision` 分开计数。改名、移动、追加或恢复成功均推进相应修订号。收到 `409 REVISION_CONFLICT` 时先重读详情，由已核实后重新发起操作。`409 ITEM_BUSY` 或 `409 ALREADY_IMPORTED` 时回看批次。`413 FILE_TOO_LARGE` 表示超限，`422 LENGTH_MISMATCH` 或 `DIGEST_MISMATCH` 表示传输与登记不符，`409 CONTENT_UNAVAILABLE` 表示原件或受控目录无法通过校验。不能以当前版替代缺失的旧版。权限不足时只返回通用错误，停用时不注册业务路由。

## 写入和恢复

宿主把元数据放在 `DataDirectory/storage/storage.db`。`AttachmentsDirectory/storage/` 中的 `store.id` 与元数据库匹配，`*.blob` 以宿主生成的不透明键命名。请勿在资源管理器中改名、替换、删除或单独复制这些对象。下载后由用户决定如何安全打开，不要运行不可信文件。请对实例和备份目录设置合适的操作系统权限，原件未做应用层加密。

1. 上传在同一内容目录创建独占的 `*.part`。服务端按流计数并校验，落盘后在停写栅栏保护的短事务内发布对象和版本回执。传输中断可按批次整件重试。重启只清理受管暂存文件。极窄的改名后提交前崩溃窗口可能留下未引用对象，当前保留它们，不对外提供，也不纳入备份。
2. `full-consistent` 包含元数据库快照、模块 JSON、脱敏配置、附件及清单。`snapshot-only` 也包含原件，不具备 JSON 恢复能力。两种模式都读取冻结快照中的对象集合，不包含上传中的临时文件。模块停用后已有库与原件仍进入受控维护，关闭期间不会运行常规迁移或中断恢复。
3. 使用匹配版本的 Host 和[运维入口](deployment.md)执行冷备或在线一致备份。恢复只写入全新空目录。`snapshot` 从数据库快照恢复，`json-export` 用结构化导出在新库中重建，后者可完全移除包内 `db/` 后复验。两者都需要 `attachments/`、对应清单和脱敏配置。恢复后重新设置所有者凭据，按同一 ID 对逐版下载并比较字节。
4. 丢失或损坏的对象、库和标记不配套、历史版本链断裂、清单不一致时，停止使用该备份。失败的目标目录不能继续当作空目录。保留原件和源实例，换一套已核验的完整备份恢复。回退只用旧版程序与其对应的升级前备份，在另一个新空目录恢复。

更多取舍见 [ADR-012](decisions/ADR-012-original-file-versions.md)。当前不提供物理删除、后台磁盘扫描、断点续传、自动去重覆盖、跨机同步或内容索引。

## 复验

先按[开发指南](development.md)锁定依赖并完成前端与 Release 构建。在仓库根目录运行以下命令。浏览器脚本需要本机 Chromium，所有运行用例只在新建的带标记隔离实例中写入合成资料。

```powershell
dotnet run --project tests/OwnCore.Verifier -c Release --no-build --no-restore -- --suite storage
if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
node scripts/tests/test-workspace-storage.mjs --screenshots-dir artifacts/storage-ui
if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
node scripts/tests/test-storage-operations.mjs --baseline-host artifacts/baseline/net10.0/OwnCore.Host.dll --size-boundary --write-fixture artifacts/transfer-a
if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
```

`--baseline-host` 需指向用旧源码独立构建的可运行 Host，保留其同目录依赖。省略时不作跨版本结论。`--size-boundary` 实发并取回 128 MiB。`--write-fixture` 接收尚不存在的目录，只保留虚构实例冷备与预期 ID。将整个夹具放到另一系统后运行 `node scripts/tests/test-storage-operations.mjs --read-fixture artifacts/transfer-a`，分别走快照与无 `db/` 的 JSON 恢复。反向传输需换新目录。Linux 容器持久化另用 `bash scripts/verify-compose-linux.sh`，在同版本镜像内检查重启、强制重建、快照和原 ID 下载。
