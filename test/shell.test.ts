import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { matchCommands, splitArgs, splitCommands } from "../src/shell.ts";

const FORCE = /\bgit\b.*\bpush\b.*\s(--force|-f)(\s|$)/;

describe("splitCommands", () => {
  it("按 && || ; | & 和换行拆开", () => {
    assert.deepEqual(splitCommands("a && b || c; d | e & f\ng"), ["a", "b", "c", "d", "e", "f", "g"]);
  });

  it("重定向中的 & 不是分隔符", () => {
    assert.deepEqual(splitCommands("make 2>&1 | tee log"), ["make 2>&1", "tee log"]);
    assert.deepEqual(splitCommands("cmd &>out"), ["cmd &>out"]);
  });

  it("合并续行，去掉注释和引号", () => {
    assert.deepEqual(splitCommands("git \\\n  push \\\n  --force # 注释"), ["git push --force"]);
    assert.deepEqual(splitCommands(`g"i"t pu'sh' "--for"ce`), ["git push --force"]);
  });

  it("引号中的分隔符和 # 不拆分", () => {
    assert.deepEqual(splitCommands(`echo "a && b # c"; ls`), ["echo a && b # c", "ls"]);
  });

  it("取出 $(...)、反引号、<(...) 中的命令", () => {
    const out = splitCommands('echo "$(git push -f)" `rm -rf x` <(cat y)');
    assert.ok(out.includes("git push -f"));
    assert.ok(out.includes("rm -rf x"));
    assert.ok(out.includes("cat y"));
  });

  it("取出 bash -c、sh -lc 与 eval 中的命令，可以嵌套", () => {
    assert.ok(splitCommands(`bash -c 'git push --force'`).includes("git push --force"));
    assert.ok(splitCommands(`sudo sh -lc "cd x && git push -f"`).includes("git push -f"));
    assert.ok(splitCommands(`eval "git push --force"`).includes("git push --force"));
    assert.ok(splitCommands(`bash -c "eval 'bash -c \\"git push -f\\"'"`).includes("git push -f"));
  });

  it("子 shell 与 if 关键字", () => {
    assert.deepEqual(splitCommands("(cd a && make)"), ["cd a", "make"]);
    assert.deepEqual(splitCommands("if true; then git push -f; fi"), ["true", "git push -f", "fi"]);
  });
});

describe("matchCommands", () => {
  it("合规的一段不能掩护另一段", () => {
    assert.deepEqual(matchCommands("git status && git push --force", FORCE), ["git push --force"]);
  });

  it("unless 只看同一条命令", () => {
    const unless = /--force-with-lease/;
    assert.deepEqual(matchCommands("git push --force-with-lease", /git push.*--force/, unless), []);
    assert.deepEqual(
      matchCommands("echo --force-with-lease; git push --force", /git push.*--force/, unless),
      ["git push --force"],
    );
  });

  it("各种写法都能认出来（验收 2）", () => {
    const cases = [
      "git push --force",
      "true && git push --force",
      "sleep 1 & git push -f",
      "git push --force # deploy",
      "git push \\\n --force",
      `git push "--for"ce`,
      "echo $(git push -f)",
      `bash -c "git push -f"`,
      `eval 'git push --force'`,
    ];
    for (const c of cases) assert.equal(matchCommands(c, FORCE).length, 1, c);
  });

  it("不误报", () => {
    assert.deepEqual(matchCommands("git push origin main", FORCE), []);
    assert.deepEqual(matchCommands("git push --force-with-lease", FORCE), []);
  });

  it("已知局限：按设计先去掉引号，引号中像命令的文字会被匹配", () => {
    assert.deepEqual(matchCommands(`echo "git push --force"`, FORCE), ["echo git push --force"]);
  });

  it("bash -c 的外层命令用占位代替脚本", () => {
    assert.deepEqual(splitCommands(`sudo bash -c "git push -f" extra`), ["sudo bash -c … extra", "git push -f"]);
  });
});

describe("splitArgs", () => {
  it("支持引号", () => {
    assert.deepEqual(splitArgs(`approve D3 批准 "理由 有空格"`), ["approve", "D3", "批准", "理由 有空格"]);
    assert.deepEqual(splitArgs(""), []);
  });
});
