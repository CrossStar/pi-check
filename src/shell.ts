/**
 * 把一段 shell 文本整理成一条条命令，供 `command` / `unless` 逐条匹配（设计 §4.2）：
 *
 *  1. 合并行尾 `\` 的续行，去掉注释和引号。
 *  2. 按 `&&`、`||`、`;`、`|`、`&` 和换行拆开。
 *  3. `$(...)`、反引号、`<(...)`、`bash -c` 和 `eval` 中的命令单独取出。
 *  4. 每条命令是去掉引号后、以单个空格连接的单词。
 *
 * 这只用于防止顺手犯错：写进脚本或用变量拼接的命令看不出来。
 */

const SHELLS = new Set(["bash", "sh", "zsh", "dash", "ksh", "fish"]);
/** 出现在命令开头、不改变实际运行哪个程序的词。 */
const PREFIX_WORDS = new Set(["if", "then", "else", "elif", "do", "while", "until", "!", "time", "{", "}", "(", ")"]);
const WRAPPERS = new Set(["sudo", "env", "nohup", "exec", "command", "builtin", "nice", "stdbuf"]);
const MAX_DEPTH = 8;

interface Parsed {
  /** 本层的命令，每条是单词列表 */
  commands: string[][];
  /** 替换（`$(...)` 等）中取出的源码，稍后递归拆分 */
  nested: string[];
}

/** 从 `src[start]`（开括号之后）找到匹配的 `)`，返回其下标；找不到返回 src.length。 */
function findClose(src: string, start: number): number {
  let depth = 1;
  let quote: "'" | '"' | "`" | undefined;
  for (let i = start; i < src.length; i++) {
    const ch = src[i];
    if (quote) {
      if (ch === "\\" && quote !== "'") i++;
      else if (ch === quote) quote = undefined;
      continue;
    }
    if (ch === "\\") i++;
    else if (ch === "'" || ch === '"' || ch === "`") quote = ch;
    else if (ch === "(") depth++;
    else if (ch === ")" && --depth === 0) return i;
  }
  return src.length;
}

function findBacktick(src: string, start: number): number {
  for (let i = start; i < src.length; i++) {
    if (src[i] === "\\") i++;
    else if (src[i] === "`") return i;
  }
  return src.length;
}

function parse(src: string): Parsed {
  const commands: string[][] = [];
  const nested: string[] = [];
  let words: string[] = [];
  let word = "";
  let inWord = false;

  const endWord = () => {
    if (inWord) words.push(word);
    word = "";
    inWord = false;
  };
  const endCommand = () => {
    endWord();
    if (words.length > 0) commands.push(words);
    words = [];
  };
  /** 处理 `$(`、`<(`、`>(`：取出内容，单词中留一个占位。 */
  const substitution = (i: number, openLen: number): number => {
    const close = findClose(src, i + openLen);
    nested.push(src.slice(i + openLen, close));
    word += "$(…)";
    inWord = true;
    return close + 1;
  };

  let i = 0;
  while (i < src.length) {
    const ch = src[i] as string;
    const next = src[i + 1];
    if (ch === "\\") {
      if (next === "\n") i += 2;
      else if (next === "\r" && src[i + 2] === "\n") i += 3;
      else {
        if (next !== undefined) word += next;
        inWord = true;
        i += 2;
      }
      continue;
    }
    if (ch === "'") {
      const close = src.indexOf("'", i + 1);
      const end = close === -1 ? src.length : close;
      word += src.slice(i + 1, end);
      inWord = true;
      i = end + 1;
      continue;
    }
    if (ch === '"') {
      inWord = true;
      i++;
      while (i < src.length && src[i] !== '"') {
        const c = src[i] as string;
        if (c === "\\" && i + 1 < src.length) {
          const escaped = src[i + 1] as string;
          if (escaped !== "\n") word += '"\\$`'.includes(escaped) ? escaped : `\\${escaped}`;
          i += 2;
        } else if (c === "$" && src[i + 1] === "(") {
          i = substitution(i, 2);
        } else if (c === "`") {
          const close = findBacktick(src, i + 1);
          nested.push(src.slice(i + 1, close));
          word += "$(…)";
          i = close + 1;
        } else {
          word += c;
          i++;
        }
      }
      i++;
      continue;
    }
    if (ch === "`") {
      const close = findBacktick(src, i + 1);
      nested.push(src.slice(i + 1, close));
      word += "$(…)";
      inWord = true;
      i = close + 1;
      continue;
    }
    if ((ch === "$" || ch === "<" || ch === ">") && next === "(") {
      i = substitution(i, 2);
      continue;
    }
    if (ch === "#" && !inWord) {
      while (i < src.length && src[i] !== "\n") i++;
      continue;
    }
    if (ch === "\n" || ch === ";") {
      endCommand();
      i += ch === ";" && next === ";" ? 2 : 1;
      continue;
    }
    if (ch === "|") {
      endCommand();
      i += next === "|" || next === "&" ? 2 : 1;
      continue;
    }
    if (ch === "&") {
      // `2>&1`、`>&2`、`&>file` 是重定向，不是分隔符
      if (word.endsWith(">") || word.endsWith("<") || next === ">") {
        word += ch;
        inWord = true;
        i++;
        continue;
      }
      endCommand();
      i += next === "&" ? 2 : 1;
      continue;
    }
    if (ch === "(" || ch === ")") {
      endCommand();
      i++;
      continue;
    }
    if (ch === " " || ch === "\t" || ch === "\r") {
      endWord();
      i++;
      continue;
    }
    word += ch;
    inWord = true;
    i++;
  }
  endCommand();
  return { commands, nested };
}

function basename(word: string): string {
  return word.slice(word.lastIndexOf("/") + 1);
}

/** 去掉开头的关键字、`VAR=value` 赋值和 sudo/env 之类的包装。 */
function stripPrefix(words: string[]): string[] {
  let i = 0;
  while (i < words.length) {
    const w = words[i] as string;
    if (PREFIX_WORDS.has(w) || /^[A-Za-z_][A-Za-z0-9_]*=/.test(w)) i++;
    else if (WRAPPERS.has(basename(w))) {
      i++;
      while (i < words.length && (words[i] as string).startsWith("-")) i++;
    } else break;
  }
  return words.slice(i);
}

/** `bash -c 'x'`、`sh -lc "x"` 中的脚本；`eval a b` 中的 `a b`。返回脚本及其在 words 中的起止位置。 */
function innerScript(words: string[]): { script: string; from: number; to: number } | undefined {
  const head = words[0];
  if (head === undefined) return undefined;
  if (head === "eval") return { script: words.slice(1).join(" "), from: 1, to: words.length };
  if (!SHELLS.has(basename(head))) return undefined;
  for (let i = 1; i < words.length; i++) {
    const w = words[i] as string;
    if (w === "--") return undefined;
    if (/^-[A-Za-z]*c[A-Za-z]*$/.test(w)) {
      const script = words[i + 1];
      return script === undefined ? undefined : { script, from: i + 1, to: i + 2 };
    }
    if (!w.startsWith("-")) return undefined;
  }
  return undefined;
}

/**
 * 拆分一段 shell 文本，返回每条命令的单词列表。
 * 保留赋值和 sudo 等前缀，只去掉 if/then 等关键字。`bash -c`、`eval` 的脚本单独取出，
 * 外层命令中用 `…` 占位，同一段文字不会被匹配两次。
 */
export function splitCommandWords(src: string, depth = 0): string[][] {
  if (depth > MAX_DEPTH) return [];
  const { commands, nested } = parse(src);
  const out: string[][] = [];
  for (const raw of commands) {
    const kept = raw.filter((w) => !PREFIX_WORDS.has(w));
    const words = stripPrefix(raw);
    if (words.length === 0) continue;
    const inner = innerScript(words);
    if (!inner) {
      out.push(kept);
      continue;
    }
    const offset = kept.length - words.length;
    out.push([...kept.slice(0, offset + inner.from), "…", ...kept.slice(offset + inner.to)]);
    out.push(...splitCommandWords(inner.script, depth + 1));
  }
  for (const n of nested) out.push(...splitCommandWords(n, depth + 1));
  return out;
}

/** 拆分一段 shell 文本，返回每条命令的规范文字（单词以单个空格连接）。 */
export function splitCommands(src: string): string[] {
  return splitCommandWords(src).map((w) => w.join(" "));
}

/** 去掉前缀后的单词：第一个是实际运行的程序。 */
export function programWords(words: string[]): string[] {
  return stripPrefix(words);
}

/** 用于 `/check <name> <id> [参数]`：按 shell 规则把参数拆成单词（支持引号），不做任何替换。 */
export function splitArgs(src: string): string[] {
  const out: string[] = [];
  let word = "";
  let inWord = false;
  let quote: "'" | '"' | undefined;
  for (let i = 0; i < src.length; i++) {
    const ch = src[i] as string;
    if (quote) {
      if (ch === quote) quote = undefined;
      else if (ch === "\\" && quote === '"' && i + 1 < src.length) word += src[++i];
      else word += ch;
    } else if (ch === "'" || ch === '"') {
      quote = ch;
      inWord = true;
    } else if (ch === "\\" && i + 1 < src.length) {
      word += src[++i];
      inWord = true;
    } else if (/\s/.test(ch)) {
      if (inWord) out.push(word);
      word = "";
      inWord = false;
    } else {
      word += ch;
      inWord = true;
    }
  }
  if (inWord) out.push(word);
  return out;
}

/** 匹配到的命令：`command` 命中且同一条命令中 `unless` 不命中。 */
export function matchCommands(src: string, command: RegExp, unless?: RegExp): string[] {
  return splitCommands(src).filter((c) => command.test(c) && !(unless && unless.test(c)));
}
