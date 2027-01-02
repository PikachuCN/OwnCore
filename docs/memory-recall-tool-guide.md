# OwnCore.Memory 跨 Harness 记忆检索工具最小调用说明

本文档定义外部或内置智能体运行框架（Agent / Harness）及程序化 HTTP 客户端调用 `OwnCore.Memory` 的最小标准约定。

## 1. 模块职责边界

- **`OwnCore.Memory`（确定性工具与事实库）**：负责记忆结论、适用条件、时效、核实状态、不可变修订链、来源摘录关联及空间细粒度授权的存储、检索与零正文审计留痕。所有授权校验、时间线有效性、单值事实冲突归并、来源脱敏与审计写入均由服务端强制执行，不依赖也不内置任何大模型调用、提示词拼接、搜索词改写或后台自主调度。关闭 AI 后，所有者仍可通过标准 HTTP 接口或工作台手工录入、检索、纠错和追溯。
- **调用方（Agent / Harness / 普通 HTTP 客户端）**：负责理解当前对话或任务意图，决定何时调用记忆检索、如何拆分或替换关键词、是否在未命中时换词重试、如何控制上下文 Token 预算以及如何组织最终回答。AI 从原始随想或整理稿中提炼候选结论属于调用方动作，须经 `POST /api/memory/proposals` 提交并遵循目标空间审核策略，自动采纳（`auto_accepted`）不等同于已核实（`owner_confirmed`）。

---

## 2. 检索入口与认证方式

- **唯一标准检索端点**：`POST /api/memory/recall`
- **请求头**：
  - `Authorization: Bearer <oc_agt_...>`（Agent / Service 独立凭据；严禁在 URL 查询串或命令行明文参数中暴露 Token）
  - `Content-Type: application/json`
  - `Accept: application/json`
- **JSON 严格模式**：所有字段区分大小写（`camelCase` 属性名、`snake_case` 枚举值），未定义字段一律拒绝 `422`（`UnmappedMemberHandling.Disallow`）。

---

## 3. 请求参数与查询语义（`MemoryRecallRequest`）

```json
{
  "query": "直飞航班",
  "spaceIds": ["spc_019c000000007000800000000000a001"],
  "lifecycle": "long_term",
  "workingGroup": null,
  "onlyOwnerConfirmed": false,
  "includeSourceRefs": true,
  "knowledgeAsOfUtc": null,
  "factAsOfUtc": null,
  "includeUnknownStart": false,
  "limit": 20,
  "offset": 0
}
```

### 3.1 关键词匹配与字面边界（`query`）

1. **规范化规则**：服务端使用确定性离线规范化器（Unicode `NFKC`、英文转小写、空白折叠为单空格、常见全角中文标点如 `，。！？：；（）【】「」` 折叠为对应 ASCII 标点），用户输入始终作为普通字面文本参数化处理，**绝不解释为 SQLite FTS 表达式操作符**（`AND`、`OR`、`NOT`、`NEAR`、`*`、`^`、引号与括号均按字面匹配）。
2. **匹配范围与四层确定性排序**：
   - 匹配当前可见版本的 `factKey`（事实键）、`displayTitle`（独立标题）、`statement`（完整正文）和 `details`（补充说明，参与匹配但不在标准召回列表展开返回）。
   - **来源原文不并入结论检索**：`source_refs` 中的原始摘录（`excerpt`）与来源标题（`locatorRedactedLabel`）绝不参与 `query` 关键词匹配，防止通过猜测私密原话词条探测受限记忆的存在或计数。
   - **确定性排序优先级**（无全局 BM25/IDF 跨空间词频统计，保证跨空间零统计侧信道泄露）：
     1. `MatchTier`：`4`（精确命中 `factKey`）> `3`（标题或正文连续命中完整 `query`）> `2`（空格分词的所有词项均在标题与正文组合中命中）> `1`（所有词项在 `factKey + displayTitle + statement + details` 联合命中）> `0`（`query` 为空或空白时全放行）；
     2. `AuthorityTier`：`3`（全员公共空间 `owner_confirmed`）> `2`（其他空间 `owner_confirmed`）> `1`（`auto_accepted`）；
     3. `RecencyUtc`：生效起点 `effectiveFromUtc`（缺省取 `recordedAtUtc`）降序；
     4. `MemoryId`：字典序升序稳定兜底。
3. **非语义检索与调用方换词职责**：
   - `POST /api/memory/recall` 执行严格确定性字面匹配（内部对 `>= 3` 个 Unicode 字符的词项启用可重建的进程内 SQLite FTS5 `trigram` 派生候选索引加速，对 `1~2` 字短词、空查询及历史双时间查询自动走等价兼容路径）。
   - 同义不同词（例如库内记录 `凤凰单丛乌龙茶`，查询 `铁观音` 或 `提神热饮`）会确定性返回 `totalCount: 0`。调用方在 0 命中或结果不足时，应自行拆词、去掉多余修饰词或换用同义关键词再次调用。
   - 请勿在 `query` 外额外包裹原文不存在的书名号或引号（如 `「关键词」` 会折叠为 `[关键词]` 并参与字面匹配）。

### 3.2 空间范围与工作组选项（`spaceIds`、`lifecycle`、`workingGroup`）

- **`spaceIds` 四态规则**：
  - 省略或 `null`（推荐泛搜）：自动限定在当前凭据获准读取的全部活跃空间（含已启用 Agent 默认可读的全员公共空间，受显式 `Deny` 与宿主 `ResourceScope` 上限约束）；
  - 显式非空数组 `["spc_..."]`：全量预检，若包含任一未授权、已归档不可见或不存在的空间，整次请求直接拒绝 `403 SPACE_ACCESS_DENIED`（绝不静默裁剪返回部分结果）；
  - 显式空数组 `[]`：拒绝 `422 EMPTY_SPACE_SELECTION`；
  - 含非法格式或重复 `SpaceId`：拒绝 `422 INVALID_IDENTIFIER` / `422 DUPLICATE_IDENTIFIER`。
- **`lifecycle`**：可选 `"long_term"` 或 `"short_term"`；省略时同时返回当前未过期且未关闭的长短期有效结论。短期记忆到期（`expiresAtUtc <= now`）或关闭后自动退出常规召回，不执行物理删除。
- **`workingGroup`**：可选 `{ "spaceId": "spc_...", "ownerPrincipalId": null, "workingGroupKey": "task-42" }`。带工作组键的短期记忆（如单次写作任务临时语言例外）仅在携带匹配三元组时参与召回并可临时覆盖同槽位公共默认；非 Owner 省略 `ownerPrincipalId` 时自动绑定当前调用主体，传他人主体返回 `403 FORBIDDEN`。

**按目录和 ID 读回。** 用同一身份请求 `GET /api/memory/spaces` 和 `GET /api/memory/directory-tree`，按 `spaceId`、`parentFolderId` 还原获准路径。可用 `spaceIds: [spaceId]`、`folderId`、`folderScope: "direct"` 列出该目录直属记忆。改名不影响 ID，移动后需重新列目录。

可选字段 [`memoryId`](contracts/memory-recall-by-id-request.v1.json) 只筛选一条记忆。省略或传 `null` 沿用普通召回。传入时与空间、目录、关键词、生命周期、工作组和时间条件取交集，同一单值槽位仍先确定有效版本和胜出记录。显式空间未授权时整次拒绝。合法 ID 在获准范围内没有有效命中时返回空结果，不能以此推断该 ID 的存在性。调用方应重新核对返回的空间、目录、ID 和修订号，遇到变动或权限错误就放弃旧候选。多次调用不能提供跨请求一致性快照。

主题正文和临时安排可能分属不同目录。可再按相同主体的原获准范围查询未到期的短期例外。不要把历史依据当成当前事实。详见[主题记忆与无模型检索](memory-topics.md)。

### 3.3 来源摘录选项（`includeSourceRefs`）

- `includeSourceRefs: false`（默认）：不加载来源列表，`sources` 返回空数组 `[]`，适合日常低开销结论召回。
- `includeSourceRefs: true`：按每条来源链接逐项校验权限：
  - `excerptShareMode` 默认锁定为 `"owner_only"`。即使调用方具备 `memory.source.read` 能力与空间 `canReadSource: true`，只要链接为 `"owner_only"`，服务端固定返回 `"availability": "restricted"`、`"locatorRedactedLabel": null`、`"excerpt": null`；
  - 来源已软删除时固定返回 `"availability": "deleted"` 及双 `null`；
  - 仅在所有者显式放宽分享模式且调用方同时具备目标空间读权与源空间读源权时，才返回 `"availability": "visible"` 与摘录正文。

### 3.4 待审提议与冲突提示

- **未审核提议绝不进入 `recall`**：处于 `pending` 或 `rejected` 的提议在 `POST /api/memory/recall` 中始终不可见。
- **返回项冲突提示字段**：
  - `hasPendingCompetingProposal: true`：当前可见空间内存在针对该记忆或同一单值槽位（`subjectKind + subjectKey + factKey`）的待审提议；
  - `hasConfirmedFactConflict: true`：多个可见空间对同一单值槽位存在同等级已核实的不同结论；
  - `hasScheduledUpdate: true`：该记忆存在尚未到达生效时间的未来计划修订。

### 3.5 双时间历史与原始版本追溯（`knowledgeAsOfUtc`、`factAsOfUtc`、`includeUnknownStart`）

- 传入 `knowledgeAsOfUtc`（当时已知修订截止时间）或 `factAsOfUtc`（事实有效时间点）即进入**历史追溯模式**，前置要求调用方同时具备 `memory.history.read` 能力与目标空间 `canReadHistory: true`（全员公共空间默认不开放历史读权，须显式授权）。
- 若某版本在 `knowledgeAsOfUtc` 当时有效、但事后被纠错修订（`correction`）撤回，响应项会附带 `postHocAudit: { "laterRetractedByRevision": 2, "retractedAtUtc": "..." }`；仅润色表述（`wording_fix`）不标记为历史错误。
- 无明确生效起点（`validFrom.precision == "unknown"`）且 `factAsOfUtc < recordedAtUtc` 的记录默认不混入 `items`，仅当 `includeUnknownStart: true` 时单独放入 `uncertainStartItems`（标记 `validityCertainty: "unknown_start_prior_to_record"`）。

### 3.6 分页与留痕

- **`limit`**：`1..200`（默认 `20`，超出返回 `422 INVALID_LIMIT`）；**`offset`**：`>= 0`（默认 `0`，负数返回 `422 INVALID_OFFSET`）。
- **`totalCount`**：当前可见有效结论集中满足 `query` 的总条数（不含 `uncertainStartItems`）。
- **强制审计留痕**：每次成功写出真实召回结果前，服务端先原子写入 12 列零正文审计表（仅记录 `correlationId`、主体、凭据 ID、`memoryId`、`revision`、投影类别与写出状态，不含查询词与记忆正文）；若审计落盘失败，服务端 Fail-Closed 返回 `503 RECALL_LOG_WRITE_FAILED` 且不返回任何记忆内容。

---

## 4. 常见错误码速查表

| HTTP 状态码 | `errorCode` | 含义与调用方处理建议 |
|---|---|---|
| `401` | `UNAUTHENTICATED` | 缺少 Bearer Token、凭据已吊销/过期或所属 Agent 已停用（非网络故障，勿盲目高频重试） |
| `403` | `FORBIDDEN_CAPABILITY` | 凭据缺少 `memory.read`（常规召回）或 `memory.history.read`（历史时间点追溯） |
| `403` | `SPACE_ACCESS_DENIED` | 显式 `spaceIds` 或 `workingGroup.spaceId` 含未授权/不存在空间。停止当前查询，核对原范围或请求所有者授权，禁止省略原限制重试 |
| `403` | `FORBIDDEN` | 非 Owner 尝试查询他人 `workingGroup` |
| `404` | `NOT_FOUND` | `memory` 模块当前已在宿主配置中禁用 |
| `413` | `REQUEST_BODY_TOO_LARGE` | 宿主拒绝过大的请求体。保留原稿并缩小请求，前置代理也可能直接拒绝 |
| `422` | `EMPTY_SPACE_SELECTION` | 传入了空数组 `"spaceIds": []`（泛搜请省略 `spaceIds` 或传 `null`） |
| `422` | `DUPLICATE_IDENTIFIER` / `INVALID_IDENTIFIER` | `spaceIds` 含重复项，或空间、记忆等 ID 的格式不正确 |
| `422` | `WORKING_GROUP_OWNER_REQUIRED` | Owner 身份携带 `workingGroup` 时未显式指明 `ownerPrincipalId` |
| `422` | `INVALID_LIMIT` / `INVALID_OFFSET` / `INVALID_JSON` | 分页参数越界、枚举值非合法 `snake_case` 或包含未知 JSON 字段 |
| `503` | `RECALL_LOG_WRITE_FAILED` / `BACKUP_IN_PROGRESS` | 审计留痕写库受阻或系统正处于一致性备份停写窗口，可稍后退避重试 |

---

## 5. 标准 HTTP 客户端调用示例（零外部 SDK）

```javascript
// Node.js 24+ 原生 fetch 示例：先按具体关键词查，0 命中时由调用方主动换词重试
async function recallWithSynonymFallback(baseUrl, bearerToken, candidateQueries) {
  for (const query of candidateQueries) {
    const res = await fetch(`${baseUrl}/api/memory/recall`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${bearerToken}`,
        'Content-Type': 'application/json',
        Accept: 'application/json',
      },
      body: JSON.stringify({
        query,
        includeSourceRefs: true,
        limit: 10,
        offset: 0,
      }),
    });

    if (!res.ok) {
      const err = await res.json().catch(() => ({}));
      throw new Error(`Memory recall failed: HTTP ${res.status} (${err.errorCode ?? 'UNKNOWN'})`);
    }

    const payload = await res.json();
    if (payload.totalCount > 0) {
      return { matchedQuery: query, payload };
    }
  }
  return { matchedQuery: null, payload: { totalCount: 0, items: [], uncertainStartItems: [] } };
}
```

一键运行完整合成演练（自动启停隔离临时实例，覆盖录入、审核、关键词检索、`owner_only` 原话隔离、未授权 `403`、同义未命中与换词、纠错、自然到期、进程重启与撤权）：

```powershell
node scripts/tests/test-memory-task0016-tool-drill.mjs --fts both
```
