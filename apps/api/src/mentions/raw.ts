// raw 入库前的文本纯函数：修复孤立代理项，并在按上限截断序列化 JSON 时守住码点与转义边界。

const REPLACEMENT = '\uFFFD';

/** 把孤立的 UTF-16 代理项替换为 U+FFFD；合法代理对（emoji 等）原样保留。 */
export function repairLoneSurrogates(input: string): string {
  let out = '';
  for (let i = 0; i < input.length; i++) {
    const code = input.charCodeAt(i);
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = input.charCodeAt(i + 1);
      if (next >= 0xdc00 && next <= 0xdfff) {
        out += input[i] + input[i + 1];
        i++;
      } else {
        out += REPLACEMENT;
      }
    } else if (code >= 0xdc00 && code <= 0xdfff) {
      out += REPLACEMENT;
    } else {
      out += input[i];
    }
  }
  return out;
}

/** 截取 JSON 字符串字面量的前缀并重新封口，不切半转义序列、不切半代理对。 */
function clipJsonString(encoded: string, budget: number): string {
  const available = budget - 2;
  let used = 0;
  let out = '';
  for (let i = 1; i < encoded.length - 1;) {
    let width = 1;
    if (encoded[i] === '\\') width = encoded[i + 1] === 'u' ? 6 : 2;
    else if (encoded.charCodeAt(i) >= 0xd800 && encoded.charCodeAt(i) <= 0xdbff) width = 2;
    if (used + width > available) break;
    out += encoded.slice(i, i + width);
    used += width;
    i += width;
  }
  return '"' + out + '"';
}

type Piece = { text: string; complete: boolean };

/** 在 budget 个 UTF-16 码元内输出合法 JSON：预算不足时只缩短末尾字符串或省略后续字段，并闭合容器。 */
function boundedJson(value: unknown, budget: number): Piece {
  if (typeof value === 'string') {
    if (budget < 2) return { text: '', complete: false };
    const encoded = JSON.stringify(value);
    if (encoded.length <= budget) return { text: encoded, complete: true };
    return { text: clipJsonString(encoded, budget), complete: false };
  }
  if (value === null || typeof value === 'number' || typeof value === 'boolean') {
    const atom = value === null ? 'null' : typeof value === 'number' && !Number.isFinite(value) ? 'null' : JSON.stringify(value);
    return atom.length <= budget ? { text: atom, complete: true } : { text: '', complete: false };
  }
  if (typeof value !== 'object' || budget < 2) return { text: '', complete: false };
  const array = Array.isArray(value);
  const entries: [string, unknown][] = array
    ? value.map((v, i): [string, unknown] => [String(i), v])
    : Object.entries(value as Record<string, unknown>);
  let inside = budget - 2;
  let body = '';
  let first = true;
  let complete = true;
  for (const [key, rawItem] of entries) {
    if (!array && rawItem === undefined) continue;
    const item = array && rawItem === undefined ? null : rawItem;
    const head = (first ? '' : ',') + (array ? '' : JSON.stringify(repairLoneSurrogates(key)) + ':');
    if (head.length + 1 > inside) {
      complete = false;
      break;
    }
    const child = boundedJson(item, inside - head.length);
    if (!child.text) {
      complete = false;
      break;
    }
    body += head + child.text;
    inside -= head.length + child.text.length;
    first = false;
    if (!child.complete) {
      complete = false;
      break;
    }
  }
  return { text: (array ? '[' : '{') + body + (array ? ']' : '}'), complete };
}

/**
 * 序列化供 raw 列保存的 JSON。只在副本上修复字符串里的孤立代理项；超过上限时按码点与转义边界
 * 截断并保持 JSON 完整，避免把 emoji 或 Unicode 转义截成非法序列。传入对象和其他字段不变。
 */
export function safeJsonRaw(value: unknown, maxLength = 0): string {
  const repaired = JSON.stringify(value ?? {}, (_key, item) =>
    typeof item === 'string' ? repairLoneSurrogates(item) : item);
  if (repaired === undefined) return '{}';
  if (!Number.isFinite(maxLength) || maxLength <= 0 || repaired.length <= maxLength) return repaired;
  const budget = Math.trunc(maxLength);
  if (budget < 2) return '';
  return boundedJson(JSON.parse(repaired), budget).text;
}
