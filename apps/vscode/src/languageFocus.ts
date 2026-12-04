export type AspLanguageKind = "vb" | "html" | "js" | "css";
export type AspLanguageFocusMode = "all" | AspLanguageKind;

export interface LanguageSpan {
  lang: AspLanguageKind;
  start: number;
  end: number;
}

function pushSpan(spans: LanguageSpan[], lang: AspLanguageKind, start: number, end: number): void {
  if (end <= start) {
    return;
  }
  const prev = spans[spans.length - 1];
  if (prev && prev.lang === lang && prev.end === start) {
    prev.end = end;
    return;
  }
  spans.push({ lang, start, end });
}

function findAspBlockEnd(text: string, from: number): number {
  let i = from;
  const n = text.length;
  let inString = false;
  let inComment = false;
  while (i < n) {
    const ch = text[i];
    if (inComment) {
      if (ch === "\n" || ch === "\r") {
        inComment = false;
      } else if (ch === "%" && i + 1 < n && text[i + 1] === ">") {
        return i + 2;
      }
      i++;
      continue;
    }
    if (inString) {
      if (ch === '"') {
        if (i + 1 < n && text[i + 1] === '"') {
          i += 2;
          continue;
        }
        inString = false;
      }
      i++;
      continue;
    }
    if (ch === "%" && i + 1 < n && text[i + 1] === ">") {
      return i + 2;
    }
    if (ch === '"') {
      inString = true;
    } else if (ch === "'") {
      inComment = true;
    }
    i++;
  }
  return n;
}

function isServerVbScriptTag(openTagAttrs: string): boolean {
  const hasRunatServer = /\brunat\s*=\s*["']?server\b/i.test(openTagAttrs);
  if (!hasRunatServer) {
    return false;
  }
  const isJScript = /\blanguage\s*=\s*["']?(?:jscript|javascript)\b/i.test(openTagAttrs);
  return !isJScript;
}

function findClosingTagIndex(text: string, from: number, tagName: "script" | "style"): number {
  const re = new RegExp(`</${tagName}\\s*>`, "gi");
  re.lastIndex = from;
  const m = re.exec(text);
  return m ? m.index : -1;
}

function scanBodyWithAspBlocks(
  text: string,
  start: number,
  end: number,
  bodyLang: AspLanguageKind,
  spans: LanguageSpan[],
): void {
  let pos = start;
  while (pos < end) {
    const aspIdx = text.indexOf("<%", pos);
    if (aspIdx === -1 || aspIdx >= end) {
      pushSpan(spans, bodyLang, pos, end);
      break;
    }
    pushSpan(spans, bodyLang, pos, aspIdx);
    const aspEnd = Math.min(findAspBlockEnd(text, aspIdx + 2), end);
    pushSpan(spans, "vb", aspIdx, aspEnd);
    pos = aspEnd;
  }
}

export function classifyAspLanguageRegions(text: string): LanguageSpan[] {
  const spans: LanguageSpan[] = [];
  const n = text.length;
  let pos = 0;

  while (pos < n) {
    const ltIdx = text.indexOf("<", pos);
    if (ltIdx === -1) {
      pushSpan(spans, "html", pos, n);
      break;
    }

    if (text.startsWith("<%", ltIdx)) {
      pushSpan(spans, "html", pos, ltIdx);
      const aspEnd = findAspBlockEnd(text, ltIdx + 2);
      pushSpan(spans, "vb", ltIdx, aspEnd);
      pos = aspEnd;
      continue;
    }

    const slice = text.slice(ltIdx);
    const tagMatch = /^<(script|style)\b([^>]*)>/i.exec(slice);
    if (tagMatch) {
      const tagName = tagMatch[1].toLowerCase() as "script" | "style";
      const attrs = tagMatch[2];
      const openTagEnd = ltIdx + tagMatch[0].length;
      pushSpan(spans, "html", pos, openTagEnd);

      const closeIdx = findClosingTagIndex(text, openTagEnd, tagName);
      const bodyEnd = closeIdx === -1 ? n : closeIdx;
      const bodyLang: AspLanguageKind =
        tagName === "style" ? "css" : isServerVbScriptTag(attrs) ? "vb" : "js";
      scanBodyWithAspBlocks(text, openTagEnd, bodyEnd, bodyLang, spans);

      if (closeIdx === -1) {
        pos = n;
        break;
      }
      const closeTagEnd = text.indexOf(">", closeIdx) + 1;
      pushSpan(spans, "html", closeIdx, closeTagEnd);
      pos = closeTagEnd;
      continue;
    }

    pushSpan(spans, "html", pos, ltIdx + 1);
    pos = ltIdx + 1;
  }

  return spans;
}

export function computeDimSpans(
  text: string,
  mode: AspLanguageFocusMode,
): Array<{ start: number; end: number }> {
  if (mode === "all") {
    return [];
  }
  const regions = classifyAspLanguageRegions(text);
  const dimmed: Array<{ start: number; end: number }> = [];
  for (const r of regions) {
    if (r.lang === mode) {
      continue;
    }
    const prev = dimmed[dimmed.length - 1];
    if (prev && prev.end === r.start) {
      prev.end = r.end;
    } else {
      dimmed.push({ start: r.start, end: r.end });
    }
  }
  return dimmed;
}
