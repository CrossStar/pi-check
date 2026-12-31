import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { ConfigError, parseRuleSet, ruleComments } from "../src/config.ts";
import { nextCron, parseCron } from "../src/cron.ts";
import { globToRegExp, matchesAny } from "../src/glob.ts";

function here(): string {
  const dir = mkdtempSync(join(tmpdir(), "pi-check-cfg-"));
  mkdirSync(join(dir, "rules"));
  writeFileSync(join(dir, "rules", "a.py"), "");
  return dir;
}

const NOTE = "# 用途：x\n# 时机：y\n# 不满足时：z\n";

function problems(text: string): string[] {
  try {
    parseRuleSet(text, here());
    return [];
  } catch (error) {
    assert.ok(error instanceof ConfigError);
    return error.problems;
  }
}

describe("parseRuleSet", () => {
  it("读取合法的规则", () => {
    const rs = parseRuleSet(
      `version = 1
name = "demo"
copy_to_project = true
[protect]
deny = ["out/**", "review/audit.md"]
ask = ["SPEC.md"]
${NOTE}[[rule]]
id = "lint"
[rule.when]
event = "tool_result"
edit = ["src/**/*.py"]
[rule.do]
type = "script"
run = ["python3", "{here}/rules/a.py", "{files}"]

[[rule]]
id = "audit"
[rule.when]
event = "manual"
[rule.do]
type = "agent"
prompt = ["python3", "{here}/rules/a.py"]
output = "review/audit.md"
`,
      here(),
    );
    assert.equal(rs.name, "demo");
    assert.equal(rs.copyToProject, true);
    assert.equal(rs.rules.length, 2);
    const [lint, audit] = rs.rules;
    assert.equal(lint?.do.type === "script" && lint.do.timeoutMs, 10_000);
    assert.equal(audit?.do.type === "agent" && audit.do.timeoutMs, 1_800_000);
    assert.deepEqual(audit?.do.type === "agent" && audit.do.tools, ["read", "grep", "find", "ls"]);
    assert.match(lint?.note ?? "", /用途：x/);
  });

  it("写错就拒绝，并指出是哪条规则", () => {
    const out = problems(`version = 1
name = "demo"
[[rule]]
id = "audit"
[rule.when]
event = "manual"
[rule.do]
type = "agent"
run = ["x"]
`);
    assert.ok(out.includes("audit：type 是 agent，不能写 run"), out.join("\n"));
    assert.ok(out.some((p) => p.startsWith("audit：type 是 agent，缺少 prompt")));
  });

  it("各种字段错误", () => {
    const base = (when: string, act: string) =>
      `version = 1\nname = "demo"\n[[rule]]\nid = "r"\n[rule.when]\n${when}\n[rule.do]\n${act}\n`;
    const script = `type = "script"\nrun = ["python3", "{here}/rules/a.py"]`;
    assert.ok(problems(base(`event = "nope"`, script))[0]?.includes("event 写成"));
    assert.ok(problems(base(`event = "tool_call"`, script)).some((p) => p.includes("二选一")));
    assert.ok(problems(base(`event = "tool_call"\ncommand = "("`, script)).some((p) => p.includes("不是合法的正则")));
    assert.ok(problems(base(`event = "tool_result"`, script)).some((p) => p.includes("要写 edit")));
    assert.ok(problems(base(`event = "timer"\nevery = "5s"`, script)).some((p) => p.includes("every")));
    assert.ok(problems(base(`event = "timer"\ncron = "* *"`, script)).some((p) => p.includes("cron")));
    assert.ok(
      problems(base(`event = "manual"`, `type = "script"\nrun = ["x", "{files}"]`)).some((p) => p.includes("{files}")),
    );
    assert.ok(
      problems(base(`event = "session_start"`, `type = "script"\nrun = ["x"]\nbackground = true`)).some((p) =>
        p.includes("background"),
      ),
    );
    assert.ok(
      problems(base(`event = "tool_call"\nedit = ["**"]`, `type = "agent"\nprompt = "t.md"\noutput = "o.md"`)).some((p) =>
        p.includes("不能用 agent"),
      ),
    );
    assert.ok(
      problems(base(`event = "manual"`, `type = "script"\nrun = ["{here}/rules/missing.py"]`)).some((p) =>
        p.includes("找不到 check/rules/missing.py"),
      ),
    );
    assert.ok(
      problems(base(`event = "manual"`, `type = "agent"\nprompt = "t.md"\noutput = "o.md"`)).some((p) =>
        p.includes("protect.deny"),
      ),
    );
  });

  it("保留字与非法名字", () => {
    assert.ok(problems(`version = 1\nname = "stop"\n[protect]\ndeny = ["a"]\n`).some((p) => p.includes("name")));
    assert.ok(problems(`version = 1\nname = "Bad_Name"\n[protect]\ndeny = ["a"]\n`).some((p) => p.includes("name")));
    assert.ok(problems(`version = 2\nname = "ok"\n[protect]\ndeny = ["a"]\n`).some((p) => p.includes("version")));
    assert.ok(problems(`version = 1\nname = "ok"\n`).some((p) => p.includes("没有任何规则")));
    assert.ok(problems(`version = 1\nname = "ok"\nextra = 1\n[protect]\ndeny = ["a"]`).some((p) => p.includes("extra")));
  });

  it("不是合法的 TOML", () => {
    assert.ok(problems("version = = 1")[0]?.includes("不是合法的 TOML"));
  });
});

describe("ruleComments", () => {
  it("取每个 [[rule]] 前紧接着的注释", () => {
    const notes = ruleComments(`# a\n[[rule]]\nid="x"\n\n# b1\n# b2\n[[rule]]\n`);
    assert.deepEqual(notes, ["a", "b1\nb2"]);
  });
});

describe("glob", () => {
  it("** 跨目录，* 不跨", () => {
    assert.ok(matchesAny("src/a/b.py", ["src/**/*.py"]));
    assert.ok(matchesAny("src/b.py", ["src/**/*.py"]));
    assert.ok(!matchesAny("src/a/b.py", ["src/*.py"]));
    assert.ok(matchesAny("experiments/x/y", ["experiments/**"]));
    assert.ok(matchesAny("experiments", ["experiments/**"]));
    assert.ok(matchesAny("anything/at/all", ["**"]));
    assert.ok(globToRegExp("a.{md,txt}").test("a.md"));
    assert.ok(!globToRegExp("a.md").test("aXmd"));
  });
});

describe("cron", () => {
  it("计算下一次触发", () => {
    const c = parseCron("30 9 * * 1-5");
    const next = nextCron(c, new Date(2026, 0, 2, 10, 0)); // 周五 10:00
    assert.equal(next.getDay(), 1);
    assert.equal(next.getHours(), 9);
    assert.equal(next.getMinutes(), 30);
    assert.equal(nextCron(parseCron("*/15 * * * *"), new Date(2026, 0, 1, 0, 7)).getMinutes(), 15);
    assert.throws(() => parseCron("61 * * * *"));
  });
});
