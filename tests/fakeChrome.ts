import type { BrowserOptions } from "../src/browser/browser.js";
import { Browser } from "../src/browser/browser.js";
import type { CDPCall, CDPResponder } from "./helpers.js";
import { FakeCDPServer } from "./helpers.js";

export interface TargetState {
  url: string;
  title: string;
  sessionId: string;
  context?: string;
}

export const LIFECYCLE: string[] = [
  "init",
  "commit",
  "DOMContentLoaded",
  "load",
  "networkIdle",
];

/** A scripted Chrome: auto-attach, targets, navigation lifecycle, dialogs, Fetch pauses. */
export class FakeChrome extends FakeCDPServer {
  readonly targets: Map<string, TargetState> = new Map();
  readonly sessions: Map<string, string> = new Map();
  /** Page.navigate fires init..networkIdle for its loader on a microtask. */
  autoNavigate = true;
  /** Attach one page on setAutoAttach, as a live session has. */
  initialPages = 1;
  /** What the session's startup tab is showing. */
  startUrl = "about:blank";
  duringDispose: { targetId: string; url: string; context: string }[] = [];
  /** target -> its document's response status; about:blank reads 0 */
  readonly statuses: Map<string, number> = new Map();
  #targetCounter = 0;
  #loaderCounter = 0;
  #rootCounter = 0;
  readonly #nodes: Map<string, Set<number>> = new Map();

  constructor() {
    super();
    this.respond("Target.setAutoAttach", () => {
      for (let i = 0; i < this.initialPages; i++) {
        this.attachPage(this.newTargetId(), {
          waiting: false,
          url: this.startUrl,
        });
      }
      return {};
    });
    this.respond("Target.getTargets", () => ({ targetInfos: [] }));
    this.respond("Target.createBrowserContext", () => ({
      browserContextId: "C1",
    }));
    this.respond("Target.disposeBrowserContext", (params) => {
      for (const { targetId, ...page } of this.duringDispose) {
        this.attachPage(targetId, { ...page, waiting: true });
      }
      for (const target of [...this.targets.values()]) {
        if (target.context === params.browserContextId) this.detach(target.sessionId);
      }
      return {};
    });
    this.respond("Target.createTarget", (params) => {
      const targetId = this.newTargetId();
      this.attachPage(targetId, {
        waiting: true,
        url: params.url ?? "about:blank",
        context: params.browserContextId,
      });
      return { targetId };
    });
    this.respond("Target.closeTarget", (params) => {
      const target = this.targets.get(params.targetId);
      if (target) queueMicrotask(() => this.detach(target.sessionId));
      return { success: true };
    });
    this.respond("Target.getTargetInfo", (params) => {
      const target = this.targets.get(params.targetId);
      return {
        targetInfo: {
          targetId: params.targetId,
          type: "page",
          url: target?.url ?? "",
          title: target?.title ?? "",
        },
      };
    });
    this.respond("Browser.getVersion", () => ({ product: "Chrome/1" }));
    this.respond("Page.navigate", (params, sessionId) => {
      const targetId = this.sessions.get(sessionId ?? "") ?? "";
      const target = this.targets.get(targetId);
      if (target) target.url = params.url;
      this.#nodes.delete(sessionId ?? ""); // they belong to the document that is gone
      const loaderId = this.newLoaderId();
      if (this.autoNavigate && sessionId) {
        queueMicrotask(() => this.lifecycle(sessionId, loaderId, LIFECYCLE));
      }
      return { frameId: targetId, loaderId };
    });
    this.respond("Page.reload", (_params, sessionId) => {
      const loaderId = this.newLoaderId();
      if (this.autoNavigate && sessionId) {
        queueMicrotask(() => this.lifecycle(sessionId, loaderId, LIFECYCLE));
      }
      return {};
    });
    this.respond("Page.createIsolatedWorld", () => ({ executionContextId: 7 }));
    this.respond("Runtime.evaluate", (_params, sessionId) => {
      const targetId = this.sessions.get(sessionId ?? "") ?? "";
      return { result: { type: "number", value: this.statuses.get(targetId) ?? 0 } };
    });
    this.respond("DOM.getDocument", () => {
      this.#rootCounter += 1;
      return { root: { nodeId: this.#rootCounter } };
    });
    this.respond("DOM.resolveNode", () => ({ object: { objectId: "O7" } }));
  }

  /** Chrome's rule: a DOM.getDocument on a session invalidates the node ids handed out before it. */
  protected override result(call: CDPCall, responder: CDPResponder | undefined): unknown {
    if (!call.method.startsWith("DOM.")) return super.result(call, responder);
    const session = call.sessionId ?? "";
    if (call.method === "DOM.getDocument") this.#nodes.set(session, new Set());
    const nodes = this.#nodes.get(session);
    const nodeId = call.params.nodeId;
    if (nodeId !== undefined && !nodes?.has(nodeId)) {
      return { error: { code: -32000, message: "Could not find node with given id" } };
    }
    const result: any = super.result(call, responder);
    // a search on a document nobody requested answers node id 0 for every match
    if (
      call.method === "DOM.getSearchResults" &&
      nodes === undefined &&
      result?.nodeIds
    ) {
      return { ...result, nodeIds: result.nodeIds.map(() => 0) };
    }
    for (const id of [result?.root?.nodeId, result?.nodeId, ...(result?.nodeIds ?? [])]) {
      if (id) nodes?.add(id);
    }
    return result;
  }

  newTargetId(): string {
    this.#targetCounter += 1;
    return `T${this.#targetCounter}`;
  }

  newLoaderId(): string {
    this.#loaderCounter += 1;
    return `L${this.#loaderCounter}`;
  }

  attachPage(
    targetId: string,
    options: {
      waiting?: boolean;
      url?: string;
      type?: string;
      title?: string;
      context?: string;
    } = {},
  ): string {
    const sessionId = `S-${targetId}`;
    const url = options.url ?? "about:blank";
    const context = options.context;
    this.targets.set(targetId, {
      url,
      title: options.title ?? "",
      sessionId,
      context,
    });
    this.sessions.set(sessionId, targetId);
    this.event("Target.attachedToTarget", {
      sessionId,
      targetInfo: {
        targetId,
        type: options.type ?? "page",
        url,
        title: options.title ?? "",
        browserContextId: context,
      },
      waitingForDebugger: options.waiting ?? true,
    });
    return sessionId;
  }

  detach(sessionId: string): void {
    const targetId = this.sessions.get(sessionId);
    this.sessions.delete(sessionId);
    if (targetId !== undefined) this.targets.delete(targetId);
    this.event("Target.detachedFromTarget", { sessionId, targetId });
  }

  lifecycle(
    sessionId: string,
    loaderId: string,
    names: string[],
    frameId?: string,
  ): void {
    const frame = frameId ?? this.sessions.get(sessionId) ?? "";
    for (const name of names) {
      this.event(
        "Page.lifecycleEvent",
        { frameId: frame, loaderId, name, timestamp: 1 },
        sessionId,
      );
    }
  }

  dialog(sessionId: string, type: string, message = ""): void {
    this.event("Page.javascriptDialogOpening", { type, message, url: "" }, sessionId);
  }

  /** Commands seen on one page session. */
  onSession(sessionId: string, method?: string): string[] {
    return this.calls
      .filter(
        (call) => call.sessionId === sessionId && (!method || call.method === method),
      )
      .map((call) => call.method);
  }
}

export interface FakeBrowser {
  browser: Browser;
  chrome: FakeChrome;
  sessionId: string;
}

export async function fakeBrowser(
  options: BrowserOptions & { chrome?: FakeChrome } = {},
): Promise<FakeBrowser> {
  const { chrome = new FakeChrome(), ...rest } = options;
  const browser = new Browser(
    { internal_uuid: "sess-1", ws_url: "ws://fake" },
    { createWebSocket: chrome.create, logger: null, ...rest },
  );
  await browser.connect();
  return { browser, chrome, sessionId: browser._sessionId };
}
