// 三张页面的标记卫生：id 必须唯一，`for` / `aria-*` 必须指向真实存在的 id。
//
// 这个文件是被两个真实的 bug 逼出来的，两个都在 `web/index.html` 里躺了很久，
// 而**没有任何测试会因为它们变红**——Lighthouse 也是 100。
//
// 1. `#model-status` 出现了两次：顶部那条「接的是谁」和部件模型区的状态行。
//    `document.querySelector` 只返回第一个，于是模型上传的状态消息会写进
//    顶部那条提示里、把它冲掉。
// 2. `#feedback-message` 出现了两次：试钩反馈的消息 div 和页脚意见收集的
//    textarea。意见收集拿到的是那个 div，`.value` 是 `undefined`——
//    **那个表单从上线起就收不到用户填的字**，而它的全部意义就是收字。
//
// 重复 id 的坏处正在于它不报错：页面照常渲染，功能安静地取错元素。
// 所以只能靠一条专门扫它的测试。

import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const projectRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

const PAGES = ["index.html", "capabilities.html", "login.html"];

/** 去掉注释：注释里会引用旧的 id（说明为什么改名），那不是页面上的元素。 */
const visible = (html) => html.replace(/<!--[\s\S]*?-->/g, "");

const readPage = async (name) => visible(await readFile(path.join(projectRoot, "web", name), "utf8"));

const idsOf = (html) => [...html.matchAll(/\sid="([^"]+)"/g)].map((match) => match[1]);

const attributeTargets = (html, attribute) => [...html.matchAll(new RegExp(`\\s${attribute}="([^"]+)"`, "g"))]
  .flatMap((match) => match[1].trim().split(/\s+/))
  .filter((value) => value.length > 0);

for (const page of PAGES) {
  test(`${page}：**每个 id 只出现一次**——重复 id 不报错，只会让代码安静地取错元素`, async () => {
    const ids = idsOf(await readPage(page));
    const seen = new Set();
    const duplicated = [...new Set(ids.filter((id) => (seen.has(id) ? true : (seen.add(id), false))))];
    assert.deepEqual(
      duplicated,
      [],
      `这些 id 出现了不止一次：${duplicated.join("、")}。`
      + "querySelector 只返回第一个，于是有一处会一直取错元素——而页面照常渲染。"
    );
  });

  test(`${page}：label 的 for 指向真实存在的控件`, async () => {
    const html = await readPage(page);
    const ids = new Set(idsOf(html));
    for (const target of attributeTargets(html, "for")) {
      assert.ok(ids.has(target), `<label for="${target}"> 指向一个不存在的 id——点这个标签不会聚焦到任何控件`);
    }
  });

  test(`${page}：aria-labelledby / aria-describedby / aria-controls 指向真实存在的元素`, async () => {
    const html = await readPage(page);
    const ids = new Set(idsOf(html));
    for (const attribute of ["aria-labelledby", "aria-describedby", "aria-controls"]) {
      for (const target of attributeTargets(html, attribute)) {
        assert.ok(ids.has(target), `${attribute}="${target}" 指向一个不存在的 id——读屏软件会念不出这块界面的名字`);
      }
    }
  });
}

// ---- 那两个改过名的，各自钉住 ----

test("**顶部「接的是谁」和部件模型区状态行是两个不同的 id**", async () => {
  const html = await readPage("index.html");
  // 顶部那条保留 model-status：model-status.js 整个模块就叫这个名。
  assert.match(html, /id="model-status"[^>]*class="model-status"/);
  // 部件模型区那条跟邻居 #model-assets-title / #model-list 对齐。
  assert.match(html, /id="model-assets-status"/);
  assert.equal(idsOf(html).filter((id) => id === "model-status").length, 1);
});

test("**页脚意见收集读的必须是那个 textarea**，不是试钩反馈的消息 div", async () => {
  const html = await readPage("index.html");
  // 意见收集这一组：#feedback-form / #feedback-message / #feedback-contact / #feedback-status。
  assert.match(html, /<textarea id="feedback-message" name="message"/);
  // 试钩那一组的 form 已经带 physical- 前缀，这条消息行跟上。
  assert.match(html, /id="physical-feedback-message"/);
  assert.equal(idsOf(html).filter((id) => id === "feedback-message").length, 1);
});

test("取这两个 id 的代码跟着改了——只改 HTML 等于把 bug 挪了个位置", async () => {
  const workspace = await readFile(path.join(projectRoot, "web", "creative-workspace.js"), "utf8");
  assert.match(workspace, /querySelector\("#model-assets-status"\)/);
  assert.doesNotMatch(workspace, /querySelector\("#model-status"\)/);

  const app = await readFile(path.join(projectRoot, "web", "app.js"), "utf8");
  assert.match(app, /querySelector\("#physical-feedback-message"\)/);

  // 页脚意见收集这一处**不该**改：它本来就想要那个 textarea，
  // 之前只是被前面那个 div 抢走了。
  const feedback = await readFile(path.join(projectRoot, "web", "feedback.js"), "utf8");
  assert.match(feedback, /querySelector\("#feedback-message"\)/);
});
