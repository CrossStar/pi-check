/**
 * 冒烟：经 `ssh <主机>` 运行 RemoteSite 的远端脚本（求项目、上传、缓存、运行、退出码标记、批量指纹）。
 * exec 的形状与 pi-ssh 相同（/bin/sh -s、base64 here-document 传 stdin）。
 *
 *   node test/e2e/remote-smoke.ts [主机，默认 moon]
 *
 * 在远端 /tmp/pi-check-smoke-<随机>/ 建临时 git 项目，用 script-logging 的 check/ 作规则；
 * 结束时删掉临时目录与本次上传的快照（~/.cache/pi-check/snapshots/<hash>，目录空了一并删）。
 * 远端已有同一快照时，「首次运行上传」一项不成立，会报 FAIL。
 */
import { execFileSync } from "node:child_process";
import { spawn } from "node:child_process";
import { cpSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { RemoteSite, remoteProject, type Remote, type ExecParams, type ExecReply, type RemoteState } from "/home/sydney/Workspace/Projects/pi-check/src/remote.ts";
import { loadRuleSet } from "/home/sydney/Workspace/Projects/pi-check/src/config.ts";

const HOST = process.argv[2] ?? "moon";
const DIR = `/tmp/pi-check-smoke-${Math.random().toString(36).slice(2, 10)}`;
const GOOD = `#!/bin/bash
set -euo pipefail
echo "=== smoke start $(date '+%F %T %Z') | none ==="
trap 'echo "=== smoke FAILED exit $? ==="' ERR
echo "=== smoke SUCCEEDED | ok | 0s ==="
`;
execFileSync("ssh", [HOST, `set -e; mkdir -p ${DIR}/sub && cd ${DIR} && git init -q && printf '#!/bin/bash\\necho hi\\n' > bad.sh && cp bad.sh sub/x.sh && cat > good.sh && git add -A`], { input: GOOD });
const sh = (s: string) => `'${s.replace(/'/g, `'"'"'`)}'`;
const log = (m: string) => console.log(`${new Date().toISOString().slice(11, 19)} [smoke] ${m}`);

let state: RemoteState = { connected: true, host: HOST, cwd: DIR };
const remote: Remote = {
  available: true,
  probe: async () => state,
  state: () => state,
  refresh: async () => state,
  onChange: () => () => {},
  exec: (p: ExecParams): Promise<ExecReply> => new Promise((resolve) => {
    // 与 pi-ssh 的 execScript 相同的形状
    const lines = [`cd ${sh(state.cwd as string)} || exit 1`];
    if (p.cwd) lines.push(`cd ${sh(p.cwd)} || exit 1`);
    lines.push(`if command -v timeout >/dev/null 2>&1; then set -- timeout -k 2 ${((p.timeoutMs ?? 60000) / 1000).toFixed(3)}; else set --; fi`);
    const run = `"$@" /bin/bash -c ${sh(p.command)}`;
    if (!p.stdin) lines.push(`${run} </dev/null`);
    else lines.push(`base64 -d <<'PI_SSH_STDIN_EOF' | ${run}`, Buffer.from(p.stdin).toString("base64").replace(/.{1,76}/g, "$&\n") + "PI_SSH_STDIN_EOF");
    const child = spawn("ssh", [HOST, "/bin/sh -s"]);
    let stdout = "", stderr = "";
    child.stdout.on("data", (b) => (stdout += b));
    child.stderr.on("data", (b) => (stderr += b));
    child.on("close", (code) => resolve({ ok: true, data: { exitCode: code, stdout, stderr, timedOut: false } }));
    child.stdin.end(lines.join("\n"));
  }),
};

const snap = mkdtempSync(join(tmpdir(), "pc-snap-"));
cpSync("/home/sydney/.pi/agent/skills/script-logging/check", snap, { recursive: true });
const rs = loadRuleSet(snap);
const active = { record: { name: rs.name, source: snap, copyToProject: false }, ruleSet: rs, snapshot: snap };
const site = new RemoteSite(HOST, remote);
const lint = rs.rules.find((r) => r.id === "lint")!;
const req = (files: string[], run = (lint.do as { run: string[] }).run) => ({ active, project: undefined as any, run, timeoutMs: 10000, files, env: { PI_CHECK: "1" } });

let failed = 0;
const check = (name: string, ok: boolean, detail = "") => { log(`${ok ? "PASS" : "FAIL"} ${name}${detail ? `：${detail}` : ""}`); if (!ok) failed++; };

log(`START 目录 ${DIR}，快照 ${site.snapshotHash(active)}`);
let t = Date.now();
const r0 = await site.resolvePaths([DIR, `${DIR}/sub/new.py`]);
check("求项目根目录", r0.ok && r0.infos.get(DIR)?.top === DIR, `${Date.now() - t} ms ${JSON.stringify(r0.ok ? [...r0.infos] : r0)}`);
const info = (r0 as any).infos.get(DIR);
const project = remoteProject(HOST, info.top, info.common);
const mk = (files: string[], run?: string[]) => ({ ...req(files, run), project });

t = Date.now();
let [res] = await site.runMany([mk(["bad.sh", "good.sh"])]);
check("首次运行（缺快照 → 上传 → 重跑）", site.stats.uploads === 1 && res!.verdict === "fail", `${Date.now() - t} ms，exec ${site.stats.calls} 次，${res!.verdict}\n${res!.output.slice(0, 400)}`);
check("不合格只报 bad.sh", /bad\.sh/.test(res!.output) && !/good\.sh/.test(res!.output));

const calls = site.stats.calls; t = Date.now();
[res] = await site.runMany([mk(["good.sh"])]);
check("缓存后一次 exec、不再上传", site.stats.calls - calls === 1 && site.stats.uploads === 1 && res!.verdict === "pass", `${Date.now() - t} ms ${res!.verdict} ${res!.output.slice(0, 200)}`);

const site2 = new RemoteSite(HOST, remote);
await site2.resolvePaths([DIR]);
const c2 = site2.stats.calls; t = Date.now();
[res] = await site2.runMany([mk(["good.sh"])]);
check("新会话：远端已有快照，不上传", site2.stats.uploads === 0 && site2.stats.calls - c2 === 1 && res!.verdict === "pass", `${Date.now() - t} ms`);

[res] = await site.runMany([mk(["good.sh"], ["no-such-python3", "{here}/x.py", "{files}"])]);
check("缺依赖 → 规则程序出错（127）", res!.verdict === "error" && /127/.test(res!.output) && !res!.notRun, res!.output.slice(0, 200));

[res] = await site.runMany([mk([], ["bash", "-c", "echo 3 是假的；echo; echo __PI_CHECK_EXIT__=0:0; exit 3"])]);
check("输出中的伪造标记行不被当作结果", res!.verdict === "fail", res!.verdict);

[res] = await site.runMany([{ ...mk([], ["sleep", "30"]), timeoutMs: 2000 }]);
check("超时 → 出错", res!.verdict === "error" && res!.timedOut, res!.output.slice(0, 200));

const h = await site.hashGlobs(project, ["**/*.sh"]);
check("批量求指纹（git ls-files + sha256sum）", Object.keys(h).sort().join(",") === "bad.sh,good.sh,sub/x.sh", JSON.stringify(h));

state = { connected: true, host: HOST, cwd: `${DIR}/gone` };
[res] = await site.runMany([mk(["good.sh"])]);
check("cwd 进不去 → 缺标记 → 没能运行，带 stderr", res!.verdict === "error" && !!res!.notRun && /gone/.test(res!.output), res!.output.slice(0, 300));

const hash = site.snapshotHash(active);
execFileSync("ssh", [HOST, `rm -rf ${DIR} "$HOME/.cache/pi-check/snapshots/${hash}"; rmdir "$HOME/.cache/pi-check/snapshots" "$HOME/.cache/pi-check" 2>/dev/null; true`]);
log(`已删除 ${DIR} 与快照 ${hash}`);
log(failed ? `FAILED ${failed} 项` : "SUCCEEDED");
process.exit(failed ? 1 : 0);
