# CrochetGen Phase B 开发计划

## 1. 文档目的

把 PRD v2.0.0 的 Phase B 交付物拆成可独立提交、可独立验收的任务，并明确本阶段**刻意不做**的事情。

Phase A 已经交付「创意 → 结构化设计规格 → 人工确认」的离线闭环（A-01 至 A-12，全部已合并）。
Phase B 在其之上补齐「已确认设计 → 概念图 → 部件计划 → 部件模型任务」这一段，让每个部件能进入
既有的 OBJ/STL 导入与图解流程。

## 2. 已确认的范围决策

PRD 24.1 把两个问题标记为「阻断 Phase B」。本阶段按下列决策执行：

| 问题 | 决策 |
|---|---|
| 首个 3D 提供商与费用上限 | **本阶段不选服务商。** 3D 只做手工上传兜底，不接任何 3D 生成服务 |
| 概念图使用哪种服务 | **两种方式都支持。** 用户上传自己的设计图，以及通过 Provider 接口生成候选图 |
| 是否现在接真实付费 API | **不接。** 概念图 Provider 与 Phase A 的 `CreativeProvider` 同构，本阶段只提供确定性离线假实现 |

因此 Phase B 全程**不产生任何真实费用，不需要任何第三方凭证，可完全离线测试**。

真实服务商接入推迟到 Phase B 的接口稳定之后，作为独立任务处理。

## 3. 范围

### 3.1 本阶段交付

- `ConceptAsset` 实体：用户上传与 Provider 生成两种来源、多视图角色、候选选择与拒绝、资产版本与谱系。
- `ConceptProvider` 契约与确定性离线假实现，与 `CreativeProvider` 同构。
- `PartPlan` 实体：从已确认 `DesignSpec` 推导可编辑的部件树，含语义类型、对称关系、父装配部件。
- 部件任务编排：每个部件一个独立任务，独立状态机，单件失败不影响其他部件。
- 幂等提交：重复提交同一部件任务不产生第二个任务，为将来的计费提供商预留防重复计费保证。
- 费用记录字段：本阶段全部为零或空，但结构就位。
- 手工模型上传兜底：把部件任务的产物指向既有 OBJ/STL 上传流程产生的 job。
- 部件与概念图的工作区界面，接在 A-06 建立的三工作区壳内。

### 3.2 本阶段明确不做

- 不选择、不接入、不调用任何真实 3D 生成服务。
- 不选择、不接入、不调用任何真实图片生成服务。
- 不做 GLB/GLTF 导入与标准化管线（Phase C）。
- 不做 BOM 计算（Phase D）。
- 不做实物试钩校准（Phase E）。
- 不做认证、授权、限流、多用户（VPS 部署前的独立议题）。
- 不改变 Phase A 已确认的 `DesignSpec` v2 契约；新实体一律新增文件，不修改既有 schema。

### 3.3 不可回退的既有能力

以下功能在 Phase B 全程必须保持可用且被回归测试覆盖：

- 现有「导入模型 → 图解 → 多部件项目 → PDF」流程。
- Phase A 的创意、设计、部件三个工作区与全部创意 API。
- `npm.cmd test`、`npm.cmd run smoke:web`、`npm.cmd run smoke:creative` 全绿。

## 4. Backlog 总览

| ID | 优先级 | 任务 | 估算 | 主要依赖 |
|---|---|---|---:|---|
| B-01 | P0 | ConceptAsset 与 PartPlan 数据契约、Schema 与 ADR | 3 SP | A-01 |
| B-02 | P0 | 概念图资产存储与不可变版本 | 3 SP | B-01 |
| B-03 | P0 | 概念图上传 API（用户自带图，含类型与大小门禁） | 3 SP | B-02 |
| B-04 | P0 | ConceptProvider 契约与确定性离线假实现 | 3 SP | B-01 |
| B-05 | P0 | 概念图生成编排、候选管理、幂等与失败恢复 | 5 SP | B-03、B-04 |
| B-06 | P0 | 概念图工作区界面：候选、选择、拒绝、上传、待确认标记 | 5 SP | B-05 |
| B-07 | P0 | 部件计划推导、编辑与确认 API | 5 SP | B-01 |
| B-08 | P0 | 部件任务状态机、幂等键与费用记录 | 5 SP | B-07 |
| B-09 | P0 | 手工上传兜底：部件任务绑定既有 job | 3 SP | B-08 |
| B-10 | P0 | 部件任务界面：批量创建、逐件状态、失败隔离、重试 | 5 SP | B-08、B-09 |
| B-11 | P0 | 失效传播扩展：设计改动使概念图与部件任务过期 | 3 SP | B-05、B-08 |
| B-12 | P0 | 端到端验收、烟测和文档 | 5 SP | B-01 至 B-11 |

P0 总量：48 SP。

## 5. 数据契约

### 5.1 ConceptAsset

```json
{
  "schemaVersion": "2.0.0",
  "id": "uuid",
  "projectId": "uuid",
  "revision": 1,
  "designRevision": 3,
  "role": "primary | front | side | back | other",
  "source": "user-upload | provider",
  "status": "candidate | selected | rejected",
  "mediaType": "image/png",
  "byteLength": 148213,
  "sha256": "…",
  "unclearRegions": ["背面结构未在图中体现"],
  "provider": { "name": "fake", "model": "…", "promptVersion": "…", "seed": 12345 },
  "referenceHashes": [],
  "createdAt": "ISO-8601",
  "selectedAt": null
}
```

- 每个 `designRevision` 下最多一个 `status: "selected"` 的 `primary` 资产。
- `unclearRegions` 是必需字段：概念图里看不清的结构必须显式标出，系统不得假装确定。
- 用户上传的资产 `provider` 为 `null`，`source` 为 `user-upload`。

### 5.2 PartPlan

```json
{
  "schemaVersion": "2.0.0",
  "projectId": "uuid",
  "revision": 1,
  "designRevision": 3,
  "conceptAssetId": "uuid | null",
  "status": "draft | confirmed",
  "parts": [
    {
      "id": "head",
      "name": "头部",
      "semanticType": "head | body | limb | ear | tail | accessory | other",
      "quantity": 1,
      "targetDimensionsMm": { "x": 92, "y": 86, "z": 88 },
      "mainAxis": "y",
      "startSide": "negative",
      "paletteId": "orange",
      "construction": "crochet | accessory | manual-import",
      "symmetryLabel": "left-right | radial | null",
      "parentPartId": "body | null",
      "gaugeWarning": null
    }
  ],
  "createdAt": "ISO-8601",
  "confirmedAt": null
}
```

- 部件树的初值从已确认 `DesignSpec` 的 `parts` 推导，之后独立演进。
- `parentPartId` 必须引用同一计划内的部件，且不得成环。
- 对称重复件仍然只有一条记录，通过 `quantity` 表达（延续 A-09 的规则）。
- `gaugeWarning` 记录尺寸低于当前 gauge 可表达阈值的部件，是警告不是阻断。

### 5.3 PartTask

```json
{
  "schemaVersion": "2.0.0",
  "id": "uuid",
  "projectId": "uuid",
  "partPlanRevision": 1,
  "partId": "head",
  "idempotencyKey": "…",
  "status": "draft | awaiting-confirmation | queued | running | succeeded | failed | cancelled",
  "provider": "manual-upload",
  "modelJobId": "uuid | null",
  "cost": { "currency": null, "amount": 0, "estimated": false },
  "error": { "code": "…", "message": "…" } ,
  "createdAt": "ISO-8601",
  "updatedAt": "ISO-8601"
}
```

- 状态集合按 PRD V2-FR-05 固定，本阶段 `manual-upload` 只会走
  `draft → awaiting-confirmation → queued → succeeded | failed | cancelled`。
- `idempotencyKey` 由「部件计划修订 + 部件 id + 提供商」派生，重复提交返回既有任务。
- `cost` 结构就位但本阶段恒为零，接入付费提供商时无需迁移数据。

## 6. 失效传播扩展

沿用 A-10 建立的 `downstreamState` 机制，Phase B 让下列阶段真正开始产出并因此可能过期：

| 修改内容 | 失效结果 |
|---|---|
| 已确认设计被编辑 | `concept` 过期；已选概念图标记为过期，需要重新确认 |
| 概念图重新选择 | `partPlan` 过期 |
| 部件计划确认内容变化 | 对应部件任务与其模型标记为过期 |
| 单个部件任务失败 | 只影响该部件，其他部件与项目状态不变 |

Phase B 仍然不删除任何下游数据，只更新状态。

## 7. 测试矩阵

| 层级 | 重点 | 对应任务 |
|---|---|---|
| 单元 | ConceptAsset/PartPlan Schema、部件树推导、成环检测、幂等键派生 | B-01、B-04、B-07、B-08 |
| 仓储 | 二进制资产原子写、不可变版本、重启、损坏文件、路径安全 | B-02 |
| HTTP | 状态码、大小与类型门禁、幂等、冲突、错误格式 | B-03、B-05、B-07、B-08 |
| 静态前端 | 必需 DOM、标签、模块入口 | B-06、B-10 |
| 浏览器 | 上传、生成、选择、确认部件树、批量任务、失败隔离、刷新恢复 | B-06、B-10、B-12 |
| 回归 | Phase 0 上传/图解/PDF 与 Phase A 全部创意流程 | B-12 |
| 安全 | 图片类型伪装、超大文件、路径穿越、密钥与堆栈泄漏 | B-02、B-03、B-12 |
| 可访问性 | 键盘、焦点、错误关联、状态播报、对比度 | B-06、B-10、B-12 |

### 7.1 必备端到端用例

1. 确认设计规格后进入概念图工作区。
2. 上传一张自己的设计图并选为主参考图。
3. 用离线 Provider 生成候选图，拒绝其中一张，选择另一张。
4. 概念图中标记一处「背面结构待确认」。
5. 未选择概念图时不能确认部件计划。
6. 从已确认设计推导部件树，修改一个部件的父装配部件。
7. 尝试制造父子成环并被拒绝。
8. 确认部件计划。
9. 批量创建部件任务，重复提交不产生第二批任务。
10. 一个部件手工上传模型并成功绑定既有 job。
11. 一个部件任务标记失败，其他部件不受影响。
12. 编辑已确认设计后，概念图和部件任务显示为过期。
13. 重启服务后全部状态恢复。

## 8. 退出门槛

- 3 个固定创意能稳定完成「设计规格 → 概念图 → 部件任务」。
- 任务刷新可恢复；重复提交不产生重复任务。
- 单部件失败不破坏项目或其他部件。
- `npm.cmd test`、`smoke:web`、`smoke:creative`、`smoke:concept` 全部通过。
- 桌面与 390px 移动端 Lighthouse accessibility 为 100。
- 浏览器控制台无未解释错误。
- 全程无任何真实付费调用与第三方凭证。

## 9. 风险

| 风险 | 触发信号 | 应对 |
|---|---|---|
| 二进制资产处理引入路径或类型漏洞 | 接受未校验的上传文件名或 MIME | 服务端按内容嗅探类型，文件名一律由服务端生成 |
| Phase C 内容渗入 | 开始写 GLB 解析或几何标准化 | 严格按 3.2 节排除，只保留 `modelJobId` 指针 |
| 提前接入付费服务 | 出现真实 API 域名或凭证读取 | 本阶段禁止；Provider 只有离线假实现 |
| 部件树与 DesignSpec 双写漂移 | 两处都能改部件且互相覆盖 | `PartPlan` 从设计推导后独立演进，来源修订号显式记录 |
