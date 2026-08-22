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
    await writeFile(path.join(outDir, "crochetparade_base.txt"), "ch\nsc2inc\n", "utf8");
    await writeFile(path.join(outDir, "crochetparade_base.dot"), `3
"0,0|0"
"1,0|1"
"1,1|2"
"0,0|0" -- "1,0|1" 1
"0,0|0" -- "1,1|2" 1
"1,0|1" -- "1,1|2" 1
`, "utf8");
    process.stdout.write("CrochetPARADE validation passed\n");
  }
}
