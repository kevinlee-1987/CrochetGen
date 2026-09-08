// 新手引导：首页那三句话，和「能做什么、做不到什么」那一页。
//
// 这个文件守的不是渲染，是**内容里那些不能丢的事实**。
//
// 「它做不到什么」那一节是整页最要紧、也最容易在某次「精简文案」里被删掉的：
// 删掉之后没有任何测试会红，而用户会花一晚上去试一个算法定义域之外的形状
// （卷尾巴、甜甜圈、单件分色），然后认为那是 bug。所以每一条硬边界
// 在这里逐条钉着。
//
// 首页那三句话同理。它原来写的是「上传封闭的单主体 OBJ 或 STL」——
// 那是 Phase 0 的产品，而主路径早就不需要建模软件了。
// 一个没有 3D 模型的人读到那句话会当场认定自己用不了。

import assert from "node:assert/strict";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";

import { createCrochetGenServer } from "../src/web-server.mjs";

async function withServer(options, run) {
  const dataDir = await mkdtemp(path.join(tmpdir(), "crochetgen-capabilities-"));
  const server = createCrochetGenServer({ dataDir, ...options });
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  try {
    await run({ baseUrl: `http://127.0.0.1:${server.address().port}`, dataDir });
  } finally {
    await new Promise((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
  }
}

// **不跟随重定向。** 多租户下未登录访问会 302 到 /login，跟着跳过去拿到的是
// 一张 200 的登录页——那会让「这一页公开可见吗」这个问题得到一个错误的答案。
const fetchPage = async (baseUrl, pathname, init = {}) => {
  const response = await fetch(`${baseUrl}${pathname}`, { redirect: "manual", ...init });
  return {
    status: response.status,
    location: response.headers.get("location"),
    contentType: response.headers.get("content-type"),
    html: await response.text()
  };
};

/** 去掉 HTML 注释。注释里会引用旧文案（说明为什么改），那不该被当成页面内容。 */
const visible = (html) => html.replace(/<!--[\s\S]*?-->/g, "");

// ---- 页面在，且是 HTML ----

test("`/capabilities` 是一张 HTML 页", async () => {
  await withServer({}, async ({ baseUrl }) => {
    const page = await fetchPage(baseUrl, "/capabilities");
    assert.equal(page.status, 200);
    assert.match(page.contentType, /^text\/html/);
    assert.match(page.html, /<h1 id="doc-title">/);
  });
});

test("首页与顶部导航都能走到它——一份没有入口的说明等于不存在", async () => {
  await withServer({}, async ({ baseUrl }) => {
    const home = await fetchPage(baseUrl, "/");
    assert.match(home.html, /href="\/capabilities"/);
    // 两个入口：导航栏一个，首屏按钮一个。首屏那个才是新手会看见的。
    assert.equal(home.html.match(/href="\/capabilities"/g).length, 2);
    assert.match(home.html, /id="start-from-capabilities"/);
  });
});

// ---- 首页那三句话 ----

test("**首页不再说「必须上传 OBJ / STL」**——主路径不需要建模软件", async () => {
  await withServer({}, async ({ baseUrl }) => {
    const { html } = await fetchPage(baseUrl, "/");
    const body = visible(html);
    const intro = body.slice(body.indexOf('class="intro"'), body.indexOf("</section>", body.indexOf('class="intro"')));
    assert.doesNotMatch(intro, /上传封闭的单主体/);
    assert.match(intro, /不需要建模软件/);
  });
});

test("首页说清「AI 只给建议，你确认了才往下走」——这是理解整个产品的钥匙", async () => {
  await withServer({}, async ({ baseUrl }) => {
    const { html } = await fetchPage(baseUrl, "/");
    assert.match(html, /AI 只给建议/);
    assert.match(html, /你确认之前它进不了下一步/);
  });
});

test("页面描述（搜索结果与分享卡片里那一行）跟着改了", async () => {
  await withServer({}, async ({ baseUrl }) => {
    const { html } = await fetchPage(baseUrl, "/");
    const description = html.match(/<meta name="description" content="([^"]+)"/)?.[1] ?? "";
    assert.doesNotMatch(description, /OBJ\/STL/);
    assert.match(description, /不需要建模软件/);
  });
});

test("**两条提示摆在首屏文案之下**——摆之上会把整个首屏顶下去", async () => {
  await withServer({}, async ({ baseUrl }) => {
    const body = visible((await fetchPage(baseUrl, "/")).html);
    const intro = body.indexOf('class="intro"');
    const workspace = body.indexOf('id="creative-workspace"');
    for (const id of ["ownership-notice", "model-status"]) {
      const at = body.indexOf(`id="${id}"`);
      assert.ok(at > intro, `#${id} 摆在了首屏文案之上`);
      assert.ok(at < workspace, `#${id} 应该在工作台正上方，别掉到别处去`);
    }
    // 这两条默认 hidden，取到状态之后才显示。摆在最上面时那一下会把整块顶下去：
    // 实测移动端 CLS 0.204，位移源节点正是 .intro 与 #creative-workspace。
    // 移到首屏文案之下后 0.058，桌面 0.207 → 0.035。
    // 预留固定高度不行——接通了一句话、没接通四五行，长度差得远。
    assert.match(body, /id="model-status"[^>]*hidden/);
    assert.match(body, /id="ownership-notice"[^>]*hidden/);
  });
});

// ---- 「做不到什么」逐条钉住 ----

test("**每一条硬边界都还在**——删掉哪一条，用户就会花一晚上去撞它", async () => {
  await withServer({}, async ({ baseUrl }) => {
    const { html } = await fetchPage(baseUrl, "/capabilities");
    const boundaries = [
      // 几何与钩法的定义域
      ["只做旋转体", /只做旋转体/],
      ["卷尾巴弯胳膊做不了", /卷尾巴、弯胳膊做不了/],
      ["无贯穿孔洞", /甜甜圈、镂空、分叉/],
      ["主轴单轮廓", /主轴切一刀，截面必须是/],
      ["一个部件一种颜色", /单件内的多色提花不支持/],
      ["只有短针", /长针、锁针花样、爬行针都不在/],
      ["一圈最多减一半", /一圈最多减一半针数/],
      ["最小 20 毫米", /最小可表达尺寸约 20 毫米/],
      // 那条只有实测才发现得了的边界
      ["门禁通过 ≠ 钩得出来", /门禁通过，不等于引擎钩得出来/],
      ["引擎的原话", /cannot normalize round 14 from 10 to 4 stitches/],
      // 明确不做的
      ["不接 text-to-3D", /不接外部 text-to-3D 服务/],
      ["不支持 FBX", /不支持 FBX/],
      ["不做纱线仿真", /不做纱线物理仿真/],
      ["不自动采购", /不自动采购/],
      ["版权由你确认", /不自动认定版权安全/]
    ];
    for (const [label, pattern] of boundaries) {
      assert.match(html, pattern, `「${label}」这条边界不见了`);
    }
  });
});

test("**BOM 现在给不出克数**这件事写在页面上，而不是让人自己发现", async () => {
  await withServer({}, async ({ baseUrl }) => {
    const { html } = await fetchPage(baseUrl, "/capabilities");
    assert.match(html, /BOM 现在给不出任何克数与购买团数/);
    // 补上它要的是什么、补完能到哪一档，两件事都得说——
    // 只说「给不出」会让人以为这是个 bug。
    assert.match(html, /标准样片的称重/);
    assert.match(html, /0\.01 克/, "秤的精度是硬要求，不写清楚等于没说");
    assert.match(html, /升到置信 <strong>C<\/strong>/, "第一轮到 C 不是 B，不能说大话");
    assert.match(html, /A 目前到不了/);
  });
});

test("置信四档与五档门禁的判定词都列了出来——用户会在界面上原样看到它们", async () => {
  await withServer({}, async ({ baseUrl }) => {
    const { html } = await fetchPage(baseUrl, "/capabilities");
    for (const verdict of ["generatable", "repair-and-recheck", "resplit", "regenerate", "unsupported"]) {
      assert.match(html, new RegExp(verdict), `门禁判定「${verdict}」没写`);
    }
    for (const level of ["spec-incomplete", "uncalibrated", "profile-calibrated", "physically-verified"]) {
      assert.match(html, new RegExp(level), `置信等级「${level}」没写`);
    }
  });
});

test("「第一次用从这里开始」六步都在，且指向状态条那一行", async () => {
  await withServer({}, async ({ baseUrl }) => {
    const { html } = await fetchPage(baseUrl, "/capabilities");
    const section = visible(html).slice(visible(html).indexOf('id="start-title"'));
    assert.equal(section.match(/<li>/g).length, 6);
    // 卡住时先看哪儿——这是唯一一条在流程后半程还起作用的指引。
    assert.match(section, /状态条一直显示<strong>「下一步」<\/strong>/);
  });
});

// ---- 结构与无障碍 ----

test("只有一个 h1，标题层级不跳级", async () => {
  await withServer({}, async ({ baseUrl }) => {
    const { html } = await fetchPage(baseUrl, "/capabilities");
    assert.equal(html.match(/<h1[\s>]/g).length, 1);
    // 每个 section 用 aria-labelledby 指向自己的 h2，读屏软件才报得出区块名。
    for (const id of ["what-title", "can-title", "cannot-title", "start-title"]) {
      assert.match(html, new RegExp(`aria-labelledby="${id}"`), id);
      assert.match(html, new RegExp(`<h2 id="${id}">`), id);
    }
    // h2 之后直接跳到 h4 会让读屏软件的标题导航断层。
    assert.doesNotMatch(html, /<h4[\s>]/);
  });
});

test("「做不到」那一节不靠颜色区分——靠颜色的和不靠的读到同一件事（WCAG 1.4.1）", async () => {
  await withServer({}, async ({ baseUrl }) => {
    const { html } = await fetchPage(baseUrl, "/capabilities");
    // 左边那道红边只是冗余：标题本身就写着「它做不到的事」。
    assert.match(html, /<h2 id="cannot-title">它做不到的事<\/h2>/);
  });
});

test("有回到工作台的路——一个走进去出不来的页面比没有更糟", async () => {
  await withServer({}, async ({ baseUrl }) => {
    const { html } = await fetchPage(baseUrl, "/capabilities");
    assert.ok(html.match(/href="\/"/g).length >= 2, "顶部品牌与页尾各一个");
  });
});

// ---- 多租户：这一页排在认证之后 ----

test("**多租户下未登录看不到它**——这一页是给已经在用的人看的", async () => {
  await withServer({ generationEnv: { CROCHETGEN_TENANCY: "multi" } }, async ({ baseUrl }) => {
    const page = await fetchPage(baseUrl, "/capabilities");
    assert.equal(page.status, 302, "未登录不该直接拿到这一页");
    assert.equal(page.location, "/login", "该被送去登录，和首页一个待遇");
    // 样式表仍然是公开的：登录页要用它，否则用户看到一张没有样式的表单。
    const style = await fetchPage(baseUrl, "/app.css");
    assert.equal(style.status, 200);
  });
});
