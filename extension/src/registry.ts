import * as fs from "fs";
import * as os from "os";
import * as path from "path";

/**
 * What the agent-side hook last wrote for a tab:
 * - sessionId set: the conversation running in that tab
 * - sessionId null: the person exited the agent; the tab is a plain shell
 */
export interface SessionInfo {
  sessionId: string | null;
  cwd?: string;
  updatedAt?: string;
}

/** Tab and session ids are UUIDs; anything else never names a file or reaches a command. */
export const SAFE_ID = /^[A-Za-z0-9-]+$/;

export function sessionsDir(env: NodeJS.ProcessEnv = process.env): string {
  const home = env.AGENT_TABS_HOME || path.join(os.homedir(), ".agent-tabs");
  return path.join(home, "sessions");
}

function fileFor(tabId: string, env?: NodeJS.ProcessEnv): string | undefined {
  if (!SAFE_ID.test(tabId)) return undefined;
  return path.join(sessionsDir(env), `${tabId}.json`);
}

/** The tab's session, or undefined if the hook never wrote one. */
export function readSession(tabId: string, env?: NodeJS.ProcessEnv): SessionInfo | undefined {
  const file = fileFor(tabId, env);
  if (!file) return undefined;
  try {
    const data = JSON.parse(fs.readFileSync(file, "utf8")) as Record<string, unknown>;
    const sid = data.sessionId;
    if (sid !== null && (typeof sid !== "string" || !SAFE_ID.test(sid))) return undefined;
    return {
      sessionId: sid as string | null,
      cwd: typeof data.cwd === "string" ? data.cwd : undefined,
      updatedAt: typeof data.updatedAt === "string" ? data.updatedAt : undefined,
    };
  } catch {
    return undefined;
  }
}

/**
 * The tab whose registry file holds this conversation, among the tabs given (one window's own),
 * or undefined when none does: the session ended, its tab closed, or it runs in another window.
 */
export function tabForSession(sessionId: string, tabIds: Iterable<string>, env?: NodeJS.ProcessEnv): string | undefined {
  if (!SAFE_ID.test(sessionId)) return undefined;
  for (const id of tabIds) if (readSession(id, env)?.sessionId === sessionId) return id;
  return undefined;
}

export function deleteSession(tabId: string, env?: NodeJS.ProcessEnv): void {
  const file = fileFor(tabId, env);
  if (!file) return;
  try {
    fs.unlinkSync(file);
  } catch {
    // already gone
  }
}

/** One VS Code terminal tab as the tabs list shows it: its Agent Tabs id, if any, and its name. */
export interface TabEntry {
  tabId: string | null;
  name: string;
}

// Claude's own status glyphs at the start of its title ("✳ name", "◐ name"). They are state, which
// the status files already carry; the rest of the title is the tab's name.
const TITLE_GLYPHS = /^[\s✳◐◑⠀-⣿·]+/u;

/** The tab's name without Claude's leading status glyph. */
export function tabName(title: string): string {
  return title.replace(TITLE_GLYPHS, "").trim();
}

/**
 * The tabs in the order VS Code lists them, for anything outside VS Code that wants to show the
 * same list (a sessions board): `order.json` beside `sessions/` and `status/`.
 */
export function orderFile(env: NodeJS.ProcessEnv = process.env): string {
  return path.join(path.dirname(sessionsDir(env)), "order.json");
}

/** The file's contents for these tabs; the time is left out so an unchanged list writes nothing. */
export function orderSnapshot(tabs: TabEntry[]): string {
  return JSON.stringify(tabs.map((t) => ({ tabId: t.tabId, name: tabName(t.name) })));
}

/** Writes the order atomically (temp file, then rename), so a reader never sees half a file. */
export function writeOrder(snapshot: string, env?: NodeJS.ProcessEnv): void {
  const file = orderFile(env);
  const tmp = `${file}.${process.pid}.tmp`;
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(tmp, `{"updatedAt":"${new Date().toISOString()}","tabs":${snapshot}}\n`);
    fs.renameSync(tmp, file);
  } catch {
    // A full disk or a missing home is not worth failing the tab loop over.
  }
}
