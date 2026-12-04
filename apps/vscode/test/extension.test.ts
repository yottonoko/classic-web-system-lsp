import * as fs from "node:fs";
import * as path from "node:path";
import { describe, expect, it } from "vitest";
import { formatIndexProgressStatus } from "../src/indexStatus.js";
import { createRestartPolicy } from "../src/restartPolicy.js";
import { buildWasmSpawnEnv, resolveAspLspServer } from "../src/serverPath.js";

const extensionRoot = path.resolve(import.meta.dirname, "..");

describe("resolveAspLspServer", () => {
  it("prefers explicit configured native or wasm path", () => {
    expect(
      resolveAspLspServer({
        configuredPath: "/custom/bin/classic-asp-lsp",
        extensionPath: "/ext",
        env: { CLASSIC_ASP_LSP_BIN: "/env/classic-asp-lsp" },
        fileExists: () => true,
      }),
    ).toEqual({ kind: "native", command: "/custom/bin/classic-asp-lsp", args: [] });

    expect(
      resolveAspLspServer({
        configuredPath: "/custom/classic-asp-lsp.wasm",
        extraArgs: ["--lang=asp"],
        extensionPath: "/ext",
        fileExists: () => true,
      }),
    ).toEqual({ kind: "wasm", wasmPath: "/custom/classic-asp-lsp.wasm", args: ["--lang=asp"] });
  });

  it("uses bundled native binary on Windows and POSIX", () => {
    expect(
      resolveAspLspServer({
        extensionPath: "/ext",
        platform: "win32",
        fileExists: (p) => p === path.join("/ext", "server", "classic-asp-lsp.exe"),
      }),
    ).toEqual({
      kind: "native",
      command: path.join("/ext", "server", "classic-asp-lsp.exe"),
      args: [],
    });

    expect(
      resolveAspLspServer({
        extensionPath: "/ext",
        platform: "linux",
        fileExists: (p) => p === path.join("/ext", "server", "classic-asp-lsp"),
      }),
    ).toEqual({
      kind: "native",
      command: path.join("/ext", "server", "classic-asp-lsp"),
      args: [],
    });
  });

  it("falls back to bundled WASM (Any OS) when native binary is absent", () => {
    expect(
      resolveAspLspServer({
        extensionPath: "/ext",
        platform: "darwin",
        fileExists: (p) => p === path.join("/ext", "server", "classic-asp-lsp.wasm"),
      }),
    ).toEqual({
      kind: "wasm",
      wasmPath: path.join("/ext", "server", "classic-asp-lsp.wasm"),
      args: [],
    });
  });

  it("falls back to CLASSIC_ASP_LSP_BIN env var then PATH", () => {
    expect(
      resolveAspLspServer({
        extensionPath: "/ext",
        env: { CLASSIC_ASP_LSP_BIN: "/env/classic-asp-lsp.wasm" },
        fileExists: () => false,
      }),
    ).toEqual({ kind: "wasm", wasmPath: "/env/classic-asp-lsp.wasm", args: [] });

    expect(
      resolveAspLspServer({
        extensionPath: "/ext",
        env: {},
        fileExists: () => false,
      }),
    ).toEqual({ kind: "native", command: "classic-asp-lsp", args: [] });
  });

  it("sets ELECTRON_RUN_AS_NODE and ELECTRON_NO_ASAR for WASM spawn env", () => {
    expect(buildWasmSpawnEnv({ FOO: "bar" }, "/storage/root", "/ws")).toEqual({
      FOO: "bar",
      ELECTRON_RUN_AS_NODE: "1",
      ELECTRON_NO_ASAR: "1",
      MIXIN_HOME: "/storage/root",
      ASP_LSP_WASI_PREOPENS: "/ws",
    });
  });
});

describe("extension manifest & localization", () => {
  const pkg = JSON.parse(fs.readFileSync(path.join(extensionRoot, "package.json"), "utf8"));
  const nlsEn = JSON.parse(fs.readFileSync(path.join(extensionRoot, "package.nls.json"), "utf8"));
  const nlsJa = JSON.parse(
    fs.readFileSync(path.join(extensionRoot, "package.nls.ja.json"), "utf8"),
  );

  it("registers classic-asp and vbscript languages and grammars", () => {
    expect(pkg.version).toBe("0.12.25");
    const langIds = pkg.contributes.languages.map((l: { id: string }) => l.id);
    expect(langIds).toEqual(["classic-asp", "vbscript"]);
    for (const grammar of pkg.contributes.grammars) {
      expect(fs.existsSync(path.join(extensionRoot, grammar.path))).toBe(true);
    }
  });

  it("resolves every %key% placeholder in both EN and JA NLS files", () => {
    const raw = JSON.stringify(pkg);
    const matches = [...raw.matchAll(/%([a-zA-Z0-9_.-]+)%/g)].map((m) => m[1]);
    expect(matches.length).toBeGreaterThan(0);
    for (const key of matches) {
      expect(nlsEn[key], `missing EN NLS key: ${key}`).toBeTypeOf("string");
      expect(nlsJa[key], `missing JA NLS key: ${key}`).toBeTypeOf("string");
    }
  });

  it("registers classic-asp comment toggle commands and keybindings", () => {
    const commands = pkg.contributes.commands.map((c: { command: string }) => c.command);
    expect(commands).toContain("aspLsp.toggleLineComment");
    expect(commands).toContain("aspLsp.toggleBlockComment");

    const lineBinding = pkg.contributes.keybindings.find(
      (k: { command: string }) => k.command === "aspLsp.toggleLineComment",
    );
    expect(lineBinding).toEqual({
      command: "aspLsp.toggleLineComment",
      key: "ctrl+/",
      mac: "cmd+/",
      when: "editorTextFocus && editorLangId == classic-asp",
    });

    const blockBinding = pkg.contributes.keybindings.find(
      (k: { command: string }) => k.command === "aspLsp.toggleBlockComment",
    );
    expect(blockBinding).toMatchObject({
      command: "aspLsp.toggleBlockComment",
      when: "editorTextFocus && editorLangId == classic-asp",
    });
  });
});

describe("createRestartPolicy", () => {
  it("recovers beyond 5 consecutive crashes with bounded exponential backoff", () => {
    let clock = 1_000;
    const policy = createRestartPolicy({
      baseDelayMs: 500,
      maxDelayMs: 10_000,
      resetWindowMs: 60_000,
      now: () => clock,
    });

    const delays: number[] = [];
    for (let i = 1; i <= 8; i++) {
      clock += 1_000;
      const decision = policy.nextRestart();
      expect(decision.attempt).toBe(i);
      delays.push(decision.delayMs);
    }

    expect(delays).toEqual([0, 500, 1000, 2000, 4000, 8000, 10_000, 10_000]);
  });

  it("resets backoff after the reset window or explicit reset", () => {
    let clock = 0;
    const policy = createRestartPolicy({
      baseDelayMs: 500,
      maxDelayMs: 10_000,
      resetWindowMs: 60_000,
      now: () => clock,
    });

    expect(policy.nextRestart()).toEqual({ attempt: 1, delayMs: 0 });
    clock += 1_000;
    expect(policy.nextRestart()).toEqual({ attempt: 2, delayMs: 500 });

    clock += 60_001;
    expect(policy.nextRestart()).toEqual({ attempt: 1, delayMs: 0 });

    clock += 1_000;
    expect(policy.nextRestart()).toEqual({ attempt: 2, delayMs: 500 });
    policy.reset();
    expect(policy.nextRestart()).toEqual({ attempt: 1, delayMs: 0 });
  });
});

describe("formatIndexProgressStatus", () => {
  it("formats spinning indeterminate status during directory scan", () => {
    expect(formatIndexProgressStatus({ state: "begin", done: 0, total: 0 }, "en")).toEqual({
      visible: true,
      text: "$(sync~spin) Classic ASP: Indexing...",
      tooltip: "Building Classic ASP workspace cross-file reference index",
    });
    expect(formatIndexProgressStatus({ state: "begin", done: 0, total: 0 }, "ja")).toEqual({
      visible: true,
      text: "$(sync~spin) Classic ASP: インデックス構築中...",
      tooltip: "Classic ASP ワークスペースのクロスファイル参照インデックスを構築しています",
    });
  });

  it("formats progress count and percentage in English and Japanese", () => {
    expect(formatIndexProgressStatus({ state: "progress", done: 12, total: 100 }, "en-US")).toEqual(
      {
        visible: true,
        text: "$(sync~spin) Classic ASP: Indexing (12/100, 12%)",
        tooltip: "Building Classic ASP workspace cross-file reference index",
      },
    );
    expect(formatIndexProgressStatus({ state: "progress", done: 12, total: 100 }, "ja")).toEqual({
      visible: true,
      text: "$(sync~spin) Classic ASP: インデックス構築中 (12/100, 12%)",
      tooltip: "Classic ASP ワークスペースのクロスファイル参照インデックスを構築しています",
    });
  });

  it("hides status bar item when indexing ends", () => {
    expect(formatIndexProgressStatus({ state: "end", done: 100, total: 100 }, "ja")).toEqual({
      visible: false,
      text: "",
      tooltip: "",
    });
  });

  it("configures lineComment for vbscript", () => {
    const cfg = JSON.parse(
      fs.readFileSync(
        path.resolve(__dirname, "..", "vbscript-language-configuration.json"),
        "utf8",
      ),
    ) as { comments?: { lineComment?: string } };
    expect(cfg.comments?.lineComment).toBe("'");
  });

  it("registers editor/title language focus dropdown submenu and tag-embedded VB scopes", () => {
    const pkg = JSON.parse(fs.readFileSync(path.join(extensionRoot, "package.json"), "utf8")) as {
      contributes: {
        commands: Array<{ command: string; icon?: string; toggled?: string }>;
        submenus?: Array<{ id: string; icon?: string }>;
        menus: Record<string, Array<{ command?: string; submenu?: string; when?: string }>>;
      };
    };
    expect(
      pkg.contributes.submenus?.some(
        (s) => s.id === "aspLsp.languageFocusMenu" && s.icon === "$(filter)",
      ),
    ).toBe(true);
    expect(
      pkg.contributes.submenus?.some(
        (s) => s.id === "aspLsp.languageFocusMenuActive" && s.icon === "$(filter-filled)",
      ),
    ).toBe(true);
    expect(
      pkg.contributes.menus["editor/title"]?.some(
        (m) =>
          m.submenu === "aspLsp.languageFocusMenu" &&
          m.when === "editorLangId == classic-asp && !aspLsp.focusActive",
      ),
    ).toBe(true);
    expect(
      pkg.contributes.menus["editor/title"]?.some(
        (m) =>
          m.submenu === "aspLsp.languageFocusMenuActive" &&
          m.when === "editorLangId == classic-asp && aspLsp.focusActive",
      ),
    ).toBe(true);
    const toggledMap: Record<string, string> = {
      all: "aspLsp.focusIsAll",
      auto: "aspLsp.focusIsAuto",
      vb: "aspLsp.focusIsVb",
      html: "aspLsp.focusIsHtml",
      js: "aspLsp.focusIsJs",
      css: "aspLsp.focusIsCss",
    };
    for (const mode of ["all", "auto", "vb", "html", "js", "css"]) {
      expect(
        pkg.contributes.commands.some(
          (c) => c.command === `aspLsp.focusLanguage.${mode}` && c.toggled === toggledMap[mode],
        ),
      ).toBe(true);
      expect(
        pkg.contributes.menus.commandPalette?.some(
          (m) => m.command === `aspLsp.focusLanguage.${mode}`,
        ),
      ).toBe(false);
      expect(
        pkg.contributes.menus["aspLsp.languageFocusMenu"]?.some(
          (m) => m.command === `aspLsp.focusLanguage.${mode}`,
        ),
      ).toBe(true);
      expect(
        pkg.contributes.menus["aspLsp.languageFocusMenu"]?.some(
          (m) => m.command === `aspLsp.focusLanguage.${mode}.active`,
        ),
      ).toBe(true);
    }

    const tagInj = JSON.parse(
      fs.readFileSync(
        path.join(extensionRoot, "syntaxes", "classic-asp-tag-injection.tmLanguage.json"),
        "utf8",
      ),
    ) as {
      injectionSelector: string;
      repository: {
        "asp-attribute-double": { begin: string };
        "asp-attribute-single": { begin: string };
        "event-attribute-double": { contentName: string };
        "event-attribute-single": { contentName: string };
      };
    };
    expect(tagInj.injectionSelector).toContain("- string.quoted");
    expect(tagInj.repository["event-attribute-double"]?.contentName).toBe(
      "source.js.embedded.html",
    );
    expect(tagInj.repository["event-attribute-single"]?.contentName).toBe(
      "source.js.embedded.html",
    );
    const dblBegin = new RegExp(tagInj.repository["asp-attribute-double"].begin);
    expect(dblBegin.test('="<%= x %>"')).toBe(true);
    expect(dblBegin.test('"text" <% If x Then %>')).toBe(false);

    const aspGrammar = JSON.parse(
      fs.readFileSync(path.join(extensionRoot, "syntaxes", "classic-asp.tmLanguage.json"), "utf8"),
    ) as {
      injections: Record<string, { patterns: Array<{ include: string }> }>;
    };
    expect(
      aspGrammar.injections["L:text.html.classic-asp meta.tag string.quoted - source.vbscript"]
        ?.patterns.length,
    ).toBeGreaterThanOrEqual(3);

    const vbGrammar = JSON.parse(
      fs.readFileSync(path.join(extensionRoot, "syntaxes", "vbscript.tmLanguage.json"), "utf8"),
    ) as { repository: { "vbscript-basic": { patterns: Array<{ name?: string }> } } };
    expect(
      vbGrammar.repository["vbscript-basic"].patterns.some(
        (p) => p.name === "variable.other.vbscript",
      ),
    ).toBe(true);
  });
});
