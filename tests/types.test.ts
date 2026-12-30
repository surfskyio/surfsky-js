import { describe, expect, test } from "vitest";
import {
  APIConnectionError,
  APIError,
  APITimeoutError,
  BrowserTimeoutError,
  CDPError,
  ConfigurationError,
  NotFoundError,
  PageClosedError,
  RateLimitError,
  SurfskyError,
  ValidationError,
} from "../src/errors.js";
import type { Fingerprint, StorageOptions } from "../src/types.js";
import {
  parseOneTimeStartRequest,
  parseProfileCreateRequest,
  parseProfileStartRequest,
  parseProfileUpdateRequest,
  parseProxyLike,
  parseScrapeRequest,
} from "../src/types.js";

describe("errors", () => {
  test("hierarchy and names", () => {
    const err = new NotFoundError("GET /x: nope", {
      statusCode: 404,
      body: { code: "gone" },
    });
    expect(err).toBeInstanceOf(APIError);
    expect(err).toBeInstanceOf(SurfskyError);
    expect(err).toBeInstanceOf(Error);
    expect(err.name).toBe("NotFoundError");
    expect(err.code).toBe("gone");
    expect(String(err)).toBe("[404] GET /x: nope");
    expect(new ConfigurationError("x").name).toBe("ConfigurationError");
    expect(new APITimeoutError("t")).toBeInstanceOf(APIConnectionError);
    expect(String(new APITimeoutError("t"))).toBe("t");
    expect(new CDPError("c", { code: -32000 }).code).toBe(-32000);
    expect(new BrowserTimeoutError("b")).toBeInstanceOf(SurfskyError);
    expect(new PageClosedError("p")).toBeInstanceOf(SurfskyError);
  });

  test("retryAfter and cause", () => {
    const cause = new Error("boom");
    const err = new RateLimitError("r", { retryAfter: 1500, cause });
    expect(err.retryAfter).toBe(1500);
    expect(err.cause).toBe(cause);
  });
});

describe("proxies", () => {
  test("accepts urls and ProxyOptions objects", () => {
    expect(parseProxyLike("http://u:p@h:1")).toBe("http://u:p@h:1");
    expect(parseProxyLike({ type: "datacenter", country: "us" })).toEqual({
      type: "datacenter",
      country: "us",
    });
    expect(
      parseProxyLike({ type: "residential", country: "us", region: "ny", city: "nyc" }),
    ).toEqual({
      type: "residential",
      country: "us",
      region: "ny",
      city: "nyc",
    });
    expect(parseProxyLike({ lat: 1, lon: 2 })).toEqual({ lat: 1, lon: 2 });
    expect(parseProxyLike({ pool: "europe", type: "mobile" })).toEqual({
      pool: "europe",
      type: "mobile",
    });
  });

  test("rejects mixed modes and dangling parts, with the field named", () => {
    expect(() => parseProxyLike({ pool: "europe", country: "us" })).toThrow(/3 separate/);
    expect(() => parseProxyLike({ lat: 1 })).toThrow(/sent together/);
    expect(() => parseProxyLike({ region: "ny" })).toThrow(/requires country/);
    expect(() => parseProxyLike({ country: "us", city: "nyc" })).toThrow(
      /requires region/,
    );
    expect(() => parseProxyLike({ asn: 1 })).toThrow(/requires country/);
    expect(() => parseProxyLike({ country: "us", asn: 0 })).toThrow(/asn/);
    expect(() => parseProxyLike({ lat: 91, lon: 0 })).toThrow(/lat/);
    expect(() => parseProxyLike({ session_minutes: 0 })).toThrow(/session_minutes/);
  });

  test.each([
    { region: "ny" },
    { city: "nyc" },
    { asn: 7018 },
    { pool: "europe" },
    { lat: 1, lon: 2 },
    { session_minutes: 10 },
    { unique_ip: true },
    { keep_asn: true },
    { keep_ip: true },
  ])("a datacenter proxy takes country only, not %j", (where) => {
    expect(() => parseProxyLike({ type: "datacenter", ...where })).toThrow(
      /^proxy: ✖ datacenter proxies take 'country' only$/,
    );
  });

  test("rejects typos, the old words and garbage", () => {
    const typo = () => parseProxyLike({ type: "datacenter", contry: "us" });
    expect(typo).toThrow(SurfskyError);
    expect(typo).toThrow(/Unrecognized key: "contry"/);
    expect(typo).toThrow(
      expect.objectContaining({
        issues: [expect.objectContaining({ message: expect.stringMatching(/contry/) })],
      }),
    );
    expect(() => parseProxyLike({ tier: "shared" })).toThrow(/Unrecognized key: "tier"/);
    expect(() => parseProxyLike({ type: "gold" })).toThrow(/Invalid option.*\n.*at type/);
    expect(() => parseProxyLike(42)).toThrow(/expected object, received number/);
    expect(() => parseProxyLike(null, "ProxyCycle")).toThrow(/^ProxyCycle: /);
    // its fields live on the prototype: it would pass as an empty selector
    expect(() => parseProxyLike(new URL("http://u:p@gate:7000"))).toThrow(
      /plain ProxyOptions object/,
    );
  });

  test("an empty targeting value is not an unset one", () => {
    expect(() => parseProxyLike({ pool: "asia", city: "" })).toThrow(/3 separate/);
    expect(() => parseProxyLike({ pool: "europe", country: "" })).toThrow(/3 separate/);
  });
});

describe("session start requests", () => {
  test("keeps what is given and drops undefined and null at every depth", () => {
    expect(
      parseOneTimeStartRequest({
        fingerprint: { os: "win", cpu: undefined, noise: null, custom: 1 },
        proxy: "http://a",
        browser_settings: { inactive_kill_timeout: 60 },
        extensions: ["e"],
        cookies: "x",
        enable_chromedriver: undefined,
      }),
    ).toEqual({
      fingerprint: { os: "win", custom: 1 },
      proxy: "http://a",
      browser_settings: { inactive_kill_timeout: 60 },
      extensions: ["e"],
      cookies: "x",
    });
  });

  test("flags and ca_certificates ride on both start requests", () => {
    const browser_settings = {
      flags: ["--force-dark-mode"],
      ca_certificates: ["-----BEGIN CERTIFICATE-----"],
    };
    expect(parseOneTimeStartRequest({ browser_settings })).toEqual({ browser_settings });
    expect(parseProfileStartRequest({ browser_settings })).toEqual({ browser_settings });
  });

  test("anti_captcha rides on both start requests", () => {
    const anti_captcha = { enabled: true, auto_captcha_types: ["datadome_click"] };
    expect(parseOneTimeStartRequest({ anti_captcha })).toEqual({ anti_captcha });
    expect(parseProfileStartRequest({ anti_captcha })).toEqual({ anti_captcha });
    expect(() =>
      parseOneTimeStartRequest({
        anti_captcha: { auto_captcha_types: ["datadome_slider"] },
      }),
    ).toThrow(/anti_captcha\.auto_captcha_types\[0\]/);
  });

  test("a typo is named whatever its value is", () => {
    // dropping nulls before the parse would have taken the unknown key with them
    expect(() => parseOneTimeStartRequest({ proxi: null })).toThrow(/"proxi"/);
    expect(() => parseScrapeRequest({ url: "u", wiat: null })).toThrow(/"wiat"/);
    expect(() => parseProxyLike({ type: "datacenter", contry: null })).toThrow(
      /"contry"/,
    );
  });

  test("a fingerprint the server handed back goes straight back in", () => {
    expect(
      parseProfileUpdateRequest({
        fingerprint: {
          geolocation: { latitude: 52.5, longitude: 13.4, accuracy: null },
          languages: null,
        },
      }),
    ).toEqual({ fingerprint: { geolocation: { latitude: 52.5, longitude: 13.4 } } });
  });

  test("names the typo, the limit and the nested field", () => {
    expect(() => parseOneTimeStartRequest({ proxi: 1 })).toThrow(
      'start_one_time: ✖ Unrecognized key: "proxi"',
    );
    expect(() => parseOneTimeStartRequest({ proxi: 1 })).toThrow(ValidationError);
    expect(() =>
      parseOneTimeStartRequest({ extensions: ["1", "2", "3", "4", "5", "6"] }),
    ).toThrow(/<=5 items/);
    expect(() => parseOneTimeStartRequest({ browser_settings: { cache: true } })).toThrow(
      /"cache".*\n.*browser_settings/,
    );
    expect(() =>
      parseOneTimeStartRequest({ domain_routes: [{ domain: ["a"] }] }),
    ).toThrow(/domain_routes\[0\]\.proxy/);
    expect(() => parseOneTimeStartRequest({ proxy: { type: "gold" } })).toThrow(
      /proxy\.type/,
    );
    expect(() => parseProfileStartRequest({ fingerprint: {} })).toThrow(
      /fingerprint applies to one-time sessions only/,
    );
    expect(() => parseProfileStartRequest({ fingerprint: {} })).toThrow(ValidationError);
    expect(() => parseOneTimeStartRequest({ cookies: 42 })).toThrow(
      /expected a cookie string or an array of cookie objects/,
    );
  });
});

test("update strips the immutable fingerprint fields", () => {
  expect(
    parseProfileUpdateRequest({
      title: "t",
      fingerprint: { os: "win", os_arch: "x86", cpu: 4, custom: 1 },
    }),
  ).toEqual({ title: "t", fingerprint: { cpu: 4, custom: 1 } });
  expect(() => parseProfileUpdateRequest({ titel: "x" })).toThrow(/titel/);
});

// the schemas are loose so a server field round-trips; the types must not be,
// or a typo compiles and the server quietly ignores it on a paid session
test("a model type is closed even though its schema is not", () => {
  const fingerprint: Fingerprint = { os: "win", noise: { webgl: true } };
  // @ts-expect-error os_arh is not a fingerprint field
  const typo: Fingerprint = { os_arh: "x86" };
  // @ts-expect-error nor is webgll one of noise's, one level down
  const nested: Fingerprint = { noise: { webgll: true } };
  // @ts-expect-error nor is cookiez a storage option
  const storage: StorageOptions = { cookiez: true };
  expect(
    parseProfileCreateRequest({ title: "t", fingerprint, storage_options: storage }),
  ).toEqual({
    title: "t",
    fingerprint: { os: "win", noise: { webgl: true } },
    storage_options: { cookiez: true }, // still passed through at runtime
  });
  expect([typo, nested]).toHaveLength(2);
});

test("scrape ranges", () => {
  expect(() => parseScrapeRequest({ url: "u", wait: 61 })).toThrow(/wait/);
  expect(() => parseScrapeRequest({ url: "u", human_actions: 1 })).toThrow(
    /"human_actions"/,
  );
  expect(() =>
    parseScrapeRequest({ url: "u", actions: [{ type: "evaluate", js: "1" }] }),
  ).toThrow(/actions/);
  expect(() =>
    parseScrapeRequest({ url: "u", screenshot_options: { quality: 0 } }),
  ).toThrow(/quality/);
  expect(
    parseScrapeRequest({ url: "u", wait: 60, auto_captcha_solve: true, timeout: 5_000 }),
  ).toEqual({ url: "u", wait: 60, auto_captcha_solve: true, timeout: 5_000 });
});
