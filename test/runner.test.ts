import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { batchFiles, clip, clipAll, runScript, substitute } from "../src/runner.ts";
import { Tasks } from "../src/tasks.ts";

function script(body: string): string {
  const dir = mkdtempSync(join(tmpdir(), "pi-check-run-"));
  const path = join(dir, "rule.mjs");
  writeFileSync(path, body);
  return path;
}

describe("substitute", () => {
  it("{files} 整条参数时展开成多个参数", () => {
    assert.deepEqual(substitute(["x", "{here}/a", "{files}", "--p={project}"], { here: "/h", project: "/p", files: ["a", "b"] }), [
      "x",
      "/h/a",
      "a",
      "b",
      "--p=/p",
    ]);
  });
});

describe("batchFiles", () => {
  it("超过上限时分批，每批至少一个", () => {
    const files = Array.from({ length: 10 }, (_, i) => `f${i}`.padEnd(30, "x"));
    const batches = batchFiles(files, 0, 100);
    assert.ok(batches.length > 1);
    assert.deepEqual(batches.flat(), files);
    for (const b of batches) assert.ok(b.reduce((n, f) => n + f.length + 1, 0) <= 100);
    assert.equal(batchFiles(["a".repeat(500)], 0, 100).length, 1);
  });
});

describe("runScript", () => {
  const node = process.execPath;

  it("退出码 0 合格，3 不合格，其他是规则程序出错", async () => {
    const vars = { here: "/", project: tmpdir() };
    const pass = await runScript({ run: [node, "-e", "process.exit(0)"], vars, timeoutMs: 5000 });
    assert.equal(pass.verdict, "pass");
    const fail = await runScript({ run: [node, "-e", "console.log('a.py:1 问题'); process.exit(3)"], vars, timeoutMs: 5000 });
    assert.equal(fail.verdict, "fail");
    assert.equal(fail.output, "a.py:1 问题");
    const err = await runScript({ run: [node, "-e", "throw new Error('boom')"], vars, timeoutMs: 5000 });
    assert.equal(err.verdict, "error");
    assert.match(err.output, /boom/);
    const missing = await runScript({ run: ["/no/such/program"], vars, timeoutMs: 5000 });
    assert.equal(missing.verdict, "error");
  });

  it("超时算出错，并结束进程", async () => {
    const r = await runScript({ run: [node, "-e", "setTimeout(() => {}, 60000)"], vars: { here: "/", project: tmpdir() }, timeoutMs: 300 });
    assert.equal(r.verdict, "error");
    assert.ok(r.timedOut);
  });

  it("文件超过一批时全部检查，任何一批不合格就算不合格（验收 6）", async () => {
    const rule = script(`
      const files = process.argv.slice(2);
      const bad = files.filter((f) => f.includes("bad"));
      console.log("batch " + files.length);
      if (bad.length) { console.log(bad.join("\\n")); process.exit(3); }
    `);
    const files = Array.from({ length: 6000 }, (_, i) => `src/dir${i}/file-${"x".repeat(20)}.py`);
    files[5999] = "src/last/bad.py";
    const r = await runScript({ run: [node, rule, "{files}"], vars: { here: "/", project: tmpdir(), files }, timeoutMs: 20000 });
    assert.equal(r.verdict, "fail");
    assert.match(r.output, /src\/last\/bad\.py/);
    const batches = r.output.match(/batch \d+/g) ?? [];
    assert.ok(batches.length >= 2, r.output.slice(0, 200));
    assert.equal(batches.reduce((n, b) => n + Number(b.split(" ")[1]), 0), 6000);
  });

  it("在项目根目录运行", async () => {
    const dir = mkdtempSync(join(tmpdir(), "pi-check-cwd-"));
    const r = await runScript({ run: [node, "-e", "console.log(process.cwd())"], vars: { here: "/", project: dir }, timeoutMs: 5000 });
    assert.ok(r.output.endsWith(dir.split("/").pop() as string));
  });
});

describe("clip", () => {
  it("每条最多 2000 字，合计最多 4000 字", () => {
    assert.equal(clip("abc", 10), "abc");
    const long = "字".repeat(5000);
    assert.ok(Array.from(clip(long, 2000)).length <= 2000);
    assert.ok(Array.from(clipAll([long, long, long])).length <= 4000);
  });
});

describe("Tasks", () => {
  it("同一条规则同时只运行一个，运行期间的再次触发合并成结束后的一次", async () => {
    const tasks = new Tasks();
    let runs = 0;
    let release: () => void = () => {};
    const job = async () => {
      runs++;
      await new Promise<void>((r) => {
        release = r;
      });
    };
    assert.ok(tasks.start("a/b", "script", "hook", job));
    assert.equal(tasks.start("a/b", "script", "hook", job), undefined);
    assert.equal(tasks.start("a/b", "script", "hook", job), undefined);
    assert.equal(runs, 1);
    release();
    await new Promise((r) => setTimeout(r, 10));
    assert.equal(runs, 2);
    release();
    await tasks.whenIdle();
    assert.equal(runs, 2);
  });

  it("停止任务时不再重跑", async () => {
    const tasks = new Tasks();
    let runs = 0;
    const job = async (signal: AbortSignal) => {
      runs++;
      await new Promise<void>((r) => signal.addEventListener("abort", () => r()));
    };
    tasks.start("a/b", "script", "hook", job);
    tasks.start("a/b", "script", "hook", job);
    assert.equal(tasks.stop((t) => t.key === "a/b"), 1);
    await tasks.whenIdle();
    assert.equal(runs, 1);
  });
});
