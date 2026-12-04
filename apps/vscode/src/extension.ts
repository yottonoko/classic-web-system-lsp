import * as fs from "node:fs";
import * as path from "node:path";
import * as vscode from "vscode";
import {
  CloseAction,
  ErrorAction,
  LanguageClient,
  type LanguageClientOptions,
  type ServerOptions,
  TransportKind,
} from "vscode-languageclient/node";
import { readAspLspSettings } from "./aspConfig.js";
import { findAutoCloseTagName } from "./autoCloseTag.js";
import { clearCacheFiles, pruneCacheDir } from "./cacheManager.js";
import { formatIndexProgressStatus, type IndexProgressParams } from "./indexStatus.js";
import {
  type AspLanguageFocusMode,
  type AspLanguageKind,
  type LanguageSpan,
  classifyAspLanguageRegions,
  computeDimSpansFromRegions,
  languageAtOffset,
} from "./languageFocus.js";
import { createRestartPolicy } from "./restartPolicy.js";
import { buildWasmSpawnEnv, resolveAspLspServer } from "./serverPath.js";

interface LspPosition {
  line: number;
  character: number;
}

interface LspRange {
  start: LspPosition;
  end: LspPosition;
}

interface LspTextEdit {
  range: LspRange;
  newText: string;
}

interface LspLocation {
  uri: string;
  range: LspRange;
}

let client: LanguageClient | undefined;
let outputChannel: vscode.LogOutputChannel | undefined;
let indexStatusBarItem: vscode.StatusBarItem | undefined;
let langStatusItem: vscode.LanguageStatusItem | undefined;
let isStoppingClient = false;
let activeServerIsWasm = false;
const restartPolicy = createRestartPolicy();
let currentFocusMode: AspLanguageFocusMode = "all";
let dimDecorationType: vscode.TextEditorDecorationType | undefined;
let focusStatusBarItem: vscode.StatusBarItem | undefined;
let focusUpdateTimer: ReturnType<typeof setTimeout> | undefined;

const regionCache = new WeakMap<
  vscode.TextDocument,
  { version: number; regions: LanguageSpan[] }
>();
const lastEditorFocusState = new WeakMap<
  vscode.TextEditor,
  { version: number; lang: AspLanguageKind | null }
>();

function getCachedRegions(document: vscode.TextDocument): LanguageSpan[] {
  const cached = regionCache.get(document);
  if (cached && cached.version === document.version) {
    return cached.regions;
  }
  const regions = classifyAspLanguageRegions(document.getText());
  regionCache.set(document, { version: document.version, regions });
  return regions;
}

function resolveTargetLanguage(editor: vscode.TextEditor): AspLanguageKind | null {
  if (editor.document.languageId !== "classic-asp" || currentFocusMode === "all") {
    return null;
  }
  if (currentFocusMode === "auto") {
    const regions = getCachedRegions(editor.document);
    return languageAtOffset(regions, editor.document.offsetAt(editor.selection.active));
  }
  return currentFocusMode;
}

function applyLanguageFocusToEditor(editor: vscode.TextEditor): void {
  if (!dimDecorationType) {
    return;
  }
  const targetLang = resolveTargetLanguage(editor);
  const prev = lastEditorFocusState.get(editor);
  if (prev && prev.version === editor.document.version && prev.lang === targetLang) {
    return;
  }
  lastEditorFocusState.set(editor, { version: editor.document.version, lang: targetLang });
  if (targetLang === null) {
    editor.setDecorations(dimDecorationType, []);
    return;
  }
  const regions = getCachedRegions(editor.document);
  const dimRanges = computeDimSpansFromRegions(regions, targetLang).map(
    (s) => new vscode.Range(editor.document.positionAt(s.start), editor.document.positionAt(s.end)),
  );
  editor.setDecorations(dimDecorationType, dimRanges);
}

function updateFocusStatusBar(): void {
  if (!focusStatusBarItem) {
    return;
  }
  const active = vscode.window.activeTextEditor;
  if (!active || active.document.languageId !== "classic-asp" || currentFocusMode === "all") {
    focusStatusBarItem.hide();
    return;
  }
  const labelMap: Record<AspLanguageKind, string> = {
    vb: "VBScript",
    html: "HTML",
    js: "JS",
    css: "CSS",
  };
  if (currentFocusMode === "auto") {
    const lang = resolveTargetLanguage(active) ?? "html";
    focusStatusBarItem.text = `$(filter) ASP: Auto (${labelMap[lang]})`;
  } else {
    focusStatusBarItem.text = `$(filter) ASP: ${labelMap[currentFocusMode]}`;
  }
  focusStatusBarItem.show();
}

function applyLanguageFocusToVisibleEditors(): void {
  for (const editor of vscode.window.visibleTextEditors) {
    applyLanguageFocusToEditor(editor);
  }
  updateFocusStatusBar();
}

function syncFocusContextKeys(mode: AspLanguageFocusMode): void {
  void vscode.commands.executeCommand("setContext", "aspLsp.focusMode", mode);
  void vscode.commands.executeCommand("setContext", "aspLsp.focusActive", mode !== "all");
  void vscode.commands.executeCommand("setContext", "aspLsp.focusIsAll", mode === "all");
  void vscode.commands.executeCommand("setContext", "aspLsp.focusIsAuto", mode === "auto");
  void vscode.commands.executeCommand("setContext", "aspLsp.focusIsVb", mode === "vb");
  void vscode.commands.executeCommand("setContext", "aspLsp.focusIsHtml", mode === "html");
  void vscode.commands.executeCommand("setContext", "aspLsp.focusIsJs", mode === "js");
  void vscode.commands.executeCommand("setContext", "aspLsp.focusIsCss", mode === "css");
}

function setLanguageFocusMode(mode: AspLanguageFocusMode): void {
  currentFocusMode = mode;
  syncFocusContextKeys(mode);
  applyLanguageFocusToVisibleEditors();
}

function toVscodePosition(pos: LspPosition): vscode.Position {
  return new vscode.Position(pos.line, pos.character);
}

function buildServerOptions(context: vscode.ExtensionContext): ServerOptions {
  const config = vscode.workspace.getConfiguration("aspLsp");
  const resolved = resolveAspLspServer({
    configuredPath: config.get<string>("server.path", ""),
    extraArgs: config.get<string[]>("server.extraArgs", []),
    extensionPath: context.extensionPath,
  });

  const storageRoot = context.globalStorageUri.fsPath;
  try {
    fs.mkdirSync(path.join(storageRoot, "asp-lsp-cache"), { recursive: true });
  } catch {
    // Ignore if global storage directory is not writable.
  }

  if (langStatusItem) {
    langStatusItem.text =
      resolved.kind === "wasm" ? "Classic ASP LSP (WASM)" : "Classic ASP LSP (Native)";
  }
  activeServerIsWasm = resolved.kind === "wasm";
  if (resolved.kind === "wasm") {
    const runnerPath = path.join(context.extensionPath, "dist", "wasm-runner.js");
    const preopenDirs = new Set<string>();
    for (const f of vscode.workspace.workspaceFolders ?? []) {
      preopenDirs.add(f.uri.fsPath);
    }
    const typeLibPaths = vscode.workspace
      .getConfiguration("aspLsp")
      .get<string[]>("com.typeLibPaths", []);
    for (const p of typeLibPaths) {
      const trimmed = p.trim();
      if (!trimmed) continue;
      preopenDirs.add(trimmed);
      preopenDirs.add(path.dirname(trimmed));
    }
    const preopens = Array.from(preopenDirs).join(path.delimiter);
    outputChannel?.info(
      `Starting Classic ASP LSP (WASM): exec=${process.execPath} runner=${runnerPath} wasm=${resolved.wasmPath}`,
    );
    const exec = {
      command: process.execPath,
      args: ["--no-warnings", runnerPath, resolved.wasmPath, ...resolved.args],
      transport: TransportKind.stdio,
      options: {
        windowsHide: true,
        env: buildWasmSpawnEnv(process.env, storageRoot, preopens),
      },
    };
    return { run: exec, debug: exec };
  }

  outputChannel?.info(`Starting Classic ASP LSP (Native): command=${resolved.command}`);
  const exec = {
    command: resolved.command,
    args: resolved.args,
    transport: TransportKind.stdio,
    options: {
      windowsHide: true,
      env: {
        ...process.env,
        MIXIN_HOME: storageRoot,
      },
    },
  };
  return { run: exec, debug: exec };
}

async function startClient(context: vscode.ExtensionContext): Promise<void> {
  isStoppingClient = false;
  restartPolicy.reset();
  const serverOptions = buildServerOptions(context);

  const clientOptions: LanguageClientOptions = {
    documentSelector: [
      { scheme: "file", language: "classic-asp" },
      { scheme: "file", language: "vbscript" },
      { scheme: "untitled", language: "classic-asp" },
      { scheme: "untitled", language: "vbscript" },
      { scheme: "file", pattern: "**/*.{asp,asa,inc,vbs,vba,bas,cls,frm}" },
    ],
    initializationOptions: {
      aspLsp: readAspLspSettings("aspLsp"),
    },
    synchronize: {
      // Notify the server on file create/change/delete so network-drive & DB caches invalidate event-driven.
      fileEvents: [
        vscode.workspace.createFileSystemWatcher("**/*.{asp,asa,inc,vbs,vba,bas,cls,frm}"),
        vscode.workspace.createFileSystemWatcher("**/.gitignore"),
      ],
    },
    outputChannel,
    errorHandler: {
      error(error, _message, count) {
        outputChannel?.warn(
          `Classic ASP LSP transport error (count=${count ?? 0}): ${error.message}`,
        );
        return { action: ErrorAction.Continue };
      },
      async closed() {
        indexStatusBarItem?.hide();
        if (isStoppingClient) {
          return { action: CloseAction.DoNotRestart, handled: true };
        }
        const { attempt, delayMs } = restartPolicy.nextRestart();
        outputChannel?.warn(
          `Classic ASP LSP server closed unexpectedly (attempt=${attempt}); restarting in ${delayMs}ms.`,
        );
        if (delayMs > 0) {
          await new Promise<void>((resolve) => setTimeout(resolve, delayMs));
        }
        if (isStoppingClient) {
          return { action: CloseAction.DoNotRestart, handled: true };
        }
        return { action: CloseAction.Restart, handled: true };
      },
    },
  };

  const nextClient = new LanguageClient(
    "classic-asp-lsp",
    "Classic ASP LSP",
    serverOptions,
    clientOptions,
  );
  nextClient.onNotification("asp/indexProgress", (payload: IndexProgressParams) => {
    if (!indexStatusBarItem || !payload || typeof payload.state !== "string") {
      return;
    }
    const status = formatIndexProgressStatus(payload, vscode.env.language);
    if (!status.visible) {
      indexStatusBarItem.hide();
      return;
    }
    indexStatusBarItem.text = status.text;
    indexStatusBarItem.tooltip = status.tooltip;
    indexStatusBarItem.show();
  });
  client = nextClient;
  try {
    await nextClient.start();
  } catch (err) {
    const detail = err instanceof Error ? (err.stack ?? err.message) : String(err);
    outputChannel?.error(`Classic ASP LSP failed to start: ${detail}`);
    throw err;
  }
}

async function stopClient(): Promise<void> {
  isStoppingClient = true;
  restartPolicy.reset();
  indexStatusBarItem?.hide();
  const current = client;
  client = undefined;
  if (current !== undefined) {
    await current.stop();
  }
}

async function toggleAspComment(method: string, fallbackCommand: string): Promise<void> {
  const editor = vscode.window.activeTextEditor;
  if (!editor) {
    return;
  }
  if (editor.document.languageId !== "classic-asp" || client === undefined) {
    await vscode.commands.executeCommand(fallbackCommand);
    return;
  }

  const document = editor.document;
  const documentVersion = document.version;
  const selections: LspRange[] = editor.selections.map((sel) => ({
    start: { line: sel.start.line, character: sel.start.character },
    end: { line: sel.end.line, character: sel.end.character },
  }));

  try {
    const edits = await client.sendRequest<LspTextEdit[] | null>(method, {
      textDocument: { uri: document.uri.toString() },
      selections,
    });
    if (document.version !== documentVersion || vscode.window.activeTextEditor !== editor) {
      return;
    }
    if (!Array.isArray(edits)) {
      await vscode.commands.executeCommand(fallbackCommand);
      return;
    }
    if (edits.length === 0) {
      return;
    }
    const workspaceEdit = new vscode.WorkspaceEdit();
    for (const edit of edits) {
      workspaceEdit.replace(
        document.uri,
        new vscode.Range(toVscodePosition(edit.range.start), toVscodePosition(edit.range.end)),
        edit.newText,
      );
    }
    await vscode.workspace.applyEdit(workspaceEdit);
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    outputChannel?.warn(`${method} failed (${message}); falling back to ${fallbackCommand}.`);
    await vscode.commands.executeCommand(fallbackCommand);
  }
}

function resolveCacheDir(context: vscode.ExtensionContext): string {
  return path.join(context.globalStorageUri.fsPath, "asp-lsp-cache");
}

export async function activate(context: vscode.ExtensionContext): Promise<void> {
  outputChannel = vscode.window.createOutputChannel("Classic ASP LSP", { log: true });
  context.subscriptions.push(outputChannel);
  indexStatusBarItem = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Left, 50);
  context.subscriptions.push(indexStatusBarItem);

  const langStatus = vscode.languages.createLanguageStatusItem("classic-asp-lsp.status", [
    { language: "classic-asp" },
    { language: "vbscript" },
  ]);
  langStatus.name = "Classic ASP LSP";
  langStatus.text = "Classic ASP LSP";
  langStatus.command = {
    title: "Restart Server",
    command: "aspLsp.restartServer",
  };
  langStatusItem = langStatus;

  dimDecorationType = vscode.window.createTextEditorDecorationType({
    opacity: "0.28",
  });
  focusStatusBarItem = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Right, 95);
  focusStatusBarItem.command = "aspLsp.selectLanguageFocus";
  focusStatusBarItem.tooltip = vscode.env.language.startsWith("ja")
    ? "クリックして Classic ASP のフォーカス言語を切り替え"
    : "Click to switch Classic ASP focused language";
  syncFocusContextKeys(currentFocusMode);

  context.subscriptions.push(
    langStatus,
    dimDecorationType,
    focusStatusBarItem,
    vscode.window.onDidChangeActiveTextEditor(() => {
      applyLanguageFocusToVisibleEditors();
    }),
    vscode.window.onDidChangeVisibleTextEditors(() => {
      applyLanguageFocusToVisibleEditors();
    }),
    vscode.window.onDidChangeTextEditorSelection((event) => {
      if (currentFocusMode === "auto" && event.textEditor.document.languageId === "classic-asp") {
        applyLanguageFocusToEditor(event.textEditor);
        updateFocusStatusBar();
      }
    }),
    vscode.workspace.onDidChangeTextDocument((event) => {
      if (currentFocusMode === "all" || event.document.languageId !== "classic-asp") {
        return;
      }
      if (focusUpdateTimer !== undefined) {
        clearTimeout(focusUpdateTimer);
      }
      focusUpdateTimer = setTimeout(() => {
        focusUpdateTimer = undefined;
        for (const editor of vscode.window.visibleTextEditors) {
          if (editor.document === event.document) {
            applyLanguageFocusToEditor(editor);
          }
        }
      }, 50);
    }),
    vscode.commands.registerCommand("aspLsp.selectLanguageFocus", async () => {
      const isJa = vscode.env.language.startsWith("ja");
      const items: Array<vscode.QuickPickItem & { mode: AspLanguageFocusMode }> = [
        {
          label: isJa ? "通常表示（すべて）" : "Normal (All)",
          description: isJa ? "すべての言語を通常表示" : "Show all languages normally",
          mode: "all",
        },
        {
          label: isJa ? "自動（カーソル位置の言語）" : "Auto (Cursor Language)",
          description: isJa
            ? "カーソルがある言語を自動で通常表示"
            : "Automatically focus the language at the cursor",
          mode: "auto",
        },
        {
          label: "VBScript",
          description: isJa
            ? '<% ... %> / <script runat="server">'
            : "<% ... %> and server VBScript",
          mode: "vb",
        },
        {
          label: "HTML",
          description: isJa ? "HTML マークアップのみ通常表示" : "HTML markup only",
          mode: "html",
        },
        {
          label: "JavaScript",
          description: isJa ? "<script> 内の JS のみ通常表示" : "JavaScript inside <script>",
          mode: "js",
        },
        {
          label: "CSS",
          description: isJa ? "<style> 内の CSS のみ通常表示" : "CSS inside <style>",
          mode: "css",
        },
      ];
      for (const item of items) {
        if (item.mode === currentFocusMode) {
          item.label = `$(check) ${item.label}`;
        }
      }
      const picked = await vscode.window.showQuickPick(items, {
        placeHolder: isJa
          ? "通常表示する言語を選択（他の言語は薄く表示されます）"
          : "Select language to focus (other languages will be dimmed)",
      });
      if (!picked) {
        return;
      }
      setLanguageFocusMode(picked.mode);
    }),
    vscode.commands.registerCommand("aspLsp.focusLanguage.all", () => setLanguageFocusMode("all")),
    vscode.commands.registerCommand("aspLsp.focusLanguage.auto", () =>
      setLanguageFocusMode("auto"),
    ),
    vscode.commands.registerCommand("aspLsp.focusLanguage.vb", () => setLanguageFocusMode("vb")),
    vscode.commands.registerCommand("aspLsp.focusLanguage.html", () =>
      setLanguageFocusMode("html"),
    ),
    vscode.commands.registerCommand("aspLsp.focusLanguage.js", () => setLanguageFocusMode("js")),
    vscode.commands.registerCommand("aspLsp.focusLanguage.css", () => setLanguageFocusMode("css")),
    vscode.commands.registerCommand("aspLsp.focusLanguage.all.active", () =>
      setLanguageFocusMode("all"),
    ),
    vscode.commands.registerCommand("aspLsp.focusLanguage.auto.active", () =>
      setLanguageFocusMode("auto"),
    ),
    vscode.commands.registerCommand("aspLsp.focusLanguage.vb.active", () =>
      setLanguageFocusMode("vb"),
    ),
    vscode.commands.registerCommand("aspLsp.focusLanguage.html.active", () =>
      setLanguageFocusMode("html"),
    ),
    vscode.commands.registerCommand("aspLsp.focusLanguage.js.active", () =>
      setLanguageFocusMode("js"),
    ),
    vscode.commands.registerCommand("aspLsp.focusLanguage.css.active", () =>
      setLanguageFocusMode("css"),
    ),
    vscode.workspace.onDidChangeWorkspaceFolders(async () => {
      if (client !== undefined && activeServerIsWasm) {
        await stopClient();
        await startClient(context);
      }
    }),
    vscode.commands.registerCommand("aspLsp.restartServer", async () => {
      await stopClient();
      await startClient(context);
    }),
    vscode.commands.registerCommand("aspLsp.clearCache", async () => {
      await stopClient();
      const removed = clearCacheFiles(resolveCacheDir(context), "all");
      await startClient(context);
      const isJa = vscode.env.language.startsWith("ja");
      const msg = isJa
        ? `Classic ASP LSP: キャッシュを削除しました（${removed} 件）。`
        : `Classic ASP LSP: Cleared ${removed} cache file(s).`;
      void vscode.window.showInformationMessage(msg);
    }),
    vscode.commands.registerCommand("aspLsp.clearIndexCache", async () => {
      await stopClient();
      const removed = clearCacheFiles(resolveCacheDir(context), "index");
      await startClient(context);
      const isJa = vscode.env.language.startsWith("ja");
      const msg = isJa
        ? `Classic ASP LSP: ワークスペースインデックスキャッシュを削除しました（${removed} 件）。`
        : `Classic ASP LSP: Cleared ${removed} workspace index cache file(s).`;
      void vscode.window.showInformationMessage(msg);
    }),
    vscode.commands.registerCommand("aspLsp.toggleLineComment", async () => {
      await toggleAspComment("asp/toggleLineComment", "editor.action.commentLine");
    }),
    vscode.commands.registerCommand("aspLsp.toggleBlockComment", async () => {
      await toggleAspComment("asp/toggleBlockComment", "editor.action.blockComment");
    }),
    vscode.commands.registerCommand(
      "mixin.showReferences",
      async (uri: vscode.Uri | string, position: LspPosition | null, locations: LspLocation[]) => {
        const uriStr = typeof uri === "string" ? uri : uri.toString();
        const activeDoc = vscode.window.activeTextEditor?.document;
        const targetUri =
          activeDoc && activeDoc.uri.toString() === uriStr
            ? activeDoc.uri
            : typeof uri === "string"
              ? vscode.Uri.parse(uri)
              : uri;
        const pos = toVscodePosition(position ?? { line: 0, character: 0 });
        let locs = (locations ?? [])
          .filter((loc) => loc && typeof loc.uri === "string" && loc.range)
          .map(
            (loc) =>
              new vscode.Location(
                loc.uri === uriStr ? targetUri : vscode.Uri.parse(loc.uri),
                new vscode.Range(
                  toVscodePosition(loc.range.start),
                  toVscodePosition(loc.range.end),
                ),
              ),
          );
        const isOnlySelf =
          locs.length === 1 &&
          locs[0].uri.toString() === targetUri.toString() &&
          locs[0].range.start.line === pos.line &&
          locs[0].range.start.character === pos.character;
        if (locs.length === 0 || isOnlySelf) {
          const providerLocs = await vscode.commands.executeCommand<vscode.Location[]>(
            "vscode.executeReferenceProvider",
            targetUri,
            pos,
          );
          if (Array.isArray(providerLocs) && providerLocs.length > 0) {
            locs = providerLocs;
          }
        }
        if (!activeDoc || activeDoc.uri.toString() !== targetUri.toString()) {
          await vscode.window.showTextDocument(targetUri, { preview: false });
        }
        await vscode.commands.executeCommand("editor.action.showReferences", targetUri, pos, locs);
      },
    ),
    vscode.workspace.onDidChangeConfiguration(async (event) => {
      if (event.affectsConfiguration("aspLsp.server")) {
        await stopClient();
        await startClient(context);
      } else if (event.affectsConfiguration("aspLsp") && client !== undefined) {
        await client.sendNotification("workspace/didChangeConfiguration", {
          settings: { aspLsp: readAspLspSettings("aspLsp") },
        });
      }
    }),
    vscode.workspace.onDidChangeTextDocument((event) => {
      if (event.document.languageId !== "classic-asp" || event.contentChanges.length !== 1) {
        return;
      }
      const change = event.contentChanges[0];
      if (change.text !== ">") {
        return;
      }
      const autoClosingTags = vscode.workspace
        .getConfiguration("html", event.document.uri)
        .get<boolean>("autoClosingTags", true);
      if (!autoClosingTags) {
        return;
      }
      const editor = vscode.window.activeTextEditor;
      if (!editor || editor.document !== event.document) {
        return;
      }
      const offsetAfterGt = change.rangeOffset + change.text.length;
      const tagName = findAutoCloseTagName(event.document.getText(), offsetAfterGt);
      if (!tagName) {
        return;
      }
      const pos = event.document.positionAt(offsetAfterGt);
      void editor.insertSnippet(new vscode.SnippetString(`$0</${tagName}>`), pos);
    }),
  );

  try {
    const cacheConfig = vscode.workspace.getConfiguration("aspLsp.cache");
    const extensionVersion =
      typeof context.extension?.packageJSON?.version === "string"
        ? context.extension.packageJSON.version
        : "0.12.10";
    const pruned = pruneCacheDir(resolveCacheDir(context), {
      extensionVersion,
      maxAgeDays: cacheConfig.get<number>("maxAgeDays", 14),
      maxSizeMb: cacheConfig.get<number>("maxSizeMb", 256),
    });
    if (pruned.versionCleared > 0 || pruned.expiredRemoved > 0 || pruned.sizePruned > 0) {
      outputChannel.info(
        `Classic ASP LSP cache auto-cleanup: versionCleared=${pruned.versionCleared}, expiredRemoved=${pruned.expiredRemoved}, sizePruned=${pruned.sizePruned}.`,
      );
    }
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    outputChannel.warn(`Classic ASP LSP cache auto-cleanup skipped: ${message}`);
  }

  await startClient(context);
}

export async function deactivate(): Promise<void> {
  if (focusUpdateTimer !== undefined) {
    clearTimeout(focusUpdateTimer);
    focusUpdateTimer = undefined;
  }
  await stopClient();
}
