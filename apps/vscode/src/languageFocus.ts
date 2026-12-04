export type AspLanguageKind = "vb" | "html" | "js" | "css";
export type AspLanguageFocusMode = "all" | "auto" | AspLanguageKind;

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

    if (
      text.startsWith("<!--", ltIdx) &&
      /^<!--\s*(?:#include|metadata)\b/i.test(text.slice(ltIdx, Math.min(n, ltIdx + 40)))
    ) {
      pushSpan(spans, "html", pos, ltIdx);
      const closeIdx = text.indexOf("-->", ltIdx + 4);
      const commentEnd = closeIdx === -1 ? n : closeIdx + 3;
      pushSpan(spans, "vb", ltIdx, commentEnd);
      pos = commentEnd;
      continue;
    }

    const slice = text.slice(ltIdx);
    const objMatch = /^<object\b([^>]*)>/i.exec(slice);
    if (objMatch && /\brunat\s*=\s*["']?server\b/i.test(objMatch[1])) {
      pushSpan(spans, "html", pos, ltIdx);
      const openTagEnd = ltIdx + objMatch[0].length;
      if (/\/\s*>$/.test(objMatch[0])) {
        pushSpan(spans, "vb", ltIdx, openTagEnd);
        pos = openTagEnd;
        continue;
      }
      const closeRe = /<\/object\s*>/gi;
      closeRe.lastIndex = openTagEnd;
      const closeMatch = closeRe.exec(text);
      const objEnd = closeMatch ? closeMatch.index + closeMatch[0].length : n;
      pushSpan(spans, "vb", ltIdx, objEnd);
      pos = objEnd;
      continue;
    }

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

    // Scan HTML opening tag attributes for `onXXX="..."` (JS) and `style="..."` (CSS)
    if (ltIdx + 1 < n && /[A-Za-z]/.test(text[ltIdx + 1])) {
      pushSpan(spans, "html", pos, ltIdx);
      let i = ltIdx + 1;
      while (i < n && /[A-Za-z0-9_:-]/.test(text[i])) {
        i++;
      }
      let segStart = ltIdx;
      while (i < n) {
        if (text.startsWith("<%", i)) {
          pushSpan(spans, "html", segStart, i);
          const aspEnd = findAspBlockEnd(text, i + 2);
          pushSpan(spans, "vb", i, aspEnd);
          i = aspEnd;
          segStart = i;
          continue;
        }
        if (text[i] === ">") {
          pushSpan(spans, "html", segStart, i + 1);
          i++;
          break;
        }
        if (/[A-Za-z]/.test(text[i])) {
          const nameStart = i;
          while (i < n && /[A-Za-z0-9_:-]/.test(text[i])) {
            i++;
          }
          const attrName = text.slice(nameStart, i);
          let j = i;
          while (
            j < n &&
            (text[j] === " " || text[j] === "\t" || text[j] === "\n" || text[j] === "\r")
          ) {
            j++;
          }
          if (j < n && text[j] === "=") {
            j++;
            while (
              j < n &&
              (text[j] === " " || text[j] === "\t" || text[j] === "\n" || text[j] === "\r")
            ) {
              j++;
            }
            if (j < n && (text[j] === '"' || text[j] === "'")) {
              const quote = text[j];
              const valStart = j + 1;
              let valEnd = valStart;
              while (valEnd < n && text[valEnd] !== quote) {
                if (text.startsWith("<%", valEnd)) {
                  valEnd = findAspBlockEnd(text, valEnd + 2);
                  continue;
                }
                valEnd++;
              }
              const isEvent = /^on[a-z]+$/i.test(attrName);
              const isStyle = /^style$/i.test(attrName);
              const jsUrlMatch = /^\s*javascript:/i.exec(text.slice(valStart, valEnd));
              if (isEvent || isStyle) {
                pushSpan(spans, "html", segStart, valStart);
                scanBodyWithAspBlocks(text, valStart, valEnd, isEvent ? "js" : "css", spans);
                segStart = valEnd;
              } else if (jsUrlMatch) {
                const jsStart = valStart + jsUrlMatch[0].length;
                pushSpan(spans, "html", segStart, jsStart);
                scanBodyWithAspBlocks(text, jsStart, valEnd, "js", spans);
                segStart = valEnd;
              } else {
                pushSpan(spans, "html", segStart, valStart);
                scanBodyWithAspBlocks(text, valStart, valEnd, "html", spans);
                segStart = valEnd;
              }
              i = valEnd < n ? valEnd + 1 : n;
              continue;
            }
          }
          i = j;
          continue;
        }
        i++;
      }
      if (i >= n && segStart < n) {
        pushSpan(spans, "html", segStart, n);
      }
      pos = i;
      continue;
    }

    pushSpan(spans, "html", pos, ltIdx + 1);
    pos = ltIdx + 1;
  }

  return spans;
}

export function languageAtOffset(
  regions: readonly LanguageSpan[],
  offset: number,
): AspLanguageKind {
  if (regions.length === 0) {
    return "html";
  }
  if (offset >= regions[regions.length - 1].end) {
    return regions[regions.length - 1].lang;
  }
  let lo = 0;
  let hi = regions.length - 1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    const r = regions[mid];
    if (offset < r.start) {
      hi = mid - 1;
    } else if (offset >= r.end) {
      lo = mid + 1;
    } else {
      return r.lang;
    }
  }
  return "html";
}

export function computeDimSpansFromRegions(
  regions: readonly LanguageSpan[],
  activeLang: AspLanguageKind | null,
): Array<{ start: number; end: number }> {
  if (activeLang === null) {
    return [];
  }
  const dimmed: Array<{ start: number; end: number }> = [];
  for (const r of regions) {
    if (r.lang === activeLang) {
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

export function computeFocusSpansFromRegions(
  regions: readonly LanguageSpan[],
  activeLang: AspLanguageKind | null,
): Array<{ start: number; end: number }> {
  if (activeLang === null) {
    return [];
  }
  const focused: Array<{ start: number; end: number }> = [];
  for (const r of regions) {
    if (r.lang !== activeLang) {
      continue;
    }
    const prev = focused[focused.length - 1];
    if (prev && prev.end === r.start) {
      prev.end = r.end;
    } else {
      focused.push({ start: r.start, end: r.end });
    }
  }
  return focused;
}

export function computeDimSpans(
  text: string,
  mode: AspLanguageFocusMode,
  cursorOffset = 0,
): Array<{ start: number; end: number }> {
  if (mode === "all") {
    return [];
  }
  const regions = classifyAspLanguageRegions(text);
  const target: AspLanguageKind = mode === "auto" ? languageAtOffset(regions, cursorOffset) : mode;
  return computeDimSpansFromRegions(regions, target);
}
