# CrochetGen Phase D 开发计划

## 1. 文档目的

把 PRD v2.0.0 的 Phase D 交付物拆成可独立提交、可独立验收的任务，并明确本阶段**刻意不做**的事情。

Phase A 至 C 已经全部完成并验收通过：创意 → 结构化设计规格 → 概念图 → 部件计划 →
模型标准化 → 可钩织性门禁 → 每部件一份锁定的 Pattern JSON。

Phase D 补的是**BOM v1 与完整项目包**：从锁定图解算出线材、填充棉和辅料用量，
标出置信等级，并把概念、图解、装配和 BOM 打成一份可独立使用、可追溯的项目包。

## 2. 阻断约束：系数还没有来源

PRD 24.1 有两条标记为「阻断 Phase D」，都需要**领域顾问**先确认：

| 问题 | 现状 |
|---|---|
| P0 通用针法耗线系数和默认损耗率如何取得 | **未确认**。建议先用统一材料制作标准样片并称重 |
| 填充程度对应的克数采集规范和容许误差 | **未确认** |

这两条不定，就没有任何数字可以支撑「买几团线」这个结论。

### 2.1 本阶段怎么处理

**不等。** 但也不假装有答案。做法是把系数从代码里彻底移出去，变成一份带版本和来源的数据：

```json
{
  "bomFormulaVersion": "1.0.0",
  "coefficients": {
    "sc": { "metresPerStitch": null, "source": null },
    "inc": { "metresPerStitch": null, "source": null },
    "dec": { "metresPerStitch": null, "source": null },
    "mr": { "metresPerStitch": null, "source": null },
    "seamAllowanceMetres": { "value": null, "source": null },
    "wasteRate": { "value": null, "source": null },
    "stuffingDensityGramsPerCm3": { "value": null, "source": null }
  }
}
```

规则只有一条，但它决定了整个阶段的形状：

> **任何一项系数的 `source` 为空，引擎就必须拒绝给出对应的克数与购买团数，
> 并把该项标为置信等级 D「规格不完整」，同时列出缺的是哪一项。**

于是：

- Phase D 可以**完整地建成并端到端测试**：结构、汇总、重复件累计、包装取整、
  修订与谱系、项目包导出，全部可以用一份 `source` 为空的占位系数表跑通，
  产出的每一项都诚实地标着「规格不完整」。
- 领域顾问给出实测数据的那一天，**是一次数据变更，不是一次代码变更**：
  填上数值和来源，置信等级自动从 D 升到 C 或 B，无需改任何逻辑。
- 在那之前，界面和 PDF 上**不会出现任何看起来可信的购买数量**。

这条规则和 Phase A 至 C 一路的纪律是同一条：**系统不知道的时候要说不知道。**
一个标着「未校准估算」的数字，用户会拿去买线；一个标着「规格不完整、缺少针法耗线系数」的
空位，他知道这件事还没做完。两者的差别不是措辞，是会不会买错线。

### 2.2 什么时候必须停下来问

如果出现下面任何一种情况，说明在拿猜测冒充数据，必须停下来找领域顾问：

- 想给某个系数填一个「差不多的」默认值让流程跑通。
- 想在 `source` 为空时仍然显示一个购买团数，哪怕加了免责声明。
- 想用别的材料的系数近似当前材料。

## 3. 范围

### 3.1 本阶段交付

- 材料档案扩展：线材色号、每团克数、每团米数、建议损耗率、可选供应商 SKU。
- 项目调色板：设计颜色与实际线材颜色分开记录，映射由人工完成。
- 版本化系数表：带 `bomFormulaVersion` 与逐项 `source`，缺来源即降级。
- 确定性线材用量引擎：输入只来自通过校验的 Pattern JSON 的 stitch token 计数。
- 填充棉与离散辅料计算。
- 置信等级判定（D/C/B/A）与缺失项报告。
- `BomRevision`：不可变修订、锁定输入、公式版本与谱系。
- `AssemblyVersion`：把既有多部件装配说明版本化。
- 完整项目包导出：PDF、JSON、ZIP，三者内容必须一致。
- BOM 与装配接入既有失效传播（C-11 的 `deriveDownstreamState` 补上这两个阶段）。

### 3.2 本阶段明确不做

- **不发明任何系数。** 见第 2 节。
- 不做实物耗线记录与系数校准（Phase E）——本阶段只留下 `TrialRecord` 能挂上去的位置。
- 不做自动的设计色到线材色匹配。颜色映射是人工决定，系统只做候选提示不做自动绑定。
- 不做供应商比价、库存或采购集成。
- 不接入任何真实付费服务；全程离线可测（延续 Phase B、C 的决策）。
- 不改变 `DesignSpec`、`ConceptAsset`、`PartPlan`、`ModelAsset` 的既有字段。
  `PartTask` 与 Pattern JSON 只允许**新增**字段。

### 3.3 不可回退的既有能力

- Phase 0 的「导入模型 → 图解 → 多部件项目 → PDF」全流程。
- Phase A 的创意与设计工作区；Phase B 的概念图与部件计划；Phase C 的模型标准化与图解贯通。
- `npm.cmd test` 与四个烟测（`smoke:web`、`smoke:creative`、`smoke:concept`、`smoke:model`）全绿。
- `package.json` 保持零 runtime 依赖。PDF 与 ZIP 都必须自研或复用既有实现。

## 4. Backlog 总览

| ID | 优先级 | 任务 | 估算 | 主要依赖 |
|---|---|---:|---:|---|
| D-01 | P0 | `MaterialProfile` 扩展、`ProjectPalette`、`BomRevision` 契约、Schema 与 ADR | 3 SP | C-01 |
| D-02 | P0 | 版本化系数表与「无来源即降级」规则 | 3 SP | D-01 |
| D-03 | P0 | 材料档案扩展 API（色号、包装规格、损耗率、SKU） | 3 SP | D-01 |
| D-04 | P0 | 项目调色板与部件颜色绑定，设计色与线材色分开记录 | 5 SP | D-03 |
| D-05 | P0 | 线材用量引擎：从锁定 Pattern JSON 的 token 计数推导 | 5 SP | D-02、D-04 |
| D-06 | P0 | 填充棉与离散辅料计算 | 3 SP | D-02 |
| D-07 | P0 | 置信等级判定与缺失项报告 | 3 SP | D-05、D-06 |
| D-08 | P0 | `BomRevision` 存储、不可变修订与谱系 | 3 SP | D-07 |
| D-09 | P0 | BOM API 与失效传播接入 | 5 SP | D-08 |
| D-10 | P0 | `AssemblyVersion`：既有装配说明版本化 | 3 SP | D-01 |
| D-11 | P0 | 完整项目包导出：PDF / JSON / ZIP 三者一致 | 8 SP | D-09、D-10 |
| D-12 | P0 | 端到端验收、烟测和文档 | 5 SP | D-01 至 D-11 |

P0 总量：49 SP。

## 5. 数据契约

### 5.1 系数表

```json
{
  "schemaVersion": "2.0.0",
  "bomFormulaVersion": "1.0.0",
  "createdAt": "ISO-8601",
  "coefficients": {
    "<key>": {
      "value": 0.0123,
      "unit": "metre-per-stitch",
      "source": {
        "kind": "measured-swatch | research-baseline | vendor-spec",
        "reference": "2026-09 统一材料标准样片第 3 批",
        "sampleCount": 12,
        "confidence": "C"
      }
    }
  }
}
```

- `source` 为 `null` 时，任何依赖该系数的输出一律不得给出数值。
- `kind` 必须显式区分「实测样片」「研究基线」和「厂商标称」——三者可信度完全不同。
- 系数表本身是不可变版本；改一个数值就是一个新的 `bomFormulaVersion`。

### 5.2 BomRevision

```json
{
  "schemaVersion": "2.0.0",
  "id": "uuid",
  "projectId": "uuid",
  "revision": 1,
  "bomFormulaVersion": "1.0.0",
  "lockedInputs": {
    "partPlanRevision": 6,
    "patterns": [{ "partId": "body", "jobId": "uuid", "patternSha256": "…" }],
    "materialProfiles": [{ "id": "uuid", "revision": 2 }],
    "paletteRevision": 3
  },
  "items": [
    {
      "kind": "yarn | stuffing | notion",
      "materialProfileId": "uuid | null",
      "colorCode": "…",
      "baseMetres": null,
      "seamAllowanceMetres": null,
      "wasteMetres": null,
      "totalMetres": null,
      "estimatedGrams": null,
      "purchaseUnits": null,
      "confidence": "D",
      "missing": ["针法耗线系数尚无来源"]
    }
  ],
  "confidence": "D",
  "status": "spec-incomplete | uncalibrated | profile-calibrated | physically-verified",
  "createdAt": "ISO-8601"
}
```

- `lockedInputs` 是这份 BOM 的全部依据，逐项带哈希或修订号——**相同输入与公式版本必须得到相同 BOM**。
- 任何一项数值为 `null` 时，`missing` 必须非空并说明缺的是什么。
- BOM 修订不可变。产生校准后创建新修订，不重写旧的。

### 5.3 ProjectPalette

```json
{
  "revision": 3,
  "entries": [
    {
      "designPaletteId": "orange",
      "designHex": "#c96832",
      "materialProfileId": "uuid | null",
      "colorCode": "…",
      "mappedBy": "user",
      "mappedAt": "ISO-8601"
    }
  ],
  "unmapped": ["cream"]
}
```

- 设计颜色与实际线材颜色**分开记录**，`materialProfileId` 为 `null` 即未映射。
- `mappedBy` 只有 `user` 一个取值：本阶段不做自动绑定，系统最多给候选提示。
- `unmapped` 是必需字段，规矩与 `ModelManifest.unmapped` 一致。

## 6. BOM 计算与置信等级

### 6.1 计算

严格按 PRD 13.2 至 13.4。要点：

- 针法数量**只**来自通过校验的 Pattern JSON 的 `rounds[].tokens[]`，
  按 `type` 汇总。AI 对话不得提供任何用量数字。
- `MR`、`sc`、`inc`、`dec`、`FO`、缝合与藏线各用各的系数。
- 重复部件按项目数量累计。
- 计算过程保留未取整值，**只有展示购买包装时才向上取整**。
- 同色同规格跨部件汇总；不同批次默认不合并。
- 填充棉体积只来自通过封闭性检查的标准化网格——Phase C 的产物正好满足。

### 6.2 置信等级

| 等级 | 展示状态 | 判定条件 |
|---|---|---|
| D | 规格不完整 | 缺少包装规格、材料映射、有效图解，**或任一系数无来源** |
| C | 未校准估算 | 全部系数有来源但都是研究基线，无该材料实物样本 |
| B | 材料档案校准 | 使用同材料、钩针和相近 gauge 的合格样本 |
| A | 实物已验证 | 当前锁定项目版本已完成合格称重和复核（Phase E 才可能达到） |

**本阶段的现实预期是全部落在 D。** 这不是缺陷，是如实反映「系数还没有来源」这件事。
退出门槛按 D 级的正确性来验：结构、汇总、取整逻辑和缺失项报告必须全对。

## 7. 失效传播扩展

C-11 已经把 `deriveDownstreamState` 收成一套，`assembly` 与 `bom` 两个阶段一直是 `not-started`。
Phase D 让它们真正开始产出，因此也可能过期：

| 修改内容 | 失效结果 |
|---|---|
| 任一部件图解重新生成 | 该部件参与的装配与 BOM 过期 |
| 材料档案或调色板映射改动 | BOM 过期，装配不受影响 |
| 系数表升到新的 `bomFormulaVersion` | 既有 BOM 标为「按旧公式计算」，不自动重算 |
| 部件数量改动 | BOM 过期，装配过期 |

继续按内容签名判定，不按版本号；继续只更新状态、不删除任何下游数据。

## 8. 测试矩阵

| 层级 | 重点 | 对应任务 |
|---|---|---|
| 单元 | 系数无来源即降级、token 汇总、取整边界、置信判定 | D-02、D-05、D-07 |
| 黄金样例 | 固定项目的材料汇总、重复件累计、包装取整 100% 正确 | D-05、D-12 |
| 仓储 | BOM 修订不可变、重启、损坏文件、路径安全 | D-08 |
| HTTP | 状态码、幂等、冲突、错误格式不泄漏 | D-03、D-09 |
| 一致性 | 页面、PDF、JSON 三处 BOM 完全一致 | D-11 |
| 确定性 | 相同输入与公式版本产出逐字节相同的 BOM | D-05、D-12 |
| 回归 | Phase 0 至 C 全部流程 | D-12 |
| 可访问性 | 键盘、焦点、错误关联、对比度（Lighthouse 100） | D-11、D-12 |

### 8.1 必备端到端用例

1. 系数无来源时，BOM 给出结构与针法计数，但不给克数和购买团数。
2. 缺失项报告明确指出缺的是哪一个系数。
3. 补上一项系数的来源后，只有依赖它的项目升级，其余仍为 D。
4. 材料档案缺每团米数时，该材料的购买团数为空并标「规格不完整」。
5. 设计色未映射到线材色时，对应 BOM 项标为未映射而不是按设计色估算。
6. 重复部件（数量 2）的用量按 2 倍累计。
7. 同色同规格跨部件汇总成一项；不同色号分成两项。
8. 计算过程保留未取整值，只有购买团数向上取整。
9. 相同输入与公式版本产出逐字节相同的 BOM。
10. 改一个部件的图解后，只有该部件参与的 BOM 项过期。
11. 系数表升版后，既有 BOM 标为「按旧公式计算」且不被自动重写。
12. 页面、PDF 和 JSON 三处的数量、色号与置信等级完全一致。
13. 任一部件存在结构错误时，整套包不得标为「可开始试钩」。
14. 未规划装配时可以导出草稿，但缺失内容被醒目标记。
15. 重启后 BOM 修订、装配版本与项目包内容逐字节恢复。

## 9. 退出门槛

- 固定黄金样例的材料汇总、重复件累计和包装取整 100% 正确。
- 页面、PDF 和 JSON 的 BOM 完全一致。
- 所有 BOM 项可追溯到锁定输入和公式版本。
- **任一系数无来源时，对应数值一律为空并标注缺失项**——没有一个数字是猜出来的。
- 相同输入与公式版本产出逐字节相同的 BOM。
- `npm.cmd test` 与五个烟测（新增 `smoke:bom`）全部通过。
- 桌面与 390px Lighthouse accessibility 为 100；浏览器控制台无未解释错误。
- `package.json` 仍为零 runtime 依赖。
- 全程无任何真实付费调用与第三方凭证。

## 10. 风险

| 风险 | 触发信号 | 应对 |
|---|---|---|
| 用一个「差不多的」默认系数让流程跑通 | 代码里出现字面量系数，或 `source` 有默认值 | 系数只能来自数据文件；`source` 为空即降级，有测试锁死 |
| 免责声明代替空值 | 出现「仅供参考」的购买团数 | 无来源时字段必须是 `null`，不是一个带注脚的数字 |
| 浮点误差让「相同输入产出相同 BOM」不成立 | 汇总顺序影响末位 | 汇总按固定键排序；展示前才取整；产出哈希纳入测试 |
| PDF/JSON/页面三处各算一遍导致不一致 | 三处各有一份计算逻辑 | 只有一个引擎，三处都消费同一份 `BomRevision` |
| 引入 npm 依赖做 ZIP 或 PDF | `package.json` 出现 `dependencies` | 复用既有 PDF 实现；ZIP 用 store 模式自研，退出门槛直接断言零依赖 |
| Phase E 内容渗入 | 开始写实物称重与系数回归 | 本阶段只留挂载点，不做校准 |

## 11. 相关文档

- `CrochetGen_PRD_v2.0.0.md`：第 13 节 BOM 计算规范、V2-FR-08 至 V2-FR-11、第 22 节阶段划分、24.1 阻断项
- `docs/phase-c-development-plan.md`、`docs/phase-c-acceptance.md`
- `docs/adr/003-invalidation-propagation.md`：失效传播为什么按需推导
- `docs/adr/004-model-normalization.md`：不确定的东西一律不猜
- `docs/pattern-json-v1.md`：BOM 的唯一针数来源
- `docs/export-v1.md`：既有 PDF 导出
