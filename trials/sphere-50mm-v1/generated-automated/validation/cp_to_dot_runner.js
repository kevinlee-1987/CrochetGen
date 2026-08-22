#!/usr/bin/env node
const fs = require('fs');
const vm = require('vm');

function die(msg, code=1) {
  process.stderr.write(String(msg) + "\n");
  process.exit(code);
}

if (process.argv.length < 5) {
  die('Usage: node cp_to_dot_runner.js <parse59.js> <input.txt> <output.dot>', 2);
}

const parsePath = process.argv[2];
const inputPath = process.argv[3];
const outPath = process.argv[4];

const alerts = [];
global.alert = (msg) => {
  const s = String(msg);
  alerts.push(s);
  process.stderr.write(`WARNING: ${s}\n`);
};
global.globalThis = global;

let parseCode;
try {
  parseCode = fs.readFileSync(parsePath, 'utf8');
} catch (e) {
  die(`ERROR: Could not read parse59.js at: ${parsePath}\n${e.message}`, 2);
}

try {
  vm.runInThisContext(parseCode, { filename: parsePath });
} catch (e) {
  die(`ERROR: Failed to evaluate parse59.js: ${e.message}`, 2);
}

function processTextSafeCli(text, json0) {
  if (String(text).trim() === '') {
    alert('There are no instructions to parse.');
    return '';
  }
  try {
    return global.processText(text, json0);
  } catch (err) {
    alert(err && err.message ? err.message : String(err));
    return '';
  }
}

let text;
try {
  text = fs.readFileSync(inputPath, 'utf8');
} catch (e) {
  die(`ERROR: Could not read input file: ${inputPath}\n${e.message}`, 2);
}

const json0 = '';
const result = processTextSafeCli(text, json0);

if (!Array.isArray(result) || result.length < 2) {
  die('ERROR: Parsing failed (no DOT output produced).', 1);
}

const dotText = result[1];
if (typeof dotText !== 'string' || dotText.trim() === '') {
  die('ERROR: DOT output is empty.', 1);
}

try {
  fs.writeFileSync(outPath, dotText, 'utf8');
} catch (e) {
  die(`ERROR: Could not write output file: ${outPath}\n${e.message}`, 2);
}
