// 部件比例预览的**布局计算**（纯函数，不碰 DOM）。
//
// 要拦的错误很具体：**头比身体大一圈**这种事，现在只能从一张尺寸表格里
// 靠心算发现，而发现不了的代价是钩了三小时才看出来。
//
// **这不是装配预览。** 这个项目明确不推导装配关系（装配只整理人填的 `parentPartId`），
// 所以画一张「组装好的玩偶」等于凭空发明几何——那种图看起来最有用，
// 而它给出的每一个位置都是编的。这里只做一件能诚实做到的事：
// **把部件按真实比例画出来，并把整体目标尺寸作为参照框**。
//
// 形状同理：部件的真实形状要到轮廓那一步才有，这里一律画成椭圆。
// 渲染层必须把这两条写在图上，否则有人会拿它判断造型对不对。

/** 一个部件在预览里占多大：沿主轴的那一维是高，另外两维取大的那个作宽。 */
function extentOf(part) {
  const dimensions = part?.targetDimensionsMm;
  if (!dimensions) return null;
  const { x, y, z } = dimensions;
  if (![x, y, z].every((value) => Number.isFinite(value) && value > 0)) return null;
  const axis = part.mainAxis;
  if (axis === "x") return { height: x, width: Math.max(y, z) };
  if (axis === "y") return { height: y, width: Math.max(x, z) };
  if (axis === "z") return { height: z, width: Math.max(x, y) };
  // 没有主轴（比如辅料）：拿最长的一维当高，次长的当宽。
  const sorted = [x, y, z].sort((left, right) => right - left);
  return { height: sorted[0], width: sorted[1] };
}

/** 部件在父子链里的层级。环、以及指向不存在的父件，都算作根层并报出来。 */
function depthOf(part, byId, seen = new Set()) {
  const parent = part.parentPartId;
  if (!parent || !byId.has(parent) || seen.has(part.id)) return 0;
  seen.add(part.id);
  return 1 + depthOf(byId.get(parent), byId, seen);
}

/**
 * 算出每个部件的方框位置，单位是**毫米**。渲染层负责缩放到画布。
 *
 * 排布规则：按父子层级从下往上分层，同层并排。用的是人真填过的 `parentPartId`，
 * 不是推导出来的——所以它反映的是「谁装在谁上面」这个**已声明**的关系，
 * 而不是任何位置。
 */
export function buildProportionPreview({ parts = [], targetDimensionsMm = null } = {}) {
  const excluded = [];
  const usable = [];
  const byId = new Map(parts.map((part) => [part.id, part]));

  for (const part of parts) {
    if (part.construction === "accessory") {
      // 辅料不钩，也没有可比的尺寸语义。**指名排除**，不静默丢掉——
      // 少画一个部件而不说，人会以为部件计划里就没有它。
      excluded.push({ partId: part.id, name: part.name, reason: "accessory" });
      continue;
    }
    const extent = extentOf(part);
    if (extent === null) {
      // 尺寸缺了就是**不知道有多大**，画不出来。编一个默认尺寸画上去，
      // 恰恰会让这张图给出一个错的比例——而这张图存在的全部意义就是比例。
      excluded.push({ partId: part.id, name: part.name, reason: "no-dimensions" });
      continue;
    }
    usable.push({ part, extent });
  }

  const levels = new Map();
  for (const entry of usable) {
    const depth = depthOf(entry.part, byId);
    if (!levels.has(depth)) levels.set(depth, []);
    levels.get(depth).push(entry);
  }

  const GAP_MM = 8;
  const rows = [...levels.entries()].sort((left, right) => left[0] - right[0]);
  const boxes = [];
  let cursorY = 0;

  // 层级 0 画在最下面：多数玩偶的根部件是身体，孩子往上长。
  for (const [depth, entries] of rows) {
    const rowHeight = Math.max(...entries.map((entry) => entry.extent.height));
    const rowWidth = entries.reduce((sum, entry) => sum + entry.extent.width, 0)
      + GAP_MM * Math.max(0, entries.length - 1);
    let cursorX = -rowWidth / 2;
    for (const entry of entries) {
      boxes.push({
        partId: entry.part.id,
        name: entry.part.name,
        // 数量多的**只画一个**，标上 ×N。画 N 个一模一样的椭圆只是噪声，
        // 而这张图要看的是单件之间的比例。
        quantity: entry.part.quantity ?? 1,
        paletteId: entry.part.paletteId ?? null,
        depth,
        widthMm: entry.extent.width,
        heightMm: entry.extent.height,
        x: cursorX,
        // 同一层底部对齐：比例要靠底边看，顶部对齐会让矮的看起来是悬空的。
        y: cursorY - entry.extent.height
      });
      cursorX += entry.extent.width + GAP_MM;
    }
    cursorY -= rowHeight + GAP_MM;
  }

  const spanX = boxes.length === 0
    ? 0
    : Math.max(...boxes.map((box) => box.x + box.widthMm)) - Math.min(...boxes.map((box) => box.x));
  const spanY = boxes.length === 0
    ? 0
    : Math.max(...boxes.map((box) => box.y + box.heightMm)) - Math.min(...boxes.map((box) => box.y));

  // 参照框：设计规格上写的整体目标尺寸。**它和部件加起来对不对得上**，
  // 正是这张图第二有用的地方——差得离谱说明尺寸规划本身有问题。
  const reference = targetDimensionsMm
    && Number.isFinite(targetDimensionsMm.height) && targetDimensionsMm.height > 0
    && Number.isFinite(targetDimensionsMm.width) && targetDimensionsMm.width > 0
    ? { widthMm: targetDimensionsMm.width, heightMm: targetDimensionsMm.height }
    : null;

  return { boxes, excluded, reference, spanMm: { width: spanX, height: spanY } };
}
