# CrochetGen Phase 0 不支持拓扑拒绝结果

生成时间：2026-08-22T03:52:21.120Z

摘要：14/14 个固定不支持模型被拒绝，且未发布候选目录。

| 模型 | 预期原因 | 结果 | 耗时 ms | 实际诊断 |
|---|---|---|---:|---|
| open-triangle | open edges | PASS | 149 | unsupported STL topology: found 3 open edges; provide a closed watertight mesh |
| open-box | open edges | PASS | 86 | unsupported STL topology: found 4 open edges; provide a closed watertight mesh |
| two-components | connected components | PASS | 80 | unsupported STL topology: found 2 connected components; provide one closed body |
| torus | through-hole topology | PASS | 89 | unsupported STL through-hole topology: Euler characteristic 0; expected 2 for a sphere-like body |
| degenerate-collinear | degenerate triangle | PASS | 88 | unsupported STL geometry: found 1 degenerate triangle with zero area |
| degenerate-repeated | degenerate triangle | PASS | 77 | unsupported STL geometry: found 1 degenerate triangle with zero area |
| near-degenerate | near-degenerate triangle | PASS | 78 | unsupported STL geometry: found 2 near-degenerate triangles below quality 0.000001 |
| self-intersection | self-intersection | PASS | 65 | unsupported STL geometry: self-intersection between triangles 0 and 4 |
| non-manifold-edge | non-manifold edge | PASS | 71 | unsupported STL topology: found 1 non-manifold edge; each edge must belong to exactly two faces |
| inconsistent-winding | inconsistent face winding | PASS | 77 | unsupported STL orientation: found inconsistent face winding across 3 edges |
| multiple-axis-contours | multiple contours | PASS | 82 | unsupported STL shape: found 2 multiple contours in an axis slice at 35.7% |
| thin-target | thin structure | PASS | 99 | unsupported physical target: thin structure is 3.2 stitches around at 11.9%; at least 4 stitches are required—enlarge the target or use a finer gauge |
| empty | invalid ASCII STL | PASS | 82 | invalid ASCII STL: expected three vertices per facet |
| triangle-limit | triangle limit | PASS | 80 | STL exceeds the 50000 triangle limit |
