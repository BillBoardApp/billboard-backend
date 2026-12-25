# website

The static public site for Billboard: the landing page, Help, How Billboard works, the privacy policy, the
acceptable-use rules, the roadmap, the page of every bill (Where bills stand) and the read-only shared-bill page. There
is no build step and no `package.json`: this directory is the site. `infra/lib/stacks/share-site.ts`
(`ShareSiteStack`) publishes it to S3 behind CloudFront at `billboard-project.com` and `share.billboard-project.com`.

## Files

| File | What it is |
|---|---|
| `index.html` | Landing page, and the shell for the shared-bill view. Its static preview tags (`og:*`, `twitter:*`) are written to fit a shared bill as well as the home page, because link previewers do not run `app.js`; there is no `og:url`. It carries the Smart App Banner (`apple-itunes-app`, app ID 6757132060) |
| `app.js` | Client-side routing for `/b/<guid>`, `/share/<guid>` and `/?guid=<guid>`, and the shared-bill page (below). The landing page keeps `index.html`'s own title and description |
| `styles.css` | Styles for every page, in the app's Civic Record design (below) |
| `support.html` | Help: contact (with privacy section 8's sentences, word for word, on keeping personal details out of the public repositories), deleting an account (in the app, or by email for someone without it: section 8.3 of the operations runbook, which is kept private), signing in, where you vote, reporting a problem with a summary, results and accessibility. |
| `about.html` | How Billboard works: who runs it (an independent project, open source with links to both repositories), where the data comes from, what the AI does and does not do, staying neutral, how results work, and the data fetcher |
| `privacy.html` | Privacy policy (legal-facing text: say so in the pull request when you change it). Section 8 covers the open-source code, builds from source and copies run by others |
| `acceptable-use.html` | Acceptable use: the rules for using the hosted service from a build made from source or from other code (legal-facing text, like the privacy policy). Its list is the same, word for word, as "Acceptable use of the hosted service" in `CONTRIBUTING.md` here and in billboard-ios: change them together. Link it as `/acceptable-use.html`, since CloudFront has no extensionless route for it |
| `roadmap.html` | Roadmap page |
| `bills.html` | Where bills stand, at `/bills` (below). No other page links to it yet: its menu link, a line on the landing page and Help come once it has been looked at live |
| `bills.js` | Fills in `bills.html`: loads the public bill files, counts, searches, filters, sorts and pages the list |
| `robots.txt` | `Disallow: /public/`, so crawlers do not call the bill API. `/b/` stays open, because some link previewers obey `robots.txt`; `app.js` keeps share views out of search with a `noindex` instead |
| `.well-known/security.txt` | How to report a security problem, in the RFC 9116 format: the private GitHub report and contact@billboard-project.com as contacts, the security policy, the canonical URLs and an Expires date that has to be renewed every year ("security.txt", below) |
| `favicon.ico`, `apple-touch-icon.png` | The 1.2 app icon at 16, 32 and 48 px (on its rounded navy tile) and at 180 px (full-bleed navy, which iOS rounds itself), drawn from the same layers as `assets/favicon.svg` |
| `assets/favicon.svg` | Favicon, and the app icon beside the App Store button: the 1.2 app icon's layers (`AppIcon.icon/Assets/*.svg` in the app repository), drawn flat |
| `assets/share-preview.png` | Social preview image (1200 × 630): the app icon's artwork alone, centred on the masthead navy. It sets no type, so it carries no font licence |
| `.gitignore` | Ignores `.DS_Store` |

The icons and the preview image come from the app icon. They are Billboard marks, which the Apache License does not
cover: see `TRADEMARKS.md` at the root of the repository.

## The shared-bill page

`app.js` fetches `/public/processed-bill?guid=<guid>` and renders, top to bottom:

1. **Front matter, official data first.** The not-affiliated line; the docket line (number, chamber, Congress) with a
   stamp; the heading, which is the bill's `officialTitle`, or its number when the record has none (the AI headline
   never takes its place); the companion line when the response has a `companionGroup` (APPF-23) that includes this
   bill ("Also introduced in the Senate as S. 570", linking to the other bill's page); the ended note; the last-updated
   time.
2. **The AI block**, set off by a rule down its edge and headed by the app's line, "Written with AI from the official
   text · Report a problem". Report a problem is a `mailto:` whose subject names the bill, as the app's
   `ReportProblem` writes it. Inside: the plain-language headline, Why it matters, the Bill Breakdown, the Summary
   (only the contracts fixture has one), and the topics and life areas, which the AI assigns too.
3. **Where it stands**: the introduction's date and the latest action in Congress's words. **How Congress voted**:
   each chamber's roll call from `officialVotes`, worded as the app's `CongressChamberTally`. **Committees** and
   **Actions** as the app lists them (`BillDisplayFormatting.timelineActions`): oldest first, each once, with plain
   type labels and never a raw code such as `IntroReferral`. A veto line (code 31000, or 30000 for a pocket veto) is
   labelled "Veto", not its type's "Sent to the President": of its two lines, the House's E30000 and the Library of
   Congress's 31000, the 31000 one is listed.
4. **Source**: "Read the bill on Congress.gov" from `link`, else GovInfo from the guid, as the app's `BillLinkSection`.
5. **Results**, drawn sealed, with the invite to vote in the app, the App Store button and, on iPhone and iPad only,
   "Open in app" (`billboard://`).

Rules the page keeps:

- **Stamps only for outcomes.** Passed, Failed, Vetoed and Became law (`Finalized`) are stamped. New and Updated
  describe Billboard's feed, not the bill, so they get no stamp; Where it stands shows the latest action instead. The
  status is not repeated as a row.
- **Vetoed** (project decision 2026-11-19): a response with `vetoed: true` is stamped Vetoed, in the Failed colour with
  a single rule, whatever status it keeps (Passed, or Failed once an override fails), and never a law. Like any
  outcome it stands over the ended stamp, as app 1.3 plans to.
- **The ended note** (REL-46), worked out from the date: "The 119th Congress ended on January 3, 2027. This bill
  did not become law. To move forward it would have to be introduced again." A Congress ends at noon Eastern on
  January 3 of the odd year after it, and the text is built from the bill's Congress, so it works for every Congress.
  New, Updated and Failed bills get it from then; a Passed bill, or one whose actions show a passage or the President,
  waits until February 1, because the actions that make a bill Became law can arrive weeks after it is signed. A bill
  that became law, or whose actions say so, never gets it, and nor does a status the page does not know. Simple and
  concurrent resolutions never become law: a passed one gets none, an unpassed one "This resolution was not agreed
  to". Joint resolutions say "This joint resolution did not become law". With the note, a New or Updated bill is
  stamped "Ended with the 119th Congress", as app 1.3 plans to.
- **Never shown:** Billboard users' votes or results (the public response carries none, INT-11), the AI's theme
  scores (`civicProfile`) and the In the news fields (`isPriority`, `priorityRank`, `priorityReason`), although the
  public response carries the last two.
- **Errors in plain words**, with the bill on Congress.gov when its number can be read from the link, and a link home.
- **Out of search**: share views add `<meta name="robots" content="noindex">`.
- **Labels from the app** carry a note in `app.js` naming the Swift file they come from, so a change in the app can be
  found here.

`app.js` renders the public processed-bill response described by `contracts/schemas/entities/processed-bill.v1.schema.json`.
When that contract changes, check the share page. CloudFront caches `/public/*` answers (60 seconds by default, at most
5 minutes), so the page can trail the API by that much: a companion appears or disappears up to a minute after the API
changes (section 12 of the operations runbook, which is kept private).

## Where bills stand

`/bills` sorts every bill of a Congress by how far it got, in the groups of the shared stage table, with a table to
search, filter and sort. `bills.js` reads the public bill files (`public-bills-index` and `public-bills-file` in
`contracts/`) at `https://bills.billboard-project.com/v1/`: the index first, for the counts and the time, then the picked
Congress's file with the recent file laid over it.

Rules the page keeps:

- **It works nothing out about a bill.** The group is on each row. A pair of identical bills is one line, the one of the
  bill that got furthest, and counts once.
- **The groups' names and meanings are the shared table's** (`contracts/tables/bill-stages.v1.json`), word for word, in
  `bills.html` for a reader without JavaScript and in `bills.js` for both lists. `test-website-bills.mjs` compares them.
- **Never sorted by votes or party,** and never a vote, a result, a theme score or an In the news mark: the files hold
  none. The usual order is the newest step or floor action first, with ceremonial resolutions last, as in the app.
- **The House's weekly lists are above the groups and not among them** (`houseLists` in the index): this week's and the
  next two, only for the Congress in office, in the list's order, with the leaders' choice said under them. The page says
  "this week" from the list's Monday on in Washington, shows nothing of a list from its `showUntil` on, also while the
  page is open, and never says that the House will vote or on which day. The app's rules are the same
  (`HouseLists.swift`).
- **What a reader searches for stays in the browser.** The view is in the address after `#`, which browsers do not send.
  Never put it after a `?`: the site's access logs keep that. `viewAddress` in `bills.js` makes every such address, and a
  check holds it to that. Nothing is stored on the reader's computer.
- **Search follows the app's** (`Features/BillBoard/BillsSearch.swift`): a bill's number in the usual spellings, or every
  word of the search in the headline, short titles, topics and life areas.
- **Accessible:** a real table with sort buttons (`aria-sort`), the new count read out after a change, everything by
  keyboard, and no meaning by colour alone. On a narrow window each row becomes a block, down to 320 px, and the filters
  fold away behind a line that says how many are on; the table's roles are written out in the markup because that styling
  can make a browser drop them.
- **It says how old it is:** when the list was last checked, with a warning over 3 hours.

## Design

The site uses Civic Record, the design app 1.2 shipped with, so a shared bill reads like the bill page in the app. The
values in `styles.css` come from the app's `Theme/BillboardTheme.swift` (`BillboardPalette`) and are set as custom
properties on `:root`, with a dark set (`prefers-color-scheme: dark`) and an Increase Contrast set
(`prefers-contrast: more`). Keep to the app's rules when you change a page:

- Paper below, ink on it. Navy is only the masthead; brand teal only the wordmark's BOARD and the current page in the
  masthead.
- Colour carries meaning only, and always with the word: the status stamps (Updated, Passed, Failed, Vetoed, Became
  law) and the Yea and Nay heads and bars of How Congress voted and the sealed Results sheet. Links and buttons are
  ink.
- One face per job, from the reader's own system fonts (the CSP allows no font files): a condensed sans for
  headlines and the wordmark, a serif for reading text, a monospace for the docket (numbers, dates, stamps), and the
  system sans for everything else.
- Rules, not boxes: a thick-over-thin rule under front matter, a 2 px rule over section heads, hairlines between
  sections and dotted rules between ledger rows. No shadows, gradients or animation.
- Never official-looking: no seals, flags, domes or government emblems.
- Text contrast meets WCAG 2.2 AA in light and dark, and 7:1 under Increase Contrast, by the same maths as
  `BillboardColorMath` in the app's `Theme/BillboardTheme.swift`. Check any new text and background pair.

The shared bill never shows other people's votes: the public response carries none (INT-11), so its Results section
is drawn sealed.

## Every page

Each page carries its own copy of the masthead and the footer, since there is no build step. Copy them from
`index.html` when you add a page, and mark the current page with `aria-current="page"` on its own link only. The
footer carries the approved open-source line (the Apache License 2.0 and links to billboard-ios and
billboard-backend), the approved not-affiliated sentence, word for word ("Billboard is an independent project and is
not affiliated with Congress or any government agency."), then How Billboard works, Help, Privacy, Acceptable use,
Code of conduct, Contributing and Trademarks (`CODE_OF_CONDUCT.md`, `CONTRIBUTING.md` and `TRADEMARKS.md` in the
backend repository on GitHub) and Report a security problem (the backend repository's security policy). Each footer
link is a 44 px target, and the list wraps at phone width. `scripts/ci/check-website-chrome.mjs` (in
`npm run check`) fails when a page's masthead or footer differs from `index.html`'s, when a footer lacks that
sentence, when a page marks another page as current, or when a page still holds a drafting placeholder in capitals
and brackets, such as `[EFFECTIVE DATE]`.

## Keeping it current

Several pages copy text that changes elsewhere: the App Store text (the landing page), the app's labels, the AI line
and the About sentence (the shared bill, the landing page and How Billboard works), help steps that name app screens,
and the roadmap. With each app release, check the landing page, Help and the roadmap against it. Help, How Billboard
works and the roadmap carry a "Last reviewed" date: change it when you check them. Keep version numbers, counts of
states and polling schedules out of the copy. Help's line about the new House maps comes out by 2027-03-31 (a comment
beside it says so).

## Local preview

From the repository root:

```bash
node --check website/app.js
python3 -m http.server 8080 --bind 127.0.0.1 --directory website
```

The page of bills needs its files, which only the live site may read, so serve it with
`node scripts/preview-website.mjs` instead: it answers with the contracts' made-up sample, or with the files of a folder
you name, and sends the site's Content Security Policy.

Open http://127.0.0.1:8080/, `/support.html`, `/about.html`, `/privacy.html`, `/acceptable-use.html` and
`/roadmap.html`. `--bind 127.0.0.1` keeps the server off your local network. Only CloudFront serves the share routes
(`/b/<guid>`, `/share/<guid>`) and the extensionless `/privacy`, `/roadmap`, `/support`, `/about` and `/bills`, and proxies
`/public/processed-bill` to the API, so locally `/?guid=<guid>` shows the share shell and then its plain "couldn't
load" error.

`npm run check` at the root checks `app.js` and `bills.js` with `node --check`, runs
`scripts/ci/check-website-chrome.mjs` (above),
`scripts/ci/check-security-txt.mjs` ("security.txt", below) and `scripts/ci/test-website-app.mjs`, which loads
`app.js` in Node and checks the ended note on faked dates (January 3 before and after noon Eastern, February 1,
resolutions, Passed bills, a later Congress), the action list, the roll-call wording, Report a problem and the source
link. `scripts/ci/test-website-bills.mjs` does the same for `bills.html` and `bills.js`: the words and order of the shared
stage table, the counts, search, filters, sorting, the House's weekly lists, links to a view, and a file that is missing or
old. The infra tests
package this directory.

## security.txt

`.well-known/security.txt` tells security researchers how to reach the project (RFC 9116). It lists, in order of
preference, the private vulnerability report on GitHub and contact@billboard-project.com, then the security policy
(`SECURITY.md` at the root of the repository), the two URLs it is served at and the preferred language. Keep its
contacts in step with `SECURITY.md`.

Its `Expires` date must stay in the future, and RFC 9116 recommends less than a year ahead.
`scripts/ci/check-security-txt.mjs` (in `npm run check`, so in every pull request and before each deploy) checks the
fields and fails from 30 days before `Expires`, with a message that says how to renew. To renew it:

1. Set `Expires` to midnight UTC 364 days from today; the check's message gives that date. The check fails if it is
   more than a year away.
2. Check that the other fields still hold: the contacts and policy against `SECURITY.md`, and the canonical URLs
   against the site's domains.
3. Run `npm run check`, then merge and deploy. The file is only renewed once it is live: check
   https://billboard-project.com/.well-known/security.txt.

`node scripts/ci/check-security-txt.mjs --now=<date-time>` runs the check as if it were that time, to try the message.

## Content Security Policy

CloudFront serves every page with `SHARE_SITE_CONTENT_SECURITY_POLICY` from `infra/lib/stacks/share-site.ts`:
`default-src 'none'`, with `script-src`, `style-src` and `img-src` limited to `'self'`, `connect-src` to `'self'` and the
public bill files' address (`https://bills.billboard-project.com`, for `bills.js`), plus
`base-uri 'none'`, `form-action 'none'` and `frame-ancestors 'none'`. The local server sends no policy, so anything
it blocks works locally and breaks only in production. Do not add:

- inline `<script>` or `<style>` blocks, `style="..."` attributes (in HTML or in markup that `app.js` builds), or `on*`
  handler attributes such as `onclick`;
- `data:` or `blob:` URIs, images, scripts or styles from any other origin, or `fetch` calls to one that is not in
  `connect-src` (plain `<a href>` links to
  other sites are fine);
- fonts of any kind, including self-hosted ones (there is no `font-src`);
- forms, iframes or a `<base>` tag.

Setting properties through `element.style` in `app.js` is allowed. If a change needs anything on the list, change the
policy in `share-site.ts` in the same pull request.

## What gets published, and when

- Everything in this directory is uploaded to the site bucket except `SHARE_SITE_ASSET_EXCLUDES` in `share-site.ts`:
  `.git*`, `.github`, Markdown files, `.DS_Store` and `.nvmrc`. Do not add scripts, notes or other non-site files.
- The site is published by a deployment, and a deployment is the **full** release, not just the site: `cdk deploy` of
  every stack, then CodeDeploy for any Lambda whose code changed (`../infra/README.md`, "Lambda release flow"). Which
  pipeline, branch or approval starts one is the deployer's own setup.
- Each deploy that changes the site re-syncs the bucket (removing files that are gone) and invalidates `/*` on the
  CloudFront distribution, so new or renamed pages and assets need no infra change. The bucket deployment sets each
  file's content type from its extension (`robots.txt` text, `favicon.ico` an icon). `.well-known/security.txt` has its
  own CloudFront behavior, whose response headers policy adds `charset=utf-8` to its `text/plain` (RFC 9116 asks for
  it); the CloudFront function passes it, like any path with a dot, unchanged. An extensionless route such as
  `/support` needs a line in the CloudFront function in `share-site.ts` and its test; a path the function does not
  know is served the landing page.
