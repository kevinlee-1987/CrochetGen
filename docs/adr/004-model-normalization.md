# ADR-004：模型标准化纯 JS 自研，不确定的东西一律不猜

> 状态：Accepted
> 日期：2026-08-23
> 适用范围：CrochetGen PRD v2.0.0 Phase C（C-01）

## 背景

Phase C 要把外部模型转成既有图解引擎能安全处理的标准部件资产。这一步引入了三类新的不确定性：

- **格式不确定**：glTF、OBJ、STL 各有各的坑，导出工具之间还互相不兼容。
- **单位与朝向不确定**：glTF 规范写的是米和 +Y 向上，但导出工具经常给出厘米或 +Z。
- **语义不确定**：对象名可能是 `Fox_Head`，也可能是 `Cube.001`；材质可能叫 `Orange`，也可能叫 `Material.003`。

PRD 24.1 第 3 条把「用 Blender 无界面模式还是独立几何库」标为阻断 Phase C 的工程决策。

## 决策

### 1. 纯 JS 自研，零外部依赖

在仓库内实现 glTF/GLB 解析、变换展平、三角化和按对象拆件，不引入 Blender 或任何 runtime 依赖。

理由：

- 现有 `src/obj-import.mjs` 就是 92 行自研解析器，`package.json` 至今零 runtime 依赖。
  引入 Blender 会让 `npm.cmd test` 依赖一个几百 MB 的外部二进制，测试和将来的 VPS 部署都要先装它。
- 本阶段需要的能力（解析 + 变换展平 + 三角化 + 按对象拆件）不需要建模软件级别的功能。
- 子进程、超时、Blender 版本差异会引入一整类与钩织无关的失败模式。
  这些失败发生时，用户看到的是"转换失败"，而真正的原因在一个他装不装得上都不确定的外部程序里。

代价是 **FBX 本阶段不支持**。`MODEL_FORMATS` 里没有它，这是刻意的，不是遗漏。
与 V2-FR-06「具体格式可由服务端转换器逐步开放」一致：格式支持逐步放开，不是一次到位。

### 2. 单位不确定时拒绝进入图解，而不是套默认值

`sourceUnit` 有 `unknown` 这一档，`unitScaleToMm` 必须**恰好在** `sourceUnit` 为 `unknown` 时是 `null`。
校验器把这两者的一致性锁死：换算系数是从源单位算出来的，不是可以独立填写的字段。

`isReadyForPattern()` 在 `sourceUnit === "unknown"` 时一律返回 `false`。

理由：单位猜错不会产生一个"差不多"的结果，而是让整套目标尺寸、gauge 和针数一起失真，
而且失真得很像真的——用户拿到一份看起来完全正常的图解，钩出来差十倍。
这是全流程里最不能"尽力而为"的一处，宁可挡住不放行。

按 glTF 规范默认成米看起来更"聪明"，但规范符合度恰恰是导出工具最不可靠的地方。

### 3. 认不出的东西必须显式列出

`ModelManifest.unmapped` 是**必需字段**，可以为空数组，但不能缺。
`parts[].partId` 和 `materials[].mappedPaletteId` 在映射不出时是 `null`，绝不猜一个填上去。
`materials[].baseColorHex` 取不到颜色时是 `null`，不拿默认色顶上。

理由：缺了 `unmapped` 就等于系统在宣称"全部识别成功"，而它并不知道。
这和 Phase B 的 `ConceptAsset.unclearRegions` 是同一条规则：
**系统不知道的时候要说不知道**，而不是给出一个看起来完整的答案。

### 4. 门禁不通过必须给出具体原因

`gate.reasons` 在 `outcome !== "generatable"` 时必须非空，在 `generatable` 时必须为空。

只说"不支持"等于把问题原样丢回给用户，他既不知道哪里不对，也不知道要改什么。
反过来，一个已经通过的部件带着失败原因同样是错的——那说明结论和原因不是一起算出来的。

### 5. `PartTask` 只新增字段，且新字段对既有记录可选

新增 `modelAssetId`、`modelPartObjectName`、`patternJobId`，`modelJobId` 语义完全不变。

这三个字段在校验器里是**可选**的：Phase B 已经落盘的任务没有它们，
如果按必需处理，那些任务在下一次状态迁移写回时会被判非法——一次纯粹的契约变更会毁掉既有数据。

同时把「成功任务必须绑定模型」这条 Phase B 保证改写成更准确的形式：
**成功的任务必须说明产物来自哪里，且两条来源互斥。**

- 手工绑定既有 job（Phase B 的兜底路径）→ `modelJobId`
- 绑定标准化部件（Phase C 的新路径）→ `modelAssetId` + `modelPartObjectName`

同时声称两者会让追溯链断在这里，所以是错误；两者都没有则无从追溯，同样是错误。

## 后果

- 新增 `src/model-asset.mjs`（`ModelAsset` 与 `ModelManifest` 校验器）与
  `schemas/model-asset-v2.schema.json`，字段集合由测试锁死与校验器一致。
- 新增 `isReadyForPattern()` 作为「能不能进入图解」的唯一判定入口：
  源单位已确定、资产已人工确认、该部件门禁通过，三者缺一不可。
- `src/part-task.mjs` 新增三个字段，既有字段与幂等键派生规则不变。
- FBX 与自动几何修复都记在 `TASKS.md` 的 Someday，是被推迟的决定而不是被忘掉的需求。
