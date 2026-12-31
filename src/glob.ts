/**
 * 路径通配：`**` 跨目录，`*` 与 `?` 不跨 `/`，`{a,b}` 表示其一。
 * 路径一律是相对项目根目录、以 `/` 分隔的形式。
 */

const cache = new Map<string, RegExp>();

/** 通配转成正则源码。flavor = "ere" 时生成 grep -E 可用的写法（分组不用 `(?:`）。 */
function globSource(glob: string, flavor: "js" | "ere"): string {
  const group = flavor === "js" ? "(?:" : "(";
  let out = "^";
  let braceDepth = 0;
  for (let i = 0; i < glob.length; ) {
    const rest = glob.slice(i);
    if (rest.startsWith("**/")) {
      out += `${group}.*/)?`;
      i += 3;
    } else if (rest === "/**") {
      out += `${group}/.*)?`;
      i += 3;
    } else if (rest.startsWith("**")) {
      out += ".*";
      i += 2;
    } else {
      const ch = glob[i] as string;
      if (ch === "*") out += "[^/]*";
      else if (ch === "?") out += "[^/]";
      else if (ch === "{") {
        braceDepth++;
        out += group;
      } else if (ch === "}" && braceDepth > 0) {
        braceDepth--;
        out += ")";
      } else if (ch === "," && braceDepth > 0) out += "|";
      else out += ch.replace(/[.+^${}()|[\]\\]/g, "\\$&");
      i++;
    }
  }
  return `${out}$`;
}

export function globToRegExp(glob: string): RegExp {
  const hit = cache.get(glob);
  if (hit) return hit;
  const re = new RegExp(globSource(glob, "js"));
  cache.set(glob, re);
  return re;
}

/** 一组通配合成一个 POSIX ERE（供远端 `grep -zE` 使用），与 matchesAny 的结果相同。 */
export function globsToERE(globs: readonly string[]): string {
  return globs.map((g) => `(${globSource(g, "ere")})`).join("|");
}

export function matchesAny(path: string, globs: readonly string[]): boolean {
  return globs.some((g) => globToRegExp(g).test(path));
}
