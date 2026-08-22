# 50 mm 小球 Phase 0 试钩包 v1

状态：图纸已通过机器结构与针数校验，可以开始单件研究试钩；尚未经过实物验证。

## 本次标准

- 造型：球体
- 目标最大宽度和高度：约 50 mm
- 钩法：单色、连续螺旋短针
- 目标 gauge：每 10 cm 20 针 × 22 圈
- 自动图纸：15 圈，最大 31 针，最后 8 针缝合收口

请先钩样片。如果横向 gauge 与 20 针/10 cm 相差超过 1 针，先记录实际数字并重新生成，不要直接开始成品。

## 直接使用的文件

- [`generated-automated/pattern-zh.md`](generated-automated/pattern-zh.md)：本次可直接照着钩的中文图纸
- [`generated-automated/crochetgen-pattern.json`](generated-automated/crochetgen-pattern.json)：机器可读的逐圈指令、来源针数和规范化警告
- [`generated-automated/pattern-validation.json`](generated-automated/pattern-validation.json)：MR/FO、针法词表和逐圈针数守恒结果
- [`trial-record.md`](trial-record.md)：完成后填写的实物记录
- [`../../configs/trial-sphere-50mm.json`](../../configs/trial-sphere-50mm.json)：可复现本次结果的配置

根目录的 `pattern-zh.md` 是同一份图纸的便捷副本。`generated-sc-only/` 与 `pattern-normalization.json` 保留了自动导出功能完成前的原始候选和人工规范化记录，仅用于追溯。

## 自动规范化说明

原始 CrochetPARADE 针数轮廓为 `1 → 5 → 11 → … → 8 → 2`。自动导出器进行了四类有记录的处理：

1. 去掉算法使用的链针基座，改为标准魔术环。
2. 第一圈由 5 针调整为 6 针，使第二圈 11 针可以只用标准 `inc` 完成，不使用三加针。
3. 按已验证的每圈总针数重新均匀分布 `inc` 和 `dec`，避免原始文本中的跳针和跨圈消费问题。
4. 在剩余 8 针时停止，省略原始的 8→2 极端减针，改为穿前半针缝合收口。

这些修改已写入机器 JSON 的 `warnings`。它们保证图纸可执行和算术一致，但不会代替实物尺寸验证。

## 试钩后核对

填充后静置至少 30 分钟，再填写 `trial-record.md`。至少记录：实际 gauge、最大宽度、总高度、最宽圈位置、是否出现孔洞/鼓包/凹陷，以及是否需要修改某一圈。
