# CrochetGen Phase 0 不支持拓扑拒绝结果

生成时间：2026-08-21T16:32:06.139Z

摘要：10/10 个固定不支持模型被拒绝，且未发布候选目录。

| 模型 | 预期原因 | 结果 | 耗时 ms | 实际诊断 |
|---|---|---|---:|---|
| open-triangle | open edges | PASS | 63 | unsupported STL topology: found 3 open edges; provide a closed watertight mesh |
| open-box | open edges | PASS | 61 | unsupported STL topology: found 4 open edges; provide a closed watertight mesh |
| two-components | multiple connected components | PASS | 66 | unsupported STL topology: found 2 connected components; provide one closed body |
| torus | through-hole topology | PASS | 72 | unsupported STL through-hole topology: Euler characteristic 0; expected 2 for a sphere-like body |
| degenerate-collinear | zero-area triangle | PASS | 65 | unsupported STL geometry: found 1 degenerate triangle with zero area |
| degenerate-repeated | zero-area triangle | PASS | 63 | unsupported STL geometry: found 1 degenerate triangle with zero area |
| non-manifold-edge | non-manifold edge | PASS | 73 | unsupported STL topology: found 1 non-manifold edge; each edge must belong to exactly two faces |
| inconsistent-winding | inconsistent face winding | PASS | 74 | unsupported STL orientation: found inconsistent face winding across 3 edges |
| empty | invalid STL | PASS | 67 | invalid ASCII STL: expected three vertices per facet |
| triangle-limit | triangle limit | PASS | 68 | STL exceeds the 50000 triangle limit |
