# API reference

Every browser method is async. `Browser` is a `Page` plus the connection: page
methods on it act on the session's first tab. Waits take `timeout` in
milliseconds, default 30 000, and throw `BrowserTimeoutError`.

## Client

`new Surfsky({ apiToken, baseUrl, timeout: 30_000, maxRetries: 3, backoff: 500, headers, logger, fetch })`.

| Method | Description |
| --- | --- |
| `scrape(url, options)` | One page through the Scraping API (`POST /scrape`): no session to start or stop. Returns `ScrapeResult`. |
| `session({ profileUuid, signal, keepAlive, ...options })`| Start a session. Returns the `Session` (`internal_uuid`, `ws_url`) with `stop()` and `await using` support. An abort of `signal` stops the session the start created. `keepAlive: true` pings it so the idle timeout does not stop it before `stop()`; `browser()` takes it too.|
| `browser({ profileUuid, blockResources, blockUrls, allowUrls, connectTimeout, commandTimeout, signal, ...options })` | Start a session and connect a `Browser`. `close()` stops both, and so does an abort of `signal`. `allowUrls` are URL substrings that `blockResources` and `blockUrls` let through, such as a captcha provider's host. |
| `browsers({ concurrency: "auto", blockResources, blockUrls, allowUrls, ...options })` | An open `BrowserPool`. `close()` stops every browser. |
| `map(handler, items, { signal, ...poolOptions })` | `browsers()` and `pool.map()` in one call. |
| `withOptions({ timeout, maxRetries, headers })` | Copy with overrides. Same fetch and logger. |
| `request(method, path, { json, params, body, headers, timeout })` | Raw call. Returns the fetch `Response`, never throws on status. |
| `close()` | Nothing to release; here for `await using`. |

Session options: `fingerprint`, `proxy`, `browser_settings`
(`inactive_kill_timeout`, `cache_enabled`, `cache_key`, `flags`, `ca_certificates`),
`enable_chromedriver`, `extensions` (up to 5 uuids), `proxy_blacklist`, `domain_routes`,
`cookies`. `fingerprint` and `cookies` apply to one-time sessions only.
`flags` are Chromium flags, `ca_certificates` are PEM strings of CAs to trust.
`proxy` is your own proxy URL or a `ProxyOptions` object: `type` (`datacenter`, `residential` or `mobile`;
left out, the service chooses), the location (`country`, with optional `region`, `city` and
`asn`; or `pool`; or `lat` with `lon`) and how long the IP lasts (`session_minutes`,
`unique_ip`, `keep_asn`, `keep_ip`). A datacenter proxy takes `country` only. Requests are
validated with [zod](https://zod.dev) before they leave: an unknown key, a
bad range or an impossible proxy targeting throws `ValidationError`, so a typo
never starts a billed session.

The cloud's `Captcha` CDP domain solves through `send` with no setup.
`Captcha.solve` (`{ type: "datadome_click", timeout: 60000 }`) solves the captcha on
the page; `Captcha.autoSolve` before navigating solves the captchas its `types` names
as they show (`{ types: ["turnstile", "recaptcha"] }`), and `[]` watches every type
except `recaptcha`, `geetest` and `aws_waf`.
`options.selector` names the widget when the page has several; `image`
requires it (the picture's CSS selector) and takes `options.input`, the field to type
the answer into. The reply has `status`, `type`, `solution` (token or text) and
`usage`, the solve's cost; `Captcha.solveCompleted` and `Captcha.solveFailed` events
carry the same, `browser.cdp.on(event, handler)` subscribes to them with
`handler(params, sessionId)`. On wallet-billed plans every paid solve is charged to
the wallet and `usage.cost_usd` is the amount. Reserved plans are not charged. Left
out, `types` is the cloud's default list (`recaptcha`, `hcaptcha`, `geetest`,
`turnstile`, `perimeterx`, `datadome`, `datadome_audio`).

Scrape options, the same for `client.scrape(url, options)` and
`client.profiles.scrape(session, url, options)`, keep the API's snake_case and units:
`formats` (`html`, `raw_html`, `markdown`, `links`, `screenshot`, `cookies`; default `["html"]`),
`only_main_content` (default `true`, applies to `html` and `markdown`),
`screenshot_options` (`{ full_page: true, format: "png" | "jpeg", quality }`),
`wait` (seconds), `wait_until`, `wait_for`, `timeout`
(milliseconds, default 30 000), `auto_captcha_solve` (default `true`, solves every captcha
the scrape finds, on a challenge page or on the page itself, paid types included; a solve
can add 10 to 60 seconds and costs a captcha charge; `false` solves none and still reports
`challenge`), `actions` (up to 10 of `{ type: "click", selector }`,
`{ type: "type", selector, text }`, `{ type: "press", key }`, `{ type: "scroll", selector }`
or `{ type: "scroll", direction }`, `{ type: "wait", ms }` or `{ type: "wait", selector }`,
run with human emulation, and `{ type: "solve" }`, which solves the captcha on the page at
that step even with `auto_captcha_solve: false`) and `block_resources` (absent blocks
images, media and fonts unless a screenshot is requested, and unblocks them before a captcha
solve; `[]` blocks nothing). The server gives a scrape 120 seconds.

`client.scrape(url, options)` runs in a browser shared with your other scrapes or started for
it, and also takes `proxy` (the object a session takes, without `session_minutes`,
`unique_ip`, `keep_asn` and `keep_ip`; `country` is two letters; a location beyond `country` is
served on `residential` or `mobile` only; left out, the service chooses), `retry` (default `true`;
`false` gives the scrape one try), `new_browser` (default `false`; `true` runs it in a
browser of its own) and `keep_browser` (default `false`; `true` runs it in a browser of its
own too and returns that browser as a session in `result.session`, the page open in it.
Connect with `new Browser(result.session)` and its `connect()`, and stop it with
`client.profiles.stop(result.session)`: it bills as any session until then.
`inactive_kill_timeout` is the seconds it may stay idle (default 30). The page loads as any
scrape's: pass `block_resources: []` to work in a page that has its images and fonts. A
scrape that throws kept no session). `client.profiles.scrape` takes `cookies` instead, set
before navigation.

`ScrapeResult` has `url`, `final_url`, `status`, `status_text`, `title`, `content_type`,
`metadata` (`description`, `language`, `canonical_url`, `og_*`), and a field per requested
format: `content` (cleaned `html`), `raw_html`, `markdown`, `links` (absolute URLs),
`screenshot` (base64), `cookies` (the jar after the scrape, accepted as `cookies` of a
session or of `client.profiles.scrape`). After `client.scrape`, `proxy` is the proxy that
served it, in the fields of the request's `proxy`: `type` is its kind, and the location fields
are the ones the request named; with none named, `residential` and `mobile` have `pool`, the
part of the world near the region called, and `datacenter` has `type` alone. `challenge` is
`null` or the last
challenge page, block page or page captcha the scrape found: `kind` (`challenge_page`, `block_page` or `page_captcha`), `captcha` (the provider
type, `null` without a widget), `solved` (`true` once the page behind a challenge page
loaded or the page captcha was solved, `false` if it was still there at the end; an unsolved
captcha does not throw) and `cost` (the request's total captcha charge as a decimal string,
`"0"` if none). A scrape that fails throws `BadRequestError` whose `code` names the cause
(`page_load_timeout`, `selector_timeout`, `site_unreachable`, `action_failed`,
`scrape_timeout`, `scrape_error`; `proxy_country_unavailable` before any try, when no
proxy serves `country`) and whose `body.data` can carry the `content` and
`screenshot` of the page the browser was left on.

`logger` takes `{ debug, info, warn, error }` (any subset). By default warnings
and errors go to the console; `logger: null` silences the SDK.

## Pool

| Member | Description |
| --- | --- |
| `pool.lease(fn, { signal })` | Runs `fn(browser)` on a live browser and hands it back after. Waits while all are busy; an abort of `signal` ends the wait. |
| `pool.map(handler, items, { signal })` | `handler(browser, item)` per item, `capacity` at a time. An abort of `signal` takes no new items. Returns `PoolOutcome` list in input order: `{ ok: true, item, index, value }` or `{ ok: false, item, index, error }`. Throw `StopRun` to end early. |
| `pool.capacity` | Max live browsers. `"auto"` is the plan's limit, `SURFSKY_MAX_BROWSERS` overrides it. |
| `browser.data` | Per-browser object. Survives leases. |
| `browser.useCount` | Leases so far, current included. |
| `browser.retire()` | Replace this browser with a fresh one after the lease. |
| `browser.internalUuid` | Session id. |
| `browser.connected` | Socket is up. |

The plan limit counts browsers started elsewhere with the same token. `lease()`
waits for one of its own and throws `RateLimitError` only if it has none.

## Navigation

| Method | Description |
| --- | --- |
| `goto(url, { waitUntil: "load", timeout })` | Navigate. `waitUntil`: `commit`, `domcontentloaded`, `load`, `networkidle`. Follows redirects. |
| `reload({ waitUntil, timeout })` | Reload. |
| `goBack({ timeout })`, `goForward({ timeout })` | Returns the new URL, `null` at the end of history. |
| `waitForLoadState(state = "load", { timeout })` | Wait for the current document to reach `state`. |
| `waitForUrl(fragment, { timeout })` | Wait until the URL contains `fragment`. Returns the URL. |
| `status()` | HTTP status of the current document after redirects. `undefined` for `about:blank` or a failed `goto`. |
| `passChallenge({ timeout, solve: true })` | Get the current page past a challenge page. Returns `{ status, antibot, reason, costUsd }`; `status`: `none`, `passed`, `solved`, `not_solved`, `blocked`. Solves nothing on a page that is not a challenge page; `solve: false` only waits. `timeout` is ms, 45s by default. |

## Reading

`selector` is CSS, or XPath when it starts with `//`, `..` or `xpath=`. XPath
covers the DOM reads below, `screenshot({ selector })`, `innerText` and
`selectOption`; `allInnerTexts` and the input methods take CSS only.

A selector with no match in the document's light DOM is looked up again inside
every shadow root, open or closed, at any depth, so a widget built with
`attachShadow({mode: "closed"})` is readable. A selector cannot span a shadow
boundary: `.inner` finds the element, `#host .inner` does not. `allInnerTexts`
and the cloud's selector input (`click`, `dblclick`, `hover`, `scrollIntoView`,
`type`, `fill`) stay on the main document's light DOM, so click a pierced
element by its box:

```ts
const box = await page.boundingBox("#inside-a-shadow-root");
if (box) await page.mouse.click(box.x + box.width / 2, box.y + box.height / 2);
```

| Method | Description |
| --- | --- |
| `url()`, `title()` | Current URL and title. |
| `content()` | Full HTML. |
| `outerHtml(selector)` | HTML of the first match, `null` if none. |
| `innerText(selector)` | Rendered text of the first match. Runs script on the node in the isolated world. |
| `allInnerTexts(selector)` | Rendered text of every match. Runs one `querySelectorAll` script in the isolated world, so it sees the light DOM only. |
| `getAttribute(selector, name)` | `null` if missing. |
| `count(selector)` | Number of matches. |
| `isVisible(selector)` | Any match has a bounding box. |
| `boundingBox(selector)` | `{x, y, width, height}` of the content box in page-viewport CSS pixels. `null` when nothing matches or it has no box. |
| `waitForSelector(selector, { visible: true, timeout })` | Wait until any match is in the document, and visible by default. |
| `screenshot({ selector, fullPage, format: "png", quality })` | `Uint8Array`. Viewport, one element or the full page, its whole height at the window's width. `format`: `png`, `jpeg`, `webp`. |

## Input

Server-side human emulation. The first CSS match is used. `click`, `dblclick`
and `hover` also take `waitForVisible`, `scrollIntoView`, `preDelay`,
`postDelay`, `timeout`.

| Method | Description |
| --- | --- |
| `click(selector, { button, clickCount, modifiers })` | `button`: `left`, `right`, `middle`. `modifiers`: `Alt`, `Control`, `Meta`, `Shift`. Waits up to 30s for the element. |
| `dblclick(selector, ...)` | Double-click. |
| `hover(selector)` | Move the mouse over it. |
| `type(selector, text)` | Click, then type after the existing text. Throws when the click did not focus the element. |
| `fill(selector, text)` | Select the existing text, then type over it; `""` clears. Throws when the click did not focus the element. |
| `selectOption(selector, value)` / `selectOption(selector, { label })` | Pick an `<option>` by value or label with real clicks and keys. Returns the value. Throws if the option or the select can't be picked. |
| `scroll({ deltaX, deltaY, duration })` | Animated scroll. |
| `scrollIntoView(selector, { behavior })`, `scrollTo({ x, y, behavior })` | `behavior`: `smooth`, `instant`. |
| `keyboard.type(text)`, `keyboard.press(key, { modifiers, delay })` | Keys to the focused element. `press("Enter")` submits a form; older pods need the button. `press("ControlOrMeta+a")` selects all on any profile. |
| `mouse.move(x, y)`, `mouse.click(x, y)`, `mouse.down(x, y)`, `mouse.up(x, y)`, `mouse.wheel({ deltaX, deltaY })`, `mouse.drag({ startX, startY, endX, endY })` | Viewport coordinates. |

## Script

| Method | Description |
| --- | --- |
| `evaluate(expression, { args, isolated: true, awaitPromise: true })` | Run JS. A function, or a string that looks like one, is called with `args` as JSON; anything else is an expression. Isolated world by default. |
| `waitForFunction(expression, { args, isolated, timeout })` | Poll until truthy. Returns the value. |
| `send(method, params, timeout)` | Raw page-level CDP command. `timeout` raises `commandTimeout` for this command. |
| `browser.cdp` | Raw browser-level client: `send`, `post`, `on`. |

## Cookies and storage

| Method | Description |
| --- | --- |
| `cookies()` | All cookies, `httpOnly` included. |
| `setCookies(cookies)` | Cookie objects. |
| `clearCookies()` | Remove every cookie. |
| `localStorage()`, `setLocalStorage(values)` | Current origin, as an object. |
| `sessionStorage()`, `setSessionStorage(values)` | Same for sessionStorage. |

## Network

| Method | Description |
| --- | --- |
| `captureResponses(...fragments)` | Record responses whose URL contains a fragment. Call before navigating. Turns on the CDP Network domain for this page until `stopCapturing()`. |
| `waitForResponse(fragment, { timeout })` | First captured match. `CapturedResponse`: `url`, `status`, `headers`, `body` (`Uint8Array`), `text`, `json()`. |
| `responses` | Everything captured, oldest first. |
| `stopCapturing()` | Drop captures, stop recording, turn the Network domain off. |

## Dialogs

`page.onDialog = (kind, message) => ...`. `kind`: `alert`, `confirm`, `prompt`,
`beforeunload`. Return `true` to accept, `false` to dismiss, a string to answer
a prompt, `undefined` for the default. Default: dismiss, except `beforeunload`
is accepted.

## Pages

| Member | Description |
| --- | --- |
| `browser.pages` | Every open page. The browser's own first, newest last. |
| `browser.newPage()` | Blank page in a new window. |
| `browser.waitForPage(action, { timeout })` | Await `action` (a click promise, or a function) and return the page it opened. |
| `page.close()` | Close the tab. On the browser itself: close the connection. |
| `page.closed` | `true` once gone. Commands then throw `PageClosedError`. |
| `page.bringToFront()` | Make it the visible tab. Screenshots of hidden tabs hang. |
| `page.targetId` | CDP target id. |

## REST

| Namespace | Methods |
| --- | --- |
| `client.profiles` | `startOneTime(options, { signal })`, `start(uuid, options, { signal })` (an abort of `signal` stops the retries, not a request already sent), `stop(session)`, `stopAll()`, `listActive()`, `create({ title, fingerprint, description, proxy, cookies, storage_options })`, `get(uuid)`, `update(uuid, fields)`, `delete(uuid)`, `deleteMany(uuids)`, `listPage({ page, page_len, ordering })`, `iterAll({ page_len, ordering })`, `exportCookies(uuid, { export_format })`, `importCookies(uuid, cookies)`, `scrape(session, url, options)` |
| `client.proxies` | `countries(type)` (`residential` by default, or `datacenter`), `regions(country)`, `cities(country, region)`, `traffic()`. `traffic()` returns `{ datacenter, residential }`: datacenter has the limit, bytes used and remaining (`-1` is unlimited), `reset_time` and the last `24h`, `7d` and `30d`; residential, which counts mobile traffic in, has the three windows. A kind the plan lacks is `null`. |
| `client.fingerprints` | `platforms()`, `renderers(os, osArch)`, `screens(os, osArch)`, `deviceModels({ os, os_arch, os_version, device_type })` |
| `client.extensions` | `upload(file, name)` (path, bytes or Blob, zip up to 100 MB), `listAll()`, `get(uuid)`, `update(uuid, { name })`, `delete(uuid)` |
| `client.account` | `browserLimits()`, `maxBrowsers()`, `region()` |

## Errors

All subclasses of `SurfskyError`. `ValidationError` for a request that failed
validation before it was sent (`issues` lists the fields). HTTP: `APIError`
subclasses named after the status (`NotFoundError`, `RateLimitError`, ...) with
`statusCode`, `code`, `body`, `requestId`, `retryAfter` (ms). Three name the proxy
cause: `ProxyTypeUnavailableError` (403, the plan has no proxies of that type),
`ProxyCountryUnavailableError` (400, none in that country) and `TrafficLimitError`
(429, traffic limit reached, never retried). Browser:
`CDPError`, `BrowserTimeoutError`, `PageClosedError`. Idempotent requests retry
on 429, 5xx and connection errors. POST and PATCH retry on a 429 or a failure
that proves the request never left (a refused connection, a DNS error), so a
lost reply can't start a second billed session.
