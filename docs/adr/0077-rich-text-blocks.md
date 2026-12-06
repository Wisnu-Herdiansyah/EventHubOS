# ADR-0077: Rich text as structured blocks, never stored HTML

- Status: accepted; built (microsite text section and announcements)
- Date: 2026-11-26
- Closes: D13 (rich-text format and sanitizer)

## Context

Event pages and announcements are plain text today. Organizers want headings, emphasis, lists
and links. The architecture rule is that section instances are typed and versioned with
validated schemas, and **no tenant HTML is ever executed** (ADR-0020). Decided with the product
owner on 2026-11-26.

## Decision

Rich text is stored as **structured blocks**: typed JSON validated by a versioned schema and
drawn by EventHub's own renderer. **No HTML is ever stored or accepted**, so there is nothing to
sanitize.

- **Blocks:** paragraph, heading (levels 2 and 3), bulleted list, numbered list, quote.
- **Inline:** text with **bold** and _italic_ marks, and links.
- **Links:** `https:` and `mailto:` only. They open with `rel="noopener noreferrer"`, and the
  address shown is the address used.
- **Limits:** depth, block count and text length, enforced by the schema.
- **Rendering:** the site and the email renderer map each block to fixed markup. Emails get a
  plain-text version too.
- **Plain text keeps working:** existing plain-text fields stay valid; a field moves to blocks
  in a new schema version, as sections already do (ADR-0020).

Set aside: a **Markdown subset** (output still has to be sanitized, and edge cases differ
between parsers) and **sanitized HTML** (the largest attack surface).

## Built: the microsite text section

- **Model** (`packages/microsite/src/rich-text.ts`):
  - Blocks: `paragraph`, `heading` (level 2 or 3), `quote`, and `list` (ordered or not). A list
    holds inline content only, so nothing nests deeper than a link.
  - Inline: text runs with `bold` and `italic` (present only when true), and links whose text
    is runs.
  - The limits and the link rule (`isSafeHref`) live in `@eventhub/kernel`, so the API and the
    renderer use one definition.
- **Limits:**
  - 100 blocks, 100 inline items per block, 50 list items;
  - 2,000 characters per run, 2,000 per address, 20,000 in all.
  - A run is one line with no control characters; spaces between runs are kept.
- **Links:**
  - The address must parse as a URL with the `https:` (with a host) or `mailto:` (with an @)
    scheme, with no whitespace or control characters.
  - So `javascript:`, `data:`, `http:`, relative and protocol-relative addresses, and addresses
    the URL parser would silently repair are refused.
  - The renderer checks again rather than trust stored data, and links carry
    `rel="noopener noreferrer"`.
- **Text section v2** (`TextSectionV2`, `content`):
  - New text sections and starter pages use it; v1 stays valid for published revisions.
  - A draft opens upgraded: each blank-line-separated part of the plain text becomes a
    paragraph, and nothing is read as formatting.
- **Rendering:** fixed markup only. Paragraph, `h3`/`h4` (below the section's `h2`),
  `blockquote`, `ul`/`ol`, `strong`/`em`, and `a` with text nodes; never HTML.
  `richTextToPlain` gives the plain-text version (link addresses in brackets) for emails.
- **Editor** (admin builder):
  - Each block is a type and a text box. Bold, Italic and Link buttons write a short shorthand
    (`**bold**`, `*italic*`, `[text](https://…)`, with `\` escapes) around the selection.
  - The shorthand is converted to blocks on every change. It is never stored or sent.
  - A link that would be refused is flagged on its block, and the preview is EventHub's own
    renderer.
  - Empty blocks and list lines are left out, so a block being typed never blocks a save.
- **Tests:**
  - **Unit:** links refused and accepted; parsing, escapes and a round trip of the shorthand;
    the upgrade from v1; the editor model.
  - **Integration:** every block type saved and served; links refused (including
    whitespace-repaired ones); HTML blocks, unknown fields, wrong levels, empty content and
    line breaks refused; limits at and over the edge.
  - **Mutation checks:** 19 of 19 caught.
  - **Browser:** bold from the toolbar, links with their `href` and `rel`, a refused link
    explained, a list block, and content surviving a save and reload, with axe checks.

## Built: announcements

- **Shared code.** The block types, the limits, the link rule, `richTextToPlain` and a new
  `richTextToHtml` live in `@eventhub/kernel`, used by the API, the worker and the site's
  renderer (which re-exports them), so all three agree.
- **Email HTML.** `richTextToHtml` uses fixed tags only: `p`, `h2`/`h3`, `blockquote`,
  `ul`/`ol`/`li`, `strong`/`em`, and `a` with `rel="noopener noreferrer"`.
  - Every text and attribute is escaped: `& < > " '`.
  - Links are re-checked, and an unsafe stored link comes out as plain text.
  - `EmailMessage` gains an optional `html`, only ever produced by EventHub's renderers. The
    Resend adapter sends it beside `text`, which is always sent.
- **Storage** (migration `0042`, expand-only):
  - `announcement.content` holds the blocks, null for plain-text announcements; it is capped
    in size and must be an object with a `blocks` array.
  - `body` stays the plain-text version, so every reader of it keeps working.
  - The worker reads the content through `announcement_content`, a SECURITY DEFINER function
    granted to the worker only and scoped to the organization.
- **API.** `POST …/announcements` takes `body` (plain text) or `content` (rich text), not both
  and not neither.
  - With `content`, `body` becomes its plain-text version, which must fit in 5,000 characters.
  - The response returns `content`.
  - Cancellation notices stay plain text.
- **Worker.** A rich-text announcement goes out with both versions. The HTML is the rendered
  blocks inside a minimal email: greeting, footer and event link, with every name escaped.
  Plain-text announcements are sent as before.
- **Admin.** The announcement form uses the same block editor and shows a preview, and a
  message kept after an error is restored. Sent rich-text announcements show formatted in the
  list.
- **Tests:**
  - **Unit:** the HTML renderer (tags, escaping of text and of a quote in an address, unsafe
    links as text) and Resend sending `html`.
  - **Integration:** HTML and text emails, with names and organization containing markup;
    content stored without HTML; plain text staying text-only; body/content rules, refused
    links and the plain-text limit; the worker function scoped to its organization.
  - **Mutation checks:** 15 of 15 caught. One survivor changed nothing in behaviour and was
    replaced by a stronger mutation.
  - **Browser:** bold and a list in the form, preview, message kept after an error, both
    email versions, and the formatted message in the list.
