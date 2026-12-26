# How to write FML

FML (`.fml`) is a plain-text format for flowcharts of app navigation and API calls.
You write text describing **what connects to what**; a parser turns it into
`{ nodes, edges }` and a canvas renders it as a live flowchart. Positions are
automatic — you never place boxes by hand.

This document is the complete **v0.2** syntax. An LLM agent can read this and
produce valid `.fml` for an existing app.

---

## Pipeline

```
.fml text  →  parse()  →  { meta, nodes, edges }  →  dagre auto-layout  →  canvas
```

Your job is to describe the graph. Layout, spacing, and routing are handled.

---

## File shape

A file is a list of **sections**. Each section header sits at column 0 and starts with `@`:

| Section | Purpose | Required |
|---|---|---|
| `@meta` | file-level info: `title`, `base` (the API root) | no |
| `@vars` | default values for `{name}` interpolation | no |
| `@nodes` | declare every box | yes (in practice) |
| `@node <id> { … }` | attach details to one box; repeatable | no |
| `@flow` | the arrows | yes |
| `@doc <name>` | start another flow in the same file | no |
| `@fof <path> as <name>` | pull another `.fml` file in as a flow | no |

Section **order does not matter**. Blank lines and comments are ignored. (Section
order is free *within* a doc; `@doc` / `@fof` split the file into docs — see
[`@doc`](#doc-name--more-than-one-flow-in-a-file) and [`@fof`](#fof-path-as-name--split-flows-across-files).)

### Comments

```
# whole-line comment
LoginScreen = page   # also a comment (after whitespace)
```

`#` starts a comment at the start of a line or after a space/tab.

---

## `@meta` — file-level info

```
@meta
  title: MyApp — Auth + Cart
  base: https://api.example.com
```

- `key: value`, indented, one per line — same shape as a `@node` body.
- **`title:`** names the file (shown in the viewer).
- **`base:`** is the API root every `api` node's `path:` hangs off, by
  default. With `base: https://api.example.com` and a node's
  `path: /auth/login`, the executable form of that call is
  `https://api.example.com/auth/login`. A node that carries a full `url:`
  instead ignores `base` entirely. A single node can also override it with
  its own `base:` key — see "Multiple hosts in one file" below.
- **`type:`** says what kind of map the file is: `flowmap` (the default, so
  you never have to write it) or `roadmap`. A roadmap has its own node types
  and its own view — see "Roadmaps" below. Only the file's own `@meta`
  decides this, not a later `@doc`'s. Any other value is a warning and the
  file reads as a flowmap.
- Any other key is allowed and carried through untouched; nothing else is
  interpreted today.
- With multiple `@doc`s, each doc has its own `@meta`.

---

## `@vars` — variable defaults

```
@vars
  email: demo@example.com
```

- `key: value`, indented, one per line — same shape as `@meta`.
- Gives `{name}` (see below) a default so the file runs standalone, no setup.
- **Don't put secrets here.** A variable referenced but never declared in
  `@vars` — and never `capture`d by an earlier node either — is a run-time
  input: nothing resolves it today, and once the runner exists it'll be
  prompted for instead of read from the file. That's the point — a password
  or token should never sit in something you'd commit.
- With multiple `@doc`s, each doc has its own `@vars`.

---

## `@nodes` — declare the boxes

```
@nodes
  Splash       = page
  LoginScreen  = page
  authLogin    = api
  Home         = page
```

- Syntax: `<id> = <type>`, one per line, indented.
- **id** — letters, digits, underscore only: `[A-Za-z0-9_]`.
  - OK: `LoginScreen`, `auth_login`, `v2Checkout`
  - Rejected: `login-screen` (dash), `/auth/login` (slash), `Login Screen` (space), `cart.v2` (dot)
- **type** — one of the five standard types below.
- Every box referenced in `@flow` must be declared here, or the parser errors.

### The six node types

The type is what makes a diagram mean something rather than just look like
something. Pick from this vocabulary:

| type | what it is | colour | glyph |
|---|---|---|---|
| `page` | a screen the user lands on | blue | a window |
| `api` | an HTTP request the app makes | green | two arrows |
| `decision` | a branch — the outgoing arrows are the answers | amber | a fork |
| `event` | something that happens *to* the app: cold start, push, deep link, webhook | pink | a burst |
| `flow` | a portal standing for another doc (`@doc` / `@fof`) | violet | a doorway |
| `ui` | a step that drives a browser: open, fill, click, then check the page | cyan | a pointer |

Each type has keys it is expected to carry, and keys that are merely useful:

| type | expected | also understood |
|---|---|---|
| `page` | — | `route`, `title`, `image`, `note` |
| `api` | `method`, `path` (or `url`) | `base`, `body`, `auth`, `expect`, `header.<Name>`, `query.<name>`, `capture.<var>`, `assert.<path>`, `note` |
| `decision` | — | `condition`, `note` |
| `event` | — | `source`, `payload`, `note` |
| `flow` | `doc` | `note` |
| `ui` | — | `open`, `fill.<field>`, `click`, `press`, `wait`, `capture.<var>`, `assert.<path>`, `screenshot`, `note` |

Only the keys in **expected** are checked, because only those stop the node from
doing its job: an `api` that names no request can't be sent, a `flow` portal
that names no doc leads nowhere. A bare `Login = page` is a complete, correct
node — sketching stays cheap.

**A type outside this list still parses and still draws** (grey, dashed accent,
tagged with whatever you wrote). It warns in loose mode and errors in `strict`.
The vocabulary is a standard, not a cage — but if you find yourself inventing
one, check first whether `decision` or `event` already covers it.

**`unknown`** is not a type you write. It is what the parser gives a node that
`@flow` referenced but `@nodes` never declared, and it renders with a dashed
border so the gap is visible.

---

## `@node <id> { … }` — box details

```
@node authLogin {
  method: POST
  path: /api/v2/auth/login
  auth: none
}
```

- The header must be `@node <id> {` — the `{` is on the **same line**.
- Body: `key: value`, indented, one per line.
- **Everything after the first `:` is the value.** Colons, slashes, query strings, JSON all pass through unquoted:
  `path: https://api.example.com/v2/cart?expand=items`
- Close with `}` alone on a line.
- **Repeatable** — a second `@node authLogin { … }` merges in more keys.
- The `id` must also appear in `@nodes`.

### Any key is allowed — including `note:` and `label:`

The body is free-form. **Every key you write is rendered on the box**, in order —
nothing is limited to `method` / `path` / `auth`.

- **`note:`** — a sentence of rationale or context for this box. Renders as its
  own row. Use it to record *why* something is the way it is.
- **`label:`** — **overrides the displayed name.** The box shows this text
  instead of the raw id, and `label` is not repeated in the metadata list. Keep
  the id terse and code-like; put the human name here.

```
@node syncPlaid {
  label: Sync Plaid
  method: POST
  path: /api/v2/plaid/sync
  note: 10s flat poll, no backoff — tiered backoff was rejected as needless complexity
}
```

> The same `{ … }` block works on a **flow arrow** too, when the rationale
> belongs to the transition rather than to either box — see
> [Edge notes](#edge-notes) under `@flow`.

### `api` keys are execution-ready — and they execute

FML's north star is *running* a flow as an API test (see
`lore/ideas/flow-execution.md`). The engine is real now: these keys are what it
sends. See [Running a flow](#running-a-flow) below.

```
@meta
  base: https://api.example.com

@node authLogin {
  method: POST
  path: /auth/login
  body: {"email": "{email}", "password": "{password}"}
  capture.token: $.data.token
  expect: 200
}

@node getCart {
  method: GET
  path: /cart
  header.Authorization: Bearer {token}
  query.expand: items
  expect: 200
}
```

- `path` resolves against `@meta base:` — or the node's own `base:`, see
  below; `url` is a full URL instead and ignores both.
- `header.<Name>`, `query.<name>`, `capture.<var>` and `assert.<path>` are
  **dotted keys** — the suffix is the header/param/variable name (or, for
  `assert`, the path to check), so each can appear any number of times in one
  block.
- `{name}` is a **variable reference**. `capture.token: $.data.token` pulls a
  value out of one response so a later node can spend it as `{token}`.
- `auth:` is sugar over the Authorization header — `none` sends nothing,
  `bearer {token}` sends `Bearer <value>`, anything else is sent literally.
- `expect:` is the status assertion — `200`, `200,201`, `2xx`, or `200-204`.
- `assert.<path>:` checks the response *body* — see
  [Body assertions](#body-assertions--assertpath) below.

`{name}` is also resolved *statically*: click a node and its **About** tab lists
every variable it references and where the value comes from. See below.

### Multiple hosts in one file

A real app is rarely behind one origin — auth on `auth.example.com`, the API
proper on `api.example.com`. Put a `base:` key **on the node itself** and it
overrides `@meta base:` for that one call only; every other node still
resolves against the doc-level `base`, or its own override if it has one:

```
@meta
  base: https://api.example.com

@node sendOtp {
  base: https://auth.example.com
  method: POST
  path: /identity/send_verification_code/
  body: {"phone": "{phone}"}
  expect: 200
}

@node verifyOtp {
  base: https://auth.example.com
  method: POST
  path: /identity/v2/verify_egive_user_phone/
  body: {"phone": "{phone}", "code": "{otp}"}
  capture.access: $.access
  expect: 200
}

@node checkoutPost {
  method: POST                       # no base — falls back to @meta base
  path: /api/v1/billing/checkout/
  auth: bearer {access}              # token captured on the other host, spent here
  expect: 201
}
```

- `capture`, `expect`, and `auth` all work exactly the same regardless of
  which base won — the override only changes where the request goes.
- `--dry` (and every run's step log) prints the fully-resolved `method url`
  per node, so which base a node actually used is always visible — including
  on a failure, which is usually a host mismatch, not a broken request. See
  `examples/multi-host.fml`.

### Body assertions — `assert.<path>`

`expect` only checks the status. A 200 with the wrong number in the body still
passes it — FML confirmed the API answered, not that it said the right thing.
`assert.<path>` reads a value out of the response and compares it:

```
@node income {
  method: GET
  path: /income
  capture.rate: $.data.income_rate
  expect: 200
  assert.data.income_rate: ~11900+-50     # within 50 either way
  assert.sources.length: >= 2             # .length on an array
  assert.data.status: active              # exact match
  assert.data.error: absent
  assert.first: $.items[0].id == {firstId}
}
```

**The suffix is the path**, in the same syntax `capture` reads (see the table
under [Running a flow](#running-a-flow)): `data.income_rate`, `status`,
`header.ETag`. Keys can't contain `$`, `[` or `]`, so when you need an array
index or the body's root, **start the value with a `$` path** — the first word
is then the path, and the suffix is just a label for messages:
`assert.first: $.items[0].id == a`. Use `$.` too for a body field literally
named `status` or `header`, which would otherwise read the HTTP status or a
header.

| comparison | passes when |
|---|---|
| `active` or `== active` | exact — compared as numbers when both sides are numbers (`7` equals `7.0`) |
| `"7"` | quoted: an exact *string* match (also the escape for a value that starts with `>` or `~`) |
| `!= x` | not equal, same rules as exact |
| `>= 2`, `<= 2`, `> 2`, `< 2` | numeric comparison |
| `~11900+-50` | within an absolute tolerance |
| `~11900+-1%` | within a relative tolerance |
| `matches ^W/"` | the value matches a JavaScript regular expression |
| `exists` / `absent` | the path leads somewhere / nowhere |

There's **no default tolerance**: a bare `~11900` is a lint warning and fails
the step. A hidden 1% is exactly what you forget about when a test goes red.

**Headers** are paths too, and case-insensitive — this is where `matches`,
`exists` and `absent` earn their keep:

```
  assert.header.ETag: matches ^"[^"]+"$      # strong ETag, not W/"…"
  assert.header.Cache-Control: exists
  assert.header.Set-Cookie: absent
```

`{name}` works on the right-hand side — including a value this same node just
captured, because captures run first, then `expect`, then asserts.

**A failed assert behaves exactly like a failed `expect`.** The step and the
run go red, but the walk still follows the drawn edge so you see the rest of
the path; `--fail-fast` stops at it instead. The step log prints every assert
with ✔/✖ and what actually came back. See `examples/assertions.fml`, which
fails on purpose.

### Bytes — hashes, lengths, ranges

For media, a 200 proves nothing; the bytes have to be the right bytes.
`body.sha256` is the lowercase hex SHA-256 of the raw body and `body.bytes` is
its length in bytes. Both read the bytes as they came off the wire, so binary
bodies hash correctly. Keep the expected hash in a variable:

```
@vars
  coverHash: 8d8bfac911cdfa1e804c07422282669d1dcf9888bc56b9b6cae11e54e960b04b

@node cover {
  method: GET
  path: /media/cover.jpg
  expect: 200
  assert.body.sha256: {coverHash}
  assert.body.bytes: == 48213
}

@node firstChunk {
  method: GET
  path: /media/cover.jpg
  header.Range: bytes=0-1023
  expect: 206
  assert.body.bytes: == 1024
  assert.header.Content-Range: matches ^bytes 0-1023/
}
```

`header.Range` is an ordinary header, so `206` (partial) and `416` (range not
satisfiable) are just `expect` values. `capture.hash: body.sha256` works too,
to compare two downloads. `body.sha256` and `body.bytes` are reserved: for a
JSON field at `body.bytes`, write `$.body.bytes`. Full flow:
`examples/bytes.fml`.

### Conditional GET — ETag in, 304 out

No special syntax: capture the `ETag` header, send it back as
`If-None-Match`, expect `304`.

```
@node fetch {
  method: GET
  path: /media/{id}
  capture.etag: header.ETag
  expect: 200
}

@node replay {
  method: GET
  path: /media/{id}
  header.If-None-Match: {etag}
  expect: 304
  assert.emptyBody: $ == ""
}

@node replayWeak {
  method: GET
  path: /media/{id}
  header.If-None-Match: W/{etag}       # what an edge/CDN may rewrite it to
  expect: 304
}
```

The weak replay is the one worth having. A CDN may legally turn a strong ETag
into a weak `W/"…"` one, and `If-None-Match` is defined to use *weak*
comparison — so the origin must still say 304. An origin that compares
exactly says 200, and every client re-downloads every time. Add a replay with
a tag the server never issued, expecting 200, so a server that always answers
304 can't pass either. Full flow: `examples/conditional-get.fml` (runs against
httpbin.org).

### Running a flow

```bash
node scripts/run.ts examples/run.fml           # send it
node scripts/run.ts examples/run.fml --dry     # print the requests, send nothing
```

The engine (`src/fml/run.ts`) walks the graph from the node nothing points at,
sends every `api` node it reaches, folds each `capture` into a single run-wide
variable store, and asserts `expect`. Exit code is 0 on pass, 1 on fail — it
works as a CI check as-is.

**Which edge it follows.** After an `api` node, the response status picks the
branch: that is exactly what `-200>` / `-404>` mean — a `decision` node's own
`condition:` is *not* one of the things that picks a branch; nothing evaluates
it yet, so a `decision` node needs exactly one way forward today (see
`examples/branching.fml`). Otherwise a lone outgoing edge is taken whatever its
label.

If the run can't tell which edge to take, it **stops and says so** rather than
guessing a path and reporting a green test that never touched the branch you
cared about — two different reasons for that:
- **unmodelled** — the node branches on status, the response just didn't match
  any of the edges drawn (a live 403 with only `-200>`/`-404>` drawn). The
  message names the missing status: draw `-403>` and the run carries on.
- **ambiguous** — several edges leave a node and none of them are status
  labels at all, so there's no way to pick.

**Capture paths** read from the response:

| path | reads |
|---|---|
| `$.data.token` | into the JSON body (the leading `$.` is optional) |
| `$.items[0].id` | array index |
| `$` | the whole body, verbatim |
| `status` | the status code |
| `header.<Name>` | a response header, case-insensitive |
| `$.items.length` | an array's length (only as the last segment) |
| `body.sha256` | lowercase hex SHA-256 of the raw body bytes |
| `body.bytes` | the body's length in bytes |

A capture that finds nothing **fails the step** — a silently-empty `{token}`
is the worst outcome a test run can have.

**Supplying run-time inputs.** A `{name}` with no `@vars` default and no
`capture` is an input you pass in — that's the point of leaving secrets out of
the file. Four places, lowest precedence first:

```bash
# 1. a .fml.env beside the flow (gitignored), or --secrets <file>
#      memberToken=eyJhbGciOi…
#      export appCheck="abc 123"      # export / quotes optional, # comments ok
node scripts/run.ts login.fml

FML_VAR_email=jb@arque.app node scripts/run.ts login.fml     # 2. plain input
FML_SECRET_password=… node scripts/run.ts login.fml         # 3. secret input
node scripts/run.ts login.fml --var email=jb@arque.app      # 4. lands in shell history
```

Anything from a secrets file or `FML_SECRET_` is a **secret by declaration** —
its value is replaced with `[redacted:<name>]` everywhere the CLI prints:
the step log, the `--dry` plan and the `--json` report, including inside URLs,
bodies and a later capture that echoed it back. Variables whose *name* looks
secret (`token`, `password`, `key`, `auth`, `session`, …) are treated the same
way without being declared, captured ones included. `.fml.env` and
`*.fml.env` are in `.gitignore`; an explicit `--secrets` path that doesn't
exist is an error rather than a silent no-op.

The run refuses to start if any are missing, and refuses to *send* a request
that still contains an unresolved `{name}` — a literal `{token}` in a header is
a bug, not a request.

**A failed step doesn't stop the walk.** If a status has a drawn edge, you
modelled it deliberately — `-404>` exists to be walked — so the run follows it
and you see where the sad path goes, while the step and the whole run still
score red. `--fail-fast` stops at the first failure instead. A request that
never went out (missing variable, dead host) always stops the walk: there's no
status to route on.

**Flags:** `--doc <name>` picks a doc, `--start <nodeId>` starts elsewhere,
`--fail-fast` stops at the first failed step, `--json` prints the run report
instead of the step log, `--report <file>` writes the report and keeps the log.

**The run report** (`--json` / `--report`) is for whatever reads the result
next — CI, a script, another agent writing the fix. Its `failure` field is the
first thing that went wrong, already classified:

```json
{
  "schema": 1,
  "ok": false,
  "summary": { "steps": 4, "requests": 2, "passed": 1, "failed": 1 },
  "failure": {
    "kind": "assert",
    "nodeId": "getPosts",
    "message": "getPosts: assert.count expected >= 12, got 10",
    "assertion": { "label": "count", "path": "$.length", "expr": "$.length >= 12", "actual": "10", "ok": false },
    "request": { "method": "GET", "url": "https://…/posts?userId=1", "headers": {} },
    "response": { "status": 200, "headers": { "…": "…" }, "body": "[…]", "bodyBytes": 27520 }
  },
  "steps": [ "… every step, same shape, with captures, asserts and durationMs …" ],
  "vars": { "username": "Bret" }
}
```

`kind` is one of `request` (nothing was sent — missing variable, no base,
dead host), `status`, `capture`, `assert`, `unmodelled`, `ambiguous` or
`maxSteps`. Bodies over 64 KiB are cut, with `bodyTruncated: true` and the
real `bodyBytes`. **Secrets are redacted by value**: everything from a secrets
file or `FML_SECRET_` (see above), plus every supplied or captured variable
whose name looks secret (`token`, `password`, `key`, `auth`,
`session`, …) is replaced with `[redacted:<name>]` wherever it shows up — URL,
header, body, a later capture. `Authorization`, `Cookie`, `Set-Cookie` and
`X-Api-Key` headers are always hidden.

### Checking a file before you run it

`node scripts/demo.ts <file.fml>` now ends with a **checks** section — the
mistakes that only bite once you actually run something:

- a key outside the type's standard (`heder.Accept` silently never sends)
- `path` with no `base` (on the node or `@meta`) to resolve against
- a method that isn't an HTTP verb, an `expect` that isn't a status pattern
- `capture.x:` with no path — it would never capture anything
- a malformed `assert` — `~N` with no tolerance, `>= lots`, a bad regex
- `{name}`s that are run-time inputs (shown with `--all`)

Note what is deliberately *not* flagged: `expect: 200` on a node that also
draws `-404>`. That pairing is the idiom, not a contradiction.

### Checking flows against the API's spec — drift

A flow can describe an endpoint the API never had, or one that changed after
the flow was written. If the API publishes an OpenAPI (3.x) or Swagger (2.0)
spec, compare the two:

```bash
npm run drift -- examples/conditional-get.fml openapi.json
npm run drift -- app.fml openapi.yaml --coverage   # also list untested operations
npm run drift -- app.fml openapi.yaml --json       # machine-readable
```

Every `api` node, including ones in `@fof` imports and in every `@doc`, is
matched by method and path. `{param}` segments match anything on either side,
and the spec's `basePath` / `servers` prefix and your `base` path prefix are
both taken into account.

| finding | severity | means |
|---|---|---|
| no path in the spec matches | error | the endpoint doesn't exist — the flow is wrong or the API moved |
| path exists, method doesn't | error | e.g. the flow `PUT`s what the spec only `GET`s |
| status not documented | warning | the flow `expect`s or draws a `-404>` the spec never lists |
| no path or url | warning | nothing to compare |

The command exits 1 only when there are errors, so it can run in CI. Warnings
are often the spec being incomplete rather than the flow being wrong. For
example, httpbin's own spec doesn't list the `304` that
`examples/conditional-get.fml` depends on. If the spec names a host, nodes
calling a *different* host (a multi-host flow) are skipped and counted, not
flagged. A host built from a `{var}` can't be ruled out, so it's checked.

The spec has to be a local file in JSON or YAML. Download it first; the
command doesn't fetch URLs.

### UI steps: driving a browser inside a flow

An API flow stops at the API. A lot of bugs only show up when someone uses
the real UI, so a `ui` node opens a page, types, clicks, and checks what the
page shows. Values move between `api` and `ui` nodes the same way they move
between two API calls:

```
@meta
  base: https://api.example.com
  ui_base: https://app.example.com     # relative `open:` paths join onto this

@node createItem {
  method: POST
  path: /items
  body: {"name": "Spring sale"}
  capture.itemId: $.id
  expect: 201
}

@node openItem {
  open: /items/{itemId}
  wait: [data-testid=item-title]
  assert.title: text([data-testid=item-title]) == Spring sale
  capture.status: text([data-testid=status])
  screenshot: item-page
}

@node publish {
  click: button.publish
  wait: [data-testid=toast]
  assert.toast: text([data-testid=toast]) matches ^Published
  assert.url: matches /items/{itemId}$
}
```

A `ui` node always does things in this order: `open` → `fill.<field>` (in
the order written) → `click` → `press` → `wait`. Then it runs its captures
and asserts, then takes its `screenshot`. One node can't click twice,
because a block's keys are a map; a longer journey is a chain of `ui` nodes,
which is how it reads on the canvas anyway.

| key | does |
|---|---|
| `open` | go to a URL (absolute, or relative to `@meta ui_base`) |
| `fill.<field>` | type into the field whose `name`, `id` or `data-testid` is `<field>`; start the value with `sel(<css>)` to target any other element: `fill.q: sel(.search input) {term}` |
| `click` | click the first element matching a CSS selector |
| `press` | press a key: `press: Enter` (focused element) or `press: input[name=q] Enter` |
| `wait` | wait until a selector is visible |
| `screenshot` | save a full-page PNG under that name (`true` uses the node id) |

**Reading the page**, for `capture` and `assert`: `text(sel)`, `value(sel)`,
`count(sel)`, `visible(sel)`, `attr(sel, name)`, plus `url` and `title`. A
key can't hold a CSS selector, so put the read at the start of the value:
`assert.heading: text(h1) == Welcome`. For `url` and `title` the key suffix
is the path, the same as `assert.status`: `assert.url: matches /done$`.

**Where they run:** from the CLI, with Playwright driving Chrome. It uses
Playwright's bundled Chromium if you've run `npx playwright install
chromium`; otherwise it uses your installed Google Chrome. Set
`FML_UI_BROWSER=chrome|chromium` to force one.

```bash
node scripts/run.ts examples/ui.fml                    # headless
node scripts/run.ts examples/ui.fml --headed           # watch it
node scripts/run.ts examples/ui.fml --artifacts out    # screenshots → ./out (default ./fml-artifacts)
```

The in-app **▶ Run** can't drive a browser from inside a page, so it shows
`ui` steps as **skipped** (–), never as passed or failed. If a `ui` action
fails (an element never appears, say) the walk stops, because the page is in
an unknown state and everything after would fail for that reason rather than
its own. A failed capture or assert scores the step red and the walk carries
on, the same as for `api`. `--json` reports each `ui` step's actions and
screenshot path.

`#` starts a comment after a space, so write `[id=submit]` rather than
` #submit` in a selector. (`button#submit`, with no space before `#`, is
fine.)

### Stopping for a person — `ask.<name>` and `pause`

Some flows can't run end to end without someone: a code texted to a phone, an
email link to click, a captcha. Any node can stop the run before it acts:

```fml
@node verify {
  method: POST
  path: /verify
  pause: Check your phone for the code
  ask.otp: The 6-digit code we texted you
  body: {"code":"{otp}"}
}
```

- `ask.<name>: <prompt>` asks a person for `{name}`. The answer is there for
  this node and every one after, like a capture. It's never written to the
  file, and an asked name doesn't count as a missing input before the run.
- `pause: <message>` waits until the person says go on. An empty `pause:`
  works too.
- The pause comes first, then the asks in the order written. A prompt can
  quote what the run knows so far: `pause: Look up {username}'s posts?`.
- **Supplied up front, not asked.** If `{otp}` already has a value from
  `--var`, `.fml.env` or the run dialog, the node doesn't ask. That's how
  CI runs the same flow.
- **In the app** a dialog appears mid-run (the bar says WAITING FOR YOU).
  Continue carries on and **Stop run** ends it, which counts as a FAIL that
  says where you stopped. A secret-looking name (`otp`, `password`, `token`,
  `code`…) gets a masked field.
- **In the CLI** it asks on the terminal, with prompts going to stderr so
  `--json` stays clean. Secret-looking answers aren't echoed and are redacted
  like any secret. At a pause, Enter goes on and `q` stops. `--yes`
  continues past pauses without asking. Off a terminal (CI) there's nobody
  to ask, so the step fails and says to use `--var name=…` or `--yes`. Set
  `FML_ASK=stdin` to pipe answers in. The report records what was asked and
  how long it waited (`steps[].asked`), never the answer.

See `examples/ask.fml`.

### Running a flow from the app

The canvas has a **▶ Run** button (only enabled when the active doc has an
`api` node) — same engine as the CLI, so everything above applies unchanged.
Watch mode moves the camera node → edge → node as the run actually happens,
the step badge doubles as pass/fail on the card, and a bottom bar lists every
step with timing and the live variable store. A node's **Run** tab in the
property panel (only present once it's actually been run) shows the exact
request, response, and captures for that node. `FAST` turns the camera-follow
pacing off — the run itself is always full-speed regardless.

Same CORS boundary as any browser client: dev (`npm run dev`) routes through a
local proxy so any API works; the deployed site calls `fetch` directly and can
only reach APIs that send `Access-Control-Allow-Origin` for it. The CLI has
neither restriction — it's plain Node.

### Variables — `{name}`

A `{name}` anywhere in a node's data — `path`, `body`, a `header.*`, anything —
is a reference, resolved one of two ways:

- **`@vars` declares a default.** `email: demo@example.com` in `@vars` means
  every `{email}` resolves to that string, right now, no run required.
- **An earlier node's `capture.<name>` produces it.** `capture.token:
  $.data.token` on `authLogin` means `{token}` resolves to "captured by
  authLogin" — the actual value only exists once that request has really run.

A `{name}` that's neither declared nor captured is a **run-time input**. That's
deliberate for secrets: `{password}` with no `@vars` entry stays unset, so
nothing sensitive sits in a file you'd commit — you supply it when you run
(`FML_VAR_password=…`, see [Running a flow](#running-a-flow)).

Variable scope is **per-doc** today — a `capture` in one `@doc`/`@fof` file
doesn't resolve a `{name}` used in another, even across a `flow` portal that's
obviously the same journey continuing. That's a real gap, not yet decided: does
one *run* span multiple docs through their portals, carrying captured values
across? Undecided — flagged in `lore/ideas/flow-execution.md`.

---

## `@flow` — the arrows

Every arrow means **source → target** (arrowhead at the target).
Two equivalent ways to write one:

### Inline

```
@flow
  LoginScreen -tap login> authLogin
  authLogin -200> Home
  authLogin -401> LoginScreen
```

Form: `<source> -<label>> <target>`

### Grouped — one source, many arrows

```
@flow
  authLogin:
    -200> Home
    -401> LoginScreen
    -500> ErrorScreen
```

Write `<source>:` then indent each `-<label>> <target>` line **deeper than** the
`:` line. Each branch line is an arrow from that source. Use this for
success/failure/empty branches off an API call.

### Labels

- The label is the text between `-` and `>`. Spaces allowed: `-tap continue>`.
- `>` cannot appear inside a label.
- `->` or `-->` means **no label**.
- `-200,202>` is **one** arrow labelled `200,202` (not two arrows).
- Use labels for the **trigger** (`tap login`, `onResume`, `deeplink`) or the
  **response** (`200`, `401`, `timeout`, `error`).

### API round-trips need two arrows

```
  ProfileScreen -open> getProfile
  getProfile -200> ProfileScreen
```

### Edge notes

An arrow can carry its own `{ … }` block — **same rules as a `@node` body** —
for context that belongs to *that transition*, not to either box:

```
@flow
  authLogin -401> LoginScreen {
    note: token expired mid-flow, not a fresh 401
  }
```

Works on grouped arrows too:

```
@flow
  authLogin:
    -200> Home
    -500> ErrorScreen {
      note: only fires on a cold DB, see incident 114
    }
```

- The opening `{` is on the **same line as the arrow** (like `@node x {`). It
  cannot go on its own line.
- Close with `}` alone on a line. Body is `key: value`, indented deeper than the
  arrow. `note:` is only a convention — any key works, same as `@node`.
- **No `#` inside a note value.** `#` after a space starts a comment and the rest
  of the line is dropped — write `incident 114`, not `incident #114`.
- Edge notes are parsed into `edges[].data` and are **editable in the property
  panel** (click the arrow). They also show in `demo.ts --json`. The note text is
  not yet painted on the edge line itself.

---

## `@doc <name>` — more than one flow in a file

A real app is several journeys. Give each its own `@doc`:

```
@doc main

@nodes
  Home     = page
  Checkout = flow

@node Checkout { doc: checkout }

@flow
  Home -cart> Checkout

@doc checkout

@nodes
  Cart    = page
  payApi  = api
  Receipt = page

@flow
  Cart -pay> payApi
  payApi -201> Receipt
```

- `@doc <name>` at column 0 starts a doc. `<name>` is `[A-Za-z0-9_]`.
- Everything before the first `@doc` — or the whole file, if there is no `@doc` —
  is one doc called **`main`**.
- Each doc is a **separate graph**: its own `@meta`, `@nodes`, `@flow`. **Node ids
  are doc-local** — `Cart` in one doc and `Cart` in another are two different
  boxes.
- **Arrows cannot cross docs.** `@flow` inside the `checkout` doc can only wire
  `checkout`'s own nodes. To connect one journey to another, use a portal ↓.

### Portals — a `flow` node standing for another doc

A `flow` node stands in for a whole doc. Its `doc:` key names the target:

```
@nodes
  Checkout = flow
@node Checkout {
  doc: checkout      # matches a @doc name (or an @fof name — see below)
}
@flow
  Home -cart> Checkout
```

In the viewer, **double-click the portal** to open the doc it points at. If
`doc:` names nothing that exists, the portal warns.

---

## `@fof <path> as <name>` — split flows across files

`@fof` ("flow of file") pulls another `.fml` file in as one more doc — one file
per journey, assembled at the top of the entry file:

```
# app.fml — the entry file
@fof ./auth as auth
@fof ./checkout as checkout

@nodes
  Home     = page
  Auth     = flow
  Checkout = flow

@node Auth      { doc: auth }
@node Checkout  { doc: checkout }

@flow
  Home -sign in> Auth
  Home -cart> Checkout
```

- `@fof <path> as <name>` sits at column 0, before the `@nodes` that use it.
- **The path has no extension** — it is always `.fml`. `./auth` loads `auth.fml`
  from the same folder as the file doing the importing.
- **`as <name>` is required.** That name is what a `flow` node's `doc:` points at,
  and what the imported file's flow is called.
- `@fof` **nests** — an imported file may `@fof` further files. A circular import
  is caught and reported, not followed.
- If the imported file has several `@doc`s, the first becomes `<name>` and the
  rest come along under their own names.
- In the viewer, drop the whole set of files in at once (multi-select the files,
  or drag them in together) and every `@fof` resolves.

---

## Roadmaps — `type: roadmap`

A roadmap maps a *project* instead of a flow. It's a `.fml` file like any
other; **`type: roadmap` in its `@meta` is what makes it one**. Same grammar,
with different node types and a different meaning for arrows:

```
@meta
  type: roadmap

@nodes
  auth     = feature
  billing  = feature
  launch   = milestone

@node auth {
  status: done
  area: platform
  description: Sign-in, sessions, password reset
  fml: auth
  ticket: FML-11, FML-12
}

@flow
  auth -> launch        # launch depends on auth
  billing -> launch     # …and on billing
```

| key | meaning |
|---|---|
| `status` | `pending` (default), `active` or `done`; you set it by hand |
| `area` | a category; nodes in the same area share a colour |
| `description` | shown on hover and in the side panel |
| `fml` | the `.fml` that proves it; opens in the flow view if it's loaded |
| `ticket` | lore ticket ids, comma-separated, shown as references |

| `icon` | the tile's icon: `flag`, `star`, `bolt`, `gear`, `shield`, `key`, `link`, `eye`, `chart`, `map`, `book`, `bug`, `rocket`, `cube`, `code`, `play`, `check`, `layers`, `hammer`, `flask` (or an emoji); left out, one is picked for you |

Switch to **Roadmap** at the top of the canvas, then open a roadmap file,
start a **New roadmap**, or load the example (`examples/roadmap.fml`, which
is F*ML's own roadmap). Roadmaps and flows share one workspace; the tag
decides which view a file shows up in.

Without the tag the file is read as a flow, and `feature` / `milestone` are
flagged as unknown node types — that's the sign the `type:` line is missing.
`npm run demo -- plan.fml` reads a roadmap too (progress and the roadmap
checks); `run-flow` and `drift` refuse one, since there's nothing to send.

**Older `.rml` files** still open: on the way in they're tagged
`type: roadmap` and stored as `.fml`, and a workspace saved with `.rml`
roadmaps is converted the first time it loads. Nothing writes `.rml` any more.

It's drawn as a game skill tree. Roots sit at the centre and each branch
grows outward, one grid step at a time, so lines run straight or at 45°.
Square tiles are features (bigger when they unlock three or more things);
diamonds are milestones. Each `area` gets its own colour.

- **Done** tiles are lit in their area's colour, and **active** ones are lit
  with a glowing gold edge.
- A pending tile whose dependencies are all done is **ready**: dark, with a
  coloured edge and a `NEXT` tag. That's your frontier.
- Everything else is **locked** and dim.
- Lines turn gold once their prerequisite is done.

**Editing** (everything is written straight into the file; ⌘Z undoes):

- **+ Feature / + Milestone** in the bottom bar adds a tile. With a tile
  selected, the new one is what that tile unlocks.
- **Connect** by hovering a tile and dragging its gold handle onto another:
  the tile you drop on now depends on the one you dragged from. A link that
  would make a loop is refused.
- **Click a tile** to edit it in the panel: id (renamed everywhere), kind
  (feature ↔ milestone), status, title, description, area, icon, the flows
  that prove it, tickets, and its dependencies (**+ add** one, **×** to drop
  one).
- **Delete** with the panel's button or ⌫ / Delete removes the tile and its
  links.

The footer flags a status outside the three, a key roadmaps don't know, and
dependency cycles.

## Modelling an app

| App concept | FML |
|---|---|
| Activity / Fragment / screen / Composable | `page` node |
| REST endpoint | `api` node + `method` / `path` in a `@node { }` block |
| User navigates screen → screen | `page -action> page` |
| Screen calls an endpoint | `page -trigger> api` |
| Endpoint response routes somewhere | `api -status> page` |
| Success / failure / empty branch | multiple labelled arrows from the `api` node |
| Deep link / push / cold start / webhook | an `event` node, with `source:` naming the trigger |
| Client-side branch (has-token? role check?) | a `decision` node — **draws** the branch, but if the flow needs to actually *run* past it, the fork has to happen one `api` node earlier, on that call's status (see `examples/branching.fml`); a `decision` node itself takes exactly one arrow forward today |
| A sub-journey that deserves its own diagram | a `flow` node with `doc:`, plus the `@doc` / `@fof` it points at |
| Why a box / branch exists | `note:` in that node's `@node { }` block |
| Why a *transition* is the way it is | a `{ note: … }` block on the arrow |

**Naming convention**

- Screens: PascalCase — `LoginScreen`, `CartScreen`, `OrderDetail`
- Endpoints: camelCase describing the call — `authLogin`, `getCart`, `postCheckout`
- Keep the HTTP path in the `@node` block, **not** in the id.

---

## Full example

```
@meta
  title: MyApp — Auth + Cart

@nodes
  Splash        = page
  LoginScreen   = page
  Home          = page
  CartScreen    = page
  ErrorScreen   = page
  authLogin     = api
  getCart       = api
  postCheckout  = api

@node authLogin {
  method: POST
  path: /api/v2/auth/login
}
@node getCart {
  method: GET
  path: /api/v2/cart
}
@node postCheckout {
  method: POST
  path: /api/v2/checkout
}

@flow
  Splash -token valid> Home
  Splash -no token> LoginScreen

  LoginScreen -tap login> authLogin
  authLogin:
    -200> Home
    -401> LoginScreen
    -500> ErrorScreen

  Home -open cart> getCart
  getCart -200> CartScreen

  CartScreen -tap checkout> postCheckout
  postCheckout:
    -200> Home
    -402> CartScreen
    -500> ErrorScreen
```

---

## Rules & gotchas

- **Declare before use.** Every id in `@flow` must be in `@nodes`.
- **ids are `[A-Za-z0-9_]` only.** A dash in an id breaks parsing — the parser
  reads `-` as the start of an arrow.
- **Indent group branch lines deeper than their `id:` line**, or they won't attach.
- **One `>` per arrow.** Never put `>` inside a label.
- **`@node` header brace on the same line:** `@node x {` ✅ — `@node x` then `{` ❌
- **Edge note brace on the same line too:** `A -x> B {` ✅ — the `{` cannot sit
  on its own line; close the block with `}` alone on a line.
- Reusing a node id across many arrows is fine — it's the same box.
- **Off-standard node types are not errors in loose mode.** Anything outside
  `page` / `api` / `decision` / `event` / `flow` renders grey and warns; under
  `strict` it errors. Only an unknown `@directive` always errors.
- **Unknown `@node` keys are not parse errors.** Every key renders on the box
  regardless. `node scripts/demo.ts` *does* flag one on a standard type as a
  warning, though — that's the typo catcher (`heder.Accept` never sending is
  a worse surprise than a warning).
- **Key charset is `[A-Za-z0-9_.-]`.** The `.` is what makes `header.Accept`,
  `query.page` and `capture.token` work. It's also why `assert` takes a `$`
  path in its *value* for anything with `[0]` in it.
- **`#` starts a comment, even inside a value** — so a `matches` pattern can't
  contain one yet.
- **Blank lines are ignored today.** Use them to visually group related flows;
  a future version will treat a blank line as a boundary between separate
  diagrams, so organising with them now is future-proof.

---

## What errors mean

`parse()` returns `{ ok, errors, warnings }`, each issue carrying a `line` and
`message`. If `ok` is `false`, fix the listed lines. Common messages:

| Message | Fix |
|---|---|
| `flow references undeclared node "X"` | add `X` to `@nodes` |
| `expected "<id> = <type>"` | malformed `@nodes` line |
| `@node X block is missing a closing "}"` | add the `}` |
| `unrecognised flow line: "…"` | the line isn't a valid arrow or `id:` header |
| `edge note block for "X -> Y" is missing a closing "}"` | add the `}` for that edge's `{ … }` block |
| `unknown directive: "@…"` | only `@meta`, `@vars`, `@nodes`, `@node`, `@flow`, `@doc`, `@fof` are valid |
| `unknown node type "X" for "Y"` | use one of the five standard types, or accept the warning |
| `api "X" is missing "method", "path"` | strict-mode hint — add the keys, or turn strict off while sketching |
| `@doc needs a name matching [A-Za-z0-9_]` | `@doc My Flow` → `@doc myFlow` |
| `@doc "X" repeated — merging` | two `@doc X` headers — rename one |
| `@fof needs "@fof <path> [as <name>]"` | malformed `@fof` line |
| `@fof "X" — add "as <name>"` | `@fof ./auth` → `@fof ./auth as auth` |
| `cannot resolve @fof "X"` | that file isn't in the workspace / folder |
| `circular @fof "X"` | two files `@fof` each other — break the loop |

---

## FML for agents

`fml` is one command that works from any repo. It runs flows, and it keeps a **code graph**
of the repo: which function calls which, which URL reaches which view, which tests and which
flows cover what. Ask it before you read files; it is faster and cheaper than grepping.

Install (Node 22.18+, no build step): `npm install -g github:joabeliot/FML`.
Every command takes `--json`. Exit codes: `0` ok, `1` a check failed, `2` wrong usage.

### The six commands, and when

| When | Command | What you get |
|---|---|---|
| Is this flow proven, and where | `fml flow status` | Per flow and environment: new, proven, changed since it was proven (names the code that differs), failing. `fml run --env E` records it; `fml flow mark <flow> --env production --note "…"` records what a person checked. Kept in `fml/status.json`: commit it. |
| Starting a session | `fml status` | Flows found, lint errors, last run of each flow, whether the graph is fresh, routes with no flow. Fast; never builds anything. |
| Before reading code to change it | `fml graph context <file>…` | The least you need to read: the file, then only the line ranges of its callers and callees, plus the tests and flows to run. With a token estimate. |
| Before changing a function, model or route | `fml graph impact <target>…` | Everything that depends on it, nearest first: symbols, routes, flows (with the step), tests. |
| Before committing or reviewing | `fml graph changed [--base main]` | The diff turned into changed symbols, their impact, and the flows to run. |
| To verify the change | `fml run --affected [--base main]` | Runs only the flows that diff touches. Exit 1 if any fails, and names the step. |
| Looking for what is not covered | `fml graph gaps` | Routes no flow exercises (and whether unit tests reach them). |

To find a name you only half remember: `fml graph search <text>`.

A **target** is a file (`shop/models.py`), a symbol (`Order`, `OrderViewSet.quote`,
`shop/models.py:Order`) or a route (`/api/shop/orders/42/`).

### What it looks like

```
$ fml graph context shop/pricing.py
read these (126 tokens; 89.4% less than reading the repo (126 vs 1192 tokens, estimated at 4 bytes per token))

shop/pricing.py  ~63 tok  — the file being changed
shop/views.py  ~63 tok  — calls PriceEngine
       26-30    OrderViewSet.quote  (calls PriceEngine)

tests: shop/tests/test_pricing.py
flows: fml/flows/checkout.fml
```

```
$ fml graph impact apply_discount
2 dependent symbol(s) in 1 other file(s) (2 exact/likely, 0 name-only); 1 route(s); 1 flow(s); 1 test(s)

dependents (2)
  1.00  exact     PriceEngine.quote  shop/pricing.py:9   ← calls
  0.53  likely    OrderViewSet.quote  shop/views.py:26   ← calls › calls

routes (1)
  0.39  likely    /api/shop/orders/{pk}/quote/  shop/urls.py:8  [server]   ← routes › calls › calls

flows that exercise this (1)
  0.29  likely    fml/flows/checkout.fml  steps: quote POST

tests (1)
  1.00  exact     PricingTests.test_discount  shop/tests/test_pricing.py:7  [test]   ← tests apply_discount
```

### Confidence: how much to trust an edge

Every call and use edge carries one of three words. The graph is built by reading syntax,
not by running a type checker, so it says how it knows.

| Word | It means | Treat it as |
|---|---|---|
| `exact` | Followed an import, a `self.`/`this.` call, or a name defined in the same file. | A fact. |
| `likely` | The receiver's type was inferred (an annotation, `x = Foo()`, a typed field, `Model.objects.get`), or the method is inherited. | True nearly always; glance at it. |
| `name-only` | Only the method name matched, on a receiver of unknown type. | A lead to check, not a fact. |

The score beside it (1.00, 0.53…) falls with each hop and with weaker edges, so the list is
sorted by how directly something depends on your target. `context` leaves `name-only` links
out unless you pass `--all`. Common method names (`get`, `save`, `post`…) are never
linked by name alone.

### Where things live

| Path | What | Commit it? |
|---|---|---|
| `fml/flows/**/*.fml` | The project's flows (the default; `fml new` writes here). | yes |
| `lore/fml/**/*.fml` | Also always searched: flows kept beside the project's lore. | yes |
| `fml/fml.json` | Optional settings: `{ "flows": ["tests/flows"], "graph": { "exclude": ["legacy/"] } }` | yes |
| `fml/graph/MAP.md` | A readable map: routes → handlers → flows, routes with no flow, screens, hubs. Changes only when the surface does. | yes |
| `fml/graph/graph.json`, `facts.json` | The index. Rebuilt from source on any machine (seconds). | no (git-ignored by a `.gitignore` the build writes) |
| `fml/status.json` | What each flow was proven against, per environment (hashes, names, dates). | yes |
| `fml/.state/` | The last run of each flow, for `fml status`. | no (ignores itself) |

`fml run checkout` finds `checkout.fml` in either flow directory; an explicit path always works.

### Running flows

```bash
fml run                        # every flow in the project (roadmaps are skipped)
fml run checkout               # one, by name or by path
fml run --affected             # only the flows the working-tree diff touches
fml run --affected --base main # …or everything since the branch point
fml run checkout --env staging # variables from Keel (below)
fml run checkout --env-file staging.env
fml run checkout --json        # one JSON document; secrets redacted
fml run checkout --dry         # print the request plan, send nothing
```

Where a flow's `{variables}` come from, first match wins: `--var name=value`, `FML_VAR_name` /
`FML_SECRET_name` in the environment, a `.fml.env` beside the flow, `@vars` in the file. With
`--env` or `--env-file`, a variable that is still missing is read from the environment by its
own name or in upper snake case (`{apiBase}` ← `apiBase` or `API_BASE`). Values that arrive this
way are treated as secrets and redacted in the log and the report, except a plain `http(s)` URL.

`--json` prints `{ tool, ok, actor, env?, summary, flows: [{ file, ok, passed, total, failedAt?,
failure?, report }] }`. It has the same shape for one flow or twenty.

### The graph, in a little more depth

```bash
fml graph build            # first time, or after a big checkout; --full ignores the cache
fml graph callers <symbol> # who calls it          fml graph callees <symbol>
fml graph tests-for <target>…                      fml graph flows-for <target>…
fml graph routes           # every route, its handler, its flows
fml graph hubs             # the most depended-on symbols: change these with care
fml graph stats            # counts, by kind and by confidence
```

- **You rarely need `build`.** Every query checks file sizes and times first and re-parses only
  the files whose content changed. `fml status` is the exception: it only reports
  (`graph-missing`, `graph-stale`), it never builds.
- It respects `.gitignore`, skips vendored and generated code (`node_modules`, `*.g.dart`,
  `*.freezed.dart`, build output) and Django migrations.
- Languages: Python (Django URLconfs with `include()`, DRF routers and `@action`, Flask and
  FastAPI decorators, models, serializers, views), Dart (Flutter widgets and their `State`,
  go_router routes, endpoint constants and enums), TypeScript/JavaScript (Express/Hono routes,
  Worker `pathname ===` routing, `fetch`, React components and `<Route>`), Rust (axum, actix).
- **Flows are part of the graph.** An `api` step's method and path are matched to a route in the
  repo (or, in a client app, to an endpoint the app calls); a `page` node with `route:` is matched
  to a screen. That is what `flows-for`, `gaps` and `run --affected` stand on.
- `-C <dir>` asks about another project; `--out <dir>` keeps the index somewhere else (nothing
  is written into that project).

Known limits, so you know when to double-check: dynamic dispatch and anything built at run time
is invisible; a URL assembled from several variables is not followed; FastAPI `include_router`
prefixes and Flutter `MaterialApp(routes:)` are not composed yet; a file with a syntax error is
indexed as far as the parser recovered (it is tagged `parse-errors`).

**Redirects.** A step follows a redirect, as a browser would. `redirect: stop` on an `api` node makes it answer with the redirect itself, so the step can say `expect: 302` and `assert.header.location: https://…`.

**Arrows.** `a -> b` is one step to the next; `a -200> b` labels it. Several on one line chain: `a -> b -> c` is `a -> b` and `b -> c`.

### Cases: what the project relies on, and what proves it

`fml/cases.md` is one line per behaviour that must hold, each pointing at its proof:

```
## Sign-in
- [CORE-AUTH-001] A wrong code is refused and no token is issued :: test: apps/identity/test_otp.py::OtpTests.test_wrong_code
- [CORE-AUTH-002] A code works once :: flow: fml/flows/sign-in.fml#verifyAgain
- [CORE-AUTH-003] Ten wrong codes lock the number for an hour :: GAP P1 (F-CORE-004)
```

- The id is `<PROJECT>-<AREA>-<NNN>` and is never reused. The sentence says what must be true.
- After `::` comes a proof: `test: <file>::<Class.method | function | "full test name">`,
  `flow: <file>#<step>`, or `GAP <P0..P9>` with an optional finding in brackets. Several proofs: repeat `:: …`.
- For jest, vitest and `flutter test`, the quoted name is what the runner prints: the groups and the title
  joined with spaces. Generated titles (`it.each`, `'$input is sent as $expected'`) are understood.

```bash
fml cases                  # 152 case(s), 121 proven, 31 gap(s) (P0 7, P1 17, P2 7); exit 1 if a proof no longer exists
fml cases --gaps           # the gaps, worst first        fml cases --areas   # proven / total per heading
fml cases --env staging    # also names cases whose only proof is a flow not yet proven in staging (--strict: exit 1)
fml cases --json [--all]
```

Run it in CI beside the tests: a renamed test or a deleted flow step then fails the build instead of
quietly leaving a case unproven.

### MCP: the same tools for an agent host

```bash
fml mcp install      # adds { "mcpServers": { "fml": { "command": "fml", "args": ["mcp"] } } } to .mcp.json
fml mcp config       # just print that snippet
```

`fml mcp` is a stdio server. Tools: `fml_context`, `fml_impact`, `fml_changed`, `fml_callers`,
`fml_callees`, `fml_tests_for`, `fml_flows_for`, `fml_gaps`, `fml_routes`, `fml_search`,
`fml_graph_stats`, `fml_list_flows`, `fml_lint`, `fml_run_flow`, `fml_status`. Each graph tool
refreshes the graph before it answers.

### With Lore and Keel

Both are optional; when one is missing FML says nothing and carries on.

- **Keel.** `fml run <flow> --env staging` in a repo with a `.keel.toml`, with `keel` on PATH,
  runs under `keel run -e staging -s <service> --`, so the flow's variables come from Keel.
  Values never appear in the log or the report.
- **Lore.** After a run, in a project with a `lore/` directory and `lore` on PATH, FML adds one
  line to the session log: `fml run fml/flows/checkout.fml (staging): 7/7 passed`, or the failing
  step. File names, step ids and counts only. `LORE_LOG=0` turns it off.
- **Who ran it.** Reports name the actor by the rule all three tools share: `LORE_ACTOR`, else
  `LORE_USER`, `git config lore.user`, the account `gh` is signed in with, `git config user.name`,
  else `$USER`.
- **`fml status --json`** has the shape Lore reads at session start:
  `{"tool":"fml","version":"0.2.0","ok":true,"summary":"…","items":[{"level":"warn","id":"routes-untested","text":"…"}]}`.

### `fml open`

Serves the visual editor on `http://127.0.0.1:4747` with this project's flows loaded; edits are
written back to the files. It listens on the loopback address only, refuses requests for any
other host name, and writes need a token that only the served page has.

## Testing a `.fml` file

### CLI — `node scripts/demo.ts path/to/file.fml`

The check to run when you **can't see the rendered canvas**. It prints `ok`,
every error/warning with a line number, then a full structural read of the graph:

```
=== examples/app.fml ===
ok: true

  flows:        3
    1. 4 nodes · 3 edges · entry: Login
    2. 3 nodes · 2 edges · entry: Cart
    3. 2 nodes · 2 edges · entry: (none — cyclic)
  nodes:        9   (7 page · 2 api)
  edges:        7
  entry points: 2   (Cart, Login)
  terminals:    3   (Denied, Home, Receipt)
```

| Line | Means | Catches |
|---|---|---|
| `flows: N` | N disconnected sub-graphs | a node you meant to wire that landed off on its own |
| `entry: (none — cyclic)` | that flow has no in-degree-0 node | a loop with no way in |
| `entry points` | every node nothing points at | a screen that should be reachable but isn't |
| `terminals` | every node that points nowhere | a dead end you didn't intend |
| `unwired` *(shown only if any)* | declared in `@nodes`, used in no arrow | a mistyped id, or a box you forgot to connect |

Add `--json` to also dump the parsed `{ meta, nodes, edges }`.

### Viewer

`npm run dev`, open `http://localhost:5173`, click **Open .fml** (or paste into
the **Source** panel to edit live and watch it re-render). Drag-and-drop works
too, and multi-select pulls in a whole `@fof` set at once.

What the viewer gives you beyond the picture:

- **Click a node or an arrow** → the right-hand property panel. Editing there
  writes straight back into the `.fml` source, into the right file when the doc
  came in through `@fof`. Comments and layout survive the edit.
- The panel knows the standard: it lists the type's expected keys as one-click
  chips and explains what the type means.
- **Build the diagram without typing FML.** Each of these is a small text edit
  to the `.fml`. Nothing gets re-printed, so your comments and formatting
  everywhere else stay as they were:
  - **+ Node** (toolbar) → pick a type. It's declared at the end of `@nodes`
    with a fresh id (`page1`, `api2`, …) and selected, ready to fill in.
  - **Rename** by editing the **id** field (Enter or click away). Every
    reference in the doc follows: the `@nodes` line, the `@node` block, and
    every arrow. An edge label that contains the old id is left alone. An id
    that's taken or invalid snaps back.
  - **Connect** by dragging from a node's handle (the dot on its bottom edge)
    onto another node. If the source already has a group in `@flow`, the arrow
    joins that group. Otherwise it's a new line at the end of `@flow`. The new
    arrow is selected so you can type its label.
  - **Delete** with the panel's **Delete** button or ⌫ / Delete. Deleting a
    node also removes its `@node` block, every arrow into or out of it, and
    any group it leaves empty, so nothing is left dangling.
  - **⌘Z / Ctrl+Z** undoes the last of these edits.
- **See where values flow (data wires).** Each `capture.<name>` is an output
  port on the right of its card, and each `{name}` a node uses is an input
  port on the left. Ports are always shown, so there's always something to
  connect to. A dashed orange wire joins the node that captures a value to
  every node that uses it. Selecting a node shows its wires; the **Data**
  toolbar button shows them all. Input ports also show where the value comes
  from:
  - **filled:** captured by a node
  - **hollow:** an `@vars` default
  - **hollow red:** a run-time input you'll be asked for
- **Wire a value by dragging.** Drag from an output port and drop it anywhere
  on another card. Then pick where `{name}` should go: appended to one of the
  card's fields, `auth: bearer {name}`, `query.<name>`, or a new key you type.
  It's the same text you'd have typed yourself. ⌘Z undoes it.
  Drop it **on an input port** instead and that reference is repointed:
  dropping `{code}` on a node's `otp` port turns every `{otp}` in that node
  into `{code}`.
- **Variables are nodes.** Every `@vars` entry, and every value nothing in
  the file supplies (a run-time input, drawn dashed red, "at run"), sits as a
  small pill to the left of the flow with one output port. Wire it like any
  other output. **+ Node → Variable** adds an `@vars` entry; select one to
  rename it (every `{name}` in the doc follows), set its value (giving a
  run-time input a value adds it to `@vars`), or delete it (its references
  stay, and become run-time inputs). Variable nodes aren't nodes in the
  `.fml`; they're a view of `@vars`.
- **Double-click a `flow` node** to drill into the doc its `doc:` key names.
- **Click a step badge** (top-right of a card) to spotlight that node's
  immediate `prev` / `next` neighbours and dim the rest.
- A node's **Code** tab shows its literal FML — the `@nodes` line plus its
  `@node { }` block — editable, with copy / apply / revert.
- A node's **About** tab lists every `{name}` it references and how it
  resolves — an `@vars` default, "captured by `<node>`", or "not set, asked
  for when run".
- **Drag a node** to hand-place it. The position is saved outside the `.fml`
  (never written into the file — layout stays automatic) and survives
  switching docs and back; auto-layout still runs for everything you haven't
  dragged.
- **Walkthrough** (bottom-right) lists the flow as plain steps; **the error /
  warning count** in the toolbar opens the issue list. Both collapse.
- **Esc** clears the selection, **⌘\\** hides the sidebar, **Save** downloads
  the entry file. The viewer always parses in loose mode (warnings, never
  blocked); pass `{ strict: true }` to `parse()` for the
  strict pass.

---

## Checklist before handing off a `.fml`

- [ ] Every screen and endpoint is declared in `@nodes`
- [ ] Types are `page` / `api`, or a deliberate custom type (`decision`, …)
- [ ] All ids match `[A-Za-z0-9_]` (no dashes, dots, slashes, spaces)
- [ ] Every id used in `@flow` exists in `@nodes`
- [ ] Endpoint `method` + `path` live in `@node { }` blocks, not the id
- [ ] Group branch lines are indented deeper than their `id:` line
- [ ] Each arrow has exactly one `>`
- [ ] Every edge `{ … }` note block opens on the arrow line and closes with `}`
- [ ] No `#` inside a `note:` value (it starts a comment)
- [ ] Every `flow` node has a `doc:` matching a `@doc` or `@fof` name
- [ ] No arrow crosses between `@doc`s — a `flow` portal does that instead
- [ ] Every `@fof` line has `as <name>` and a path with no extension
- [ ] Every `{name}` either has an `@vars` default, is `capture`d by an earlier
      node in the *same* doc, or is meant to stay unset (a secret)
- [ ] Every `decision` node has exactly one way forward — its `condition:` is
      documentation, not something the runner evaluates yet
- [ ] `node scripts/demo.ts <file>` parses clean and lints clean (the
      **checks** section is empty, or every remaining line is `info`)
- [ ] If it has `api` nodes: `node scripts/run.ts <file> --dry` shows the
      request(s) you expect, then `node scripts/run.ts <file>` actually passes
