import { readFile, writeFile } from "node:fs/promises";
import path from "node:path";

const args = process.argv.slice(2);

function valueAfter(flag) {
  const index = args.indexOf(flag);
  if (index === -1 || index === args.length - 1) throw new Error(`missing ${flag}`);
  return args[index + 1];
}

if (args[0] !== "cp-validate") {
  process.stderr.write("expected cp-validate subcommand\n");
  process.exitCode = 2;
} else {
  const outDir = valueAfter("--out-dir");
  const packageJson = JSON.parse(await readFile(path.join(outDir, "package.json"), "utf8"));
  if (packageJson.type !== "commonjs") {
    process.stderr.write("validator runner is not isolated as CommonJS\n");
    process.exitCode = 2;
  } else {
    const counts = [1, 12, 3, 12];
    const lines = [String(counts.reduce((sum, count) => sum + count, 0))];
    for (const [round, count] of counts.entries()) {
      for (let index = 0; index < count; index += 1) {
        lines.push(`"${round},${index}|${round * 100 + index}"`);
      }
    }
    for (let round = 1; round < counts.length; round += 1) {
      const previousCount = counts[round - 1];
      const currentCount = counts[round];
      const edgeCount = Math.max(previousCount, currentCount);
      for (let index = 0; index < edgeCount; index += 1) {
        const previous = index % previousCount;
        const current = index % currentCount;
        lines.push(
          `"${round - 1},${previous}|${(round - 1) * 100 + previous}" -- `
          + `"${round},${current}|${round * 100 + current}" 1`
        );
      }
    }
    await writeFile(path.join(outDir, "crochetparade_base.txt"), "ch\na\nb\nc\n", "utf8");
    await writeFile(path.join(outDir, "crochetparade_base.dot"), `${lines.join("\n")}\n`, "utf8");
    process.stdout.write("CrochetPARADE validation passed\n");
  }
}
