// 部件比例预览的布局计算。
//
// 这张图要拦的错误很具体：**头比身体大一圈**——现在只能从一张尺寸表格里靠心算发现，
// 而发现不了的代价是钩了三小时才看出来。
//
// 这一组里最要紧的两条，都是关于**这张图不该假装知道什么**：
//
// 1. 尺寸缺了的部件**不画**，并指名报出来。编一个默认尺寸画上去，
//    恰恰会给出一个错的比例——而这张图存在的全部意义就是比例。
// 2. 它不是装配预览。项目明确不推导装配关系，画一张「组装好的玩偶」
//    等于凭空发明几何。

import assert from "node:assert/strict";
import test from "node:test";

import { buildProportionPreview } from "../src/proportion-preview.mjs";

const part = (id, overrides = {}) => ({
  id,
  name: id,
  quantity: 1,
  construction: "crochet",
  mainAxis: "z",
  parentPartId: null,
  targetDimensionsMm: { x: 50, y: 50, z: 50 },
  ...overrides
});

const byId = (result, id) => result.boxes.find((box) => box.partId === id);

test("尺寸按主轴取：沿主轴那一维是高，另外两维取大的作宽", () => {
  const result = buildProportionPreview({
    parts: [part("body", { mainAxis: "z", targetDimensionsMm: { x: 80, y: 60, z: 100 } })]
  });
  assert.equal(byId(result, "body").heightMm, 100, "主轴 z → 高取 z");
  assert.equal(byId(result, "body").widthMm, 80, "宽取 x/y 里大的那个");
});

test("主轴换一根，高也跟着换——不是永远拿 z 当高", () => {
  const result = buildProportionPreview({
    parts: [part("arm", { mainAxis: "x", targetDimensionsMm: { x: 90, y: 20, z: 30 } })]
  });
  assert.equal(byId(result, "arm").heightMm, 90);
  assert.equal(byId(result, "arm").widthMm, 30);
});

test("**比例真的对得上**：头是身体的一半，画出来就是一半", () => {
  const result = buildProportionPreview({
    parts: [
      part("body", { targetDimensionsMm: { x: 80, y: 80, z: 100 } }),
      part("head", { parentPartId: "body", targetDimensionsMm: { x: 40, y: 40, z: 50 } })
    ]
  });
  assert.equal(byId(result, "head").heightMm / byId(result, "body").heightMm, 0.5);
});

test("父子关系决定上下层：孩子在上，根在下", () => {
  const result = buildProportionPreview({
    parts: [
      part("body"),
      part("head", { parentPartId: "body" })
    ]
  });
  assert.equal(byId(result, "body").depth, 0);
  assert.equal(byId(result, "head").depth, 1);
  // 往上是 y 减小的方向。
  assert.ok(byId(result, "head").y < byId(result, "body").y, "孩子应当画在父件上方");
});

test("同层并排，底边对齐——比例要靠底边看，顶部对齐会让矮的像悬空", () => {
  const result = buildProportionPreview({
    parts: [
      part("left", { targetDimensionsMm: { x: 30, y: 30, z: 60 } }),
      part("right", { targetDimensionsMm: { x: 30, y: 30, z: 20 } })
    ]
  });
  const left = byId(result, "left");
  const right = byId(result, "right");
  assert.notEqual(left.x, right.x, "同层要并排，不能叠在一起");
  assert.equal(left.y + left.heightMm, right.y + right.heightMm, "底边要对齐");
});

test("数量多的只画一个，标上 ×N——画 N 个一样的椭圆只是噪声", () => {
  const result = buildProportionPreview({
    parts: [part("ear", { quantity: 2 })]
  });
  assert.equal(result.boxes.length, 1);
  assert.equal(byId(result, "ear").quantity, 2);
});

// ---- 这张图不该假装知道的事 ----

test("**尺寸缺了就不画，并指名报出来**——编一个默认尺寸恰恰会给出错的比例", () => {
  const result = buildProportionPreview({
    parts: [
      part("body"),
      part("tail", { targetDimensionsMm: null })
    ]
  });
  assert.equal(result.boxes.length, 1);
  assert.deepEqual(
    result.excluded.map((entry) => [entry.partId, entry.reason]),
    [["tail", "no-dimensions"]]
  );
});

test("尺寸写着 0 或负数一样算「画不出来」，不是画一个零宽的方框", () => {
  for (const dimensions of [{ x: 0, y: 10, z: 10 }, { x: -5, y: 10, z: 10 }]) {
    const result = buildProportionPreview({ parts: [part("bad", { targetDimensionsMm: dimensions })] });
    assert.equal(result.boxes.length, 0, JSON.stringify(dimensions));
    assert.equal(result.excluded[0].reason, "no-dimensions");
  }
});

test("辅料不画，但要指名排除——少画一个而不说，人会以为计划里就没有它", () => {
  const result = buildProportionPreview({
    parts: [part("body"), part("eyes", { construction: "accessory" })]
  });
  assert.equal(result.boxes.length, 1);
  assert.deepEqual(
    result.excluded.map((entry) => [entry.partId, entry.reason]),
    [["eyes", "accessory"]]
  );
});

test("父件指向一个不存在的 id 时当作根，不是整张图算不出来", () => {
  const result = buildProportionPreview({
    parts: [part("head", { parentPartId: "不存在的部件" })]
  });
  assert.equal(byId(result, "head").depth, 0);
});

test("父子关系成环时不死循环", () => {
  const result = buildProportionPreview({
    parts: [
      part("a", { parentPartId: "b" }),
      part("b", { parentPartId: "a" })
    ]
  });
  assert.equal(result.boxes.length, 2);
});

// ---- 参照框 ----

test("整体目标尺寸画成参照框——部件加起来对不对得上，是这张图第二有用的地方", () => {
  const result = buildProportionPreview({
    parts: [part("body")],
    targetDimensionsMm: { height: 220, width: 150, depth: 135 }
  });
  assert.deepEqual(result.reference, { widthMm: 150, heightMm: 220 });
});

test("没有整体目标尺寸时参照框是 null——**不是**画一个刚好包住部件的框", () => {
  // 画一个刚好包住的框，看起来永远「对得上」，等于把这条检查悄悄关掉。
  const result = buildProportionPreview({ parts: [part("body")], targetDimensionsMm: null });
  assert.equal(result.reference, null);
});

test("一个部件都画不出来时给空结果，不抛", () => {
  const result = buildProportionPreview({ parts: [] });
  assert.deepEqual(result.boxes, []);
  assert.deepEqual(result.spanMm, { width: 0, height: 0 });
});
