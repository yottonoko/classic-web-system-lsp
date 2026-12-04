import * as fs from "node:fs";
import * as path from "node:path";
import { describe, expect, it } from "vitest";
import {
  classifyAspLanguageRegions,
  computeDimSpans,
  computeFocusSpansFromRegions,
  languageAtOffset,
} from "../src/languageFocus.js";
import { findAutoCloseTagName } from "../src/autoCloseTag.js";
import { classifyLspMethod, FrameParser } from "../src/wasmRunner.js";

const extensionRoot = path.resolve(import.meta.dirname, "..");

describe("classifyLspMethod", () => {
  it("classifies lifecycle and document sync methods as Control", () => {
    for (const method of [
      "initialize",
      "initialized",
      "shutdown",
      "exit",
      "textDocument/didOpen",
      "textDocument/didChange",
      "textDocument/didClose",
      "textDocument/didSave",
      "workspace/didChangeConfiguration",
      "$/setTrace",
    ]) {
      expect(classifyLspMethod(method)).toBe("Control");
    }
  });

  it("classifies expensive analysis requests as Heavy", () => {
    for (const method of [
      "textDocument/semanticTokens/full",
      "textDocument/inlayHint",
      "textDocument/documentSymbol",
      "textDocument/rename",
      "textDocument/formatting",
      "workspace/symbol",
    ]) {
      expect(classifyLspMethod(method)).toBe("Heavy");
    }
  });

  it("classifies cross-file reference and CodeLens requests as Refs", () => {
    for (const method of ["textDocument/codeLens", "codeLens/resolve", "textDocument/references"]) {
      expect(classifyLspMethod(method)).toBe("Refs");
    }
  });

  it("classifies latency-sensitive requests as Interactive", () => {
    for (const method of [
      "textDocument/completion",
      "textDocument/hover",
      "textDocument/signatureHelp",
      "textDocument/definition",
      "asp/toggleLineComment",
      "asp/toggleBlockComment",
    ]) {
      expect(classifyLspMethod(method)).toBe("Interactive");
    }
  });
});

describe("FrameParser", () => {
  it("parses complete, split, batched, and multi-byte UTF-8 LSP frames", () => {
    const parser = new FrameParser();
    const msg1 = JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize" });
    const msg2 = JSON.stringify({ jsonrpc: "2.0", method: "initialized", text: "日本語✨" });

    const frame1 = Buffer.concat([
      Buffer.from(`Content-Length: ${Buffer.byteLength(msg1, "utf8")}\r\n\r\n`, "ascii"),
      Buffer.from(msg1, "utf8"),
    ]);
    const frame2 = Buffer.concat([
      Buffer.from(`Content-Length: ${Buffer.byteLength(msg2, "utf8")}\r\n\r\n`, "ascii"),
      Buffer.from(msg2, "utf8"),
    ]);

    const combined = Buffer.concat([frame1, frame2]);
    // Split mid-header and mid-body
    expect(parser.push(combined.subarray(0, 10))).toEqual([]);
    const firstBatch = parser.push(combined.subarray(10, frame1.length + 12));
    expect(firstBatch.map((b) => b.toString("utf8"))).toEqual([msg1]);

    const secondBatch = parser.push(combined.subarray(frame1.length + 12));
    expect(secondBatch.map((b) => b.toString("utf8"))).toEqual([msg2]);
  });
});

describe("findAutoCloseTagName", () => {
  it("returns tag name for open HTML tags including tags with ASP attribute expressions", () => {
    const simple = "<div>";
    expect(findAutoCloseTagName(simple, simple.length)).toBe("div");

    const withAttr = '<span class="<%=cls%>">';
    expect(findAutoCloseTagName(withAttr, withAttr.length)).toBe("span");

    const serverScript = '<script language="VBScript" runat="server">';
    expect(findAutoCloseTagName(serverScript, serverScript.length)).toBe("script");
  });

  it("skips self-closing, ASP, comment, closing, declaration, and void tags", () => {
    for (const sample of [
      "<br/>",
      "<% Response.Write x %>",
      "<!-- comment -->",
      "</div>",
      "<!DOCTYPE html>",
      '<?xml version="1.0"?>',
      "<br>",
      "<IMG src='a.png'>",
      '<input type="text">',
      "<wbr>",
    ]) {
      expect(findAutoCloseTagName(sample, sample.length)).toBeUndefined();
    }
  });

  it("skips > inside ASP blocks, HTML comments, script bodies, and attribute quotes", () => {
    const inAsp = "<% If a > 0 Then %>";
    expect(findAutoCloseTagName(inAsp, 9)).toBeUndefined();

    const inComment = "<!-- <div> -->";
    expect(findAutoCloseTagName(inComment, 10)).toBeUndefined();

    const inScript = '<script runat="server">If a > 0 Then</script>';
    expect(findAutoCloseTagName(inScript, 29)).toBeUndefined();

    const inAttrQuote = '<div title="a>b">';
    expect(findAutoCloseTagName(inAttrQuote, 14)).toBeUndefined();
    expect(findAutoCloseTagName(inAttrQuote, inAttrQuote.length)).toBe("div");
  });

  it("skips already-closed tags", () => {
    const doc = "<div></div>";
    expect(findAutoCloseTagName(doc, 5)).toBeUndefined();
  });
});

describe("lint settings in package.json", () => {
  const pkg = JSON.parse(fs.readFileSync(path.join(extensionRoot, "package.json"), "utf8"));
  const props = pkg.contributes.configuration.properties;

  it("declares lint enabled, groups, and all 9 rule overrides", () => {
    expect(props["aspLsp.lint.enabled"]).toMatchObject({ type: "boolean", default: true });
    expect(props["aspLsp.html.linkedEditing"]).toMatchObject({ type: "boolean", default: true });
    expect(props["aspLsp.js.jsdocTypeStyle"]).toMatchObject({
      type: "string",
      default: "typescript",
      enum: ["typescript", "jsdoc"],
    });
    const commands = pkg.contributes.commands as Array<{ command: string; title: string }>;
    expect(commands.some((c) => c.command === "aspLsp.clearCache")).toBe(true);
    expect(commands.some((c) => c.command === "aspLsp.clearIndexCache")).toBe(true);
    expect(props["aspLsp.cache.maxAgeDays"]).toMatchObject({
      type: "number",
      default: 14,
      minimum: 0,
    });
    expect(props["aspLsp.cache.maxSizeMb"]).toMatchObject({
      type: "number",
      default: 256,
      minimum: 0,
    });
    expect(pkg.contributes.configurationDefaults["[classic-asp]"]["editor.linkedEditing"]).toBe(
      true,
    );
    for (const group of ["security", "correctness", "style"]) {
      expect(props[`aspLsp.lint.groups.${group}`]).toMatchObject({
        type: "boolean",
        default: true,
      });
    }
    const rules = [
      "asp/unencoded-output",
      "asp/sql-concat",
      "vb/undeclared-var",
      "vb/missing-set",
      "vb/unreachable",
      "vb/on-error-resume-next",
      "vb/option-explicit",
      "vb/unused-var",
      "vb/goto-legacy",
    ];
    for (const rule of rules) {
      expect(props[`aspLsp.lint.rules.${rule}`]).toMatchObject({
        type: "string",
        enum: ["default", "off", "hint", "info", "warning", "error"],
        default: "default",
      });
    }
  });
});

describe("classic-asp.tmLanguage.json #asp-vb-script-tag", () => {
  const grammar = JSON.parse(
    fs.readFileSync(path.join(extensionRoot, "syntaxes", "classic-asp.tmLanguage.json"), "utf8"),
  );

  it("includes #asp-vb-script-tag before text.html.basic and embeds #asp-vbscript", () => {
    const includes = grammar.patterns.map((p: { include: string }) => p.include);
    const vbTagIdx = includes.indexOf("#asp-vb-script-tag");
    const htmlIdx = includes.indexOf("text.html.basic");
    expect(vbTagIdx).toBeGreaterThanOrEqual(0);
    expect(htmlIdx).toBeGreaterThan(vbTagIdx);

    const rule = grammar.repository["asp-vb-script-tag"];
    expect(rule.contentName).toBe("source.vbscript.embedded.asp");
    expect(rule.patterns).toEqual([{ include: "#asp-vbscript" }]);

    const beginPattern = rule.begin.replace(/^\(\?i\)/, "");
    const re = new RegExp(beginPattern, "i");
    expect(re.test('<script language="vbscript">')).toBe(true);
    expect(re.test('<script language="vb">')).toBe(true);
    expect(re.test("<script language='vbs'>")).toBe(true);
    expect(re.test('<script type="text/vbscript">')).toBe(true);
    expect(re.test('<script runat="server">')).toBe(true);
    expect(re.test('<SCRIPT LANGUAGE="VBScript" RUNAT="Server">')).toBe(true);

    expect(re.test('<script language="javascript">')).toBe(false);
    expect(re.test('<script language="jscript" runat="server">')).toBe(false);
    expect(re.test('<script type="text/javascript">')).toBe(false);
    expect(re.test('<script src="app.js">')).toBe(false);
  });

  it("vbscript.tmLanguage.json highlights As literal numbers/booleans, T[], and case-insensitive intrinsics", () => {
    const vbGrammar = JSON.parse(
      fs.readFileSync(path.join(extensionRoot, "syntaxes", "vbscript.tmLanguage.json"), "utf8"),
    );
    const patterns = vbGrammar.repository["vbscript-basic"].patterns as Array<{
      begin?: string;
      match?: string;
      name?: string;
      patterns?: Array<{ match?: string; name?: string }>;
    }>;
    const asRule = patterns.find((p) => p.begin?.includes("(As)"));
    expect(asRule).toBeDefined();
    const asNames = (asRule?.patterns ?? []).map((p) => p.name);
    expect(asNames).toContain("constant.numeric.vbscript");
    expect(asNames).toContain("constant.language.boolean.vbscript");
    expect(asNames).toContain("punctuation.brackets.array.vbscript");
    const intrinsicRule = patterns.find((p) => p.name === "support.class.asp");
    expect(intrinsicRule?.match).toContain("(?i)");
    expect(intrinsicRule?.match).toContain("Session");
    expect(intrinsicRule?.match).toContain("Request");
  });
});

describe("ASP language focus / dim regions", () => {
  const sample = [
    "<style>body { color: <%= c %>; }</style>",
    '<script>const x = "<%= s %>";</script>',
    '<script runat="server">Sub RunIt(): End Sub</script>',
    '<% Dim a : a = "%>" %>',
    '<a href="p.asp?id=<%= a %>">Link</a>',
  ].join("\n");

  it("classifies html, vb, js, and css regions accurately", () => {
    const regions = classifyAspLanguageRegions(sample);
    const langs = regions.map((r) => ({ lang: r.lang, text: sample.slice(r.start, r.end) }));
    expect(langs.some((r) => r.lang === "css" && r.text.includes("color:"))).toBe(true);
    expect(langs.some((r) => r.lang === "js" && r.text.includes("const x ="))).toBe(true);
    expect(langs.some((r) => r.lang === "vb" && r.text.includes("Sub RunIt()"))).toBe(true);
    expect(langs.some((r) => r.lang === "vb" && r.text === '<% Dim a : a = "%>" %>')).toBe(true);
    expect(langs.some((r) => r.lang === "vb" && r.text === "<%= a %>")).toBe(true);
    expect(langs.some((r) => r.lang === "html" && r.text.includes("<a href="))).toBe(true);
  });

  it("computes dim spans for each focus mode", () => {
    expect(computeDimSpans(sample, "all")).toEqual([]);
    const vbDim = computeDimSpans(sample, "vb");
    expect(vbDim.length).toBeGreaterThan(0);
    for (const s of vbDim) {
      expect(sample.slice(s.start, s.end)).not.toContain("Sub RunIt()");
    }
    const jsDim = computeDimSpans(sample, "js");
    expect(jsDim.every((s) => !sample.slice(s.start, s.end).includes("const x ="))).toBe(true);
  });

  it("classifies onXXX event attributes as js and style attributes as css", () => {
    const html = '<button onclick="doSave(<%= id %>)" style="color:red">Save</button>';
    const regions = classifyAspLanguageRegions(html).map((r) => ({
      lang: r.lang,
      text: html.slice(r.start, r.end),
    }));
    expect(regions.some((r) => r.lang === "js" && r.text === "doSave(")).toBe(true);
    expect(regions.some((r) => r.lang === "vb" && r.text === "<%= id %>")).toBe(true);
    expect(regions.some((r) => r.lang === "css" && r.text === "color:red")).toBe(true);
  });

  it("auto-focuses the language at the cursor offset", () => {
    const html = '<button onclick="doSave(<%= id %>)" style="color:red">Save</button>';
    const regions = classifyAspLanguageRegions(html);
    const jsOff = html.indexOf("doSave");
    const vbOff = html.indexOf("id");
    const cssOff = html.indexOf("color");
    const htmlOff = html.indexOf(">Save") + 1;

    expect(languageAtOffset(regions, jsOff)).toBe("js");
    expect(languageAtOffset(regions, vbOff)).toBe("vb");
    expect(languageAtOffset(regions, cssOff)).toBe("css");
    expect(languageAtOffset(regions, htmlOff)).toBe("html");

    const autoJsDim = computeDimSpans(html, "auto", jsOff);
    expect(autoJsDim.every((s) => !html.slice(s.start, s.end).includes("doSave"))).toBe(true);
    expect(autoJsDim.some((s) => html.slice(s.start, s.end).includes("color:red"))).toBe(true);
  });

  it("classifies #include, METADATA, and <object runat='server'> as vb", () => {
    const asp = [
      '<!--#include file="common.inc"-->',
      '<!--METADATA TYPE="typelib" NAME="ADODB"-->',
      '<object runat="server" id="conn" progid="ADODB.Connection"></object>',
      '<object data="movie.swf"></object>',
    ].join("\n");
    const regions = classifyAspLanguageRegions(asp).map((r) => ({
      lang: r.lang,
      text: asp.slice(r.start, r.end),
    }));
    expect(regions.some((r) => r.lang === "vb" && r.text.includes("#include"))).toBe(true);
    expect(regions.some((r) => r.lang === "vb" && r.text.includes("METADATA"))).toBe(true);
    expect(regions.some((r) => r.lang === "vb" && r.text.includes('runat="server"'))).toBe(true);
    expect(regions.some((r) => r.lang === "html" && r.text.includes('data="movie.swf"'))).toBe(
      true,
    );
  });

  it("computes focused spans for minimap/overview ruler", () => {
    const html = '<button onclick="doSave()">Save</button>';
    const regions = classifyAspLanguageRegions(html);
    expect(computeFocusSpansFromRegions(regions, null)).toEqual([]);
    const jsFocus = computeFocusSpansFromRegions(regions, "js");
    expect(jsFocus.map((s) => html.slice(s.start, s.end))).toEqual(["doSave()"]);
  });

  it("classifies href='javascript:...' URLs as js", () => {
    const html = '<a href="javascript:doSave(<%= id %>)">Go</a>';
    const regions = classifyAspLanguageRegions(html).map((r) => ({
      lang: r.lang,
      text: html.slice(r.start, r.end),
    }));
    expect(regions.some((r) => r.lang === "js" && r.text === "doSave(")).toBe(true);
    expect(regions.some((r) => r.lang === "vb" && r.text === "<%= id %>")).toBe(true);
  });
});
