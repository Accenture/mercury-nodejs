- [ ] **RFC-0019 work package 8 in this pack: the log lines by the engines' rules and the elective log-masking
  extension - BUILT 2026-12-06 and OPENED as #160 and #161 (the maintainer, in the Java engine's session: "please proceed with
  WP8 for the language packs"; then "Yes, open them"); both MERGED the same day (merges `673c06f` and
  `91bdb4f`).**
  Two commits: `6db4358` on `fix/log-credential-hardening` (the trace path, `maskUrl()`, the refused
  endpoints, the trace record at any level, the pages), merged as #160; and `40d40a5` on
  `feat/log-masking-extension` (`setLogWriter()`, `extensions/log-masking`, the guide page), #161, whose
  base GitHub moved to `main` when the first branch was deleted, marked ready on the maintainer's word and
  merged. The
  Python twin is built the same way in its repository. The rule is [[log-lines-by-the-engines-rules]].
  **Ruled (the maintainer, 2026-12-06): "Your notes about OTLP and MCP. Both of these protocols do not use
  plain user id and password encoded in URL so it should not be a security issue."**
  - **No refusal is built for the `url` of an MCP server.** The MCP binding's line with the error text of the
    MCP SDK (`MCP binding cannot start - ...`) stays declared on the page; the server file has `headers` for
    a credential.
  - **The endpoint of the OpenTelemetry forwarder:** what #160 merged stays - the refusal when the forwarder
    starts. That it stays is my reading of the ruling.

  **Ruled 2026-12-07 (the maintainer), on two findings of the survey:**
  - "user id and password inside ask.reply.url or ask.graphs entry are rejected. Use bearer token if user
    authentication is needed. Same as the design for event-over-http's target URL that is under this framework
    so we can enforce. Yes add a headers map for supporting the authorization header." Built: both settings
    stop the start by a text that names the key and never the URL, and an entry of `ask.graphs` takes
    `headers`, which the re-advice and the resume carry; the shared vector file is version 6.
  - "follow the Java reference implementation. For Node.js, the object should be converted to a JSON string
    instead of [object Object]." Built: the line for a failure that no caller waits for writes a text as it
    is and a map or a list as a JSON string, in both packs. The Java worker writes the error's text there.
    **A correction:** this thread said that the line wrote a structured body in full. That held for the
    Python pack; here a map was written as `[object Object]` and a list as its items joined by commas.
  - Mine, and not ruled: the check is derived from `maskUrl()`; a list entry's `entry` and header values
    resolve `${NAME:default}` references; a header's name is an HTTP token, read without regard to case, and
    may not be `x-correlation-id`, `content-type` or `accept`; its value is printable ASCII and not empty.
  BUILT 2026-12-07 and OPENED the same day as pull request #164 (one commit, `771b85e`, on the branch
  `fix/log-survey-rulings`; the maintainer: "Yes, commit and open the two PRs"). The Python twin is
  mercury-python #104 (`5999af2`). Both MERGED 2026-12-07 (here the merge `2dc6c77`).

  **What the survey found and left, for the maintainer's ruling:**
  - **Not built:** a refusal for a rule that uses more than the shared pattern subset, which the page
    declares and no check enforces; the analyzer re-scan of this change.
  **Driven live 2026-12-06** with the two engines and the Python pack, the released version of each runtime
  as the control (mercury-composable `docs/test-reports/log-content-live-drive.md`); RFC-0019 was accepted as
  ADR-0040 the same day (mercury-composable #723).
  **Next:** the item that is left, for the maintainer's ruling.
  - origin: 2026-12-06-161509
  → serves: vision-mercury-nodejs
  <!-- id: log-credential-hardening-nodejs | created: 2026-12-06 | last_used: 2026-12-07 | uses: 3 | tier: working | origin: 2026-12-06-161509 -->
