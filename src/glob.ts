/**
 * 路径通配：`**` 跨目录，`*` 与 `?` 不跨 `/`，`{a,b}` 表示其一。
 * 路径一律是相对项目根目录、以 `/` 分隔的形式。
 */

const cache = new Map<string, RegExp>();

export function globToRegExp(glob: string): RegExp {
  const hit = cache.get(glob);
  if (hit) return hit;
  let out = "^";
  let braceDepth = 0;
  for (let i = 0; i < glob.length; ) {
    const rest = glob.slice(i);
    if (rest.startsWith("**/")) {
      out += "(?:.*/)?";
      i += 3;
    } else if (rest === "/**") {
      out += "(?:/.*)?";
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
        out += "(?:";
      } else if (ch === "}" && braceDepth > 0) {
        braceDepth--;
        out += ")";
      } else if (ch === "," && braceDepth > 0) out += "|";
      else out += ch.replace(/[.+^${}()|[\]\\]/g, "\\$&");
      i++;
    }
  }
  const re = new RegExp(`${out}$`);
  cache.set(glob, re);
  return re;
}

export function matchesAny(path: string, globs: readonly string[]): boolean {
  return globs.some((g) => globToRegExp(g).test(path));
}
