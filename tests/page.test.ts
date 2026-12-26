import { afterEach, describe, expect, test, vi } from "vitest";
import { CapturedResponse, cookieParam, NavWaiter } from "../src/browser/page.js";
import { BrowserTimeoutError, CDPError, PageClosedError } from "../src/errors.js";
import { sleep } from "../src/util.js";
import type { FakeBrowser } from "./fakeChrome.js";
import { FakeChrome, fakeBrowser } from "./fakeChrome.js";
import { settle } from "./helpers.js";

let live: FakeBrowser | undefined;
afterEach(async () => {
  vi.useRealTimers();
  await live?.browser.close();
  live = undefined;
});

async function start(
  options: Parameters<typeof fakeBrowser>[0] = {},
): Promise<FakeBrowser> {
  live = await fakeBrowser(options);
  return live;
}

describe("setup", () => {
  test("enables the page, lifecycle and Fetch with the blocked patterns", async () => {
    const { chrome, sessionId } = await start({
      blockResources: ["Image", "font"],
      blockUrls: ["*.png"],
    });
    expect(chrome.onSession(sessionId)).toEqual([
      "Page.enable",
      "Page.setLifecycleEventsEnabled",
      "Fetch.enable",
    ]);
    expect(chrome.calls.find((c) => c.method === "Fetch.enable")?.params).toEqual({
      patterns: [
        { urlPattern: "*", resourceType: "Font" },
        { urlPattern: "*", resourceType: "Image" },
        { urlPattern: "*.png" },
      ],
    });
  });

  test("a failed setup surfaces on the first command", async () => {
    const chrome = new FakeChrome();
    chrome.respond("Page.setLifecycleEventsEnabled", () => ({
      error: { message: "nope" },
    }));
    const { browser } = await start({ chrome });
    await expect(browser.title()).rejects.toThrow("Page.setLifecycleEventsEnabled: nope");
    // newPage waits for the page it opens, so its failed setup fails newPage
    const page = await browser.newPage().catch((e) => e);
    expect(page).toBeInstanceOf(CDPError);
    expect(page.message).toBe("Page.setLifecycleEventsEnabled: nope");
  });
});

describe("goto", () => {
  test("waits for its own document's load and ignores a stale one", async () => {
    const { browser, chrome, sessionId } = await start();
    chrome.autoNavigate = false;
    chrome.respond("Page.navigate", () => {
      chrome.lifecycle(sessionId, "L0", ["init", "load"]); // the previous document
      return { frameId: browser.targetId, loaderId: "L1" };
    });
    const nav = browser.goto("https://x.test");
    await settle();
    let settled = false;
    nav.then(() => {
      settled = true;
    });
    await settle();
    expect(settled).toBe(false);
    chrome.lifecycle(sessionId, "L1", ["init", "commit", "DOMContentLoaded", "load"]);
    await nav;
    expect(chrome.calls.find((c) => c.method === "Page.navigate")?.params).toEqual({
      url: "https://x.test",
    });
  });

  test("a milestone that arrived before the reply counts", async () => {
    const { browser, chrome, sessionId } = await start();
    chrome.autoNavigate = false;
    chrome.respond("Page.navigate", () => {
      chrome.lifecycle(sessionId, "L9", ["init", "load"]);
      return { loaderId: "L9", frameId: browser.targetId };
    });
    await browser.goto("https://x.test");
  });

  test("follows a document that replaced ours", async () => {
    const { browser, chrome, sessionId } = await start();
    chrome.autoNavigate = false;
    chrome.respond("Page.navigate", () => ({
      loaderId: "L1",
      frameId: browser.targetId,
    }));
    const nav = browser.goto("https://x.test");
    await settle();
    chrome.lifecycle(sessionId, "L1", ["init"]);
    chrome.lifecycle(sessionId, "L2", ["init", "load"]);
    await nav;
  });

  test("domcontentloaded, commit and the other frame", async () => {
    const { browser, chrome, sessionId } = await start();
    chrome.autoNavigate = false;
    chrome.respond("Page.navigate", () => ({
      loaderId: "L1",
      frameId: browser.targetId,
    }));
    await browser.goto("https://x.test", { waitUntil: "commit" });
    const nav = browser.goto("https://x.test", {
      waitUntil: "domcontentloaded",
    });
    await settle();
    chrome.lifecycle(sessionId, "L1", ["init", "DOMContentLoaded"], "iframe-1");
    chrome.lifecycle(sessionId, "L1", ["init", "DOMContentLoaded"]);
    await nav;
  });

  test("times out with the deadline in the message", async () => {
    const { browser, chrome } = await start();
    chrome.autoNavigate = false;
    const err = await browser.goto("https://x.test", { timeout: 150 }).catch((e) => e);
    expect(err).toBeInstanceOf(BrowserTimeoutError);
    expect(err.message).toBe(
      "navigation to https://x.test did not reach 'load' within 150ms",
    );
    chrome.autoNavigate = true;
    await browser.goto("https://y.test"); // the waiter was released
  });

  test("errorText and a second navigation", async () => {
    const { browser, chrome } = await start();
    chrome.respond("Page.navigate", () => ({
      errorText: "net::ERR_NAME_NOT_RESOLVED",
    }));
    await expect(browser.goto("https://x.test")).rejects.toThrow(
      "navigation to https://x.test failed: net::ERR_NAME_NOT_RESOLVED",
    );
    chrome.autoNavigate = false;
    chrome.respond("Page.navigate", () => ({
      loaderId: "L1",
      frameId: browser.targetId,
    }));
    const first = browser.goto("https://x.test", { timeout: 300 });
    await expect(browser.goto("https://y.test")).rejects.toThrow(
      "navigation already in progress",
    );
    await first.catch(() => {});
  });

  test("reload follows the newest document", async () => {
    const { browser, chrome, sessionId } = await start();
    await browser.goto("https://x.test");
    chrome.autoNavigate = false;
    const reload = browser.reload({ waitUntil: "domcontentloaded" });
    await settle();
    chrome.lifecycle(sessionId, "L5", ["init", "DOMContentLoaded"]);
    await reload;
  });

  test("waitForLoadState reads the milestones already reached", async () => {
    const { browser } = await start();
    await browser.goto("https://x.test", { waitUntil: "commit" });
    await browser.waitForLoadState("networkidle", { timeout: 500 });
    await expect(
      browser.waitForLoadState("networkidle", { timeout: 1 }),
    ).resolves.toBeUndefined();
  });

  const fakeHistory = (
    chrome: FakeChrome,
    targetId: string,
    {
      urls = ["https://a.test/", "https://b.test/"],
      errors = [] as string[],
      commits = true,
      tabUrl = "",
    } = {},
  ): string[] => {
    const entries = urls.map((url, i) => ({ id: 10 + i, url }));
    const target = chrome.targets.get(targetId)!;
    let current = entries.length - 1;
    target.url = entries[current]!.url;
    let failing: string[] = [];
    const failed: string[] = [];
    const error = (method: string): unknown => {
      if (!failing.includes(method)) return undefined;
      if (commits) failing = failing.filter((name) => name !== method);
      failed.push(method);
      return { error: { message: "Not attached to an active page" } };
    };
    const getTargetInfo = chrome.responders.get("Target.getTargetInfo")!;
    chrome.respond(
      "Target.getTargetInfo",
      (...call) => error("Target.getTargetInfo") ?? getTargetInfo(...call),
    );
    chrome.respond(
      "Page.getNavigationHistory",
      () => error("Page.getNavigationHistory") ?? { currentIndex: current, entries },
    );
    chrome.respond("Page.navigateToHistoryEntry", (p) => {
      current = entries.findIndex((entry) => entry.id === p.entryId);
      failing = [...errors];
      if (commits) {
        setTimeout(() => {
          target.url = "";
        }, 75);
        setTimeout(() => {
          target.url = tabUrl || entries[current]!.url;
        }, 150);
      }
      return {};
    });
    return failed;
  };

  test("history steps resolve with the entry's URL once it committed", async () => {
    const { browser, chrome } = await start();
    const errors = ["Page.getNavigationHistory", "Target.getTargetInfo"];
    const failed = fakeHistory(chrome, browser.targetId, { errors });
    expect(await browser.goBack()).toBe("https://a.test/");
    expect(await browser.goBack()).toBeNull();
    expect(await browser.goForward()).toBe("https://b.test/");
    expect(await browser.goForward()).toBeNull();
    expect(failed).toEqual([...errors, ...errors]);
  });

  test("a history step resolves with the URL the tab shows, not the entry's", async () => {
    const { browser, chrome } = await start();
    // Chrome's history lists chrome://newtab/ as chrome://new-tab-page/
    fakeHistory(chrome, browser.targetId, { tabUrl: "chrome://newtab/" });
    expect(await browser.goBack({ timeout: 1000 })).toBe("chrome://newtab/");
  });

  test("a history step between two entries with the same URL resolves", async () => {
    const { browser, chrome } = await start();
    const url = "https://a.test/";
    fakeHistory(chrome, browser.targetId, { urls: [url, url] });
    expect(await browser.goBack({ timeout: 1000 })).toBe(url);
  });

  test.each([[[]], [["Page.getNavigationHistory"]], [["Target.getTargetInfo"]]])(
    "a history step whose entry never commits ends on its deadline: %j",
    async (errors) => {
      const { browser, chrome } = await start();
      fakeHistory(chrome, browser.targetId, { errors, commits: false });
      const step = browser.goBack({ timeout: 250 });
      await expect(step).rejects.toThrow(BrowserTimeoutError);
      await expect(step).rejects.toThrow("history did not move within 250ms");
    },
  );

  test("a history step ends when the socket drops during its poll", async () => {
    const { browser, chrome } = await start();
    fakeHistory(chrome, browser.targetId, { commits: false });
    const step = browser.goBack();
    await settle();
    chrome.hangs.add("Page.getNavigationHistory");
    await sleep(150);
    expect(chrome.called("Page.getNavigationHistory")).toHaveLength(3);
    chrome.socket!.serverClose();
    await expect(step).rejects.toBeInstanceOf(PageClosedError);
  });
});

describe("status", () => {
  test.each([
    [404, 404],
    [0, undefined],
  ])(
    "a document whose response status is %s reports %s",
    async (responseStatus, status) => {
      const { browser, chrome } = await start();
      chrome.statuses.set(browser.targetId, responseStatus);
      expect(await browser.status()).toBe(status);
    },
  );
});

describe("Fetch interception", () => {
  test("blocks every paused request", async () => {
    const { chrome, sessionId } = await start({
      blockResources: ["image"],
    });
    chrome.event(
      "Fetch.requestPaused",
      { requestId: "R1", request: {}, resourceType: "Image" },
      sessionId,
    );
    chrome.event("Fetch.requestPaused", { request: {} }, sessionId);
    await settle();
    expect(
      chrome.calls.filter(
        (c) => c.method.startsWith("Fetch.") && c.method !== "Fetch.enable",
      ),
    ).toMatchObject([
      {
        method: "Fetch.failRequest",
        params: { requestId: "R1", errorReason: "BlockedByClient" },
      },
    ]);
  });

  test("an allowed URL loads although its type is blocked", async () => {
    const { chrome, sessionId } = await start({
      blockResources: ["image"],
      allowUrls: ["challenges.cloudflare.com"],
    });
    const pause = (requestId: string, url: string) =>
      chrome.event("Fetch.requestPaused", { requestId, request: { url } }, sessionId);
    pause("R1", "https://challenges.cloudflare.com/a.png");
    pause("R2", "https://x.test/a.png");
    await settle();
    expect(chrome.called("Fetch.continueRequest")).toMatchObject([
      { params: { requestId: "R1" }, sessionId },
    ]);
    expect(chrome.called("Fetch.failRequest")).toMatchObject([
      { params: { requestId: "R2", errorReason: "BlockedByClient" }, sessionId },
    ]);
  });
});

describe("evaluate", () => {
  test("expressions, functions and args, in the isolated world", async () => {
    const { browser, chrome } = await start();
    chrome.respond("Runtime.evaluate", (p) => ({
      result: { type: "string", value: p.expression },
    }));
    expect(await browser.evaluate("document.title")).toBe("document.title");
    expect(await browser.evaluate("(a, b) => a + b", { args: [1, "x"] })).toBe(
      '((a, b) => a + b)(...[1,"x"])',
    );
    expect(await browser.evaluate("() => 1")).toBe("(() => 1)()");
    expect(await browser.evaluate("async function f() {}")).toBe(
      "(async function f() {})()",
    );
    expect(await browser.evaluate(() => document.title)).toBe("(() => document.title)()");
    const evaluates = chrome.called("Runtime.evaluate");
    expect(evaluates[0]?.params).toEqual({
      expression: "document.title",
      returnByValue: true,
      awaitPromise: true,
      contextId: 7,
    });
    expect(chrome.called("Page.createIsolatedWorld")).toHaveLength(1);
    expect(chrome.called("Page.createIsolatedWorld")[0]?.params).toEqual({
      frameId: browser.targetId,
      worldName: "utility",
    });
    await browser.evaluate("1", { isolated: false, awaitPromise: false });
    expect(chrome.called("Runtime.evaluate")[5]?.params).toEqual({
      expression: "1",
      returnByValue: true,
      awaitPromise: false,
    });
  });

  test("a new document gets a new world, a world that is gone is retried once", async () => {
    const { browser, chrome, sessionId } = await start();
    let failNext = false;
    chrome.respond("Runtime.evaluate", () => {
      if (failNext) {
        failNext = false;
        return { error: { message: "Cannot find context with specified id" } };
      }
      return { result: { type: "number", value: 1 } };
    });
    await browser.evaluate("1");
    chrome.lifecycle(sessionId, "L2", ["init"]);
    await browser.evaluate("1");
    expect(chrome.called("Page.createIsolatedWorld")).toHaveLength(2);
    failNext = true;
    expect(await browser.evaluate("1")).toBe(1);
    expect(chrome.called("Page.createIsolatedWorld")).toHaveLength(3);
  });

  test("exceptions and a function that was not called", async () => {
    const { browser, chrome } = await start();
    chrome.respond("Runtime.evaluate", () => ({
      result: {},
      exceptionDetails: {
        text: "Uncaught",
        exception: { description: "ReferenceError: x" },
      },
    }));
    await expect(browser.evaluate("x")).rejects.toThrow(
      "evaluate failed: ReferenceError: x",
    );
    let calls = 0;
    chrome.respond("Runtime.evaluate", () => {
      calls += 1;
      return calls === 1
        ? { result: { type: "function" } }
        : { result: { type: "number", value: 2 } };
    });
    expect(await browser.evaluate("x => x")).toBe(2);
  });

  test("waitForFunction polls until truthy and times out", async () => {
    const { browser, chrome } = await start();
    let value = 0;
    chrome.respond("Runtime.evaluate", () => ({
      result: { type: "number", value: value++ },
    }));
    expect(await browser.waitForFunction("() => window.ready")).toBe(1);
    chrome.respond("Runtime.evaluate", () => ({
      result: { type: "boolean", value: false },
    }));
    await expect(
      browser.waitForFunction("() => false", { timeout: 150 }),
    ).rejects.toThrow("'() => false' was not truthy within 150ms");
  });
});

describe("input", () => {
  test("type and fill check that the click took focus", async () => {
    const { browser, chrome } = await start();
    let focused = true;
    chrome.respond("DOM.querySelector", () => ({ nodeId: 5 }));
    chrome.respond("Runtime.callFunctionOn", () => ({
      result: { type: "boolean", value: focused },
    }));
    await browser.type("#q", "hi");
    await browser.fill("#q", "hello");
    await browser.fill("#q", "");
    expect(chrome.called("Human.click").map((c) => c.params)).toEqual([
      { selector: "#q" },
      { selector: "#q" },
      { selector: "#q" },
    ]);
    expect(chrome.called("Human.type").map((c) => c.params)).toEqual([
      { text: "hi" },
      { text: "hello" },
    ]);
    expect(chrome.called("Human.press").map((c) => c.params)).toEqual([
      { key: "Control+End" },
      { key: "ControlOrMeta+a" },
      { key: "ControlOrMeta+a" },
      { key: "Backspace" },
    ]);
    const checks = chrome.called("Runtime.callFunctionOn");
    expect(checks).toHaveLength(3);
    expect(
      checks.every((c) => c.params.functionDeclaration.includes("getRootNode()")),
    ).toBe(true);
    focused = false; // an overlay took the click
    await expect(browser.fill("#q", "hello")).rejects.toThrow("'#q' did not take focus");
    expect(chrome.called("Human.type")).toHaveLength(2);
  });

  test.each([
    [true, "Meta+ArrowDown"],
    [false, "Control+End"],
  ])(
    "type on a Mac profile %s moves to the end with %s, and no script selects",
    async (mac, end) => {
      const { browser, chrome } = await start();
      chrome.respond("DOM.querySelector", () => ({ nodeId: 5 }));
      chrome.respond("Runtime.callFunctionOn", () => ({
        result: { type: "boolean", value: true },
      }));
      chrome.respond("Runtime.evaluate", () => ({
        result: { type: "boolean", value: mac },
      }));
      await browser.type("#q", "hi");
      await browser.fill("#q", "hi");
      expect(chrome.called("Human.press").map((c) => c.params.key)).toEqual([
        end,
        "ControlOrMeta+a",
      ]);
      expect(JSON.stringify(chrome.calls)).not.toContain("getSelection");
    },
  );
});

describe("selectOption", () => {
  type Box = { x: number; y: number; width: number; height: number };
  const SELECT_BOX: Box = { x: 10, y: 100, width: 120, height: 20 };

  const selectState = (
    labels: readonly string[],
    given: {
      selected?: string[];
      disabled?: string[];
      hidden?: string[];
      boxes?: Box[];
      box?: Box;
      open?: boolean;
    } = {},
  ): Record<string, unknown> => ({
    listbox: given.boxes !== undefined,
    open: given.open ?? false,
    box: given.box ?? SELECT_BOX,
    viewport: 800,
    options: labels.map((label, i) => ({
      value: label.toLowerCase(),
      label,
      text: label,
      selected: given.selected?.includes(label) ?? false,
      disabled: given.disabled?.includes(label) ?? false,
      hidden: given.hidden?.includes(label) ?? false,
      box: given.boxes?.[i] ?? null,
    })),
  });

  type State = Record<string, unknown> | (() => unknown);

  const selectingWith = async (
    { opens }: { opens: boolean },
    ...states: State[]
  ): Promise<FakeBrowser & { human: () => [string, any][] }> => {
    const started = await start();
    started.chrome.respond("DOM.querySelector", () => ({ nodeId: 5 }));
    started.chrome.respond("Runtime.callFunctionOn", (p) => {
      if (!p.functionDeclaration.includes("listbox")) {
        return { result: { type: "boolean", value: opens } };
      }
      const state = states.shift();
      return typeof state === "function"
        ? state()
        : { result: { type: "object", value: state } };
    });
    const human = (): [string, any][] =>
      started.chrome.calls
        .filter((c) => c.method.startsWith("Human."))
        .map((c) => [c.method, c.params]);
    return { ...started, human };
  };
  const selecting = (...states: State[]): ReturnType<typeof selectingWith> =>
    selectingWith({ opens: true }, ...states);

  const inside = ([, p]: [string, any], box: Box): boolean =>
    box.x <= p.x && p.x <= box.x + box.width && box.y <= p.y && p.y <= box.y + box.height;

  const FRUIT = ["Choose", "Apple", "Banana", "Cherry"];

  test.each([
    ["Choose", "Banana", "ArrowDown"],
    ["Cherry", "Apple", "ArrowUp"],
  ])("opens the menu and arrows from %s to %s", async (current, goal, key) => {
    const { browser, human } = await selecting(
      selectState(FRUIT, { selected: [current] }),
      selectState(FRUIT, { selected: [goal] }),
    );
    expect(await browser.selectOption("#fruit", goal.toLowerCase())).toBe(
      goal.toLowerCase(),
    );
    const [click, ...keys] = human();
    expect(click![0]).toBe("Human.click");
    expect(inside(click!, SELECT_BOX)).toBe(true);
    expect(keys).toEqual([
      ["Human.press", { key }],
      ["Human.press", { key }],
      ["Human.press", { key: "Enter" }],
    ]);
  });

  test("does not click an open list shut", async () => {
    const { browser, human } = await selecting(
      selectState(FRUIT, { selected: ["Choose"], open: true }),
      selectState(FRUIT, { selected: ["Apple"] }),
    );
    expect(await browser.selectOption("#fruit", "apple")).toBe("apple");
    expect(human()).toEqual([
      ["Human.press", { key: "ArrowDown" }],
      ["Human.press", { key: "Enter" }],
    ]);
  });

  test("sends no keys when the click did not open the list", async () => {
    const { browser, human } = await selectingWith(
      { opens: false },
      selectState(FRUIT, { selected: ["Choose"] }),
    );
    await expect(browser.selectOption("#fruit", "apple")).rejects.toThrow(
      "'#fruit' did not open",
    );
    expect(human().map(([method]) => method)).toEqual(["Human.click"]);
  });

  test("returns an option already chosen", async () => {
    const { browser } = await selecting(selectState(FRUIT, { selected: ["Apple"] }));
    expect(await browser.selectOption("#fruit", { label: "Apple" })).toBe("apple");
  });

  test("complains when the page did not take the choice", async () => {
    const { browser } = await selecting(
      selectState(FRUIT, { selected: ["Choose"] }),
      selectState(FRUIT, { selected: ["Choose"] }),
    );
    await expect(browser.selectOption("#fruit", "apple")).rejects.toThrow(
      "'#fruit' did not select 'apple'",
    );
  });

  const gone = { error: { message: "No node with given id found" } };

  test("returns when the change loads another document", async () => {
    const { browser, chrome, sessionId } = await selecting(
      selectState(FRUIT, { selected: ["Choose"] }),
      () => {
        chrome.lifecycle(sessionId, "next", ["init"]);
        return gone;
      },
    );
    expect(await browser.selectOption("#fruit", "apple")).toBe("apple");
  });

  test("returns when the page rebuilds the select", async () => {
    const { browser } = await selecting(
      selectState(FRUIT, { selected: ["Choose"] }),
      () => gone,
      selectState(FRUIT, { selected: ["Apple"] }),
    );
    expect(await browser.selectOption("#fruit", "apple")).toBe("apple");
  });

  test("complains when the rebuilt select shows another option", async () => {
    const { browser } = await selecting(
      selectState(FRUIT, { selected: ["Choose"] }),
      () => gone,
      selectState(FRUIT, { selected: ["Choose"] }),
    );
    await expect(browser.selectOption("#fruit", "apple")).rejects.toThrow(
      "'#fruit' did not select 'apple'",
    );
  });

  test("does not judge the choice by the next document", async () => {
    const { browser, chrome, sessionId } = await selecting(
      selectState(FRUIT, { selected: ["Choose"] }),
      () => gone,
      () => {
        chrome.lifecycle(sessionId, "next", ["init"]);
        return {
          result: { type: "object", value: selectState(FRUIT, { selected: ["Choose"] }) },
        };
      },
    );
    expect(await browser.selectOption("#fruit", "apple")).toBe("apple");
  });

  test("raises when the page removed the select", async () => {
    const { browser, chrome } = await selecting(
      selectState(FRUIT, { selected: ["Choose"] }),
      () => {
        chrome.respond("DOM.querySelector", () => ({ nodeId: 0 }));
        return gone;
      },
    );
    await expect(browser.selectOption("#fruit", "apple")).rejects.toThrow(
      "No node with given id found",
    );
  });

  test("refuses an option a person cannot choose", async () => {
    const { browser } = await selecting(
      selectState(FRUIT, { selected: ["Choose"], disabled: ["Apple"] }),
    );
    await expect(browser.selectOption("#fruit", { label: "Apple" })).rejects.toThrow(
      "'Apple' is disabled or hidden",
    );
  });

  test("refuses a select drawn over by a custom widget", async () => {
    const hidden = { x: 0, y: 0, width: 0, height: 0 };
    const { browser } = await selecting(
      selectState(FRUIT, { selected: ["Choose"], box: hidden }),
    );
    await expect(browser.selectOption("#fruit", { label: "Apple" })).rejects.toThrow(
      "'#fruit' is not visible",
    );
  });

  const COUNTRIES = [
    "Choose",
    "Laos",
    "Latvia",
    "Lebanon",
    "Liberia",
    "Libya",
    "Llandudno",
    "Dominica",
    "Dominican Republic",
    "Denmark",
    "United Arab Emirates",
    "United Kingdom",
    "United States",
    "South Georgia and the Islands",
    "Norway (+47)",
    "+7",
  ];

  test.each([
    ["United Kingdom", "united kingdom", []],
    ["Llandudno", "llandudno", []],
    ["Dominican Republic", "dominican republic", ["Dominica"]],
    ["South Georgia and the Islands", "south georgia and th", []],
    ["Norway (+47)", "norway (", []],
  ])("types ahead to %s", async (label, typed, disabled) => {
    const { browser, human } = await selecting(
      selectState(COUNTRIES, { selected: ["Choose"], disabled }),
      selectState(COUNTRIES, { selected: [label] }),
    );
    expect(await browser.selectOption("#country", { label })).toBe(label.toLowerCase());
    expect(human().slice(1)).toEqual([
      ...Array.from(typed, (char) => [
        "Human.press",
        { key: char === " " ? "Space" : char },
      ]),
      ["Human.press", { key: "Enter" }],
    ]);
  });

  test("types ahead to a label listed twice", async () => {
    const makes = [
      "All makes",
      "Acura",
      "Audi",
      "BMW",
      "Tesla",
      "Toyota",
      "Acura",
      "Audi",
      "Toyota",
    ];
    const chosen = selectState(makes);
    (chosen.options as { selected: boolean }[])[5]!.selected = true;
    const { browser, human } = await selecting(
      selectState(makes, { selected: ["All makes"] }),
      chosen,
    );
    expect(await browser.selectOption("#make", "toyota")).toBe("toyota");
    expect(human().slice(1)).toEqual([
      ...Array.from("toyota", (key) => ["Human.press", { key }]),
      ["Human.press", { key: "Enter" }],
    ]);
  });

  test("arrows to an option with nothing to type", async () => {
    const { browser, human } = await selecting(
      selectState(COUNTRIES, { selected: ["Choose"] }),
      selectState(COUNTRIES, { selected: ["+7"] }),
    );
    expect(await browser.selectOption("#country", { label: "+7" })).toBe("+7");
    expect(human().slice(1)).toEqual([
      ...Array(15).fill(["Human.press", { key: "ArrowDown" }]),
      ["Human.press", { key: "Enter" }],
    ]);
  });

  test("arrows past options a person cannot choose", async () => {
    const { browser, human } = await selecting(
      selectState(COUNTRIES, {
        selected: ["Choose"],
        disabled: ["Latvia"],
        hidden: ["Liberia"],
      }),
      selectState(COUNTRIES, { selected: ["Libya"] }),
    );
    expect(await browser.selectOption("#country", { label: "Libya" })).toBe("libya");
    expect(human().slice(1)).toEqual([
      ...Array(3).fill(["Human.press", { key: "ArrowDown" }]),
      ["Human.press", { key: "Enter" }],
    ]);
  });

  const rows = (labels: readonly string[], scrolled = 0): Box[] =>
    labels.map((_, i) => ({ x: 10, y: 100 + 20 * i - scrolled, width: 120, height: 20 }));
  const LISTBOX: Box = { x: 10, y: 100, width: 120, height: 60 };

  test("a listbox option in view is clicked", async () => {
    const tags = ["Red", "Green", "Blue"];
    const boxes = rows(tags);
    const { browser, human } = await selecting(
      selectState(tags, { selected: ["Red", "Blue"], boxes, box: LISTBOX }),
      selectState(tags, { selected: ["Green"], boxes, box: LISTBOX }),
    );
    expect(await browser.selectOption("#tags", "green")).toBe("green");
    const [click, ...rest] = human();
    expect(rest).toEqual([]);
    expect(click![0]).toBe("Human.click");
    expect(inside(click!, boxes[1]!)).toBe(true);
  });

  test("a listbox is scrolled to an option out of view", async () => {
    const tags = ["Red", "Green", "Blue", "Cyan", "Pink"];
    const scrolled = rows(tags, 40);
    const { browser, human } = await selecting(
      selectState(tags, { boxes: rows(tags), box: LISTBOX }),
      selectState(tags, { boxes: scrolled, box: LISTBOX }),
      selectState(tags, { selected: ["Pink"], boxes: scrolled, box: LISTBOX }),
    );
    expect(await browser.selectOption("#tags", "pink")).toBe("pink");
    const [move, scroll, click] = human();
    expect(move![0]).toBe("Human.moveTo");
    expect(inside(move!, LISTBOX)).toBe(true);
    expect(scroll).toEqual(["Human.scroll", { deltaY: 60 }]);
    expect(click![0]).toBe("Human.click");
    expect(inside(click!, scrolled[4]!)).toBe(true);
  });

  test("the page is scrolled to a select below the fold", async () => {
    const sizes = ["S", "M"];
    const { browser, human } = await selecting(
      selectState(sizes, { selected: ["S"], box: { ...SELECT_BOX, y: 1700 } }),
      selectState(sizes, { selected: ["S"] }),
      selectState(sizes, { selected: ["M"] }),
    );
    expect(await browser.selectOption("#size", "m")).toBe("m");
    const [scroll, click] = human();
    expect(scroll).toEqual(["Human.scroll", { deltaY: 1310 }]);
    expect(click![0]).toBe("Human.click");
    expect(inside(click!, SELECT_BOX)).toBe(true);
  });

  test("takes an XPath selector", async () => {
    const regions = ["Asia", "Europe"];
    const { browser, chrome, human } = await selecting(
      selectState(regions, { selected: ["Asia"] }),
      selectState(regions, { selected: ["Europe"] }),
    );
    chrome.respond("DOM.performSearch", () => ({ searchId: "s", resultCount: 1 }));
    chrome.respond("DOM.getSearchResults", () => ({ nodeIds: [9] }));
    chrome.respond("DOM.discardSearchResults", () => ({}));
    expect(await browser.selectOption("//select[@id='region']", "europe")).toBe("europe");
    expect(chrome.called("DOM.resolveNode").at(-1)?.params).toEqual({
      nodeId: 9,
      executionContextId: 7,
    });
    expect(human().slice(1)).toEqual([
      ["Human.press", { key: "ArrowDown" }],
      ["Human.press", { key: "Enter" }],
    ]);
  });

  test("a missing option, a missing select and no choice complain", async () => {
    const { browser, chrome } = await selecting(selectState(["Asia"]));
    await expect(browser.selectOption("#region", { label: "Europe" })).rejects.toThrow(
      "'#region' has no option 'Europe'",
    );
    await expect(browser.selectOption("#region", {})).rejects.toThrow(
      /either a value or a label/,
    );
    chrome.respond("DOM.querySelector", () => ({ nodeId: 0 }));
    await expect(browser.selectOption("#region", "eu")).rejects.toThrow(
      "nothing matches '#region'",
    );
  });
});

describe("reading", () => {
  test("text, attributes, counts, html", async () => {
    const { browser, chrome } = await start();
    chrome.respond("Runtime.evaluate", () => ({
      result: { type: "object", value: ["a", "b"] },
    }));
    chrome.respond("Runtime.callFunctionOn", () => ({
      result: { type: "string", value: "hi" },
    }));
    chrome.respond("DOM.querySelector", (p) => ({
      nodeId: p.selector === "#gone" ? 0 : 5,
    }));
    expect(await browser.innerText("h1")).toBe("hi");
    expect(await browser.innerText("#gone")).toBeNull();
    expect(await browser.allInnerTexts("p")).toEqual(["a", "b"]);
    chrome.respond("DOM.getAttributes", () => ({
      attributes: ["href", "/x", "id", "a"],
    }));
    expect(await browser.getAttribute("a", "href")).toBe("/x");
    expect(await browser.getAttribute("a", "class")).toBeNull();
    expect(await browser.getAttribute("#gone", "href")).toBeNull();
    chrome.respond("DOM.querySelectorAll", () => ({ nodeIds: [1, 2, 3] }));
    expect(await browser.count("li")).toBe(3);
    chrome.respond("DOM.getOuterHTML", (p) => ({
      outerHTML: p.nodeId === 5 ? "<a></a>" : "<html></html>",
    }));
    expect(await browser.outerHtml("a")).toBe("<a></a>");
    expect(await browser.outerHtml("#gone")).toBeNull();
    expect(await browser.content()).toBe("<html></html>");
    chrome.targets.get(browser.targetId)!.title = "T";
    chrome.targets.get(browser.targetId)!.url = "https://u.test";
    expect(await browser.title()).toBe("T");
    expect(await browser.url()).toBe("https://u.test");
  });

  const readable = (chrome: FakeChrome): void => {
    chrome.respond("DOM.querySelector", (p) => ({ nodeId: p.selector === "#a" ? 5 : 6 }));
    chrome.respond("DOM.querySelectorAll", () => ({ nodeIds: [7, 8, 9] }));
    chrome.respond("Runtime.callFunctionOn", () => ({
      result: { type: "string", value: "Hello" },
    }));
    chrome.respond("DOM.getAttributes", () => ({ attributes: ["href", "/x"] }));
    chrome.respond("DOM.getOuterHTML", (p) => ({
      outerHTML: p.nodeId === 5 ? "<h1 id=a>Hello</h1>" : "<html></html>",
    }));
  };

  test("concurrent reads on one page all resolve", async () => {
    const { browser, chrome } = await start();
    readable(chrome);
    expect(
      await Promise.all([
        browser.innerText("#a"),
        browser.getAttribute("#b", "href"),
        browser.outerHtml("#a"),
        browser.count("li"),
      ]),
    ).toEqual(["Hello", "/x", "<h1 id=a>Hello</h1>", 3]);
  });

  test("DOM.getDocument is sent once per document", async () => {
    const { browser, chrome, sessionId } = await start();
    readable(chrome);
    const firstRead = ["DOM.getDocument", "DOM.querySelector", "DOM.getOuterHTML"];
    expect(await Promise.all([browser.content(), browser.count("li")])).toEqual([
      "<html></html>",
      3,
    ]);
    expect(await browser.outerHtml("#a")).toBe("<h1 id=a>Hello</h1>");
    expect(await browser.content()).toBe("<html></html>");
    expect(chrome.onSession(sessionId, "DOM.getDocument")).toHaveLength(1);

    await browser.goto("https://x.test");
    const before = chrome.onSession(sessionId).length;
    expect(await browser.outerHtml("#a")).toBe("<h1 id=a>Hello</h1>");
    expect(chrome.onSession(sessionId).slice(before)).toEqual(firstRead);
    expect(await browser.content()).toBe("<html></html>");
    expect(chrome.onSession(sessionId, "DOM.getDocument")).toHaveLength(2);

    await browser.close();
    chrome.sessions.clear();
    chrome.targets.clear();
    await browser.connect();
    const reconnected = chrome.targets.get(browser.targetId)!.sessionId;
    const setup = chrome.onSession(reconnected).length;
    expect(await browser.outerHtml("#a")).toBe("<h1 id=a>Hello</h1>");
    expect(chrome.onSession(reconnected).slice(setup)).toEqual(firstRead);
  });

  test("a lookup that races a navigation requests the new document once", async () => {
    const { browser, chrome, sessionId } = await start();
    readable(chrome);
    expect(await browser.count("li")).toBe(3);
    chrome.autoNavigate = false; // the new document's init event has not arrived
    await browser.goto("https://x.test", { waitUntil: "commit" });
    const before = chrome.onSession(sessionId).length;
    expect(await Promise.all([browser.count("li"), browser.outerHtml("#a")])).toEqual([
      3,
      "<h1 id=a>Hello</h1>",
    ]);
    expect(chrome.onSession(sessionId).slice(before)).toEqual([
      "DOM.querySelectorAll",
      "DOM.querySelector",
      "DOM.getDocument",
      "DOM.querySelectorAll",
      "DOM.querySelector",
      "DOM.getOuterHTML",
    ]);
    await browser.goto("https://y.test", { waitUntil: "commit" });
    expect(await browser.content()).toBe("<html></html>");

    chrome.respond("DOM.querySelector", () => ({
      error: { message: "Could not find node with given id" },
    }));
    const requests = chrome.onSession(sessionId, "DOM.getDocument").length;
    await expect(browser.outerHtml("#a")).rejects.toThrow(
      "DOM.querySelector '#a': the page navigated while the command ran.",
    );
    expect(chrome.onSession(sessionId, "DOM.getDocument")).toHaveLength(requests + 1);
  });

  test("a failed DOM.getDocument is sent again", async () => {
    const { browser, chrome } = await start();
    readable(chrome);
    const getDocument = chrome.responders.get("DOM.getDocument")!;
    chrome.respond("DOM.getDocument", () => ({ error: { message: "not yet" } }));
    await expect(browser.count("li")).rejects.toThrow("DOM.getDocument: not yet");
    chrome.respond("DOM.getDocument", getDocument);
    expect(await browser.count("li")).toBe(3);
  });

  test("innerText runs on the node the lookup found, and takes XPath", async () => {
    const { browser, chrome } = await start();
    chrome.respond("DOM.querySelector", () => ({ nodeId: 5 }));
    chrome.respond("Runtime.callFunctionOn", () => ({
      result: { type: "string", value: "Hello" },
    }));
    expect(await browser.innerText("h1")).toBe("Hello");
    expect(chrome.onSession(browser._sessionId).slice(-5)).toEqual([
      "DOM.getDocument",
      "DOM.querySelector",
      "Page.createIsolatedWorld",
      "DOM.resolveNode",
      "Runtime.callFunctionOn",
    ]);
    expect(chrome.called("Runtime.evaluate")).toHaveLength(0);
    expect(chrome.called("DOM.resolveNode")[0]?.params).toEqual({
      nodeId: 5,
      executionContextId: 7,
    });

    chrome.respond("DOM.performSearch", () => ({
      searchId: "s",
      resultCount: 1,
    }));
    chrome.respond("DOM.getSearchResults", () => ({ nodeIds: [9] }));
    expect(await browser.innerText("//h1")).toBe("Hello");
    expect(chrome.called("DOM.resolveNode")[1]?.params).toMatchObject({
      nodeId: 9,
    });
  });

  test("a node-scoped call remakes the world after it is gone", async () => {
    const { browser, chrome } = await start();
    let worlds = 0;
    let always = false;
    chrome.respond("DOM.querySelector", () => ({ nodeId: 5 }));
    chrome.respond("Page.createIsolatedWorld", () => ({
      executionContextId: ++worlds,
    }));
    chrome.respond("Runtime.callFunctionOn", () => ({
      result: { type: "string", value: "Hi" },
    }));
    chrome.respond("Runtime.evaluate", () => ({
      result: { type: "number", value: 2 },
    }));
    chrome.respond("DOM.resolveNode", (p) =>
      always || p.executionContextId < worlds
        ? {
            error: {
              message: "Node with given id does not belong to the document",
            },
          }
        : { object: { objectId: "O" } },
    );
    browser._worldId = undefined;
    await browser.evaluate("1 + 1");
    worlds = 2;
    expect(await browser.innerText("h1")).toBe("Hi");
    expect(worlds).toBe(3);

    always = true;
    browser._worldId = undefined;
    await expect(browser.innerText("h1")).rejects.toThrow(
      "does not belong to the document",
    );
  });

  const searching = (chrome: FakeChrome, keep: number): void => {
    chrome.respond("DOM.discardSearchResults", () => ({}));
    chrome.respond("DOM.resolveNode", (p) => ({
      object: { objectId: `O${p.nodeId}` },
    }));
    chrome.respond("Runtime.callFunctionOn", (p) => ({
      result: { type: "boolean", value: Number(p.objectId.slice(1)) === keep },
    }));
  };

  test("an XPath lookup that races a navigation searches the new document", async () => {
    const { browser, chrome, sessionId } = await start();
    chrome.respond("DOM.performSearch", (p) => ({
      searchId: "s",
      resultCount: p.query === "//h2" ? 0 : 1,
    }));
    chrome.respond("DOM.getSearchResults", () => ({ nodeIds: [5] }));
    chrome.respond("DOM.getOuterHTML", () => ({ outerHTML: "<h1>Hi</h1>" }));
    searching(chrome, 5);
    expect(await browser.outerHtml("//h1")).toBe("<h1>Hi</h1>");
    chrome.autoNavigate = false; // the new document's init event has not arrived
    await browser.goto("https://x.test", { waitUntil: "commit" });
    expect(await browser.outerHtml("//h1")).toBe("<h1>Hi</h1>");
    expect(await browser.count("//h1")).toBe(1);
    expect(chrome.onSession(sessionId, "DOM.getDocument")).toHaveLength(2);

    // a miss on a document that is still there stays a miss
    expect(await browser.outerHtml("//h2")).toBeNull();
    expect(await browser.count("//h2")).toBe(0);
    expect(chrome.onSession(sessionId, "DOM.getDocument")).toHaveLength(2);
    expect(chrome.called("DOM.performSearch").map((c) => c.params.query)).toEqual([
      "//h1",
      "//h1",
      "//h1",
      "//h1",
      "//h2",
      "//h2",
    ]);
  });

  test("an XPath goes through the search domain, not querySelector", async () => {
    const { browser, chrome } = await start();
    chrome.respond("DOM.performSearch", (p) => ({
      searchId: "s",
      resultCount: p.query === "//h2" ? 0 : 2,
    }));
    chrome.respond("DOM.getSearchResults", () => ({ nodeIds: [5, 6] }));
    chrome.respond("DOM.getBoxModel", () => ({
      model: { width: 999, height: 999, content: [0, 0, 80, 0, 80, 20, 0, 20] },
    }));
    chrome.respond("DOM.getOuterHTML", () => ({ outerHTML: "<h1>Hi</h1>" }));
    searching(chrome, 5);
    await browser.waitForSelector("//h1", { timeout: 500 });
    expect(await browser.outerHtml("xpath=//h1")).toBe("<h1>Hi</h1>");
    expect(await browser.count("..//p")).toBe(1);
    expect(await browser.outerHtml("//h2")).toBeNull();
    const methods = chrome.calls.map((c) => c.method);
    expect(methods).not.toContain("DOM.querySelector");
    expect(methods).not.toContain("DOM.querySelectorAll");
    expect(chrome.called("DOM.performSearch").map((c) => c.params.query)).toEqual([
      "//h1",
      "//h1",
      "..//p",
      "//h2",
    ]);
    expect(
      chrome
        .called("Runtime.callFunctionOn")
        .every((c) => c.params.arguments[0].value === null),
    ).toBe(true);
  });

  const missing = (chrome: FakeChrome, keep: number): void => {
    chrome.respond("DOM.querySelector", () => ({ nodeId: 0 }));
    chrome.respond("DOM.querySelectorAll", () => ({ nodeIds: [] }));
    chrome.respond("DOM.performSearch", () => ({
      searchId: "s",
      resultCount: 3,
    }));
    chrome.respond("DOM.getSearchResults", () => ({ nodeIds: [10, 20, 30] }));
    chrome.respond("DOM.getOuterHTML", () => ({
      outerHTML: "<div id=login></div>",
    }));

    chrome.respond("DOM.getBoxModel", () => ({
      model: { width: 999, height: 999, content: [4, 8, 84, 8, 84, 28, 4, 28] },
    }));
    searching(chrome, keep);
  };

  test("a light-DOM miss falls back into the shadow roots", async () => {
    const { browser, chrome } = await start();
    missing(chrome, 30);

    const before = chrome.onSession(browser._sessionId).length;
    expect(await browser.outerHtml("#login")).toBe("<div id=login></div>");
    expect(chrome.onSession(browser._sessionId).slice(before, before + 4)).toEqual([
      "DOM.getDocument",
      "DOM.querySelector",
      "DOM.performSearch",
      "DOM.getSearchResults",
    ]);
    expect(chrome.called("DOM.performSearch")[0]?.params).toEqual({
      query: "#login",
      includeUserAgentShadowDOM: false,
    });
    const checks = chrome.called("Runtime.callFunctionOn");
    expect(checks).toHaveLength(3); // every candidate is checked
    expect(checks.every((c) => c.params.arguments[0].value === "#login")).toBe(true);
    expect(chrome.called("DOM.discardSearchResults")).toHaveLength(1);
    expect(chrome.called("DOM.getOuterHTML")[0]?.params).toEqual({
      nodeId: 30,
    });
    expect(chrome.called("Page.createIsolatedWorld")).toHaveLength(1);

    expect(await browser.count("#login")).toBe(1);
    expect(await browser.boundingBox("#login")).toEqual({
      x: 4,
      y: 8,
      width: 80,
      height: 20,
    });
  });

  test("a miss that stays a miss still discards the search", async () => {
    const { browser, chrome } = await start();
    missing(chrome, 0);
    expect(await browser.outerHtml("#login")).toBeNull();
    expect(await browser.boundingBox("#login")).toBeNull();
    expect(chrome.called("DOM.discardSearchResults")).toHaveLength(2);
  });

  test("a candidate that went away is no match, not a failure", async () => {
    const { browser, chrome } = await start();
    missing(chrome, 30);
    chrome.respond("DOM.resolveNode", (p) =>
      p.nodeId === 20
        ? { error: { message: "Could not find node with given id" } }
        : { object: { objectId: `O${p.nodeId}` } },
    );
    expect(await browser.outerHtml("#login")).toBe("<div id=login></div>");
  });

  test("count pierces only after a light-DOM miss", async () => {
    const { browser, chrome } = await start();
    chrome.respond("DOM.querySelectorAll", () => ({ nodeIds: [1, 2] }));
    expect(await browser.count("li")).toBe(2);
    expect(chrome.called("DOM.performSearch")).toHaveLength(0);
  });

  test("waitForSelector, isVisible", async () => {
    const { browser, chrome } = await start();
    let present = false;
    let boxed = false;
    chrome.respond("DOM.querySelectorAll", () => ({ nodeIds: present ? [3] : [] }));
    chrome.respond("DOM.getBoxModel", () =>
      boxed ? { model: { width: 10, height: 5 } } : { error: { message: "no box" } },
    );
    expect(await browser.isVisible("#a")).toBe(false);
    await expect(browser.waitForSelector("#a", { timeout: 120 })).rejects.toThrow(
      "'#a' was not visible within 120ms",
    );
    present = true;
    await browser.waitForSelector("#a", { visible: false });
    await expect(browser.waitForSelector("#a", { timeout: 120 })).rejects.toThrow(
      BrowserTimeoutError,
    );
    boxed = true;
    await browser.waitForSelector("#a");
    expect(await browser.isVisible("#a")).toBe(true);
    chrome.respond("DOM.getBoxModel", () => ({
      model: { width: 0, height: 5 },
    }));
    expect(await browser.isVisible("#a")).toBe(false);
  });

  test.each([
    ["css", "li", [10, 20, 30]],
    ["xpath", "//li", []],
    ["shadow root", "li", []],
  ])("waitForSelector passes on any visible match: %s", async (_, selector, lightDom) => {
    const { browser, chrome } = await start();
    chrome.respond("DOM.querySelectorAll", () => ({ nodeIds: lightDom }));
    chrome.respond("DOM.performSearch", () => ({ searchId: "s", resultCount: 3 }));
    chrome.respond("DOM.getSearchResults", () => ({ nodeIds: [10, 20, 30] }));
    chrome.respond("DOM.resolveNode", () => ({ object: { objectId: "O" } }));
    chrome.respond("Runtime.callFunctionOn", () => ({ result: { value: true } }));
    // only the last match is rendered
    chrome.respond("DOM.getBoxModel", (p) =>
      p.nodeId === 30
        ? { model: { width: 10, height: 5 } }
        : { error: { message: "Could not compute box model." } },
    );
    await browser.waitForSelector(selector, { timeout: 500 });
    expect(await browser.isVisible(selector)).toBe(true);
  });

  test("waitForUrl", async () => {
    const { browser, chrome } = await start();
    const target = chrome.targets.get(browser.targetId)!;
    target.url = "https://x.test/start";
    setTimeout(() => {
      target.url = "https://x.test/?q=1";
    }, 150);
    expect(await browser.waitForUrl("?q=")).toBe("https://x.test/?q=1");
    await expect(browser.waitForUrl("nope", { timeout: 120 })).rejects.toThrow(
      "the page did not reach 'nope' within 120ms",
    );
  });
});

describe("cookies and storage", () => {
  test("cookies round trip", async () => {
    const { browser, chrome } = await start();
    chrome.respond("Network.getCookies", () => ({
      cookies: [
        { name: "a", value: "1", expires: 123, httpOnly: true },
        { name: "s", expires: -1 },
      ],
    }));
    expect(await browser.cookies()).toEqual([
      { name: "a", value: "1", expirationDate: 123, httpOnly: true },
      { name: "s", expirationDate: -1 },
    ]);
    await browser.setCookies([
      { name: "b", value: "2", expirationDate: 5, secure: undefined },
    ]);
    expect(chrome.called("Network.setCookies")[0]?.params).toEqual({
      cookies: [{ expires: 5, name: "b", value: "2", expirationDate: 5 }],
    });
    expect(cookieParam({ name: "x" })).toEqual({ name: "x" });
    await browser.clearCookies();
    expect(chrome.called("Network.clearBrowserCookies")).toHaveLength(1);
  });

  test("local and session storage", async () => {
    const { browser, chrome } = await start();
    chrome.respond("Page.getFrameTree", () => ({
      frameTree: { frame: { storageKey: "https://x.test/" } },
    }));
    chrome.respond("DOMStorage.getDOMStorageItems", () => ({
      entries: [["k", "v"]],
    }));
    expect(await browser.localStorage()).toEqual({ k: "v" });
    await browser.setSessionStorage({ a: "1", b: "2" });
    expect(chrome.called("DOMStorage.enable")).toHaveLength(1);
    expect(chrome.called("DOMStorage.getDOMStorageItems")[0]?.params).toEqual({
      storageId: { isLocalStorage: true, storageKey: "https://x.test/" },
    });
    expect(chrome.called("DOMStorage.setDOMStorageItem").map((c) => c.params)).toEqual([
      {
        storageId: { isLocalStorage: false, storageKey: "https://x.test/" },
        key: "a",
        value: "1",
      },
      {
        storageId: { isLocalStorage: false, storageKey: "https://x.test/" },
        key: "b",
        value: "2",
      },
    ]);
    chrome.respond("Page.getFrameTree", () => ({
      frameTree: { frame: { securityOrigin: "https://o.test" } },
    }));
    await browser.sessionStorage();
    expect(chrome.called("DOMStorage.getDOMStorageItems")[1]?.params).toEqual({
      storageId: { isLocalStorage: false, securityOrigin: "https://o.test" },
    });
  });
});

describe("screenshot", () => {
  test("viewport, element and full page", async () => {
    const { browser, chrome } = await start();
    const png = Buffer.from([137, 80, 78, 71]).toString("base64");
    chrome.respond("Page.captureScreenshot", () => ({ data: png }));
    chrome.respond("DOM.querySelector", () => ({ nodeId: 4 }));
    chrome.respond("DOM.getBoxModel", () => ({
      model: { content: [10, 20, 110, 20, 110, 70, 10, 70] },
    }));
    chrome.respond("Page.getLayoutMetrics", () => ({
      cssContentSize: { width: 16001252, height: 3000 },
      cssLayoutViewport: { clientWidth: 1425, clientHeight: 825 },
      cssVisualViewport: { pageX: 5, pageY: 100 },
    }));
    expect([...(await browser.screenshot())]).toEqual([137, 80, 78, 71]);
    await browser.screenshot({ format: "jpeg", quality: 50 });
    await browser.screenshot({ format: "png", quality: 50 });
    await browser.screenshot({ selector: "#el" });
    await browser.screenshot({ fullPage: true, format: "webp" });
    expect(chrome.called("Page.captureScreenshot").map((c) => c.params)).toEqual([
      { format: "png", captureBeyondViewport: false },
      { format: "jpeg", captureBeyondViewport: false, quality: 50 },
      { format: "png", captureBeyondViewport: false },
      {
        format: "png",
        captureBeyondViewport: false,
        clip: { x: 15, y: 120, width: 100, height: 50, scale: 1 },
      },
      {
        format: "webp",
        captureBeyondViewport: true,
        clip: { x: 0, y: 0, width: 1425, height: 3000, scale: 1 },
      },
    ]);
    expect(chrome.called("DOM.scrollIntoViewIfNeeded")[0]?.params).toEqual({
      nodeId: 4,
    });
    chrome.respond("DOM.getBoxModel", () => ({
      model: { content: [10, 20, 110, 20, 110, 920, 10, 920] },
    }));
    await browser.screenshot({ selector: "#tall" });
    expect(chrome.called("Page.captureScreenshot").at(-1)?.params).toEqual({
      format: "png",
      captureBeyondViewport: true,
      clip: { x: 15, y: 120, width: 100, height: 900, scale: 1 },
    });
    chrome.respond("DOM.querySelector", () => ({ nodeId: 0 }));
    await expect(browser.screenshot({ selector: "#gone" })).rejects.toThrow(
      "nothing matches '#gone'",
    );
  });
});

describe("dialogs", () => {
  test("default answers, handlers and the delay", async () => {
    vi.useFakeTimers();
    const { browser, chrome, sessionId } = await start();
    chrome.dialog(sessionId, "alert", "hi");
    chrome.dialog(sessionId, "beforeunload");
    browser.onDialog = (kind, message) =>
      kind === "prompt" ? `answer to ${message}` : true;
    chrome.dialog(sessionId, "prompt", "name?");
    chrome.dialog(sessionId, "confirm");
    browser.onDialog = () => {
      throw new Error("broken handler");
    };
    chrome.dialog(sessionId, "confirm");
    expect(chrome.called("Page.handleJavaScriptDialog")).toHaveLength(0);
    await vi.advanceTimersByTimeAsync(599);
    expect(chrome.called("Page.handleJavaScriptDialog")).toHaveLength(0);
    await vi.advanceTimersByTimeAsync(900);
    const answers = chrome.called("Page.handleJavaScriptDialog").map((c) => c.params);
    expect(answers).toHaveLength(5); // answered in a random order
    expect(answers).toEqual(
      expect.arrayContaining([
        { accept: false },
        { accept: true },
        { accept: true, promptText: "answer to name?" },
      ]),
    );
    expect(answers.filter((a) => a.accept === false)).toHaveLength(2);
  });

  test("the browser's handler backs a page's", async () => {
    vi.useFakeTimers();
    const { browser, chrome } = await start();
    const page = await browser.newPage();
    browser.onDialog = () => false;
    page.onDialog = () => true;
    chrome.dialog(page._sessionId, "confirm");
    page.onDialog = null;
    chrome.dialog(page._sessionId, "confirm");
    await vi.advanceTimersByTimeAsync(1500);
    const answers = chrome
      .called("Page.handleJavaScriptDialog")
      .map((c) => [c.sessionId, c.params.accept] as const);
    expect(answers.map((a) => a[0])).toEqual([page._sessionId, page._sessionId]);
    expect(answers.map((a) => a[1]).sort()).toEqual([false, true]);
  });
});

describe("network capture", () => {
  test("records matching responses with their bodies", async () => {
    const { browser, chrome, sessionId } = await start();
    await expect(browser.waitForResponse("/api")).rejects.toThrow(
      /captureResponses\(\) before/,
    );
    await expect(browser.captureResponses()).rejects.toThrow(/at least one/);
    await browser.captureResponses("/api/", "/graphql");
    await browser.captureResponses("/more");
    expect(chrome.called("Network.enable")).toHaveLength(1);
    chrome.respond("Network.getResponseBody", (p) =>
      p.requestId === "R1"
        ? { body: JSON.stringify({ ok: 1 }), base64Encoded: false }
        : { body: Buffer.from("raw").toString("base64"), base64Encoded: true },
    );
    chrome.event(
      "Network.responseReceived",
      {
        requestId: "R1",
        response: { url: "https://x/api/a", status: 200, headers: { h: "1" } },
      },
      sessionId,
    );
    chrome.event(
      "Network.responseReceived",
      { requestId: "R2", response: { url: "https://x/other", status: 200 } },
      sessionId,
    );
    chrome.event(
      "Network.responseReceived",
      { requestId: "R3", response: { url: "https://x/graphql", status: 201 } },
      sessionId,
    );
    chrome.event("Network.loadingFinished", { requestId: "R2" }, sessionId);
    chrome.event("Network.loadingFinished", { requestId: "R1" }, sessionId);
    const first = await browser.waitForResponse("/api/");
    expect(first).toBeInstanceOf(CapturedResponse);
    expect(first.status).toBe(200);
    expect(first.headers).toEqual({ h: "1" });
    expect(first.json()).toEqual({ ok: 1 });
    chrome.event("Network.loadingFinished", { requestId: "R3" }, sessionId);
    expect((await browser.waitForResponse("graphql")).text).toBe("raw");
    expect(browser.responses.map((r) => r.url)).toEqual([
      "https://x/api/a",
      "https://x/graphql",
    ]);
    await expect(browser.waitForResponse("/never", { timeout: 120 })).rejects.toThrow(
      "no response matching '/never' within 120ms",
    );
    await browser.stopCapturing();
    await browser.stopCapturing();
    expect(chrome.called("Network.disable")).not.toHaveLength(0);
    expect(browser.responses).toEqual([]);
  });

  test("a body that cannot be read leaves an empty one", async () => {
    const { browser, chrome, sessionId } = await start();
    await browser.captureResponses("/x");
    chrome.respond("Network.getResponseBody", () => ({
      error: { message: "No data" },
    }));
    chrome.event(
      "Network.responseReceived",
      { requestId: "R1", response: { url: "/x", status: 204 } },
      sessionId,
    );
    chrome.event("Network.loadingFinished", { requestId: "R1" }, sessionId);
    const got = await browser.waitForResponse("/x");
    expect(got.body).toHaveLength(0);
    expect(got.text).toBe("");
  });

  test("a closed page stops capturing without throwing", async () => {
    const { browser, chrome } = await start();
    const page = await browser.newPage();
    await page.captureResponses("/api/");
    chrome.detach(page._sessionId);
    await page.stopCapturing();
    await expect(page.waitForResponse("/api/")).rejects.toThrow(/captureResponses/);
  });

  test("a capture whose enable timed out is still stopped", async () => {
    const { browser, chrome } = await start({ commandTimeout: 50 });
    chrome.hangs.add("Network.enable");
    await expect(browser.captureResponses("/api/")).rejects.toThrow(BrowserTimeoutError);
    await browser.stopCapturing();
    expect(chrome.called("Network.disable")).not.toHaveLength(0);
  });
});

describe("errors", () => {
  test("a closed page refuses commands and ends waits", async () => {
    const { browser, chrome, sessionId } = await start();
    const page = await browser.newPage();
    const wait = page.waitForUrl("never", { timeout: 5000 });
    chrome.detach(page._sessionId);
    await expect(wait).rejects.toBeInstanceOf(PageClosedError);
    expect(page.closed).toBe(true);
    await expect(page.title()).rejects.toThrow("page is closed");
    await page.close(); // a no-op now
    expect(browser.pages).toHaveLength(1);
    const nav = browser.goto("https://x.test", { timeout: 5000 });
    chrome.autoNavigate = false;
    await settle();
    chrome.detach(sessionId);
    await expect(nav).rejects.toThrow("page closed");
  });

  test("CDP errors name the command and the selector", async () => {
    const { browser, chrome } = await start();
    chrome.respond("Human.click", () => ({
      error: { message: "Could not find node with given id" },
    }));
    await expect(browser.click("#x")).rejects.toThrow(
      "Human.click '#x': the page navigated while the command ran.",
    );
    chrome.respond("Human.type", () => ({
      error: { message: "boom", code: -1 },
    }));
    const err = await browser.keyboard.type("x").catch((e) => e);
    expect(err).toBeInstanceOf(CDPError);
    expect(err.message).toBe("Human.type: boom");
    expect(err.code).toBe(-1);
  });

  test("a command that never answers times out", async () => {
    const { browser, chrome } = await start({ commandTimeout: 100 });
    chrome.respond("Page.bringToFront", () => {
      throw new Error("swallowed");
    });
    chrome.responders.set("Page.bringToFront", () => new Promise(() => {}) as never);
    const socket = chrome.socket!;
    const original = socket.onSend;
    socket.onSend = (message) => {
      if (message.method !== "Page.bringToFront") original?.(message);
    };
    await expect(browser.bringToFront()).rejects.toThrow(
      "Page.bringToFront did not answer within 100ms",
    );
  });
});

describe("passChallenge", () => {
  test("sends Captcha.solve with challengeOnly and maps each reply", async () => {
    const { browser, chrome } = await start();
    chrome.respond("Captcha.solve", () => ({
      status: "success",
      type: "turnstile",
      usage: { cost_usd: 0.0021 },
      challenge: "solved",
      antibot: "cloudflare",
      reason: null,
    }));
    expect(await browser.passChallenge()).toEqual({
      status: "solved",
      antibot: "cloudflare",
      reason: null,
      costUsd: 0.0021,
    });
    expect(chrome.calls.at(-1)?.params).toEqual({ challengeOnly: true });

    chrome.respond("Captcha.solve", () => ({
      challenge: "not_solved",
      antibot: "datadome",
      reason: "no_solver",
    }));
    expect(await browser.passChallenge({ timeout: 20_000, solve: false })).toEqual({
      status: "not_solved",
      antibot: "datadome",
      reason: "no_solver",
      costUsd: null,
    });
    expect(chrome.calls.at(-1)?.params).toEqual({
      challengeOnly: true,
      timeout: 20_000,
      solve: false,
    });

    for (const challenge of ["none", "passed", "blocked"]) {
      chrome.respond("Captcha.solve", () => ({ challenge, antibot: null, reason: null }));
      expect(await browser.passChallenge()).toEqual({
        status: challenge,
        antibot: null,
        reason: null,
        costUsd: null,
      });
    }
  });

  test.each([
    ["a timeout above commandTimeout still gets its reply", { timeout: 200 }],
    ["without a timeout it still outlasts a short commandTimeout", {}],
  ])("%s", async (_name, options) => {
    const { browser, chrome } = await start({ commandTimeout: 20 });
    chrome.hangs.add("Captcha.solve");
    const result = browser.passChallenge(options);
    await sleep(60);
    const call = chrome.calls.at(-1)!;
    chrome.socket?.message({
      id: call.id,
      sessionId: call.sessionId,
      result: { challenge: "passed" },
    });
    expect((await result).status).toBe("passed");
  });

  test("the reply may come up to 10 s after the timeout", async () => {
    const { browser, chrome } = await start({ commandTimeout: 20 });
    chrome.hangs.add("Captcha.solve");
    vi.useFakeTimers();
    const failed = expect(browser.passChallenge({ timeout: 1000 })).rejects.toThrow(
      "within 11000ms",
    );
    await vi.advanceTimersByTimeAsync(11_000);
    await failed;
  });

  test("typing a long text outlasts a short commandTimeout", async () => {
    const { browser, chrome } = await start({ commandTimeout: 20 });
    chrome.hangs.add("Human.type");
    const typed = browser.keyboard.type("x".repeat(300));
    await sleep(60);
    const call = chrome.calls.at(-1)!;
    chrome.socket?.message({ id: call.id, sessionId: call.sessionId, result: {} });
    await typed;
  });
});

test("NavWaiter bookkeeping", () => {
  const waiter = new NavWaiter("load");
  waiter.observe("init", "L1");
  waiter.observe("load", "L1");
  waiter.observe("init", "L2");
  expect(waiter.follow("L1")).toBe(false); // replaced by L2, which has not loaded
  expect(waiter.loaderId).toBe("L2");
  waiter.observe("load", "L2");
  expect(waiter.done.isSet).toBe(true);
  const fresh = new NavWaiter("load");
  expect(fresh.followNewest()).toBe(false);
  fresh.observe("init", "L3");
  fresh.observe("load", "L3");
  expect(fresh.done.isSet).toBe(true);
  fresh.observe("init", "");
  fresh.fail("x");
  expect(fresh.error).toBe("x");
});

describe("waits", () => {
  test("a wait on the SDK's own state wakes on the event, not on the next tick", async () => {
    vi.useFakeTimers();
    const { browser, chrome, sessionId } = await start();
    chrome.autoNavigate = false;
    await browser.goto("https://x.test", { waitUntil: "commit" });
    const load = browser.waitForLoadState("load", { timeout: 10_000 });
    chrome.lifecycle(sessionId, "L1", ["init", "load"]);
    await vi.advanceTimersByTimeAsync(1); // well under POLL_INTERVAL
    await expect(load).resolves.toBeUndefined();

    const opened = browser.waitForPage(Promise.resolve(), { timeout: 10_000 });
    chrome.attachPage("POP", { url: "https://x.test/pop" });
    await vi.advanceTimersByTimeAsync(1);
    expect((await opened).targetId).toBe("POP");
  });

  test("a poll on page state ends on its deadline, not on the next tick", async () => {
    vi.useFakeTimers();
    const { browser } = await start();
    const failed = browser.waitForSelector("#never", { timeout: 50 }).catch((e) => e);
    await vi.advanceTimersByTimeAsync(60);
    expect(await failed).toBeInstanceOf(BrowserTimeoutError);
  });
});
