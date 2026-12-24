# Developing Folio

Folio is built with React, pdf.js (rendering, text and forms) and pdf-lib
(writing), and packaged for Windows with Tauri. The [README](../README.md)
covers installing and using it; this covers building, releasing and how it
works.

## Run it

```bash
npm install
npm run dev
```

Then open http://localhost:5180.
`npm run build` produces a static site in `dist/`.

## Desktop app (Windows)

The desktop app is built with [Tauri](https://tauri.app). It uses the WebView2
(Edge) engine that comes with Windows, so it renders exactly like the browser
version.

```bash
npm run app
```

```bash
npm run app:build
```

`npm run app` runs the app with hot reload. `npm run app:build` builds the
installer at `src-tauri/target/release/bundle/nsis/Folio_<version>_x64-setup.exe`.
The installer:

- installs per user, so no admin rights are needed
- adds Folio to the Start menu
- registers it for `.pdf` files ("Open with Folio", or set it as the default)
- adds the entries in Explorer's right-click menu, for the current user only
  (`src-tauri/windows/explorer.nsh`, see [Explorer entries](#explorer-entries))

The app adds native Open/Save dialogs and true save-in-place: Ctrl+S writes
through a temporary file, so a failed save never damages the original. Opening
a second PDF from Explorer hands it to the running window, in a new tab. Closing
with unsaved changes asks first, web links in documents open in your default
browser, and the window reopens at the size and place you left it.

Building needs Rust (stable, MSVC) and the Visual Studio C++ build tools.

### Explorer entries

| Entry | On | Starts |
| --- | --- | --- |
| Convert to PDF with Folio | images, Word, Excel and PowerPoint files | `folio.exe --convert "<file>"` |
| Combine in Folio | PDFs | `folio.exe --combine "<file>"` |
| Reduce size with Folio | PDFs | `folio.exe --reduce "<file>"` |

They live under
`HKCU\Software\Classes\SystemFileAssociations\.<ext>\shell\Folio.*`, which adds
to a file type whichever program opens it. The installer writes them through
Tauri's NSIS hooks (`bundle.windows.nsis.installerHooks`), also on every
update, and the uninstaller deletes them, along with the keys around them that
are left empty. Windows 11 shows such entries under **Show more options**; its
short menu only takes entries from signed, packaged apps.

Explorer starts `folio.exe` once for every selected file (up to 100). Each
start hands its file to the window that is already open
(tauri-plugin-single-instance): `launch_of` in `src-tauri/src/lib.rs` reads the
command line, `Launches` keeps what arrived until the page collects it
(`take_launches`, after a `launch` event), and `launched` in
`src/lib/batch/job.ts` waits 600 ms for the rest of the files before it opens
Batch actions with the files and the step filled in. Nothing runs until you
click Run. When Folio isn't open yet, a named mutex (`turn`) lets the starts
through one at a time, since two at the same moment could both become the
window.

To try it without installing, start the exe with the same arguments. To check
the installer script, read `src-tauri/target/release/nsis/x64/installer.nsi`
after a build. `test/explorer.test.ts` compares the script with the file types
Folio converts and the options `lib.rs` reads.

## Releases

Pushing a version tag builds the installer on GitHub Actions
(`.github/workflows/release.yml`, windows-latest, tauri-action) and publishes a
GitHub Release with the installer, its update signature and `latest.json`.
Installed copies check
`https://github.com/Gideonbuehler/folio/releases/latest/download/latest.json`
(`plugins.updater.endpoints`): quietly a few seconds after starting (a found
update only shows as an **Update** button in the header), and from
File > Check for updates. The prompt never closes unsaved work: it saves every
document first (Save and install) or waits (Install on next start). Installing
restarts Folio and reopens the documents that were open. File > About Folio
shows the version. Prereleases (`v1.2.0-beta.1`) are published but not offered
as updates.

Make a release:

```bash
npm run bump -- 0.2.0
```

That sets the version in package.json, package-lock.json,
src-tauri/tauri.conf.json, Cargo.toml and Cargo.lock (`patch`, `minor` and
`major` work too) and prints the commit, tag and push commands. Write the
release notes in the tag message (`git tag -a v0.2.0 -m "..."`): they become
the release body and the text in Folio's update prompt. Push the tag on its own
(`git push origin v0.2.0`), after the branch: for v0.2.0, pushing both in one
command didn't start the workflow. The workflow refuses a tag that doesn't match
the version. Actions > Release > Run workflow only builds the installer and
keeps it as a workflow artifact.

### Setup

1. **Updater key.** The key pair was generated with `tauri signer generate`.
   Only the public key is in the repo (`plugins.updater.pubkey`). The private
   key is `%USERPROFILE%\.tauri\folio-updater.key`, its password in
   `folio-updater.key.password` next to it. They go in the repository secrets
   `TAURI_SIGNING_PRIVATE_KEY` (the key file's contents) and
   `TAURI_SIGNING_PRIVATE_KEY_PASSWORD`. Keep a backup (a password manager):
   if the key is lost, installed copies can't update any more and need a
   manual reinstall.
2. **Code signing (optional).** Unsigned installers make SmartScreen warn
   ("Windows protected your PC"). Updates are verified by the updater key either
   way. Release builds call `scripts/sign-windows.mjs` for every binary
   (`src-tauri/tauri.release.conf.json`); it signs with whatever these secrets
   provide and leaves files unsigned when there are none:
   - **Azure Artifact Signing** (formerly Trusted Signing), about $9.99 a
     month, the cheapest option; individuals in the US and Canada only
     (organizations also in the EU and UK), identity check takes a few days.
     Create an Artifact Signing account and a Public Trust certificate
     profile, an app registration with the signer role on it, then add
     `AZURE_TRUSTED_SIGNING_ENDPOINT` (for example
     `https://eus.codesigning.azure.net`), `AZURE_TRUSTED_SIGNING_ACCOUNT`,
     `AZURE_TRUSTED_SIGNING_PROFILE`, `AZURE_TENANT_ID`, `AZURE_CLIENT_ID`,
     `AZURE_CLIENT_SECRET`.
   - **OV certificate** from a CA (DigiCert, Sectigo, SSL.com, Certum), about
     $150–300 a year, worldwide. Since 2023 new keys must live on a hardware
     token or cloud HSM, so a plain .pfx usually means a CA's cloud signing
     export or an older certificate: add it base64-encoded as
     `WINDOWS_CERTIFICATE` with `WINDOWS_CERTIFICATE_PASSWORD`. For a USB
     token, sign on your own machine: `WINDOWS_CERTIFICATE_THUMBPRINT`, then
     `npm run app:release`.
   - EV certificates ($400+ a year) no longer skip SmartScreen (since 2024),
     so they aren't worth it here. With any of these, warnings fade as signed
     releases build reputation.

A signed release build locally: set `TAURI_SIGNING_PRIVATE_KEY` (the key file's
path or contents) and `TAURI_SIGNING_PRIVATE_KEY_PASSWORD`, then
`npm run app:release`. `npm run app:build` stays unsigned and needs no key.

## Tests

```bash
npm test
```

runs the regression suite (Vitest, in Node) against the code that rewrites
PDFs: Edit mode (`content.ts`), redaction (`redact.ts`), saving (`export.ts`)
and merging signed copies of signature requests (`requests.ts`). It also covers
batch runs (`batch.test.ts`: good, encrypted and damaged files in one run,
cancelling, results that never replace a file), watermarks, page numbers and
Bates numbers (`pagemarks.test.ts`) and the Explorer entries
(`explorer.test.ts`), and forms: detecting fields on a digital page, on a
crooked and grainy scan of it and on papers that aren't forms, the field formats
and calculations with the scripts written for them, and form data in and out.
`cargo test --lib` in `src-tauri` checks the command line and the write that
never replaces a file. `npm run
test:watch` reruns it on every change; `npm run typecheck` checks the app and
the tests. GitHub Actions runs both on every push and pull request
(`.github/workflows/test.yml`).

The test PDFs are built in memory on each run by `test/fixtures.ts`, the way
real exporters write them: Word-style tagged pages with TrueType and Type0
fonts and cropped pictures, a PowerPoint slide, pages wrapped in form
XObjects, rotated and cropped pages, encrypted files, AcroForms with
bookmarks and links, Greek, Cyrillic and Chinese text, and a scanned page.
Nothing generated is written to disk. The app's browser APIs (canvas,
FontFace, fetch of `public/`) are provided by `test/setup.ts` with
`@napi-rs/canvas`, which draws with Skia like Chrome, so redaction of images
and the flatten fallback run in Node too.

## Folio Sign (signing server)

`server/` is a small self-hosted signing service for Folio: Node 22.18 or
newer, no database (requests are JSON files and PDFs in a data folder), and
SMTP for mail. It serves Folio's built web app as the signing page.

```bash
npm run build
```

```bash
cd server
```

```bash
npm install
```

```bash
npm run new-key
```

Put the settings in `server/.env` (or the environment):

```
FOLIO_SIGN_KEYS=alice=<the key from new-key>,bob=<another key>
FOLIO_SIGN_PUBLIC_URL=https://sign.example.com
SMTP_URL=smtps://user:password@smtp.example.com:465
MAIL_FROM="Folio Sign <sign@example.com>"
```

```bash
npm start
```

Each sender enters the server address and their key in File > Signing
services. Without `SMTP_URL`, mail is written to `server/data/outbox` as .eml
files, which is how to try it locally: in development, run the server, set
`FOLIO_SIGN_PUBLIC_URL=http://localhost:5180` so links open the Vite dev server
(which forwards `/api` to the server on port 8787), and use
`http://127.0.0.1:8787` as the address in Folio. Other settings
(`FOLIO_SIGN_PORT`, `FOLIO_SIGN_HOST`, `FOLIO_SIGN_DATA`, `FOLIO_SIGN_WEB`,
`FOLIO_SIGN_MAX_MB`) are described in `server/src/config.ts`.

For real use, run it behind HTTPS (a reverse proxy such as Caddy or nginx in
front of port 8787, which also sets `X-Forwarded-For` so the audit trail gets
signers' addresses) and back up the data folder. Signing links are long random
tokens; anyone with a link can sign as that signer, which is the same trust a
signing email gives.

## OCR languages

Folio ships with English. Each language is a `@tesseract.js-data/<code>`
package, so adding one is a single dependency, for example German:

```bash
npm install @tesseract.js-data/deu
```

`npm install` copies every installed language into `public/tesseract`
(`scripts/copy-tesseract-assets.mjs`), and Folio recognizes pages with all of
them together (here `eng+deu`). Language codes are listed in
`node_modules/tesseract.js/docs/tesseract_lang_list.md`.

## How it works

- **Edit** (E): click any paragraph or list item to rewrite it in place. It
  keeps the size, color and line spacing and reflows within its column. Drag an
  existing image to move it, use the corner handles to resize it, or press
  Delete to remove it. Double-clicking text in Select mode does the same thing.
  The page is re-rendered with the change applied to its real content (see
  `src/lib/live.ts`), so whatever is underneath, such as a gradient or a photo,
  shows through. Saving applies the same content-stream rewrite, so the
  original isn't just covered over.
- Fonts: rewritten text keeps the original's look and line breaks. Where the
  PDF embeds a complete font (or a subset that has every character you type),
  that font is reused. Otherwise the text is set in a bundled font with the
  same character widths: Carlito for Calibri, Caladea for Cambria, Liberation
  Sans, Serif and Mono for Arial/Helvetica, Times and Courier. Characters a font
  lacks fall back, per character, to Noto Sans, Noto Sans Symbols 2 and Droid
  Sans Fallback (Chinese, Japanese, Korean), so any text those cover saves as
  real, searchable text. The fonts ship with the app and add 5.7 MiB to the
  installer (3.9 to 9.6 MiB; see `public/fonts/README.md`). Saved files embed
  only the glyphs used.
- Annotate: highlight, underline, strikethrough (select text, or use the
  pop-up that appears), sticky notes, comments on anything. These are saved as
  real PDF annotations.
- Stamp (toolbar, or P): Approved, Draft, Confidential and the other usual ones,
  stamps that add your name, the date and the time, and your own from text or a
  picture. Click to place one, or drag to size it. Your own stamps are kept on
  this device (IndexedDB, key `stamps`). They are saved as Stamp annotations
  with the PDF standard's names where it has one, drawn upright on rotated
  pages, and with their wording as the annotation's text.
- Comment threads: any comment can be answered, at any depth, and given a status
  (accepted, rejected, completed, cancelled), in its pop-up on the page or in
  the Comments panel. That includes the comments a file already has, whoever
  wrote them: Folio reads them when the file opens. You can reword your own,
  and delete any comment or answer. Everything is undoable.
  - Answers are saved as Text annotations in reply (`/IRT`, `/RT /R`) and
    statuses as state annotations (`/StateModel (Review)`, each following the
    same person's last one), as the PDF standard describes. The file's own
    comments keep everything Folio doesn't change, including other readers'
    private check marks. Rewording one drops its rich text version (`/RC`),
    which readers would show instead.
  - A shape with a comment is saved as a Square, Circle, Line or Ink annotation
    that looks the same; other edits get a note beside them. Comments on
    redaction marks aren't saved.
  - Redacting a comment's spot takes its answers, statuses and pop-ups along.
  - The panel filters by type, author (who commented or answered) and status,
    and sorts by page or date. Its badge counts comments only; form fields,
    signatures and other edits are under Type > Page edits, where they can get
    a comment. Filters start over for each document.
  - Comment summary (the panel's button, or Tools > Review) makes a PDF listing
    every comment by page, with its author, date, quoted text, status and
    answers, and opens it in a new tab.
  - Edits of a file's comments are `ExistingObj`s: they hold only what changed
    and draw nothing.
- Draw: pen, rectangle, ellipse, line, arrow, text boxes, images, whiteout.
- Fill & sign: fill form fields, then draw, type or upload a signature, and add
  dates or check marks.
- Sign with certificate (Tools menu): draw a box (or pick an empty signature
  field), open your digital ID (.pfx/.p12; the password is typed into the
  dialog, used once to open the file and never stored), choose a saved
  handwritten signature or just the name, and Folio saves a signed copy. The
  signature is PAdES baseline B-B (ETSI.CAdES.detached, SHA-256, RSA or EC),
  added in an incremental update after all other changes, so its byte range
  covers the whole file. An unchanged file is signed as is, so signatures
  already in it stay valid (countersigning). Opening a signed PDF shows who
  signed, when, and whether the file was changed since; saving an unchanged
  signed file keeps it byte for byte, and saving edits warns first because
  the rewritten file can't keep the old signatures. Folio checks the signed
  bytes and the signature, not certificate authorities or revocation.
- Create forms (F, or the form field button in the toolbar): drag to place
  text fields, multi-line text fields, check boxes, radio buttons (buttons with
  the same group name are one choice), dropdowns and signature fields. Set the
  name, tooltip, required flag, default value, font size and choices in the
  context bar or the properties dialog (double-click a field). Saving writes
  real AcroForm fields with appearances, fillable in any reader; "Make fields
  fillable now" does the same in place so you can fill them in Folio straight
  away (Undo turns them back into editable designs).
- Detect form fields (Tools menu): finds blank lines, dotted lines, empty
  boxes, digit boxes, check boxes, radio circles and the empty cells of tables,
  and places designed fields there, named after the label beside, over, under
  or in the box, or after the row and column. They are ordinary designed
  fields: adjust or remove them, or undo them all in one step. Existing fields
  and printed text are never covered. A scan is recognized first, and
  straightened for the search. Lines and boxes are read from the page as it is
  drawn (`detect/raster.ts`), so it doesn't matter how the PDF draws them.
- Formats and checks (a field's properties): number, currency, percentage,
  date, phone, email, ZIP code, SSN and a maximum length. Folio checks an
  answer when you leave the field and says what is wrong under it.
- Calculated fields (a field's properties): sum, product, average, smallest or
  largest of other fields, or an expression such as `[Qty] * [Price]` with
  `+ - * /`, parentheses and `round floor ceil abs min max`. They update as
  you type, can't be typed over, and are worked out in an order in which each
  one comes after the fields it reads; a circle is refused. "Do the same in
  the other rows" sets up a whole table.
- Form scripts: formats, checks and calculations are written as the actions
  Acrobat's own dialogs write (`AFNumber_Format`, `AFSimple_Calculate` and so
  on, with the calculation order in `/CO`), so other readers run them. Folio
  never runs JavaScript from a PDF. It takes the scripts apart with a small
  grammar that knows these calls and plain arithmetic over fields, and carries
  out what it understood itself. Anything else stays in the file untouched, and
  Folio says which fields it doesn't work out.
- Form data (Tools menu): "Export form data" saves the values as CSV (one row)
  or JSON. "Fill from CSV or JSON" shows which column goes into which field,
  lists the values that don't fit, and fills the open form from a row or makes
  one PDF per row in a folder you pick (a ZIP where the browser can't write to
  folders). An empty cell empties its field, a field without a column keeps its
  value, and calculated fields are worked out rather than read. Text a
  spreadsheet would run as a formula is written with an apostrophe before it.
- Request signatures (Tools menu): add signers (name and email, in order or
  all at once), pick a signer and place their fields: signature, initials,
  date signed, name, text and check boxes, each tinted in the signer's color.
  "Send for signature" writes the fields and the request into a copy and opens
  an email to the first signer with the copy attached. Folio never sends mail
  itself and nothing is uploaded: the desktop app hands the message to a mail
  program that takes attachments (Simple MAPI: classic Outlook, Thunderbird),
  and otherwise saves the copy, shows it in its folder and opens a mailto:
  link; the browser uses the share sheet, or a download and a mailto: link.
  - Signers who open the PDF in Folio see whose turn it is, click "Start
    signing" and are taken through their fields: signature and initials
    fields open the signature dialog and take the signature in place, date
    and name fill in by themselves, everyone else's fields are locked. Finish
    saves the signed copy and opens the email to the next signer (with the
    sender in copy), or back to the sender. They can also decline, with a
    reason. Without Folio, the fields work in any reader that fills forms.
  - The sender's Folio keeps a copy of what it sent and a fingerprint of every
    page. Opening a signed copy that comes back adds its signatures to that
    copy (so copies signed in parallel are combined) and says if any page
    differs from what was sent. File > Signature requests lists every request
    with who has signed, with Remind and Open. When everyone has signed,
    Finalize flattens the signatures and fields into the pages, adds a
    signing summary page (signers, times, history, what was checked and the
    SHA-256 of the copy sent) and saves the signed document, ready to email
    to the signers.
  - The request travels inside the PDF as a custom entry in the document
    information dictionary; signatures are locked stamp annotations named
    after their field until the sender finalizes. Signers are identified by
    the address the email went to; for proof against later changes, sign the
    finished document with a certificate.
  - Instead of your own email, a request can go out through a signing service
    (File > Signing services, then pick it in the send dialog):
    - Folio Sign, the signing server in `server/` (see below), emails each
      signer a personal link when it's their turn. The link opens Folio in the
      browser with just that document and the signing bar; finishing uploads
      the signed copy. The server records when each link was opened and
      signed and from which address. Folio collects the signed copies on
      start and from Signature requests (Check for updates), merges and checks
      them as above, and after finalizing, "Send to signers" has the server
      email everyone the finished document.
    - Documenso (documenso.com or self-hosted, with an API token): the
      document and the signers' fields go to Documenso's v2 API, which emails
      the signers, collects the signatures and seals the document. Folio shows
      its progress, reminds through it, and keeps the signed document it
      returns. The browser may block calls to it; the desktop app makes them
      through Tauri's HTTP plugin.
- Compare (Tools > Compare with…): pick another version of the document to
  see the two side by side (scrolling together) or overlaid (what only the old
  version has in red, what only the new one has in blue). Pages are paired by
  their text, so inserted or removed pages are found; word-level changes are
  highlighted in both, a pixel comparison of the rendered pages shows other
  differences (images, graphics) as a layer you can turn off, and the list of
  changes steps through them (Up/Down, Esc to close). Unsaved edits are
  compared as they would be saved.
- Organize: reorder by dragging thumbnails; rotate, duplicate, insert, extract
  and delete pages; combine several PDFs.
- Redact: only what lies under a mark is removed, as in Acrobat. Glyphs
  under the mark are deleted from the text (neighboring words stay real,
  selectable, editable text). Images get the covered pixels painted over in a
  new copy. Vector shapes mostly inside a mark and annotations touching one
  are deleted. Fill marks with a solid color (black by default) or **Match
  background**, which rebuilds the area from the surrounding pixels. Hover
  over a mark to see what's underneath before saving. Content inside form
  XObjects (grouped content, or whole pages some exporters wrap in one) is
  redacted the same way, in a copy of the form for that page only. If a page
  draws content that can't be removed precisely under a mark (a form that
  can't be read, partly covered stencil masks), that page alone is flattened
  to an image, with a warning.
- Watermarks, page numbers, headers and footers, document properties, password
  protection (AES-256), export pages as PNG/JPEG, and print.
- Reduce file size (File menu, or Save with options): images shown at more
  than the chosen resolution (150, 220 or 300 dpi) are downsampled, large photos
  without transparency are stored as JPEG, identical images, fonts and other
  streams are stored once, uncompressed streams are compressed, and embedded
  thumbnails and other applications' private data are dropped. The toast after
  saving reports the size before and after.
- **Find and replace** (Ctrl+H, or the Replace button in the search panel):
  Replace changes the current match and moves to the next, Replace all changes
  every match as one undoable step. Match case and Whole words apply to both.
  Each replacement goes through Edit mode: the paragraph's original wording is
  taken out of the content stream and set again in its font, reflowed in its
  column, so nothing is painted over. A toast says how many were replaced and
  which couldn't be: recognized text on scanned pages (there is no text in the
  file to rewrite), and text Edit mode can't change in place (rotated text, or
  a match split across separate blocks).
- **Links** (K): drag a box to make a link to a web address (or an email
  address) or to a page of the document. With the tool on, the document's own
  links show as boxes too: drag to move, use the handles to resize,
  double-click to change where it goes, Delete to remove it. Outside the tool,
  links you made or changed work in the viewer like the others. Saving edits
  the original link annotations in place (their border and other settings
  stay) and adds the new ones; links to pages of the document are pointed at
  those pages in the saved file, and a link to a page that isn't in it (deleted,
  or left out of an extract) is removed, with a note.
- **Bookmarks** (sidebar): + adds a bookmark after the selected one, named
  after the text selected on the page and pointing at it, or at the current
  view when nothing is selected (type its name). Double-click or F2 renames,
  Delete removes, drag to reorder (drop on the middle of a bookmark to nest it
  inside), and right-click for Set to current view, Move in / Move out, bold
  and italic. Every change is one undo step and is saved as the file's
  outline. Extracted pages and split parts keep the bookmarks that point at
  them.
- **Crop pages** (C, or Tools > Crop pages): drag a box on a page, then choose
  the pages (this one, the selected thumbnails, all, or a range) and adjust the
  margins in inches; other pages keep the same margins from their edges.
  **Remove white margins** crops each page to what's printed on it (objects you
  added included). While the tool is on, pages show whole with the crop
  shaded; double-click a page to change or remove its crop. Cropping is one
  undo step and is saved as the CropBox, so the content outside stays in the
  file and any editor can uncrop it, unless you turn on **Delete the content
  outside the crop box**: then saving removes it with the redaction engine
  (text, images, drawings and annotations outside the box) and shrinks the
  page to the box.
- **Split document** (Tools > Split document…): every N pages, by page ranges
  (one file per range, such as `1-3, 4-6, 7-`), at each top-level bookmark
  (files named after them; pages before the first bookmark go with it), or by
  file size (each file takes as many pages as fit under the limit, found by
  building trial versions; a page larger than the limit goes alone). The dialog
  lists the files before splitting. Each part is built by the normal save path,
  with your unsaved edits, and keeps the links and bookmarks that point inside
  it. The desktop app asks for a folder (and before replacing files there);
  browsers that can write to a folder do the same, others download a ZIP.
- **Recognize text** (OCR): scanned pages get a small "Scanned page" notice;
  click **Recognize text** there for that page, or use **Tools > Recognize
  text** for every scanned page. Recognition runs on your device
  ([tesseract.js](https://github.com/naptha/tesseract.js) in a background
  worker, at 300 dpi) and can be cancelled. Recognized words then behave like
  any other page text: search finds them, you can select, copy, highlight and
  redact them, and Edit mode can rewrite them. Recognition is one undoable
  step. When you save, the words are written as an invisible text layer over
  the scan, so the file is searchable in any PDF reader. Words under a
  redaction mark, or replaced in Edit mode, are left out of it. Pages that
  already have text are never recognized again.

- Tabs: several documents open at once, each with its own undo history, zoom
  and scroll position. Ctrl+Tab / Ctrl+Shift+Tab switch, Ctrl+W closes, drag a
  tab to reorder it. Recent files are on the start screen and in the File menu.
- Autosave: a few seconds after a change, each unsaved document is copied to
  this computer (`%APPDATA%\app.folio.pdfeditor\recovery` in the desktop app,
  IndexedDB in the browser). If Folio crashes or is killed, the next start
  offers to restore them. Saving, closing a document or closing the window
  removes its copy. Nothing is sent anywhere.
- Create PDF (File > Create PDF from files, the start page, Open, Combine and
  drag and drop): the files become one new document in the order shown in the
  dialog. Images become a page each (`src/lib/imagepdf.ts`): JPEG bytes go
  into the PDF unchanged and the page is turned by the EXIF orientation; PNG
  keeps its pixels; TIFF (`src/lib/tiff.ts`) gives a page per frame, passing
  CCITT fax and JPEG data straight through and unpacking uncompressed,
  PackBits, LZW and Deflate data; WebP, GIF, BMP and AVIF are decoded by the
  browser; HEIC is decoded by Windows (WIC, `decode_image`) in the desktop app.
  The page is the image's size at its stated resolution (96 dpi if none), or
  Letter/A4 with margins, turned to match the image. Text and Markdown are laid
  out by `src/lib/textpdf.ts` with the bundled fonts. Word, Excel and
  PowerPoint files go to `office_convert` in `src-tauri/src/convert.rs`:
  Microsoft Office through COM (`ExportAsFixedFormat`, macros disabled, a dummy
  password so protected files fail instead of asking), or LibreOffice headless
  with its own profile when that Office program isn't installed. Each
  conversion runs on its own thread in a temporary folder that is deleted
  afterwards; after 120 seconds the Office instance Folio started (never one
  the user has open) or the LibreOffice process tree is ended.

- Batch actions (Tools menu, start page): files or a folder, with or without
  its subfolders, go through a list of steps (`src/lib/batch/run.ts`). It is the
  single-document code without the editor: `loadSource`, `assemble`,
  `recognizeScans`, the page objects of `src/lib/pagemarks.ts`, `buildPdf` and
  `convertPdf`. Files are read one at a time, and each is written once, after
  its last step. Converting always comes first and the password last; the rest
  runs in the order shown. An export writes the Office file as the document is
  at that point; the PDF is saved too if steps follow, or if asked. Combine
  joins the files that got that far, and the steps after it work on the result.
  A file that fails is listed with the reason and doesn't stop the rest: PDFs
  that need a password are left alone, and a PDF whose end is missing is
  processed as far as it can be read, with a note. Cancelling keeps the files
  that are done.
- Batch results go to the chosen folder, keeping the subfolders. The desktop app
  creates every file with `write_new_file` (`File::create_new`), which fails if
  the name exists, so not even a file that appears in the meantime is replaced;
  the next free name is used (`Report (2).pdf`, or `Report (reduced).pdf` when
  reducing the size is the only step). Browsers write to a folder where they can and otherwise
  download one ZIP. A file that wouldn't get smaller is copied unchanged.
- Saved steps are kept in localStorage (`folio.batchSets`). A password step is
  stored without its password, and the dialog forgets the password when it
  closes.
- Bates numbering (Tools menu for the open document, or a batch step): prefix,
  digits, start number, position and margin. In a batch the count goes on from
  file to file in the order of the list; a file that fails uses up no numbers.
  The next number is remembered (`folio.bates`) and offered next time, also when
  saved steps with the same prefix are loaded.

## Known limits

- Fonts without a bundled match (Segoe UI, Georgia, Garamond, ...) are set in
  the closest bundled family, squeezed or stretched to the original width.
  Justified paragraphs keep their line breaks but are set ragged right.
- Bold and italic exist for the Latin fonts only; Chinese, Japanese and Korean
  text and symbols stay regular. Arabic, Indic and Thai scripts, and emoji, are
  not covered by the bundled fonts (saving warns about them). Hebrew is, with
  right-to-left words inside left-to-right lines.
- Text or images in unusual encodings, or inside form XObjects that can't be
  read, can't be removed from the content stream. Only those edits fall back
  to covering the original with a patch of the page's background color.
  Editing inside a form XObject writes a copy of it for that page, so other
  pages drawing the same form are unaffected.
- Effects drawn as separate objects, like the reflections under photos in some
  brochures, stay where they are when you move the photo. Move them separately,
  as you would in Acrobat.
- Vector artwork already in the PDF (lines, shapes) is not editable yet.
- OCR reads upright text only; pages scanned sideways should be rotated in the
  scan first. Recognized text gives no font information, so Edit mode sets
  rewritten scan text in Helvetica, sized and stretched to match.
- Create PDF: Word, Excel and PowerPoint files need the desktop app with
  Microsoft Office or LibreOffice installed (a CSV without either is laid out
  as plain text). Markdown covers headings, emphasis, links, lists, quotes,
  code, rules and pipe tables; images in Markdown show as their alt text, and
  HTML is dropped. TIFFs with old-style JPEG, floating-point samples or BigTIFF
  aren't read. The LibreOffice path is untested on Windows so far (it wasn't
  installed on the machine Create PDF was built on).

- Batch actions can't open PDFs that need a password; save a copy without one
  first. Protection that only restricts printing or copying doesn't stop a run,
  but the result doesn't carry it (the file's line says so).
- Detecting fields goes by lines, boxes and words, so check the result before
  sending a form out. A blank that is only empty space isn't found, a label can
  be off by one where captions are crowded, and on a scan the names are as good
  as the recognition. Dotted lines on a scan are usually missed: recognition
  reads the dots as letters.
- Form scripts that go beyond the standard formats and arithmetic (looking
  something up, showing and hiding fields, sending data) don't run in Folio.
  A field that depends on one keeps the value it has.
- Export to Word rebuilds text that flows, so it isn't a pixel copy. Charts,
  diagrams and logos become pictures (their labels aren't editable), page-wide
  backgrounds and empty form boxes are left out, merged table cells come back as
  separate cells, and text at an angle is left out with a note. Pages whose
  text runs sideways are turned upright. PowerPoint export keeps the look
  exactly, with the page as each slide's background.

## Layout

- `src/lib/content.ts`: content-stream tokenizer, interpreter and rewriter
  behind Edit mode saves
- `src/lib/export.ts`: builds the output PDF
- `src/lib/fontdb.ts`, `src/lib/fonts.ts`, `src/lib/docfonts.ts`: the fonts
  text is set in, measuring and line breaking, and reuse of fonts embedded in
  the PDF
- `src/lib/reduce.ts`: Reduce file size (runs at the end of `buildPdf`)
- `src/lib/office/`: export to Word, Excel and PowerPoint from the document as
  saving would write it. `extract.ts` reads styled text, pictures, rules and
  boxes from each page with pdf.js; `drawings.ts` finds charts and logos drawn
  with shapes, which become pictures; `layout.ts` rebuilds columns, paragraphs,
  lists and tables; `docx.ts`, `xlsx.ts` and `pptx.ts` write the files. The
  middle two are pure geometry. Loaded only when an export starts
- `src/lib/compare.ts`: page pairing, word diff and pixel diff behind
  `src/components/CompareView.tsx`
- `src/lib/certsign.ts`: incremental signing and signature checks;
  `src/lib/certs.ts` digital IDs and CMS (node-forge opens the .pfx/.p12,
  Web Crypto signs and verifies), `src/lib/der.ts` the DER they need
- `src/lib/envelope.ts`: the signature request carried in the PDF;
  `src/lib/prepare.ts` signers and their fields, `src/lib/signing.ts` guided
  signing, `src/lib/requests.ts` the sender's copies, merging and finalizing,
  `src/lib/mail.ts` handing messages to the mail program (Simple MAPI in
  `src-tauri/src/lib.rs`)
- `src/lib/services.ts`: the signing services and their settings;
  `src/lib/foliosign.ts` the Folio Sign API, `src/lib/linksign.ts` and
  `src/components/LinkSigning.tsx` signing from a link, `src/lib/documenso.ts`
  the Documenso API
- `server/`: Folio Sign (`src/main.ts` routes, `src/store.ts` requests on disk,
  `src/mail.ts` SMTP or the outbox folder)
- `src/lib/formfields.ts`: writes designed form fields as AcroForm fields;
  `src/lib/forms.ts` names them and makes them fillable in place
- `src/lib/detect/`: Detect form fields. `index.ts` the command, `page.ts`
  gathers a page's words and marks (and straightens a scan), `raster.ts` finds
  lines, bars, boxes and circles in the drawn page, `fields.ts` decides what is
  a blank and what it is called. The last one is pure geometry
- `src/lib/formlogic/`: what fields do while a form is filled. `format.ts`
  formats and checks, `calc.ts` calculations and the expression grammar,
  `scripts.ts` writes and reads Acrobat's actions, `model.ts` the fields of an
  open PDF with their rules and values, `fill.ts` ties them to the inputs on
  the page, `data.ts` CSV, JSON and matching columns to fields, `batch.ts` one
  PDF per row. `src/lib/formdata.ts` has the commands,
  `src/components/FormatOptions.tsx`, `CalcOptions.tsx` and
  `FormDataDialog.tsx` the dialogs
- `src/components/Overlay.tsx`: all on-page interaction (tools, Edit mode, selection)
- `src/lib/threads.ts`: comments as threads: reading a file's comments from
  pdf.js's annotation data, and merging them with Folio's own; `comments.ts`
  loads them for the open document and makes every change; `commentpdf.ts`
  saves them, and settles the annotations of copied pages (`adoptAnnotations`)
- `src/components/Comments.tsx`: a thread's text, answers and status, its pop-up
  and its spots on the page; `CommentsPanel.tsx` is the panel
- `src/lib/summary.ts`: the comment summary, laid out with `textpdf.ts`
  (`addBlocks`)
- `src/lib/stamps.ts`: stamp designs, layout and placement, shared by the editor
  (`StampShape` in `objects.tsx`) and the saved appearance (`stampForm` in
  `export.ts`); `src/components/Stamps.tsx` the palette and the New stamp dialog
- `src/lib/ocr.ts`, `src/lib/ocrModel.ts`, `src/lib/ocrPdf.ts`: text recognition,
  how recognized words join the page text, and the invisible text layer on save
- `test/`: the regression suite; `fixtures.ts` builds its PDFs, `helpers.ts`
  opens, edits and saves them through the app's own code and reads them back
- `src/lib/create.ts`: Create PDF (what each file needs, converting in order);
  `src/lib/sources.ts` file kinds, `src/lib/imagepdf.ts` and `src/lib/tiff.ts`
  images, `src/lib/textpdf.ts` text and Markdown,
  `src/components/CreatePdf.tsx` the dialog, `src-tauri/src/convert.rs` Office,
  LibreOffice and WIC
- `src/lib/batch/`: Batch actions. `steps.ts` the steps, their order and saved
  sets, `files.ts` choosing files and writing results, `run.ts` the run,
  `job.ts` the dialog's state and files sent by Explorer;
  `src/components/Batch.tsx` the dialog
- `src/lib/pagemarks.ts`: watermark, page number and Bates number objects;
  `src/components/PageMarks.tsx` their settings, shared by the single dialogs
  and the batch steps
- `src/lib/assemble.ts`: makes one document of the files read: their pages in
  order, properties and signature request (opening, combining, batch runs)
- `src-tauri/windows/explorer.nsh`: the installer hooks for Explorer's
  right-click entries
- `scripts/make-samples.mjs`: generates the test PDFs in `public/samples/`,
  including a scanned document, a page wrapped in form XObjects and a 500-page
  document. Open one with `?file=/samples/sample.pdf`.
