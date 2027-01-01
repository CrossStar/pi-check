/**
 * pi-check 是框架：规则的内容由 skill 规定。插件代码中不出现任何具体 skill 的名字、文件或写法，
 * 否则换一个 skill 就会带着别人的约定。
 */
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, it } from "node:test";

const ROOTS = ["src", "extensions", "agents"];
/** 已有 skill 中的名字与约定：research-experiment-code、script-logging */
const SKILL_WORDS = [
  /research/i, /question\.md/, /audit\.md/, /EXPERIMENTS/, /artifacts\//, /status\.md/, /approvals/,
  /curate/, /promote/, /formal_runs/, /lint_script/, /必须.{0,4}建议/, /一次列出/,
];

function files(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((e) =>
    e.isDirectory() ? files(join(dir, e.name)) : /\.(ts|md)$/.test(e.name) ? [join(dir, e.name)] : [],
  );
}

describe("插件与 skill 无关", () => {
  it("插件代码中没有具体 skill 的名字、文件与写法", () => {
    const hits: string[] = [];
    for (const file of ROOTS.flatMap(files)) {
      readFileSync(file, "utf8").split("\n").forEach((line, i) => {
        for (const w of SKILL_WORDS) if (w.test(line)) hits.push(`${file}:${i + 1} ${w} ${line.trim().slice(0, 80)}`);
      });
    }
    assert.deepEqual(hits, []);
  });
});
