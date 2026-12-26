import { describe, expect, test } from "vitest";
import { BadRequestError, ValidationError } from "../src/errors.js";
import { ProxyCycle, ProxyRandom } from "../src/proxy.js";
import type { ProxyLike, ProxyOptions } from "../src/types.js";
import { ok, testClient } from "./helpers.js";

const session = { internal_uuid: "s1", ws_url: "ws://x" };

describe("start", () => {
  test("one-time posts the options and the resolved proxy", async () => {
    const { client, requests } = testClient([ok(session)]);
    const got = await client.profiles.startOneTime({
      proxy: new ProxyCycle(["http://a"]),
      fingerprint: { os: "win", cpu: undefined },
      browser_settings: { inactive_kill_timeout: 60 },
      extensions: ["e1"],
    });
    expect(got).toEqual(session);
    expect(requests[0]?.method).toBe("POST");
    expect(requests[0]?.path).toBe("/profiles/one_time");
    expect(requests[0]?.body).toEqual({
      proxy: "http://a",
      fingerprint: { os: "win" },
      browser_settings: { inactive_kill_timeout: 60 },
      extensions: ["e1"],
    });
  });

  test("an async factory and a null proxy", async () => {
    const { client, requests } = testClient([ok(session), ok(session)]);
    await client.profiles.startOneTime({ proxy: async () => ({ country: "de" }) });
    expect(requests[0]?.body).toEqual({ proxy: { country: "de" } });
    await client.profiles.startOneTime({ proxy: null });
    expect(requests[1]?.body).toEqual({});
  });

  test("a typo never leaves the process", async () => {
    const { client, requests } = testClient([ok(session)]);
    await expect(
      client.profiles.startOneTime({ proxi: "http://a" } as never),
    ).rejects.toThrow(/Unrecognized key: "proxi"/);
    await expect(
      client.profiles.startOneTime({ extensions: ["1", "2", "3", "4", "5", "6"] }),
    ).rejects.toThrow(/<=5 items/);
    await expect(
      client.profiles.startOneTime({ proxy: { type: "gold" } as never }),
    ).rejects.toThrow(/Invalid option.*\n.*proxy\.type/);
    await expect(
      client.profiles.startOneTime({ proxy: () => 42 as never }),
    ).rejects.toThrow(ValidationError);
    expect(requests).toHaveLength(0);
  });

  test.each<ProxyLike>([
    { type: "datacenter", country: "DE" },
    { type: "datacenter", country: "DE", keep_ip: false },
    { type: "residential", country: "us", region: "il", city: "chicago" },
    { type: "mobile", country: "us", asn: 7018 },
    { type: "residential", pool: "westeurope" },
    { country: "de" },
    { type: "mobile", unique_ip: true },
    { country: "us", session_minutes: 10 },
    "socks5://u:p@h:1080",
  ])("a browser start sends %j as written", async (proxy) => {
    const { client, requests } = testClient([ok(session)]);
    await client.profiles.startOneTime({ proxy });
    expect(requests[0]?.body).toEqual({ proxy });
  });

  test.each([ProxyCycle, ProxyRandom])(
    "%o hands ProxyOptions objects to the start",
    async (Source) => {
      const { client, requests } = testClient([ok(session), ok(session)]);
      await client.profiles.startOneTime({
        proxy: new Source([{ type: "mobile", country: "fr" }]),
      });
      await client.profiles.start("p1", {
        proxy: new Source([{ type: "datacenter", country: "fr" }]),
      });
      expect(requests.map((r) => r.body)).toEqual([
        { proxy: { type: "mobile", country: "fr" } },
        { proxy: { type: "datacenter", country: "fr" } },
      ]);
    },
  );

  test("a profile start rejects one-time-only options", async () => {
    const { client, requests } = testClient([ok(session), ok(session)]);
    await expect(
      client.profiles.start("p1", { fingerprint: { os: "win" } }),
    ).rejects.toThrow(/fingerprint applies to one-time/);
    await expect(client.profiles.start("p1", { cookies: "x" })).rejects.toThrow(
      /cookies applies/,
    );
    await client.profiles.start("p1", { fingerprint: undefined, cookies: null as never });
    expect(requests[0]?.body).toEqual({}); // unset ones are fine
    await client.profiles.start("p 1", { proxy: "http://a", enable_chromedriver: true });
    expect(requests[1]?.path).toBe("/profiles/p%201/start");
    expect(requests[1]?.body).toEqual({ proxy: "http://a", enable_chromedriver: true });
  });
});

test("stop accepts a session or an id and parses an empty reply", async () => {
  const { client, requests } = testClient([ok({ uuid: "p" }), ok(null)]);
  expect(await client.profiles.stop(session)).toEqual({ uuid: "p" });
  expect(await client.profiles.stop("s2")).toBeNull();
  expect(requests.map((r) => r.path)).toEqual(["/profiles/s1/stop", "/profiles/s2/stop"]);
  await expect(client.profiles.stop("")).rejects.toThrow(/different endpoint/);
});

test("stopAll and listActive", async () => {
  const { client, requests } = testClient([ok({ stopped: ["a"], failed: [] }), ok(null)]);
  expect(await client.profiles.stopAll()).toEqual({ stopped: ["a"], failed: [] });
  expect(await client.profiles.listActive()).toEqual([]);
  expect(requests[0]?.method).toBe("POST");
  expect(requests[0]?.path).toBe("/profiles/stop");
  expect(requests[1]?.path).toBe("/profiles/active");
});

test("create resolves the proxy and drops empty fields", async () => {
  const { client, requests } = testClient([ok({ uuid: "p" })]);
  await client.profiles.create({
    title: "t",
    fingerprint: { os: "mac", os_arch: "arm", noise: null, cpu: undefined }, // as get() returns it
    proxy: { type: "residential", country: "us", keep_ip: true },
    storage_options: { cookies: true },
  });
  expect(requests[0]?.body).toEqual({
    title: "t",
    fingerprint: { os: "mac", os_arch: "arm" },
    proxy: { type: "residential", country: "us", keep_ip: true },
    storage_options: { cookies: true },
  });
});

describe("update", () => {
  test("sends explicit nulls and strips immutable fingerprint fields", async () => {
    const { client, requests } = testClient([ok({ uuid: "p" })]);
    await client.profiles.update("p", {
      title: "new",
      description: null,
      proxy: null,
      fingerprint: { os: "win", os_version: "11", cpu: 4, ram: undefined },
    });
    expect(requests[0]?.method).toBe("PATCH");
    expect(requests[0]?.path).toBe("/profiles/p");
    expect(requests[0]?.body).toEqual({
      title: "new",
      description: null,
      proxy: null,
      fingerprint: { cpu: 4 },
    });
  });

  test("resolves a proxy source and rejects a typo", async () => {
    const { client, requests } = testClient([
      ok({ uuid: "p" }),
      ok({ uuid: "p" }),
      ok({ uuid: "p" }),
    ]);
    await client.profiles.update("p", { proxy: new ProxyCycle(["http://a"]) });
    expect(requests[0]?.body).toEqual({ proxy: "http://a" });
    await client.profiles.update("p", { proxy: () => null }); // a null pick clears it
    expect(requests[1]?.body).toEqual({ proxy: null });
    await client.profiles.update("p", { proxy: { type: "datacenter", country: "us" } });
    expect(requests[2]?.body).toEqual({ proxy: { type: "datacenter", country: "us" } });
    await expect(client.profiles.update("p", { titel: "x" } as never)).rejects.toThrow(
      /titel/,
    );
    // a null value used to slip the key past the parse and back onto the wire
    await expect(
      client.profiles.update("p", { descriptoin: null } as never),
    ).rejects.toThrow(/descriptoin/);
    await expect(client.profiles.update("p", { title: null } as never)).rejects.toThrow(
      /title/,
    );
  });
});

test("get, delete, deleteMany", async () => {
  const partial = {
    status: 400,
    json: {
      success: false,
      msg: "some active",
      data: { deleted_uuids: ["a"], active_uuids: ["b"] },
    },
  };
  const { client, requests } = testClient([
    ok({ uuid: "p" }),
    ok({ uuid: "p" }),
    partial,
    { status: 400, json: { msg: "bad" } },
  ]);
  expect(await client.profiles.get("p")).toEqual({ uuid: "p" });
  expect(await client.profiles.delete("p")).toEqual({ uuid: "p" });
  expect(await client.profiles.deleteMany(["a", "b"])).toEqual({
    deleted_uuids: ["a"],
    active_uuids: ["b"],
  });
  expect(requests[2]?.method).toBe("DELETE");
  expect(requests[2]?.body).toEqual({ uuids: ["a", "b"] });
  await expect(client.profiles.deleteMany(["c"])).rejects.toBeInstanceOf(BadRequestError);
});

describe("listing", () => {
  test("listPage passes only the given params", async () => {
    const { client, requests } = testClient([ok([{ uuid: "a" }]), ok(null)]);
    expect(await client.profiles.listPage({ page: 2, ordering: "-title" })).toEqual([
      { uuid: "a" },
    ]);
    expect(requests[0]?.path).toBe("/profiles?page=2&ordering=-title");
    expect(await client.profiles.listPage()).toEqual([]);
    expect(requests[1]?.path).toBe("/profiles");
    await expect(client.profiles.listPage({ page_length: 2 } as never)).rejects.toThrow(
      /page_length/,
    );
  });

  test("iterAll walks pages until a short one and clamps page_len", async () => {
    const { client, requests } = testClient([
      ok([{ uuid: "a" }, { uuid: "b" }]),
      ok([{ uuid: "c" }]),
    ]);
    const seen: string[] = [];
    for await (const profile of client.profiles.iterAll({ page_len: 2 }))
      seen.push(profile.uuid);
    expect(seen).toEqual(["a", "b", "c"]);
    expect(requests.map((r) => r.path)).toEqual([
      "/profiles?page=0&page_len=2&ordering=created",
      "/profiles?page=1&page_len=2&ordering=created",
    ]);
    const { client: c2, requests: r2 } = testClient([ok([])]);
    for await (const _ of c2.profiles.iterAll({ page_len: 500, ordering: "-active" }))
      void _;
    expect(r2[0]?.path).toBe("/profiles?page=0&page_len=100&ordering=-active");
  });
});

describe("cookies", () => {
  test("export json and netscape", async () => {
    const cookies = [{ name: "a", value: "1", domain: "x.test" }];
    const { client, requests } = testClient([
      ok({ cookies }),
      ok({ cookies: "# Netscape\n" }),
      ok({}),
    ]);
    expect(await client.profiles.exportCookies("p")).toEqual(cookies);
    expect(requests[0]?.path).toBe("/profiles/p/cookies?export_format=json");
    expect(await client.profiles.exportCookies("p", { export_format: "netscape" })).toBe(
      "# Netscape\n",
    );
    expect(await client.profiles.exportCookies("p")).toEqual([]);
  });

  test("import serialises models and passes text through", async () => {
    const { client, requests } = testClient([ok(null), ok(null)]);
    await client.profiles.importCookies("p", [
      { name: "a", value: "1", httpOnly: undefined },
    ]);
    expect(requests[0]?.body).toEqual({ cookies: '[{"name":"a","value":"1"}]' });
    await client.profiles.importCookies("p", "# text");
    expect(requests[1]?.body).toEqual({ cookies: "# text" });
  });
});

test("scrape validates, posts and uses the long timeout", async () => {
  const { client, requests } = testClient([ok({ url: "https://x", status: 200 })]);
  const got = await client.profiles.scrape(session, "https://x", {
    screenshot: true,
    wait: 5,
  });
  expect(got.status).toBe(200);
  expect(requests[0]?.path).toBe("/profiles/s1/scrape");
  expect(requests[0]?.body).toEqual({ url: "https://x", screenshot: true, wait: 5 });
  await expect(client.profiles.scrape("s1", "https://x", { wait: 61 })).rejects.toThrow(
    ValidationError,
  );
});

test("client.scrape posts one object to /scrape", async () => {
  const data = {
    url: "https://x",
    final_url: "https://x/en",
    title: "X",
    markdown: "# X",
    challenge: {
      kind: "challenge_page",
      captcha: "turnstile",
      solved: true,
      cost: "0.002",
    },
  };
  const { client, requests } = testClient([ok(data)]);
  const got = await client.scrape("https://x", {
    formats: ["markdown", "links"],
    screenshot_options: { full_page: false, format: "jpeg" },
    actions: [
      { type: "click", selector: "#more" },
      { type: "wait", ms: 500 },
    ],
    auto_captcha_solve: false,
    block_resources: [],
  });
  expect(got).toEqual(data);
  expect(requests[0]?.method).toBe("POST");
  expect(requests[0]?.path).toBe("/scrape");
  expect(requests[0]?.body).toEqual({
    url: "https://x",
    formats: ["markdown", "links"],
    screenshot_options: { full_page: false, format: "jpeg" },
    actions: [
      { type: "click", selector: "#more" },
      { type: "wait", ms: 500 },
    ],
    auto_captcha_solve: false,
    block_resources: [], // [] blocks nothing; absent is the server default
  });
});

test("client.scrape sends a proxy, retry and the browser choice", async () => {
  const data = { content: "", proxy: { type: "residential", country: "DE" } };
  const { client, requests } = testClient([ok(data), ok(data)]);
  const got = await client.scrape("https://x", {
    proxy: { type: "residential", country: "DE" },
    retry: false,
  });
  await client.scrape("https://x", { proxy: { country: "DE" }, new_browser: true });
  expect(got.proxy).toEqual({ type: "residential", country: "DE" });
  expect(requests[0]?.body).toEqual({
    url: "https://x",
    proxy: { type: "residential", country: "DE" },
    retry: false,
  });
  expect(requests[1]?.body).toEqual({
    url: "https://x",
    proxy: { country: "DE" },
    new_browser: true,
  });
});

test("client.scrape with keep_browser returns the session of its browser", async () => {
  const kept = { internal_uuid: "s9", ws_url: "wss://x/proxy/s9" };
  const { client, requests } = testClient([ok({ status: 200, session: kept })]);
  const got = await client.scrape("https://x", {
    keep_browser: true,
    inactive_kill_timeout: 300,
  });
  expect(got.session).toEqual(kept);
  expect(requests[0]?.body).toEqual({
    url: "https://x",
    keep_browser: true,
    inactive_kill_timeout: 300,
  });
  await expect(
    client.scrape("https://x", { keep_browser: true, inactive_kill_timeout: 0 }),
  ).rejects.toThrow(ValidationError);
});

test("the cookies of a scrape come as Cookie objects a session takes", async () => {
  const { client, requests } = testClient([
    ok({ cookies: [{ name: "a", value: "1", expires: 123.5 }] }),
    ok({ internal_uuid: "s1", ws_url: "ws://x" }),
  ]);
  const { cookies } = await client.scrape("https://x", { formats: ["cookies"] });
  expect(cookies).toEqual([{ name: "a", value: "1", expirationDate: 123.5 }]);
  await client.profiles.startOneTime({ cookies: cookies ?? [] });
  expect(requests[1]?.body).toEqual({ cookies });
});

test("an aborted start sends nothing", async () => {
  const { client, requests } = testClient([]);
  const signal = AbortSignal.abort(new Error("stop"));
  await expect(client.profiles.startOneTime({}, { signal })).rejects.toThrow("stop");
  await expect(client.profiles.start("p", {}, { signal })).rejects.toThrow("stop");
  expect(requests).toHaveLength(0);
});

test("client.scrape sends the proxy as it is", async () => {
  const { client, requests } = testClient([ok({}), ok({}), ok({}), ok({})]);
  const proxies = [
    { type: "datacenter", country: "DE" },
    {
      type: "residential",
      country: "US",
      region: "california",
      city: "los angeles",
      asn: 7018,
    },
    { pool: "westeurope" },
    { type: "mobile", lat: 48.85, lon: 2.35 },
  ] as const;
  for (const proxy of proxies) await client.scrape("https://x", { proxy });
  expect(requests.map((r) => r.body)).toEqual(
    proxies.map((proxy) => ({ url: "https://x", proxy })),
  );
});

test("client.scrape leaves out a session option that is false", async () => {
  const { client, requests } = testClient([ok({}), ok({})]);
  const proxies: [ProxyOptions, unknown][] = [
    [
      { type: "datacenter", country: "DE", keep_ip: false },
      { type: "datacenter", country: "DE" },
    ],
    [{ country: "DE", unique_ip: false, keep_asn: false }, { country: "DE" }],
  ];
  for (const [proxy] of proxies) await client.scrape("https://x", { proxy });
  expect(requests.map((r) => r.body)).toEqual(
    proxies.map(([, sent]) => ({ url: "https://x", proxy: sent })),
  );
});

test.each([
  { session_minutes: 10 },
  { unique_ip: true },
  { keep_asn: true },
  { keep_ip: true },
])("a scrape refuses the proxy session option %j", async (option) => {
  const { client, requests } = testClient([]);
  const name = Object.keys(option)[0];
  await expect(
    client.scrape("https://x", {
      proxy: { type: "residential", country: "US", ...option },
    }),
  ).rejects.toThrow(`${name} applies to a browser start only`);
  expect(requests).toHaveLength(0);
});

test("cookies go only to a scrape in your own session", async () => {
  const { client, requests } = testClient([ok({ content: "" })]);
  // @ts-expect-error the Scraping API takes no cookies
  await expect(client.scrape("u", { cookies: "a=b" })).rejects.toThrow(/"cookies"/);
  const scrapingApiOnly = [
    { proxy: { type: "mobile" } },
    { retry: false },
    { new_browser: true },
    { keep_browser: true },
  ];
  for (const option of scrapingApiOnly) {
    await expect(
      client.profiles.scrape(session, "https://x", option as never),
    ).rejects.toThrow(`"${Object.keys(option)[0]}"`);
  }
  await client.profiles.scrape(session, "https://x", { cookies: "a=b" });
  expect(requests).toHaveLength(1);
  expect(requests[0]?.body).toEqual({ url: "https://x", cookies: "a=b" });
});

test("a failed scrape carries its code and the page it was left on", async () => {
  const body = {
    success: false,
    msg: "Timeout during waiting for selector",
    data: { content: "<p>half</p>" },
    code: "selector_timeout",
  };
  const { client } = testClient([{ status: 400, json: body }]);
  const err = await client.scrape("https://x", { wait_for: "#late" }).catch((e) => e);
  expect(err).toBeInstanceOf(BadRequestError);
  expect(err.code).toBe("selector_timeout");
  expect(err.body.data.content).toBe("<p>half</p>");
});
