import { execFile } from "child_process";
import { randomUUID } from "crypto";
import * as fs from "fs";
import * as os from "os";
import * as vscode from "vscode";
import { agentExecutables, getAdapter, type AgentAdapter } from "./agents";
import { colorFor, folderChoices, rememberRecent, resolveFolder, tildify, wantedFolder } from "./folders";
import { deleteSession, orderSnapshot, readSession, SAFE_ID, tabForSession, writeOrder } from "./registry";
import { CLIPBOARD_FILES_JXA, filePaste, isAgentCommandLine } from "./paste";
import { planRestore } from "./restore";
import { claudeTitleState, clearSpinner, IDLE_CLEAR_MS, recordedState, shouldClear } from "./status";
import { TabStore } from "./store";

/** Every tab Agent Tabs opens carries this variable; the agent-side hook reads it. */
const ENV_KEY = "AGENT_TABS_ID";
/** Wait this long for shell integration before typing the command directly. */
const SHELL_READY_TIMEOUT_MS = 4000;
/** If no session file shows up this long after a start, the companion is probably missing. */
const COMPANION_CHECK_MS = 30000;
const COMPANION_SEEN_KEY = "agentTabs.companionSeen";
/** Folders picked from outside the workspace, for the picker's "Recent" group. */
const RECENTS_KEY = "agentTabs.recentFolders";
/** The folder picked last in the picker, selected first next time. */
const LAST_PICKED_KEY = "agentTabs.lastPickedFolder";
/** Longest wait for other extensions to set up the terminal environment before tabs are rebuilt. */
const ENV_SETTLE_TIMEOUT_MS = 5000;
/** How long after a restored tab is first shown its scroll repair runs. */
const SCROLL_REPAIR_DELAY_MS = 300;
/** How often tabs running an agent are checked for a spinner Claude has stopped under. */
const STATUS_CHECK_MS = 1000;

/** Set in activate: marks a terminal as running an agent that Agent Tabs launched. */
let onAgentLaunch: ((term: vscode.Terminal) => void) | undefined;

/** The clipboard's file paths (macOS), or none. */
function clipboardFiles(): Promise<string[]> {
  if (process.platform !== "darwin") return Promise.resolve([]);
  return new Promise((resolve) => {
    execFile("osascript", ["-l", "JavaScript", "-e", CLIPBOARD_FILES_JXA], { timeout: 3000 }, (err, stdout) => {
      if (err) return resolve([]);
      try {
        const paths: unknown = JSON.parse(stdout);
        resolve(Array.isArray(paths) ? paths.filter((p): p is string => typeof p === "string" && p !== "") : []);
      } catch {
        resolve([]);
      }
    });
  });
}

export function activate(context: vscode.ExtensionContext): void {
  const store = new TabStore(context.workspaceState);
  const tracked = new Map<vscode.Terminal, string>();
  /**
   * Restored tabs not yet shown. VS Code's terminal (xterm.js 6.1) gets a stuck
   * scroll wheel when it receives scrollback before it is first on screen; a
   * scroll to the top and back to the bottom once it is shown repairs it.
   */
  const needsScrollRepair = new Set<vscode.Terminal>();
  /**
   * Terminals where an agent is running now, with the shell command that started
   * it (when shell integration reported one). Pasted files reach an agent as a
   * bracketed paste, so it attaches them.
   */
  const agentRunning = new Map<vscode.Terminal, vscode.TerminalShellExecution | undefined>();
  /** True while restore creates tabs: VS Code's own activations then don't put a tab on screen. */
  let restoring = false;
  const repairScrollOnce = (t: vscode.Terminal | undefined) => {
    if (!t || !needsScrollRepair.delete(t)) return;
    // Give VS Code a moment to put the tab on screen; the commands act on the active tab.
    setTimeout(async () => {
      if (vscode.window.activeTerminal !== t) return;
      await vscode.commands.executeCommand("workbench.action.terminal.scrollToTop");
      await vscode.commands.executeCommand("workbench.action.terminal.scrollToBottom");
    }, SCROLL_REPAIR_DELAY_MS);
  };
  const log = vscode.window.createOutputChannel("Agent Tabs", { log: true });
  context.subscriptions.push(log);

  onAgentLaunch = (term) => {
    if (!agentRunning.has(term)) agentRunning.set(term, undefined);
  };

  const settings = () => {
    const c = vscode.workspace.getConfiguration("agentTabs");
    return {
      agent: c.get<string>("defaultAgent", "claude"),
      folder: wantedFolder(c.get<string>("defaultFolder", ""), process.env),
      extraArgs: c.get<string[]>("extraArgs", []).filter((a) => typeof a === "string"),
      restoreOnStartup: c.get<boolean>("restoreOnStartup", true),
    };
  };

  const workspaceFolders = () =>
    (vscode.workspace.workspaceFolders ?? []).map((f) => ({ name: f.name, path: f.uri.fsPath }));

  /** Where ⌘T opens: the setting or AGENT_TABS_FOLDER, else the first workspace folder. */
  const defaultFolder = () => resolveFolder(settings().folder, workspaceFolders(), os.homedir());

  const tabIdOf = (t: vscode.Terminal): string | undefined => {
    const fromMap = tracked.get(t);
    if (fromMap) return fromMap;
    const opts = t.creationOptions as vscode.TerminalOptions;
    const id = opts?.env?.[ENV_KEY];
    return typeof id === "string" ? id : undefined;
  };

  const openTerminal = (id: string, cwd: string, command: string | undefined): vscode.Terminal => {
    // A tab outside the default folder gets that folder's colour, so it stands out in the tab list.
    const color = colorFor(cwd, defaultFolder());
    const term = vscode.window.createTerminal({
      cwd,
      env: { [ENV_KEY]: id },
      iconPath: new vscode.ThemeIcon("sparkle"),
      color: color ? new vscode.ThemeColor(color) : undefined,
    });
    tracked.set(term, id);
    if (command) runWhenReady(term, command);
    return term;
  };

  const adapterFor = (id: string): AgentAdapter | undefined => {
    const adapter = getAdapter(id);
    if (!adapter) log.warn(`Unknown agent "${id}"; skipping.`);
    return adapter;
  };

  const newTab = async (mode: "start" | "picker", folder?: string) => {
    const cfg = settings();
    const adapter = adapterFor(cfg.agent);
    if (!adapter) {
      void vscode.window.showErrorMessage(`Agent Tabs: unknown agent "${cfg.agent}".`);
      return;
    }
    const cwd = folder ?? defaultFolder();
    const id = randomUUID();
    await store.add({ id, agent: adapter.id, cwd, createdAt: new Date().toISOString() });
    const command =
      mode === "start" ? adapter.startCommand(cfg.extraArgs) : adapter.pickerCommand(cfg.extraArgs);
    const term = openTerminal(id, cwd, command);
    term.show();
    log.info(`Opened tab ${id} in ${cwd}: ${command}`);
    checkCompanion(id, adapter, term);
  };

  /** Asks which folder, then opens a tab there. ⌘T's default never changes. */
  const pickFolder = async (): Promise<string | undefined> => {
    const home = os.homedir();
    const folders = workspaceFolders();
    const recents = (context.globalState.get<string[]>(RECENTS_KEY) ?? []).filter(
      (r) => typeof r === "string" && isDirectory(r),
    );
    const { choices, selected } = folderChoices(
      folders,
      defaultFolder(),
      recents,
      context.globalState.get<string>(LAST_PICKED_KEY),
    );
    type Item = vscode.QuickPickItem & { folder?: string; browse?: true };
    const items: Item[] = [];
    let selectedItem: Item | undefined;
    choices.forEach((c, i) => {
      if (c.group === "recent" && !items.some((it) => it.kind === vscode.QuickPickItemKind.Separator)) {
        items.push({ label: "Recent", kind: vscode.QuickPickItemKind.Separator });
      }
      const item: Item = {
        label: `$(${c.group === "recent" ? "history" : "root-folder"}) ${c.name}`,
        description: c.isDefault ? "default" : undefined,
        detail: tildify(c.path, home),
        folder: c.path,
      };
      items.push(item);
      if (i === selected) selectedItem = item;
    });
    items.push({ label: "", kind: vscode.QuickPickItemKind.Separator });
    items.push({ label: "$(folder-opened) Browse…", browse: true });

    const qp = vscode.window.createQuickPick<Item>();
    qp.title = "New agent tab in folder";
    qp.placeholder = "Pick the folder the agent starts in";
    qp.matchOnDetail = true;
    qp.items = items;
    if (selectedItem) qp.activeItems = [selectedItem];
    const picked = await new Promise<Item | undefined>((resolve) => {
      qp.onDidAccept(() => resolve(qp.selectedItems[0] ?? qp.activeItems[0]));
      qp.onDidHide(() => resolve(undefined));
      qp.show();
    });
    qp.dispose();
    if (!picked) return undefined;

    let folder = picked.folder;
    if (picked.browse) {
      const last = context.globalState.get<string>(LAST_PICKED_KEY);
      const uris = await vscode.window.showOpenDialog({
        canSelectFolders: true,
        canSelectFiles: false,
        canSelectMany: false,
        openLabel: "Open Agent Tab Here",
        defaultUri: vscode.Uri.file(last && isDirectory(last) ? last : defaultFolder()),
      });
      folder = uris?.[0]?.fsPath;
    }
    if (!folder) return undefined;
    await context.globalState.update(LAST_PICKED_KEY, folder);
    await context.globalState.update(RECENTS_KEY, rememberRecent(recents, folder, folders));
    return folder;
  };

  const restore = async () => {
    const saved = store.list();
    if (saved.length === 0) return;

    // Terminals VS Code kept alive itself (a window reload) are adopted, not duplicated.
    const alive = new Set<string>();
    for (const t of vscode.window.terminals) {
      const id = tabIdOf(t);
      if (id && store.has(id)) {
        tracked.set(t, id);
        alive.add(id);
      }
    }

    await settleTerminalEnvironment();

    const extraArgs = settings().extraArgs;
    const steps = planRestore(
      saved.filter((t) => !alive.has(t.id)),
      (id) => readSession(id),
    );
    restoring = true;
    let first: vscode.Terminal | undefined;
    for (const step of steps) {
      const adapter = adapterFor(step.tab.agent);
      if (!adapter) continue;
      const command =
        step.kind === "resume"
          ? adapter.resumeCommand(step.sessionId, extraArgs)
          : step.kind === "picker"
            ? adapter.pickerCommand(extraArgs)
            : undefined;
      const term = openTerminal(step.tab.id, step.cwd, command);
      needsScrollRepair.add(term);
      first ??= term;
      log.info(`Restored tab ${step.tab.id} (${step.kind}) in ${step.cwd}`);
    }
    first?.show(true);
    // Activation events arrive in order: once the first tab is the active one,
    // every activation VS Code made while creating tabs has been seen.
    if (first) await waitFor(() => vscode.window.activeTerminal === first, 2000);
    restoring = false;
    repairScrollOnce(vscode.window.activeTerminal);
  };

  /**
   * Extensions that start with VS Code (Git, Copilot Chat and others) add
   * variables to new terminals as they activate. A terminal created before that
   * gets VS Code's "relaunch needed" warning, so wait for them first, at most
   * ENV_SETTLE_TIMEOUT_MS.
   */
  const settleTerminalEnvironment = async () => {
    const startup = vscode.extensions.all.filter((e) => {
      if (e.id === context.extension.id || e.isActive) return false;
      const events: unknown = e.packageJSON?.activationEvents;
      return Array.isArray(events) && events.some((ev) => ev === "*" || ev === "onStartupFinished");
    });
    if (startup.length === 0) return;
    const activations = startup.map((e) => Promise.resolve(e.activate()).catch(() => undefined));
    await Promise.race([
      Promise.all(activations),
      new Promise((resolve) => setTimeout(resolve, ENV_SETTLE_TIMEOUT_MS)),
    ]);
  };

  const checkCompanion = (id: string, adapter: AgentAdapter, term: vscode.Terminal) => {
    if (context.globalState.get<boolean>(COMPANION_SEEN_KEY)) return;
    const timer = setTimeout(async () => {
      if (readSession(id)) {
        await context.globalState.update(COMPANION_SEEN_KEY, true);
        return;
      }
      if (term.exitStatus) return;
      const copy = "Copy install command";
      const choice = await vscode.window.showWarningMessage(
        `Agent Tabs can't see which ${adapter.displayName} conversation runs in this tab, so it can't bring it back after a restart. Install the companion plugin, then start a new tab.`,
        copy,
      );
      if (choice === copy) {
        await vscode.env.clipboard.writeText(adapter.companionInstall);
        void vscode.window.showInformationMessage("Copied. Paste it into a terminal and press Enter.");
      }
    }, COMPANION_CHECK_MS);
    context.subscriptions.push({ dispose: () => clearTimeout(timer) });
  };

  context.subscriptions.push(
    vscode.commands.registerCommand("agentTabs.newTab", () => newTab("start")),
    vscode.commands.registerCommand("agentTabs.resumeTab", () => newTab("picker")),
    vscode.commands.registerCommand("agentTabs.newTabInFolder", async () => {
      const folder = await pickFolder();
      if (folder) await newTab("start", folder);
    }),
    vscode.commands.registerCommand("agentTabs.restore", restore),
    // vscode://swarupdonepudi.agent-tabs/open?session=<id> focuses the tab running that conversation.
    // The founder's sessions board links each session this way; any script can.
    vscode.window.registerUriHandler({
      handleUri(uri) {
        if (uri.path !== "/open") return;
        const sessionId = new URLSearchParams(uri.query).get("session") ?? "";
        if (!SAFE_ID.test(sessionId)) {
          log.warn(`Ignored a link with an unusable session id: ${uri.query}`);
          return;
        }
        const byId = new Map<string, vscode.Terminal>();
        for (const t of vscode.window.terminals) {
          const id = tabIdOf(t);
          if (id) byId.set(id, t);
        }
        const tabId = tabForSession(sessionId, byId.keys());
        const term = tabId ? byId.get(tabId) : undefined;
        if (!term || !tabId) {
          log.info(`No tab runs session ${sessionId}`);
          void vscode.window.showInformationMessage("No tab runs that session now. It may have ended or been closed.");
          return;
        }
        term.show(false);
        log.info(`Focused tab ${tabId} for session ${sessionId}`);
      },
    }),
    vscode.commands.registerCommand("agentTabs.forgetAll", async () => {
      for (const t of store.list()) deleteSession(t.id);
      await store.clear();
      void vscode.window.showInformationMessage("Agent Tabs: this workspace has no saved tabs now.");
    }),
    vscode.commands.registerCommand("agentTabs.paste", async () => {
      const term = vscode.window.activeTerminal;
      const files = term ? await clipboardFiles() : [];
      if (!term || files.length === 0) {
        await vscode.commands.executeCommand("workbench.action.terminal.paste");
        return;
      }
      term.sendText(filePaste(files, agentRunning.has(term)), false);
      log.info(`Pasted ${files.length} file path(s) into a tab${agentRunning.has(term) ? " running an agent" : ""}`);
    }),
    vscode.window.onDidStartTerminalShellExecution((e) => {
      if (isAgentCommandLine(e.execution.commandLine.value, agentExecutables())) agentRunning.set(e.terminal, e.execution);
    }),
    vscode.window.onDidEndTerminalShellExecution((e) => {
      const running = agentRunning.get(e.terminal);
      if (running === e.execution || (running === undefined && agentRunning.has(e.terminal))) agentRunning.delete(e.terminal);
    }),
    vscode.window.onDidChangeActiveTerminal((t) => {
      if (!restoring) repairScrollOnce(t);
    }),
    vscode.window.onDidCloseTerminal(async (t) => {
      const id = tabIdOf(t);
      tracked.delete(t);
      needsScrollRepair.delete(t);
      agentRunning.delete(t);
      if (!id) return;
      // Forget a tab only when the person closed it or its shell exited.
      // Quitting VS Code (Shutdown) or an unknown reason keeps it for the next start.
      const reason = t.exitStatus?.reason;
      if (reason !== vscode.TerminalExitReason.User && reason !== vscode.TerminalExitReason.Process) return;
      if (await store.remove(id)) {
        deleteSession(id);
        log.info(`Forgot tab ${id} (closed)`);
      }
    }),
  );

  // A spinner can outlive its turn: Esc fires no Stop, and Claude skips its idle
  // notice while a dialog is open. Claude's own title says when it is idle, so
  // clear a working spinner it has been idle under for a moment.
  const idleSince = new Map<vscode.Terminal, number>();
  // The same tick exports the tabs' order and names, so a board outside VS Code can list the
  // sessions exactly as the tabs list does; it writes only when something changed.
  let lastOrder = "";
  const statusTimer = setInterval(() => {
    const now = Date.now();
    const order = orderSnapshot(vscode.window.terminals.map((t) => ({ tabId: tabIdOf(t) ?? null, name: t.name })));
    if (order !== lastOrder) {
      writeOrder(order);
      lastOrder = order;
    }
    for (const t of vscode.window.terminals) {
      if (!agentRunning.has(t) || claudeTitleState(t.name) !== "idle") {
        idleSince.delete(t);
        continue;
      }
      const since = idleSince.get(t) ?? now;
      idleSince.set(t, since);
      if (now - since < IDLE_CLEAR_MS) continue;
      const id = tabIdOf(t);
      const sessionId = id ? readSession(id)?.sessionId : undefined;
      if (!sessionId || !shouldClear(recordedState(sessionId), since, now)) continue;
      if (clearSpinner(sessionId)) log.info(`Cleared a spinner Claude was idle under (tab ${id})`);
    }
  }, STATUS_CHECK_MS);
  context.subscriptions.push(
    { dispose: () => clearInterval(statusTimer) },
    vscode.window.onDidCloseTerminal((t) => idleSince.delete(t)),
  );

  if (settings().restoreOnStartup) {
    void restore().catch((err) => log.error(`Restore failed: ${String(err)}`));
  }
}

export function deactivate(): void {
  // Nothing to do: tabs are already saved, and quitting must keep them.
}

/** Run a command once the shell is ready, through shell integration when available. */
function runWhenReady(term: vscode.Terminal, command: string): void {
  onAgentLaunch?.(term);
  if (term.shellIntegration) {
    term.shellIntegration.executeCommand(command);
    return;
  }
  let done = false;
  const finish = (run: () => void) => {
    if (done) return;
    done = true;
    sub.dispose();
    clearTimeout(timer);
    run();
  };
  const sub = vscode.window.onDidChangeTerminalShellIntegration((e) => {
    if (e.terminal === term) finish(() => e.shellIntegration.executeCommand(command));
  });
  const timer = setTimeout(() => finish(() => term.sendText(command, true)), SHELL_READY_TIMEOUT_MS);
}

function isDirectory(dir: string): boolean {
  try {
    return fs.statSync(dir).isDirectory();
  } catch {
    return false;
  }
}

/** Resolves once `ready()` is true, or after `timeoutMs`. */
async function waitFor(ready: () => boolean, timeoutMs: number): Promise<void> {
  const end = Date.now() + timeoutMs;
  while (!ready() && Date.now() < end) await new Promise((r) => setTimeout(r, 50));
}
