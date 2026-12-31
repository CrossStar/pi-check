/**
 * 端到端测试的准备：在 PI_CHECK_HOME 中注册并确认一个规则集（相当于用户已经确认）。
 *   node test/e2e/confirm.ts <项目目录> <check 目录>
 */

import { Engine } from "../../src/engine.ts";
import { Store } from "../../src/store.ts";
import { fakeHost } from "../helpers.ts";

const [project, check] = process.argv.slice(2);
const home = process.env.PI_CHECK_HOME;
if (!project || !check || !home) {
  console.error("用法：PI_CHECK_HOME=<dir> node test/e2e/confirm.ts <项目> <check/>");
  process.exit(2);
}
const host = fakeHost();
host.answers.push("确认生效");
const engine = new Engine(host, new Store(home));
await engine.start(project, "startup");
console.log(await engine.register(check, project));
