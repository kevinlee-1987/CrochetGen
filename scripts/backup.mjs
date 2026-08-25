#!/usr/bin/env node

// 备份与**恢复演练**。
//
// 这个脚本有两个动作，而第二个才是重点：
//
//   node scripts/backup.mjs create <输出目录>     打一个备份
//   node scripts/backup.mjs verify <备份文件>     **把它恢复到一个临时目录并真的起一次服务**
//
// **没演练过的备份等于没有备份。** 一份能打开的压缩包不等于一份能恢复的备份——
// 中间可能少了一类数据、可能有软链接指到别处、可能恢复出来服务根本起不来。
// `verify` 做的就是把这几件事真的走一遍，而不是校验一下哈希就说「备份没问题」。
//
// 零依赖：用仓库自己的 store 模式 ZIP 写入器（`src/zip-store.mjs`），
// 和项目包导出用的是同一份实现——那份实现每次导出都在被真实使用，
// 比另引一个只在备份时跑的压缩库可靠。

import { createHash } from "node:crypto";
import { lstat, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import { createStoreZip } from "../src/zip-store.mjs";

const say = (line) => process.stdout.write(`${line}\n`);

/**
 * 所有可能出现的数据类别。
 *
 * **不写成「必须有」的清单。** 一台从没跑过生成的部署本来就没有 `jobs/`，
 * 把它报成「缺一类数据」是在制造假警报——而假警报多了，真警报也没人看。
 *
 * 真正的完整性检查靠清单文件：`create` 记下**打备份那一刻**每类有几个文件，
 * `verify` 拿恢复出来的东西跟那一份比。少了才是真的少了。
 */
const DATA_KINDS = [
  ["creative-projects", "创意项目"],
  ["jobs", "生成任务"],
  ["projects", "多部件项目"],
  ["trial-profiles", "线材档案"],
  ["auth", "账号与会话"],
  ["usage", "用量账本"]
];

/** 清单文件的名字。它自己不算数据，比对时要排除掉。 */
const MANIFEST_NAME = "crochetgen-backup.json";

/** 按顶层目录数一数每类有几个文件。 */
function countByKind(names) {
  const counts = {};
  for (const name of names) {
    if (name === MANIFEST_NAME) continue;
    const top = name.split("/")[0];
    counts[top] = (counts[top] ?? 0) + 1;
  }
  return counts;
}

async function collectFiles(root, relative = "") {
  const target = path.join(root, relative);
  let entries;
  try {
    entries = await readdir(target, { withFileTypes: true });
  } catch (error) {
    if (error?.code === "ENOENT") return [];
    if (error?.code === "ENOTDIR") return [relative];
    throw error;
  }
  const files = [];
  for (const entry of entries) {
    const next = relative ? `${relative}/${entry.name}` : entry.name;
    // 软链接一律不进备份：恢复时它会指到一个不存在、或者不该存在的地方。
    const stats = await lstat(path.join(root, next));
    if (stats.isSymbolicLink()) {
      say(`跳过软链接（备份里不放它）：${next}`);
      continue;
    }
    if (stats.isDirectory()) files.push(...await collectFiles(root, next));
    else files.push(next);
  }
  return files;
}

async function create(dataDir, outputDir) {
  const files = await collectFiles(dataDir);
  if (files.length === 0) {
    say(`${dataDir} 里没有任何数据，没什么可备份的。`);
    return 1;
  }
  const entries = [];
  for (const relative of files) {
    entries.push({ name: relative, data: await readFile(path.join(dataDir, relative)) });
  }
  // 清单先放进去：它记的是**打备份那一刻**盘上有什么，
  // 恢复时拿它比对才谈得上「完整」。没有它，verify 只能猜。
  const manifest = {
    schemaVersion: "1.0.0",
    createdAt: new Date().toISOString(),
    fileCount: entries.length,
    countsByKind: countByKind(files)
  };
  entries.unshift({ name: MANIFEST_NAME, data: Buffer.from(`${JSON.stringify(manifest, null, 2)}
`, "utf8") });
  const zip = createStoreZip(entries, { modifiedAt: new Date().toISOString() });
  // 文件名带上时间，好让「保留 30 天」这件事用 ls 就能做。
  // **不带主机名或用户名**：备份文件本身可能被放到别处，那些是多余的信息。
  const stamp = new Date().toISOString().replaceAll(":", "-").slice(0, 19);
  await mkdir(outputDir, { recursive: true });
  const target = path.join(outputDir, `crochetgen-${stamp}.zip`);
  await writeFile(target, zip);

  const digest = createHash("sha256").update(zip).digest("hex");
  say(`已写出 ${target}`);
  say(`${entries.length} 个文件，${(zip.byteLength / 1024 / 1024).toFixed(2)} MB，sha256=${digest.slice(0, 16)}…`);
  say("");
  // 打完就提醒演练，而不是等下次出事时才发现没演练过。
  say(`**接着跑一次恢复演练**：node scripts/backup.mjs verify ${target}`);
  return 0;
}

/** store 模式 ZIP 的解包：本地文件头逐个读过去，不需要中央目录。 */
function unzip(bytes) {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const files = [];
  let offset = 0;
  while (offset + 30 <= bytes.length && view.getUint32(offset, true) === 0x04034b50) {
    const method = view.getUint16(offset + 8, true);
    if (method !== 0) throw new Error(`备份里出现了非 store 模式的条目（method=${method}）`);
    const size = view.getUint32(offset + 18, true);
    const nameLength = view.getUint16(offset + 26, true);
    const extraLength = view.getUint16(offset + 28, true);
    const nameStart = offset + 30;
    const dataStart = nameStart + nameLength + extraLength;
    files.push({
      name: Buffer.from(bytes.subarray(nameStart, nameStart + nameLength)).toString("utf8"),
      data: Buffer.from(bytes.subarray(dataStart, dataStart + size))
    });
    offset = dataStart + size;
  }
  return files;
}

async function verify(backupPath) {
  const bytes = new Uint8Array(await readFile(backupPath));
  const files = unzip(bytes);
  say(`备份里有 ${files.length} 个文件。`);

  // 1) 拿清单比对：少的是**打备份时有、现在没了**的东西，那才是真的少了。
  const manifestFile = files.find((file) => file.name === MANIFEST_NAME);
  const actual = countByKind(files.map((file) => file.name));
  let missing = 0;
  if (!manifestFile) {
    // 老备份没有清单。**说出来**，而不是假装检查过了。
    say("");
    say("**这份备份里没有清单文件**，无法判断它是否完整——只能验证它恢复得出来。");
    for (const [directory, label] of DATA_KINDS) {
      if (actual[directory]) say(`有 ${label}（${directory}）：${actual[directory]} 个文件`);
    }
  } else {
    const manifest = JSON.parse(manifestFile.data.toString("utf8"));
    for (const [directory, label] of DATA_KINDS) {
      const expected = manifest.countsByKind?.[directory] ?? 0;
      const got = actual[directory] ?? 0;
      if (expected === 0 && got === 0) continue; // 这台部署就没有这一类，不是缺。
      if (got < expected) {
        say(`**缺** ${label}（${directory}）：备份时 ${expected} 个，现在只有 ${got} 个`);
        missing += 1;
      } else {
        say(`有 ${label}（${directory}）：${got} 个文件`);
      }
    }
    say(`备份打于 ${manifest.createdAt}。`);
  }
  if (missing > 0) {
    say("");
    say(`**这份备份少了 ${missing} 类数据**，它在打包或传输过程中损了。不要把它当成可用的备份。`);
  }

  // 2) 真的恢复到一个临时目录。
  const restored = await mkdtemp(path.join(tmpdir(), "crochetgen-restore-"));
  try {
    for (const file of files) {
      // 恢复时逐条校验路径：备份文件可能来自别处，`../` 会写到临时目录外面。
      const target = path.join(restored, file.name);
      if (!path.resolve(target).startsWith(path.resolve(restored) + path.sep)) {
        throw new Error(`备份里有越界路径，拒绝恢复：${file.name}`);
      }
      await mkdir(path.dirname(target), { recursive: true });
      await writeFile(target, file.data);
    }
    say("");
    say(`已恢复到 ${restored}`);

    // 3) **真的起一次服务并读一次数据。** 这一步才是演练——
    //    前面两步只证明压缩包是完整的，不证明它恢复出来能用。
    const { createCrochetGenServer } = await import("../src/web-server.mjs");
    const server = createCrochetGenServer({ dataDir: restored, generationEnv: {} });
    await new Promise((resolve, reject) => {
      server.once("error", reject);
      server.listen(0, "127.0.0.1", resolve);
    });
    const baseUrl = `http://127.0.0.1:${server.address().port}`;
    try {
      const listed = await (await fetch(`${baseUrl}/api/creative-projects`)).json();
      say(`服务在恢复出来的数据上起来了，读到 ${listed.total} 个创意项目。`);
      if (Array.isArray(listed.diagnostics) && listed.diagnostics.length > 0) {
        // 恢复之后有读不出来的记录，要说出来——那说明备份或恢复过程损了数据。
        say(`**注意**：有 ${listed.diagnostics.length} 条记录读不出来，`
          + `这份备份可能是在写盘中途打的。`);
      }
      const jobs = await (await fetch(`${baseUrl}/api/jobs`)).json();
      say(`读到 ${jobs.total} 个生成任务。`);
    } finally {
      await new Promise((resolve) => server.close(resolve));
    }
    say("");
    say("恢复演练通过。");
    return missing > 0 ? 1 : 0;
  } finally {
    await rm(restored, { recursive: true, force: true });
  }
}

const [, , action, target] = process.argv;
const dataDir = path.resolve(process.env.CROCHETGEN_DATA_DIR ?? ".tmp/web-data");

try {
  if (action === "create") {
    process.exitCode = await create(dataDir, target ?? ".tmp/backups");
  } else if (action === "verify") {
    if (!target) {
      say("verify 需要一个备份文件路径。");
      process.exitCode = 2;
    } else {
      process.exitCode = await verify(target);
    }
  } else {
    say("用法：");
    say("  node scripts/backup.mjs create [输出目录]   打一个备份（默认 .tmp/backups）");
    say("  node scripts/backup.mjs verify <备份文件>   恢复到临时目录并真的起一次服务");
    say("");
    say(`数据目录：${dataDir}（改 CROCHETGEN_DATA_DIR 可换）`);
    say("");
    say("**没演练过的备份等于没有备份。** 打完备份请接着跑一次 verify。");
    process.exitCode = action === undefined ? 0 : 2;
  }
} catch (error) {
  // 不打整个栈：那里面带着 dataDir 绝对路径。
  say(`失败：${error?.message ?? String(error)}`);
  process.exitCode = 1;
}
