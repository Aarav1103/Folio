# Folio: technical description

Folio is a personal digital library, built as a single-page web app that installs as a PWA. You search public-domain books, save them to a collection, read them in the app, and pick up where you left off on any device. Books you download or import work with no connection.

This document describes how the project is put together and, mainly, what lives where: which code runs in the browser, which on a server, and where each piece of data is stored. It reflects the code on the `claude/repo-exploration-vhswzs` branch.

Contents

1. [System at a glance](#1-system-at-a-glance)
2. [Where things live](#2-where-things-live)
3. [Runtime components](#3-runtime-components)
4. [Repository layout](#4-repository-layout)
5. [Frontend architecture](#5-frontend-architecture)
6. [Data model](#6-data-model)
7. [Key flows](#7-key-flows)
8. [Sync and conflict rules](#8-sync-and-conflict-rules)
9. [Configuration, build and deploy](#9-configuration-build-and-deploy)
10. [Trust boundaries and known risks](#10-trust-boundaries-and-known-risks)
11. [Where to change what](#11-where-to-change-what)

---

## 1. System at a glance

There is no application server of our own. The app is static files plus one small serverless function, and it talks directly to Supabase for accounts and sync.

```
 USER'S DEVICE
 +--------------------------------------------------------------+
 |  Browser tab: React single-page app                          |
 |    pages / components / contexts / lib                       |
 |                                                              |
 |  Stored on the device                                        |
 |    IndexedDB "folio-db"   books, files, progress, pendingSync|
 |    localStorage           Supabase session, reading hand     |
 |    Service worker         app shell + a few runtime caches   |
 +------+-------------------+------------------+----------------+
        |                   |                  |
        | direct (CORS)     | same origin      | direct (HTTPS)
        |                   |                  | anon key + user JWT
        v                   v                  v
   gutendex.com      /api/fetch-book        Supabase
   (Gutenberg        (Vercel serverless     Auth + Postgres
    catalog)          function)             (collection_items,
                          |                  reading_progress)
                          v
                  archive.org   search, file listings, epub files
                  gutenberg.org epub files

 Cover images are the exception: <img> tags load them straight from
 gutenberg.org and archive.org, not through the function.
```

One more outside host exists, only for reading scanned PDFs: Tesseract's text-recognition engine is fetched from a public CDN (`cdn.jsdelivr.net`) the first time it is needed (section 3.5).

Three things to keep in mind:

- **Books are read from the device, not from the server.** The epub file is stored in the browser's IndexedDB. A book downloaded from Gutenberg or the Internet Archive is never stored in Supabase, another device downloads it again from the source.
- **Supabase holds small records, plus the files of imported books:** which books you saved (metadata), how far you got in each, and a private copy of each imported book's file so it can open on your other devices (section 3.4).
- **The serverless function is only a relay.** It exists to get around CORS and redirects when fetching epubs and Internet Archive data.

---

## 2. Where things live

| Thing | Where it lives | Synced? |
|---|---|---|
| UI code | Browser. Built by Vite into `dist/`, served as static files by Vercel | n/a |
| Epub file of a downloaded book (Gutenberg, Archive) | IndexedDB, store `files` | No, per device (downloaded again from the source) |
| Epub file of an imported book (an epub, or a converted PDF) | IndexedDB, store `files`, **and** a copy in Supabase Storage, bucket `books` | Yes, other devices download it the first time they open the book |
| Book metadata (title, author, cover, source ids) | IndexedDB `books` **and** Supabase `collection_items` | Yes |
| Reading progress | IndexedDB `progress` **and** Supabase `reading_progress` | Yes |
| Library folders (name, order) and which folder each book is in | IndexedDB `folders` and `placements` **and** Supabase `folders` and `book_folders` | Yes |
| Changes made offline, or that failed to send | IndexedDB `pendingSync` (a queue, one progress entry per book) | No, sent at the next start, return to the app, poll or reconnect |
| A scanned PDF being converted (the PDF and each recognised page) | IndexedDB `pdfJobs` and `ocrPages`, until the book is made | No, per device |
| Sign-in session | `localStorage`, managed by the Supabase client | n/a |
| Reading hand (left/right) | `localStorage` key `folio-handedness` | No, per device |
| Theme, text size and text width in the reader | `localStorage` keys `folio-reader-theme`, `folio-reader-size` and `folio-reader-width` | No, per device |
| Search results | Component state in memory | No |
| Book catalogs | Gutendex (Project Gutenberg) and Internet Archive, external | n/a |
| Server-side code | Only `api/fetch-book.js` | n/a |
| Secrets | None on a server. The Supabase URL and anon key are compiled into the bundle (public by design) | n/a |

---

## 3. Runtime components

### 3.1 Browser app

A React 19 single-page app (React Router 7, Tailwind 3, lucide icons), bundled by Vite 8. `index.html` loads `src/main.jsx`, which renders `App.jsx`. The reader and its large dependency (epub.js) are split into their own chunks and loaded only when needed.

### 3.2 Storage on the device

**IndexedDB database `folio-db` (version 3)**, wrapped by `src/lib/db.js`:

| Store | Key | Holds |
|---|---|---|
| `books` | `id` | Book metadata object (see section 6) |
| `files` | `bookId` | `{ bookId, blob, savedAt }`, the epub itself |
| `progress` | `bookId` | `{ bookId, location, percentage, updatedAt }` |
| `pendingSync` | auto-increment `id` | Queued operations: `add_book`, `remove_book`, `progress` |
| `pdfJobs` | `id` | A scanned PDF being converted: `{ id, fileName, language, pageCount, blob (the PDF), createdAt }`. Removed when the book is made (added in version 2) |
| `ocrPages` | `[jobId, page]` | One recognised page: `{ jobId, page, lines, figures }` (added in version 2) |
| `folders` | `id` | A library folder (see section 6.4; added in version 3) |
| `placements` | `bookId` | Which folder a book is in (see section 6.4; added in version 3) |

The database name is fixed and records are not scoped to a user (see section 10).

**localStorage:** the Supabase auth session (key of the form `sb-<project-ref>-auth-token`) `folio-handedness`, `folio-reader-theme`, `folio-reader-size`, `folio-reader-width`, and `folio-cloud-toolarge:<user id>` (imported books too big to copy to the account, so they are not retried on every start).

**Service worker** (generated by `vite-plugin-pwa` with Workbox, `registerType: 'prompt'`):
- Precaches the built app files, so the app shell opens offline.
- **Updates.** The precache is served first, so an installed app keeps opening the version it already has until a newer service worker takes over. In `prompt` mode a new version is downloaded in the background and then waits. `src/components/UpdatePrompt.jsx` asks the server for a newer version every 30 minutes and each time the app comes back to the foreground, and when one is waiting it shows "A new version of Folio is ready" with **Reload** and **Later**. Nothing reloads by itself, so a book, an import or an OCR run is never interrupted, and the banner is held back while the reader is open. The Account page shows the commit and time of the running build (`VITE_BUILD_COMMIT`, from `VERCEL_GIT_COMMIT_SHA`), which is the quickest way to see whether a device has the latest deploy. A device still on a version from before this banner existed needs to be closed and opened a couple of times once to receive it.
- Runtime rules: `gutendex.com` is `NetworkFirst` (cache `gutendex-cache`, up to 100 entries, 1 day) and `www.gutenberg.org` is `CacheFirst` (cache `book-content-cache`, up to 50 entries, 30 days).
- PDF import code is not part of the install download. The pdf.js chunk, its worker and the converter are cached the first time a PDF is imported (cache `pdf-import-cache`), and Tesseract's engine files from the CDN are cached the same way (`ocr-engine-cache`). Offline use of these caches has not been tested in a real browser.
- There is no rule for Google Fonts, so offline the app falls back to Georgia and system fonts.
- Book *content* does not depend on these caches. Offline reading works because the epub is in IndexedDB.

### 3.3 Vercel

Vercel hosts the static build and runs one function.

**`api/fetch-book.js`** (`GET /api/fetch-book?url=<absolute url>`): fetches the given URL server-side (following redirects), buffers the whole body, and returns it with the original `Content-Type` and `Access-Control-Allow-Origin: *`. It is the only server-side code in the project. It has no host allowlist, size limit or authentication (see section 10).

It is used for:
- epub downloads from both sources (`fetchBookContent` in `src/lib/gutendex.js`),
- every Internet Archive API call (search and per-item file listings) in `src/lib/archive.js`.

**`vercel.json`** has three rewrites: `/api/gutenberg/*` and `/api/archive/*` (proxies to those sites, currently unused by any code), and a catch-all to `/index.html` so client-side routes work on refresh.

### 3.4 Supabase

Supabase provides accounts and the two sync tables. The browser talks to it directly with the public anon key and the signed-in user's token. Row level security is the only access control, and there is no server code of ours in between.

- **Auth:** email and password (sign-up needs email confirmation, per the Login screen), plus Google OAuth. The client persists the session and refreshes the token automatically. Sign-up and Google sign-in both pass the address of the site being used (`returnUrl()` in `AuthContext.jsx`, the origin plus `/`) as `emailRedirectTo` / `redirectTo`, so a confirmation link brings the person back to the same site, already signed in (the client reads the tokens from the address, `detectSessionInUrl`). Supabase honours that address only if it is listed under Authentication, URL Configuration, Redirect URLs; otherwise it uses the project's Site URL, which starts out as `http://localhost:3000` and must be changed to the deployed address (see section 9). A link that failed (expired, already used) comes back with `error_description` in the address and no session; `AuthProvider` reads it once (`linkError`), `RootRoute` sends the person to `/login`, and the sign-in form shows the reason.
- **Tables** (`supabase-schema.sql`, run by hand in the SQL editor):
  - `collection_items`: `user_id`, `book_id`, `title`, `author`, `cover`, `source`, `source_id`, `epub_url`, `text_url`, `created_at`. Unique on `(user_id, book_id)`.
  - `reading_progress`: `user_id`, `book_id`, `location`, `percentage`, `updated_at`. Unique on `(user_id, book_id)`.
  - `folders` and `book_folders` (`supabase-folders.sql`, run by hand, see section 8): the library's folders and which folder each book is in.
  - Each table has one policy: `for all using (auth.uid() = user_id) with check (auth.uid() = user_id)`, plus an index on `user_id`. Rows are deleted with the user (`on delete cascade`).
  - `book_shares` and `book_share_claims` (`supabase-sharing.sql`, run by hand, see section 7, "Share a book by link"): share links, and who took a copy through each. These two do not follow the one-policy rule: the signed-in user may only read their own links, and everything else goes through functions.
- **Edge Function** `book-share-file` (`supabase/functions/book-share-file`, deployed by hand or with the Supabase tools; it has `verify_jwt` off because it checks the signed-in user itself): hands out a two-minute download address for a shared book file. It is the only code of ours that runs on Supabase, and the only place the service role key is used.
- **Storage** (`supabase-storage.sql`, run by hand): a private bucket `books` that accepts only `application/epub+zip`, up to 50 MB per file. Files are at `<user id>/<book id>.epub`. Four policies (read, add, replace, delete) allow a signed-in user to touch only the folder named with their own user id. On the free plan, storage is 1 GB in total and 50 MB per file (check Supabase's pricing page for current figures). Nothing in the app needs a database column for this: which books have a stored copy is found by listing the user's folder.

### 3.5 External catalogs

| Source | How the app reaches it | What it provides |
|---|---|---|
| Gutendex (`gutendex.com/books`), an API over Project Gutenberg | Browser calls it directly | Search, topics, popular, by id; epub and text URLs; covers |
| Internet Archive (`advancedsearch.php`, `/metadata/<id>`, `/download/...`) | Through `/api/fetch-book` | Search results, file listings, epub files |
| Google Books (`googleapis.com/books/v1/volumes`), free epubs only | Browser calls it directly, no API key; the epub is downloaded through `/api/fetch-book` | Search by text or subject, one book by id, an epub download link, covers |
| Internet Archive covers (`/services/img/<id>`), Gutenberg covers | Straight from `<img>` tags | Cover images |
| `cdn.jsdelivr.net` (Tesseract.js worker script, engine and per-language data) | Browser, only when a scanned PDF is converted | Text recognition. English data is about 3 MB, kept in IndexedDB by Tesseract after the first download |

---

## 4. Repository layout

About 4,300 lines of JavaScript and JSX across 28 files.

```
api/
  fetch-book.js           Vercel function: server-side fetch relay
src/
  main.jsx                Entry point, mounts <App/>
  App.jsx                 Provider tree, routes, route guards
  index.css               Tailwind layers, font import, helper classes, custom scrollbar (laptops and desktops only)
  lib/
    supabase.js           Supabase client (reads VITE_ env vars)
    db.js                 IndexedDB wrapper (books, files, progress, pendingSync, folders, placements, PDF jobs)
    folders.js            Rules for library folders: names, order, combining changes from two devices, the library's layout
    dragDrop.js           Small rules for dragging in the library: which side of a tile, scroll speed near the edges, which books a drag carries
    useLibraryDrag.js     The drag itself, with a mouse or a finger
    progressMerge.js      Rules for combining progress from two devices and for stamping a new save later than the one it replaces
    gutendex.js           Gutendex client, book mapping, fetchBookContent()
    archive.js            Internet Archive client, lazy epub lookup, vetting of results
    googlebooks.js        Google Books client (free epubs only), vetting of results
    importEpub.js         Reads a local .epub file into a book + stored file
    fileKinds.js          Tells an .epub from a .pdf by name or type (a shared file can arrive without an extension)
    sharedFiles.js        Takes the files another app shared to Folio out of the cache the service worker put them in
    cloudFiles.js         Upload, download, list and delete a book's file in Supabase Storage
    shares.js             Share links: make, list, stop, preview, fetch the shared file; remembering a link across sign-in
    recency.js            Library and shelf order: most recently added or read first
    readerPrefs.js        Saves and checks the reader's theme, text size, text width and reading hand on this device
    readingProgress.js    Works out the progress percentage, weighing each chapter by its length
    importPdf.js          Opens a PDF, converts it to an epub, hands it to importEpub
    pdf/                  PDF to epub conversion (section 5.8), loaded only when a PDF is imported
      layout.js           Pure logic: text positions -> paragraphs, headings, chapters
      convert.js          Per-page flow: text, OCR or plate; figures; builds the epub
      render.js           Canvas helpers, finds pictures in PDFs and on scans
      ocr.js              Tesseract.js wrapper and the language list
      enhance.js          Evens out lighting and contrast on a page picture before recognition
      ocrClean.js         Fixes quotes, ellipses and digit-for-letter mistakes in recognised English text
      epub.js             Builds an EPUB 3 file with JSZip
  contexts/
    AuthContext.jsx       Current user, sign in/up/out, Google sign-in
    LibraryContext.jsx    Collection, progress, online state, all sync logic
    FolderProvider.jsx    Library folders on this device and their sync with the account
    foldersContext.js     The folders context and useFolders hook (a file of its own so the provider file exports only a component)
    ImportProvider.jsx    The app-wide book importer: the Import button, dropped files and shared files all go through it
    importContext.js      The importer's context and useImport hook (a file of its own so the provider file exports only a component)
  components/
    NavShell.jsx          Desktop sidebar, mobile bottom nav, and the slim icon rail for a phone held sideways
    BookCard.jsx          Cover tile; size="grid" fills its box (a grid column, or the fixed-width wrapper in Home's Currently reading row)
    FolderTile.jsx        A folder in the library grid (four covers, name, count)
    FolderPicker.jsx      "Move to folder": choose a folder, make a new one, or take books out
    FolderNameDialog.jsx  Asks for a folder's name (new, rename)
    ConfirmDialog.jsx     "Are you sure" before deleting a folder
    Modal.jsx             The dialog frame the three above share
    ActionMenu.jsx        The small "..." button and list on a book or folder, kept on the screen
    DropTray.jsx          "Move to" chips at the top of the screen while a book is dragged inside a folder
    ImportEpubButton.jsx  The Import button (file picker) and the list of stopped scans that can be resumed
    ImportStatus.jsx      The one place that shows "Importing...", what was added, and what failed
    DropZone.jsx          Files dropped anywhere on the window: the blurred "Drop to add" screen and the import
    WidthIcon.jsx         The pictures on the reader's text width buttons
    UpdatePrompt.jsx      "New version ready" banner and the periodic check for updates
    PdfImportDialog.jsx   Dialog for one PDF: analysis, scan question, progress, cancel
  pages/
    Landing.jsx           Public marketing page (signed-out root)
    SharedBook.jsx        The page behind a share link (/s/<token>)
    Login.jsx             Sign in / create account / Google
    Home.jsx              "Your shelf": currently reading (the most recently read book drawn larger) + collection (most recent first)
    Discover.jsx          Search, topics, merged results from both sources
    Collection.jsx        Library: folders, then books in no folder (most recently added or read first); folder view, search, select, move; import button
    BookDetail.jsx        One book: add, read, download for offline
    Reader.jsx            The reading view
    Account.jsx           Account info, connection state, sign out
public/                   Favicon and PWA icons
supabase-schema.sql       Tables, row level security, indexes (run by hand)
supabase-storage.sql      Private storage bucket and per-user rules for imported books (run by hand, optional)
supabase-sharing.sql      Share links: tables and functions (run by hand, optional)
supabase/functions/book-share-file/   The Edge Function that signs a shared file's download address (index.ts, handler.js)
supabase-folders.sql      Tables for library folders and their per-user rules (run by hand, optional: without it folders stay on one device)
vercel.json               Rewrites
vite.config.js            Vite, React plugin, PWA manifest and cache rules
tailwind.config.js        Design tokens (colors, fonts)
eslint.config.js          Lint rules
```

---

## 5. Frontend architecture

### 5.1 Provider tree

```
<BrowserRouter>
  <AuthProvider>           user, loading, auth actions
    <LibraryProvider>      collection, progressMap, sync (needs the user)
      <AppRoutes/>
```

### 5.2 Routes

| Path | Guard | Layout | Component |
|---|---|---|---|
| `/` | `RootRoute`: signed out sees `Landing`, signed in sees `Home` | `NavShell` when signed in | `Landing` / `Home` |
| `/login` | none | none | `Login` |
| `/s/:token` | none (anyone can see the book, adding it needs an account) | none | `SharedBook` |
| `/discover` | `ProtectedRoute` | `NavShell` | `Discover` |
| `/collection` | `ProtectedRoute` | `NavShell` | `Collection` |
| `/account` | `ProtectedRoute` | `NavShell` | `Account` |
| `/book/:id` | `ProtectedRoute` | `NavShell` | `BookDetail` |
| `/read/:id` | `ProtectedRoute` | none (full screen), lazy-loaded | `Reader` |

`ProtectedRoute` waits for the auth check to finish, then redirects to `/login` if there is no user.

### 5.3 Book ids and source dispatch

Every book has a string id whose prefix says where it came from. `BookDetail` and `Reader` branch on it.

| Id | Source | File comes from |
|---|---|---|
| `gutenberg-<number>` | Project Gutenberg via Gutendex | Proxy download from gutenberg.org |
| `google-<volume id>` | Google Books (free epub) | Proxy download from the link Google gives, fetched and checked before the book is added |
| `archive-<identifier>` | Internet Archive | Proxy download from archive.org, epub URL looked up lazily |
| `import-<32 hex chars>` | A file the user imported: an epub, or a PDF converted to an epub (the hash is of the PDF) | Copied to the user's account when imported, so any device can download it on first open |

### 5.4 The two contexts

- **`AuthContext`** exposes `user`, `loading`, `isAuthenticated`, and `signInWithEmail`, `signUpWithEmail`, `signInWithGoogle`, `signOut`. It subscribes to Supabase auth changes.
- **`LibraryContext`** is the center of the app's data handling. It exposes `collection`, `progressMap`, `isOnline`, `syncing`, `addToCollection`, `removeFromCollection`, `saveProgress`, `getProgress`, `isInCollection`. Every write goes to IndexedDB first, then to Supabase if possible, otherwise into the `pendingSync` queue. It also runs the reconcile and flush logic (section 8).

### 5.5 The reader

`Reader.jsx` uses epub.js only as a parser. It does not use epub.js's own rendering.

1. Load the epub blob from IndexedDB. If absent, download it through the proxy, then store it.
2. Parse it with `ePub(arrayBuffer)`.
3. For each chapter (spine item), read the chapter's source, render it to an HTML string, resolve its images to blob URLs, and strip `<script>` tags. The source is parsed as XML first and as HTML only if it is not well-formed XML. This matters because epub.js picks its parser from the file extension and reads `.html` files as HTML, which mangles XHTML self-closing tags: an empty `<i/>` becomes "start italics, never stop", and the rest of the chapter comes out italic. Many Calibre-made epubs put XHTML in `.html` files.
4. Insert chapters into one natively scrolling `div` with `dangerouslySetInnerHTML`. Chapters load lazily: the next one is added when the reader is within about one and a half screens of the bottom. Each chapter is a memoised `Chapter` component, so a re-render of the reader (progress updating while scrolling, a setting changing) leaves its HTML alone. Without that, React set every chapter's `innerHTML` again on each of those re-renders, which reparsed the chapters while reading and removed the paragraph a scroll position was anchored to.
5. After scrolling stops (150 ms debounce, plus on touch end), work out which chapter is at the top and how far into it, and save that.
6. On open, load chapters up to the saved one, scroll to the saved chapter and position, and keep re-applying that position while images load, until the reader scrolls or 5 seconds pass.

Display options are remembered on the device (`src/lib/readerPrefs.js`): theme (light, sepia, dark), text size (14 to 28 px), text width and reading hand. Stored values are checked on load and fall back to the defaults if they are unknown or out of range.

**Links inside a book.** A link written as `chapter3.xhtml` or `chapter3.xhtml#part2` would be resolved by the browser against the reader's own address (`/read/<book>`), which leaves the book and shows "Book not found". So `extractSectionHtml` rewrites every link while the book's own file paths are known: a link to another chapter gets `data-folio-chapter` (its position in the reading order, found by matching the resolved file path against the spine) and, if it names a place, `data-folio-anchor`; a link to a place in the same chapter gets only the anchor; `href` becomes `#`. A link to a file that is not a chapter loses its `href`, `javascript:` and `data:` links are removed, and web links open in a new tab (`target="_blank" rel="noopener noreferrer"`). A tap on the reading area (`handleContentClick`) follows such a link with `jumpTo`: chapters are kept in reading order and loaded as you read, so a chapter ahead of the last one loaded means loading the ones in between first (a small "Opening chapter..." note shows meanwhile), then the reader scrolls to the chapter (or to the place inside it) and keeps it there while images above finish loading. An anchor right at the start of a chapter counts as the chapter start, so the reading position records that chapter. A link can never take the reader away from the book.

**The reading area never scrolls sideways.** A very long word (a title that a PDF conversion ran together, a web address) wraps onto several lines instead of making the whole scrolling area wider than the screen, which used to make the entire book pan sideways on a phone. This is `overflow-wrap: anywhere` on the chapter text (a word is only broken if it cannot fit on a line by itself, so ordinary text lays out exactly as before), `white-space: pre-wrap` for preformatted text, `max-width: 100%` for tables, and `overflow-x: hidden` on the scrolling area as a backstop.

**Text width** (Narrow, Medium, Wide, Full) sets how wide the column of text may be. The four buttons are small pictures (`WidthIcon.jsx`: two page margins with lines of text between them that get longer from Narrow to Full) with the name as a tooltip and screen-reader label, and the heading shows the chosen name. The default is Medium. The control and the rule exist in two places, both written in the reader's `<style>` block:
- **On a computer** (`@media (hover: hover) and (pointer: fine)`): Narrow 700 px, Medium 900 px, Wide 1100 px, Full (the window, with 4vw side padding).
- **On a phone or tablet held sideways** (`@media (pointer: coarse) and (orientation: landscape)`): each width is the smaller of a share of the screen and a pixel cap (`WIDTH_TOUCH`): Narrow 62vw up to 560 px, Medium 84vw up to 700 px, Wide 92vw up to 900 px, Full. Medium is the column the reader had before, so nothing changes until another width is picked (on an 844 px wide phone Medium is 700 px, Narrow 523 px, Wide 776 px). Held upright the screen is narrower than the column anyway, so the control is hidden there and the saved width has no effect.
The setting is stored once per device (`folio-reader-width`), so the same choice applies upright and sideways on a phone. The computer rule comes later in the style block than the touch rule; the two never both match, because `pointer` describes the device's main input.

**A phone held sideways.** The installed app may rotate (`orientation: 'any'` in the manifest; it was `portrait`, which locked the installed app upright. Android applies a changed manifest when it next updates the installed app). Beyond the width option:
- The settings panel is capped to the screen height (`max-height: calc(100dvh - 4.5rem)`, scrolling inside if it must) and, on a short landscape screen (`(orientation: landscape) and (max-height: 500px)`), is two columns (theme and text size; text width and reading hand) so it is about 190 px tall instead of about 325 px.
- The top bar, bottom bar, settings panel and (at Full width) the text keep clear of a notch with `env(safe-area-inset-left/right)`, which the page can use because the viewport is `viewport-fit=cover`. It is 0 on screens without a notch.
- The app shell swaps the bottom bar (or full sidebar) for a 72 px icon rail on short landscape screens (Tailwind screen `rail` in `tailwind.config.js`, used in `NavShell.jsx`; it applies to any short landscape window, a desktop window included). The icons keep their names as `aria-label` and tooltip. A tall landscape screen (a tablet) keeps the full sidebar.
- **Turning the screen keeps your place.** A rotation changes the width of the text, so the same scroll offset would land elsewhere (in tests the old build jumped from chapter 1 to chapter 2). A `ResizeObserver` on the scrolling area notices a change of width (a change of height alone, such as an address bar sliding away, is ignored) and scrolls the remembered spot back to the top. The layout has already changed when the resize is reported, so the spot cannot be measured then; it is the one noted at the last scroll stop (`spotRef`, set in `saveCurrentSpot` next to the progress save: the innermost block at the top edge and how far into it, searched only inside the chapter at the top so it costs about 0.2 ms, not 4 ms, with 14 chapters loaded). It is left as it is while turning, so repeated turns are measured from the same exact spot and do not drift. A turn within about 150 ms of the last scroll uses the spot from the scroll before it.

**Keeping your place when the layout changes.** Changing the text size or width reflows the chapters, which would otherwise leave the same scroll offset pointing somewhere else in the book. Before the change the reader notes the innermost block (paragraph, heading, list item, picture) at the top edge and how far into it the edge is, and after the new layout is in place (`useLayoutEffect`) scrolls so that same spot is at the top again. It falls back to the chapter fraction if a chapter has no such blocks. This relies on the chapter elements staying in the page, which is why chapters are memoised.

### 5.6 Discover

- The current search or topic lives in the URL (`?q=` or `?topic=`), so refresh, links and back work.
- Gutendex is always searched. The Internet Archive is searched only if the user ticks "Also search the Internet Archive" under the topics (off by default, remembered in `localStorage` under `folio-include-archive`), because its books are scans uploaded by libraries and the public and are not checked for quality. When both are on they are queried in parallel, each source's results appear as soon as that source answers (Gutendex results are listed first, and a spinner shows while the Archive is pending), and a failed source simply contributes nothing.
- Each fetch gets a request id, and responses from an older search are dropped.
- Archive results are not checked for an epub at search time. The check happens when a book page opens (`BookDetail`) or the book is read.
- Google Books is a third source, also off unless ticked ("Also search Google Books (free ebooks)", `localStorage` key `folio-include-google`). It needs something to search for, so it adds results for a text search or a topic but not to the plain popular view. Only books Google offers as a free, fully viewable epub in English, with an author and a book-like title, are shown. Opening one downloads the epub first and checks it really is an epub (a zip, starting with "PK"). If Google answers with a sign-in page or refuses, the book is not added to the library and the user is told.
- Archive results are vetted on the client, from each item's own metadata (`isReputable` in `src/lib/archive.js`): every listed language must be English, the title must be in Latin script, must not read as another language, a file name, a catalogue, report or magazine, the item must have an author, must not be in a public-upload or periodical collection, and must have at least 100 downloads. This is a filter and not a guarantee, since the Archive does not review uploads and the language, title and author are typed in by whoever uploaded the item. Looking up one known book by id (opening a book already in the library) is not vetted.

### 5.7 Styling

Tailwind 3 cannot make "current text colour at N% opacity" classes, so `bg-current/5`, `/10` and `/15` (used by the reader's controls) are written out by hand in `src/index.css` with `color-mix`. Without them those classes produce no CSS and the reader's selected option, slider track and hover circles are invisible.

The drag-and-drop screen (`.drop-veil`) is the one hand-written component class in `src/index.css`, in `@layer components`.

Tailwind with custom tokens in `tailwind.config.js`: `parchment`, `ink`, `ink-muted`, a teal scale, and three font families (Playfair Display for headings, Inter for UI, Lora for reading), loaded from Google Fonts by a CSS `@import`.

### 5.8 PDF import

A PDF is converted to an epub on the device, nothing is uploaded. The epub then goes through the normal epub import (section 7), so it is stored, read, resumed and synced like any other imported book. All of the conversion code is in `src/lib/pdf/` and is loaded only when a PDF is imported.

**Per page**, the converter decides:

| The page has | What happens |
|---|---|
| 20 or more characters of text | The text is used as it is. No recognition needed. |
| Almost no text, and the PDF is mostly like this (3 or more such pages, or half) | A scan. The page is drawn at about 200 dpi and read with Tesseract.js (text recognition). |
| Almost no text, but only a few such pages in a normal book | A plate. Kept as an image. |

**Scan accuracy.** Two steps improve what text recognition returns:
1. **Before recognition** (`enhance.js`, all languages): the page picture is copied and cleaned. The uneven lighting is removed (the paper's brightness is estimated from the lightest parts around each point and divided out) and the contrast is stretched, with white placed at the 40th percentile of the page so the paper's grain becomes clean white instead of speckle (a page that is mostly dark uses the lightest 1% instead). It is deliberately not turned into pure black and white, which made noisy pages worse. Recognition reads the copy; figures are still cut from the original picture. If the copy cannot be made (not enough memory) the original is used. It adds about 0.2 s per page in a desktop browser.
2. **After recognition** (`ocrClean.js`, English only, because the rules are English typography): straight and backwards quotation marks and apostrophes become proper curly ones (direction worked out from the text around them), `...` becomes an ellipsis, `--` a dash, and digits standing where a letter belongs inside an ordinary word are fixed (`01d`, `wa1ked`, `1t`). Numbers and units (`1st`, `5pm`, `15cm`, `1990s`) are left alone, and a curly quote that is already there is never second-guessed. It runs on whole paragraphs, only for paragraphs that came from scans. On about 430,000 characters of correct published fiction it changed one straight apostrophe.

Measured by importing generated scans of dialogue-heavy fiction (1,893 words, 260 quotation marks and apostrophes) through the real app in a browser, before and after:

| Scan quality | Words wrong before | Words wrong after |
|---|---|---|
| moderate (150 dpi, light blur and noise, slight tilt, uneven paper) | 1.9% | 0.2% |
| fair (more blur, noise and shading) | 3.2% | 0.6% |
| poor (120 dpi, blurry, grey, noisy, shaded, tilted) | 53% to 68% | 13% to 17% |

On the poor scans the share of quotation marks kept went from 69% to 81% before, to 90% to 93% after. What is left at the fair level is mostly a full stop read as a comma and a few letters (`morning` read as `moming`); fixing those needs a dictionary and was not attempted. These are generated scans, not real ones, so real-world numbers will differ.

**Cleaning up** (`layout.js`, pure logic with no browser dependencies, tested on its own):
- Items on a page are grouped into lines. A page set in two columns is detected from a vertical gap and read left column, then right, with a full-width title kept in place.
- Page numbers and text repeated at the top or bottom of many pages (running headers) are removed.
- Lines are joined into paragraphs using extra spacing, indents, or a short last line (the last only for books that do not use indents). Words split by a hyphen at a line end are rejoined.
- Larger text becomes headings. A paragraph that continues over a page or column break is merged back together.
- Chapters come from the PDF's bookmarks, else from big headings, else from runs of 10 pages. A chapter over 40 pages is cut into parts, since the Reader loads and tracks progress one chapter at a time.

**Pictures:** in a text PDF, images are found by walking the page's drawing commands, cut out of a rendering of the page, and placed between paragraphs by position. Tesseract does not report where pictures are on a scan, so there they are found as tall, non-blank gaps between the recognised lines.

**Scans take time**, so they are built to survive interruption. Each finished page is saved in `ocrPages`, and the PDF itself is kept in `pdfJobs`. If the user presses Stop, closes the tab or the phone sleeps, the job is still there and resumes from the unfinished pages. The dialog keeps the screen awake while it works (where the browser allows it). A job is deleted once the book is made.

**Languages for recognition:** English, Spanish, French, German, Italian, Portuguese, Dutch, Russian, Arabic, Urdu and Hindi. Arabic and Urdu put `dir="rtl"` on every element (the Reader keeps only the body of each chapter, so a setting on the page itself would be lost). The choice is remembered in `localStorage` under `folio-ocr-language`.

**Other devices:** the converted epub is what is copied to the account (section 7), so a second device downloads the finished book and never has to read a scan again.

**Identity:** the book id is `import-` plus a hash of the PDF, so the same PDF imported on a second device shares progress. If the two conversions split chapters differently, positions can be a little off.

### 5.9 The library: folders and dragging

`Collection.jsx` is the Library page. It shows the folders first (in the order they were arranged), then the books that are in no folder (most recently added or read first), in the same grid. A folder (`FolderTile.jsx`) is a card with the covers of up to four of its books, its name and its count. Opening it puts `?folder=<id>` in the address (so Back and reload work) and shows only its books, under its name, with Rename and Delete folder; a folder that no longer exists (deleted on another device) shows the library instead. Search looks through what is in view: in the library every book, including those inside folders (marked "In <folder>"), and folders by name; inside a folder only that folder's books. Results are most recent first.

Ways to organise (all work on a phone and a computer):
- **The "..." menu** on a book (`ActionMenu.jsx`): Move to folder (a picker, `FolderPicker.jsx`, that can also make a new folder or take books out), Take out of folder, Select. On a folder: Rename, Delete folder. The menu is placed against its button but kept on the screen, and opens upward near the bottom.
- **Select** marks books (a tap marks instead of opening) and a bar offers Move to folder for all of them.
- **Dragging** (below).

**Dragging** is done by `src/lib/useLibraryDrag.js`, not by the browser's own drag and drop (which does not work on touch screens and cannot be styled), using pointer events:
- *What can be picked up* is an element with `data-drag-kind` (`book` or `folder`) and `data-drag-id`. *Where it can go* is found from what is under the pointer (`document.elementsFromPoint`): `data-drop-folder="<id>"` (a folder tile, or a chip in the tray) and `data-drop-root` ("your library": the link back out of a folder, and a chip in the tray). A book dropped on a folder goes into it; on "your library" it is taken out. A folder dropped on another folder goes before it (left half) or after it (right half). A folder cannot be dropped on a book, on itself, or while searching (the list is partial). There are no folders inside folders.
- *Starting:* a mouse drag starts after the pointer moves 6 px. On a touch screen, **hold a finger still for about 0.4 seconds, then drag**; moving first cancels the pick-up so the page scrolls as usual. Once a drag has started, the page does not scroll under the finger (`touchmove` is cancelled), and a long press does not open the browser's own menu. A tap or click that did not become a drag works as before, and the "..." button is not a handle.
- *While dragging:* the item is shown as a small tilted copy that follows the pointer (small enough to leave the target in sight), the original is dimmed, the folder under a dragged book gets a ring, and a bar shows where a folder would land. Near the top or bottom edge the page scrolls by itself, faster the closer to the edge. Inside an open folder a tray at the top ("Move to": your library and the other folders) appears, since none of those is in view. These marks are set directly on the elements (data attributes, styled in `src/index.css`) rather than through React state, so dragging stays smooth.
- *Ending:* dropping puts the book (or books) in the folder, or moves the folder. Escape, or the browser taking the touch back, cancels. The click the browser sends right after a drop is stopped (only within a few milliseconds, so a click on something else a moment later is not lost), so a drag that ends on the card that was picked up does not open it.
- *Several books:* dragging one of several selected books carries all of them (the copy shows the count), and selecting ends after the move. Dragging a book that is not selected moves only that book and leaves the selection alone.
- Reordering folders changes only the moved folder's `position` (a number between its new neighbours, see section 6.4), so it syncs as one small change. If the neighbours have become too close to tell apart, every folder is given a fresh whole position.
- Books are not put in a hand-picked order: the library is sorted by recency, as asked for earlier. Only folders have an order of their own.

---

## 6. Data model

### 6.1 Book object (in memory and in `books`)

```
{
  id,                // see section 5.3
  source,            // 'gutenberg' | 'archive' | 'import'
  sourceId,          // Gutenberg number, Archive identifier, or file hash
  title, author, authors[],
  cover,             // URL, or a small JPEG data URL for imported books
  subjects[], languages[], downloadCount,
  epubUrl, textUrl,  // null until resolved (Archive) and always null for imports
  needsEpubResolution,   // true for unresolved Archive results
  addedAt            // number locally, ISO string when pulled from Supabase
}
```

Only these fields reach Supabase: `id` as `book_id`, `title`, `author`, `cover`, `source`, `sourceId` as `source_id`, `epubUrl` as `epub_url`, `textUrl` as `text_url`. Subjects, languages and download count are not synced. `addedAt` is not sent, and on pull it is filled from the row's `created_at`. Because `addedAt` can be a number or an ISO string, ordering goes through `toMillis` in `src/lib/recency.js`: a book's "last touched" time is the later of `addedAt` and the time it was last read, and the Library and Home list the newest first (ties by title).

### 6.2 Reading progress

```
{ bookId, location, percentage, updatedAt }
location   = JSON string: { sectionIndex, fraction }
             sectionIndex = chapter number (0-based spine position)
             fraction     = how far down that chapter, 0 to 1
percentage = round(share of the book's text before this spot * 100)
```

The share counts each chapter for its length, not equally (`src/lib/readingProgress.js`). A chapter's length is estimated by the size of its file inside the epub, read from the zip's file index when the book opens (`chapterFileSize` in `Reader.jsx`, which reads `uncompressedSize` from JSZip's own entry data), so nothing is unpacked and chapters that are not loaded yet are counted too. The percentage is then (the weights of the chapters before this one + the fraction of this one's weight) / the total. Every chapter counts for at least 1000 bytes, so a cover or an image-only page is still a step; a chapter whose size cannot be read gets the median size of the others; if no size can be read at all, every chapter counts the same (which is what the percentage did before). If the lookup ever stopped working (it uses a field of a library's internal data), the percentage falls back to that, and nothing else changes.

On a real epub (Harry Potter, 20 chapters from 435 bytes to 64,000) counting chapters equally was off by up to 15 points (8 on average) against the true share of the text, and weighing by file size was off by 1.3 at worst (0.3 on average). The estimate includes markup, so it is not exact, and this was measured on one real book plus generated ones.

What is saved is the same as before (`location` is unchanged), so positions sync between devices exactly as they did. Only `percentage` changes meaning. When a book is opened, the bar is worked out again from the saved spot (when the saved spot has a `fraction`), so a percentage saved by an older version is corrected at once in the reader. The library cards and the Home shelf show the stored percentage, so they update for a book the next time it is read. A device still running an older version of the app saves the old equal-chapter percentage until it updates.

Progress saved by older versions has no `fraction`. The reader works the position back out from the chapter and the percentage, using the old equal-chapter formula (that is how those records were made), and the first save after that has a fraction.

Known limits: front and back matter count as part of the book, so the percentage can stop a few points short when the story ends if licence or "also by" pages follow it (expected for Project Gutenberg books, which end with a licence text; not measured on one, none was available offline); the percentage shown while scrolling inside a chapter follows the chapter's scroll height, so a chapter that is mostly pictures moves it by height, not by words.

### 6.4 Folders

```
folder     { id, name, position, deleted, updatedAt, dirty }       IndexedDB `folders`, Supabase `folders`
placement  { bookId, folderId, updatedAt, dirty }                  IndexedDB `placements`, Supabase `book_folders`
```
- A folder's `id` is made on the device that creates it (a random UUID). `position` is a number that sets the folder order (new folders go after the last; a fraction between two neighbours is used when one is moved between them, so moving never changes the others). `deleted` marks a folder as deleted without removing the row, so other devices learn of it.
- A placement says which folder a book is in. `folderId` null means it is in no folder. A placement naming a folder that is deleted or unknown counts as "in no folder". A book is in at most one folder, and folders hold books only (no folders inside folders).
- `updatedAt` is when the row was last changed; `dirty` means changed here and not yet accepted by the account. The newest change wins when two devices disagree (`mergeRemoteFolders` and `mergeRemotePlacements` in `src/lib/folders.js`); a change from the account keeps the time it was made with, and a new change is stamped later than the one it replaces (`nextSaveTime`, the same rule as reading progress), so a device whose clock is behind still wins when it changes something later.
- Books in a folder are sorted by recency, like the library. The library shows the folders (in their order), then the books that are in no folder.

### 6.3 Offline queue entries

```
{ type: 'add_book',    book }
{ type: 'remove_book', bookId }
{ type: 'progress',    bookId, location, percentage, updatedAt }
```

---

## 7. Key flows

**Search**
`Discover` -> `gutendex.js` (direct to gutendex.com) and `archive.js` (through `/api/fetch-book` to archive.org) -> mapped into the book object -> shown per source as it arrives.

**Open a book page**
`BookDetail` looks in the local collection first (works offline). If absent, it fetches the book from the source by id prefix. For an Archive book with no epub URL yet, it looks up the file listing in the background and, if there is no epub, disables the buttons and says so.

**Add to library**
`addToCollection` -> IndexedDB `books` -> state -> Supabase `collection_items` upsert if online and signed in, else a `pendingSync` entry.

**Download for offline**
`BookDetail` -> `fetchBookContent` -> `/api/fetch-book?url=...` -> blob -> IndexedDB `files`, and the book is added to the library if it was not already.

**Read**
`Reader` -> epub blob (IndexedDB, or download then store) -> parse and render (section 5.5) -> `saveProgress` after scrolling stops, and straight away when the page is hidden or the book is left.

**Where imports come from.** Three things start an import, and all of them call `importFiles` in `ImportProvider.jsx`, so they behave the same on every page:
- **The Import button** (Home and Library).
- **Dropping files on the window** (`DropZone.jsx`), on a laptop or desktop, on any page except a book that is open, and without pressing Import first. While files are dragged over the window the whole page blurs and turns translucent parchment (`.drop-veil` in `src/index.css`: `backdrop-filter: blur(14px)` over a 55% parchment wash) with a single line, "Drop to add to your library", in the site's display serif (Playfair Display, italic). There is no box or border. It fades in and out over about 0.2 seconds, and while hidden it is `visibility: hidden`, so the blur is not drawn the rest of the time. Only drags that carry files are taken over (text and links are left to the browser), and every file drop is cancelled even where nothing is imported (signed out, or reading), because otherwise the browser would open the file and leave the app. The screen is hidden when the drag leaves through the edge of the window, and by a one-second timer if the drag events stop arriving, so it cannot stay stuck. Signed out, a drop says "Sign in to add books to your library."
- **Files shared to the installed app from another app** (a phone's Share menu): see below.

`importFiles` handles files one after another, each on its own so one bad file does not stop the rest. Files that arrive while an import is running (another drop, or a share) join the same run. A file that is not an .epub or .pdf (by name, or by type if the name has no extension) is refused with a message without being read. A shared file with no extension gets one added before importing, because the importers go by the name. A PDF opens `PdfImportDialog` (a modal, so it shows over whichever page is open). `ImportStatus` shows "Importing <name>..." while it works, then "Added N books to your library." and any failures; success goes away after 8 seconds and a failure stays until dismissed.

**Share to Folio (a phone).** Android has no way for an installed web app to be the program that opens an .epub when it is tapped in a file manager (the manifest's `file_handlers` works on desktop browsers only). What does work is the Share menu: the manifest has a `share_target` (`POST /share-target`, files named `books`, types epub and pdf), which makes the installed app appear when an .epub or .pdf is shared. `public/share-target-sw.js`, pulled into the generated service worker with `importScripts`, answers that POST: it puts the files in the cache `folio-shared-files` (the name in a header) and redirects (303) to `/?shared=<count>`. When the app is signed in and the library has loaded (so a book added too early cannot be lost when the library loads), and again whenever the app comes back into view, `ImportProvider` takes the files out of the cache (`sharedFiles.js`, each file once), goes to the Library and imports them. Signed out, they stay in the cache until the person signs in. `?shared=error` (the worker could not read the form) shows a message and the address is cleaned up. A change to `share_target` reaches an already installed Android app only when Chrome next updates the installed app (about once a day, or remove it and install again), as with the orientation setting. iPhones support neither file handling nor share targets for web apps.

**Import an epub**
`ImportEpubButton` / drop / share -> `ImportProvider.importFiles` -> `importEpub.js`:
1. Reject non-`.epub` names and files that are not zip archives.
2. Parse with epub.js (with a 30 second guard against hangs), read title, author and cover.
3. Reject Adobe-DRM files (presence of `META-INF/rights.xml`).
4. Downscale the cover to a small JPEG data URL (it travels in the synced metadata).
5. Compute the id as `import-` plus the first 32 hex characters of the file's SHA-256, store the blob in `files`, and add the metadata through `addToCollection` (so it syncs).

The id depends only on the file contents, so importing the same file on another device gives the same id and the two devices share progress.

**Copy an imported book to the account, and open it elsewhere**
1. When an imported book is added, `LibraryContext` uploads its file from IndexedDB to `books/<user id>/<book id>.epub`. If the device is offline or the upload fails, an `upload_file` entry is queued (the file is read from IndexedDB again when it is sent) and retried when the connection returns.
2. A file over 50 MB is not uploaded. The book stays on that device only, its page says so, and the id is remembered in `localStorage` so it is not retried on every start.
3. On every start (online), the app lists the user's folder. Books it has a local file for that the account lacks, including ones imported before this feature existed, are uploaded. Books the account has are marked as saved.
4. On another device the book is already in the library (metadata sync). When it is opened, the Reader sees there is no local file and downloads it from the account, keeps it in IndexedDB, and reads. The book page also has a "Download to this device" button.
5. Removing a book from the library deletes the stored copy too (queued if offline).
6. If the file is on neither the device nor the account, or the device is offline, the Reader says which, and what to do.

**Import a PDF**
`ImportProvider.importFiles` -> `PdfImportDialog` -> `importPdf.js` -> `pdf/convert.js`:
1. Check it is a PDF and not password protected, then read the text of every page to see which are scans.
2. If it is mostly scans, ask the user to confirm and choose a language (with a time estimate). A normal PDF converts straight away.
3. Convert page by page (section 5.8) with a progress bar and a Stop button, saving each recognised page.
4. Build an epub, then run it through `importEpubFile` (above) with the id taken from the PDF's bytes. Delete the saved job.

**Share a book by link**
A book in the library can be shared with anyone through a link of the form `/s/<token>` (`ShareDialog`, opened from the "..." menu on a book in the library or the Share button on its page; `src/lib/shares.js`).
1. *Making a link.* The owner picks how long it works (1, 7 or 30 days). For an imported book they must also tick "I have the right to share this book", because the link hands out a copy of the file. `create_book_share(book id, days)` does the checks in the database, not in the app: the book must be in the owner's library, an imported book's file must be in the owner's storage (a file over 50 MB never is, so it cannot be shared), at most 20 links may be live, and the length must be 1 to 30 days. The title, author and cover are copied into `book_shares` from the owner's own library row, so what a link shows cannot be chosen by the app. The token is 32 hex characters from `gen_random_uuid()`. An imported book's link allows 25 people; a catalog book's has no limit (there is no file to give out).
2. *Opening a link.* `/s/<token>` calls `preview_book_share`, which anyone holding the token may call, signed in or not. A link that is unknown, stopped or past its date returns nothing, and the page says "This link no longer works" for all three. The owner is never named.
3. *Signing in on the way.* A signed-out visitor sees "Sign in to add this book" and "Create a free account". Either one saves the token in `localStorage` (`folio-pending-share`, kept for an hour, since an email confirmation can open in another tab) and goes to `/login`. After signing in, `RootRoute` sends the person back to `/s/<token>`, and the page forgets the token.
4. *Adding a catalog book.* The book is added to the library as it is (`bookFromShare`, the same fields another device gets from the account) and its page opens. No file is involved.
5. *Adding an imported book.* The page calls the Edge Function with the token. The function checks the person is signed in (`auth.getUser`, so the public key alone does not count), then calls `claim_book_share`, which checks the link (live, imported, under its limit), records the person once, and returns where the file is. The function signs that place for 2 minutes and returns the address. The page downloads the file and passes it to the ordinary importer (`importFiles`), so the person ends up with their own copy, their own row in the library, and their own copy in their own storage folder. An imported EPUB's id is a hash of the file, so the recipient's copy has the same id as the owner's and the page can say "Already in your library" without using up a place. A book converted from a PDF has the id of the PDF's bytes on the owner's side, but the file that is shared is the EPUB made from it, so the recipient's copy gets a different id: the page does not recognise it as already owned, though adding it again does not make a duplicate. Reading progress is separate for each person.
6. *Stopping.* "Stop sharing" calls `revoke_book_share` (only the owner's own link). Taking the book out of the library does the same for all its links (a trigger on `collection_items`). Copies already added stay with the people who added them.
Links cannot be edited by the app: `book_shares` is read-only to signed-in users, and links are made and stopped only through the functions, so the length, the limit and the 20-link cap cannot be changed from the browser.

**Resume reading**
`Reader` first asks the account for this book's newest position (`refreshBookProgress`, waiting at most 2.5 seconds), so a position saved on another device is used even if this device has not synced yet. It uses that, else the library state, else IndexedDB, then restores the position as described in section 5.5. `BookDetail` asks the same when its page opens, so "Continue reading" and the percentage are current.

---

## 8. Sync and conflict rules

All of this is in `LibraryContext.jsx`.

**When it runs**
- On load, and whenever the signed-in user changes: read IndexedDB into state immediately (fast, works offline), then, if online and signed in, send the queued changes (in the background) and run `reconcileWithRemote`. Copying imported files to the account (`syncCloudFiles`) is started afterwards and nothing waits for it: uploads can take minutes on a slow connection.
- **Progress is refreshed on its own** (`pullProgress`, one small query that does not touch the book list or any file): every 20 seconds while the app is in view, and straight away when the app comes back into view or the window gets focus (at most once every 2 seconds). Queued changes are sent at the same moments.
- When the app comes back into view, the whole library (the list of books too) is also refreshed, at most once every 15 seconds.
- When the connection returns or the user signs in: send queued changes and refresh progress now.
- Opening a book (or its page) asks the account for that one book's position first (`refreshBookProgress`), waiting up to 2.5 seconds. An answer that comes later is still used (see "An open book follows the account" below).
- Each of these runs one at a time (`singleFlight`) and gives up waiting after 30 seconds (and each request after 20), so one stuck request cannot stop later syncs.

**Merge rules**
- **Collection:** the union of local and remote. Remote wins on metadata for a book that exists in both. A local book that is missing from the remote list is treated as removed on another device and is deleted locally (including its stored file), unless a pending add for it is still queued **or it was added on this device within the last 45 seconds** (`recentAddsRef`). The second exception matters because the account's list is a snapshot from when it was asked for: a book added (imported, shared to the app, or added from a book page) while that request was on its way, or while the account was still being told about the book, is not in it. Before this, such a book vanished from the library when the list arrived (it came back at the next refresh) and, if the account had not been told yet, its stored file was deleted too, so an imported book could not be opened until it was imported again. The books added during a refresh are also added to its result, since the result replaces the list on screen. A book taken out of the library is forgotten at once, so it is not brought back. The cost: a book added here and removed on another device within those 45 seconds stays until the next refresh.
- **Progress:** last write wins, comparing each position's saved time (`src/lib/progressMerge.js`). Clocks on different devices differ (minutes is normal), so two rules keep the order right: a position taken from the account **keeps the time it was saved with** (`saveProgressLocal` no longer re-stamps it with this device's clock), and a **new save is always stamped later than the position it replaces** (`nextSaveTime`), even if this device's clock is behind. Before these, a device refused another device's newer progress for as long as the clocks differed. If two devices save without having seen each other's position, the later time still wins.

**An open book follows the account** (`Reader.jsx`). The refreshes above update the library's copy of the progress, but a book that is already open reads progress only when it opens, so a phone left on an open book kept showing its old place after the laptop had read on, and the first touch then saved that old place with a newer time, which replaced the laptop's position on the account (so every device then went back to it). Found with a two-device test (phone reads to chapter 2, laptop saves chapter 5, phone returns: the book stayed at chapter 2, and the account ended at chapter 2). The reader now does the following.
- It remembers the newest save it accounts for (`ownStampRef`: its own saves, and the position it opened at or moved to). The library's `getKnownProgress` gives the newest position held on this device right now; if that is newer than what the reader accounts for, it came from another device.
- **Returning to the app** (`visibilitychange` to visible, window focus, `pageshow`, or the connection coming back; at most once every 2 seconds) asks the account for this book's position and moves to it if it is newer (`adoptNewer`). Until the answer arrives (3 seconds at most) nothing is saved, so a touch on the old place cannot be saved over the newer one.
- **A position that arrives later** (the account was slow when the book opened, or the regular refresh found one) is moved to as well, but only if nothing has been scrolled since the book opened or the app was returned to (wheel, touch-drag, paging keys, following a link). Someone who is already reading is never pulled away.
- A move closes the settings panel, goes to the saved chapter and fraction (loading the chapters in between if needed, the same way a contents link does), stops the "keep the place the book opened at while images load" step so a late image cannot put it back, and shows a brief note, "Progress updated!" (a small pill in the reader's own colours, slightly see-through at 88% over a blur, with a teal tick; it fades in, stays about two seconds and fades out, 2.5 seconds in all, its clock starting once the view has moved; the look and animation are `.progress-note` in `src/index.css`). There is no way to undo the move from the note: the place the reader was at is not kept. If the other device is at (almost) the same place nothing moves and there is no note.
- **A position is saved only if it changed** (`lastLocationRef`). A tap that moves nothing used to save the same place again with a new time, which is what made an old place beat a newer one.
- If two devices are both being read at the same moment, whichever is scrolled last wins, as before.

**Sending progress** (`sendProgress`): a save is written to IndexedDB first, then sent to the account. Only the newest position of a book is sent if saves arrive faster than requests complete, so saves reach the account in order. The request is sent with `keepalive` (`src/lib/supabase.js`) so the browser finishes it even if the page is hidden or closed a moment later. A save that fails is queued, **one entry per book** (`queueProgressSync`), and a queued position is dropped when a newer one is sent successfully.

**Errors:** the Supabase client returns a failed request as an `{error}` value instead of throwing it. Every write is checked for it (`raise`); before this, a failed progress save, "add book" or queued entry looked like it had worked and was never retried. A failed "add book" could also make the book disappear at the next refresh, because a local book the account does not have is treated as removed elsewhere.

**Folders** (`FolderProvider.jsx`) are separate from the sync above and follow the same local-first idea:
- A change (new folder, rename, delete, move books) is applied in memory and saved to IndexedDB at once, marked `dirty`, and then sent. Sending (`push`) upserts every dirty row and marks it clean only after the account has accepted it, and only if it has not been changed again meanwhile; a change made while a send is under way is picked up by another round straight after. So nothing is lost if the connection drops or the tables are missing: folders keep working on the device and are sent later.
- Taking in other devices' changes (`pull`) reads both tables and merges by time (section 6.4). **It runs before pushing**, at each round (when the app starts, every 30 seconds while it is in view, when it comes back into view, when the window gets focus and when the connection returns): a change made here while offline then gives way to a later one made elsewhere, instead of being sent over it. A deleted folder arrives as a row marked deleted; its books show in the library again.
- If the tables do not exist (`supabase-folders.sql` not run), the errors are logged once and folders stay on this device.

**Imported files** follow the same local-first idea: the file is saved on the device first, then copied to the account when possible (see the flow in section 7). They are not merged or compared, a stored copy is simply replaced when the same book is added again.

**Flushing:** each queued entry is replayed (upserts for adds and progress, a delete for removals, an upload for `upload_file`). An entry is removed only once the account has accepted it; one that fails stays queued and is retried at the next start, return to the app, poll or reconnect.

---

## 9. Configuration, build and deploy

**Environment variables** (compiled into the bundle at build time):
- `VITE_SUPABASE_URL`
- `VITE_SUPABASE_ANON_KEY`

If they are missing, `supabase.js` falls back to placeholder values, so the app starts but every network call to Supabase fails. The README mentions a `.env.example` that is not in the repository.

**Scripts:** `npm run dev` (Vite dev server), `npm run build`, `npm run preview`, `npm run lint`.

**Local development caveat:** `npm run dev` serves only the front end. `/api/fetch-book` does not exist there, so downloads and Internet Archive features fail unless you run through the Vercel CLI (`vercel dev`) or add a proxy to the Vite config.

**Deploy:** import the repo into Vercel and set the two environment variables. Vercel serves `dist/` and deploys `api/fetch-book.js` as a function. Installing to the home screen from the deployed URL is what enables the offline app shell.

**PWA:** name "Folio", theme color `#2D6A5E`, standalone display, any orientation, icons at 192 and 512 px, and a share target for .epub and .pdf files (section 7).

**Database setup:** run `supabase-schema.sql` once in the Supabase SQL editor. Run `supabase-storage.sql` too if you want imported books to open on all your devices. Without it everything else works, imported books just stay on one device, and uploads fail quietly. It is not a migration system, and the `create policy` statements are not safe to run twice.

**Auth setup (Supabase dashboard, Authentication, URL Configuration):** set **Site URL** to the deployed address (for example `https://your-app.vercel.app`) and add it to **Redirect URLs** (a `/**` suffix covers every path), plus any preview address or `http://localhost:5173/**` you also sign in from. Left at the default, confirmation emails link to `http://localhost:3000`, which opens nothing and leaves the account unconfirmed. This is project configuration and cannot be changed from the code. Google sign-in needs the same address in Redirect URLs.

**Sharing setup:** run `supabase-sharing.sql` once in the SQL editor (safe to run again), then deploy `supabase/functions/book-share-file` (Edge Functions in the dashboard, or the Supabase CLI: `supabase functions deploy book-share-file --no-verify-jwt`). Without the SQL the Share dialog says sharing may not be set up; without the function, links for catalog books work and links for imported books show "Something went wrong" when someone tries to add them.

**Folders setup:** run `supabase-folders.sql` once in the SQL editor (safe to run again) for folders to be the same on all your devices. Without it folders work on the device they were made on. (It creates two tables, `folders` and `book_folders`, each with the same one-policy rule as the other tables.)

**Quality tooling:** ESLint is configured and currently reports 15 problems that predate recent changes. There are no automated tests and no CI.

---

## 10. Trust boundaries and known risks

These come from reading the code. They have not been exploited or load-tested.

1. **The relay function is an open proxy.** `api/fetch-book.js` fetches any URL a caller supplies and allows any origin to read the response. Anyone can use it to fetch arbitrary sites through your Vercel account, with no size limit. It should be restricted to the hosts it needs (`archive.org`, `gutenberg.org`, and their redirect targets) and capped in size.

2. **Book HTML is inserted into the page with only `<script>` tags removed.** The Reader renders chapter HTML from third parties (Internet Archive items are uploaded by the public) and from imported files. Event-handler attributes such as `onerror=` and `javascript:` links are not removed, and `<script>` stripping alone does not make `innerHTML` safe. Code running there would run in the app's origin and could read the Supabase session in `localStorage`. A sanitizer (for example DOMPurify) and a Content Security Policy would close this.

3. **Local data is not scoped per user.** IndexedDB uses one fixed database name, and signing out clears nothing. On a shared device, a second account would see the first account's local books until a sync removes them, and their stored files are kept.

4. **Function response size.** The function buffers the whole file in memory and returns it. Vercel limits function response bodies (4.5 MB at last check, not verified here), which a large illustrated epub could exceed.

5. **Sync edge cases.** An offline removal can be undone: the book is still on the server, so the next reconcile re-adds it before the queued delete is sent.

6. **Imported books need the storage setup to follow you.** Without `supabase-storage.sql` they stay on the device that imported them. With it, files over 50 MB (the free-plan cap) are not copied, and the free plan has 1 GB of storage in total.

7. **Archive quality cannot be guaranteed.** The Archive does not review uploads, its language field is whatever the uploader typed, and the epubs it makes are produced from page scans by text recognition, so they can contain scanning errors. The vetting in section 5.6 uses only the metadata it is given and has not been checked against live Archive results (archive.org could not be reached from the build environment), so its thresholds are reasoned, not tuned. Gutenberg books are proofread transcriptions and do not have this problem.
8. **Google Books downloads are untested against the live service.** The API documents an epub download link for free books, and a separate token link, and it is not known whether the plain link works without signing in. The code handles both outcomes (a refused or sign-in answer leaves the book out of the library with a clear message), but it was only tested with stand-ins for Google. Google may also rate-limit searches made without an API key. Like the Archive, its free books are mostly scans, so quality can vary.
9. **PDF conversion is heuristic.** It was tested on generated PDFs with known text (digital PDFs came out paragraph for paragraph exact) and on a clean generated scan (no word errors), but not on a wide range of real files. Known weak spots: figures on multi-column scans are not found, figures drawn as vector graphics are not found, tables, footnotes and equations come out as ordinary paragraphs, bold and italic are not kept, books with no indents and no spacing between paragraphs can have paragraphs merged, and right-to-left PDFs with a text layer were not tried on real files. Large scans are slow, slower on a phone, and the screen has to stay on. Words in a title can come out run together ("THEGREATADVENTURES"): pdf.js merges pieces of text whose gap is under about a tenth of the text size into one piece before the converter sees them, so the gaps are gone and cannot be recovered from positions, and on scanned pages the text recognition can do the same to a decorative title. The Reader wraps such a long word so it cannot break the layout (section 5.5), but it is not split into words. Recognised text from scans has some errors left: on generated scans, 0.2% to 0.6% of words at moderate and fair quality and 13% to 17% at poor quality (section 5.8). Poor means a blurry, grey, noisy, shaded 120 dpi scan, where the recognition engine itself is at its limit.
10. **Text recognition depends on a public CDN** for its engine files the first time it is used. Offline use afterwards relies on caching that has not been tested in a real browser.
11. **Landscape mode was tested only in an emulated browser.** The width rules, panel, icon rail and rotation keeping your place were tested in Chromium with a touch phone viewport and a resized window, and the notch padding with its safe-area emulation. Nothing was tried on a real phone, where the exact rotation timing, the address bar and a real notch can differ. A very quick rotation straight after a scroll (within about 150 ms, or during a fling) puts the text back to the spot from the scroll before.
12. **Following the account while a book is open was tested with stand-ins.** The phone-reads, laptop-reads, phone-returns case (and slow, offline and "already reading" variants) was tested with two emulated browsers sharing a fake account, with the app's own "hidden" and "visible" signals sent by the test. Nothing was tried on real devices, where the exact order of events when a phone wakes (visibility, focus, network coming back) may differ. If two devices are read at the same moment the one scrolled last wins, which is by design. The check that the reader's own saves are not mistaken for another device's has no test of its own: removing it changes nothing a user could see in ordinary use.
13. **Dropping and sharing files was tested with stand-ins.** Dropped files were simulated with browser drag events carrying files, and a share was simulated with the same kind of form post a phone's Share menu makes, sent through the real service worker. Nothing was tried with a real file manager or share sheet. Android lists an app in the Share menu by file type: a file manager that labels an .epub as a generic file (not `application/epub+zip`) will not offer Folio, and the fix would be to accept generic types too, at the cost of Folio appearing for every kind of file. A very large shared PDF is read into memory by the worker.
14. **Folders were tested with stand-ins.** Everything was tested in an emulated browser against a fake account, including two devices sharing it, going offline and the tables missing. Nothing was tried on real devices. The two tables were created in the live project with `supabase-folders.sql` and the security advisor reports nothing about them, but no real row was written. Folders are not scoped per user on a shared device (like everything in IndexedDB, risk 3). A book removed from the library keeps its placement row (it is ignored, and used again if the same book is added back).
15. **Dragging was tested with synthetic input.** Mouse drags were made with the browser automation's mouse, and touch drags with touch events sent through the browser's debugging protocol (hold, move, lift), in an emulated phone. Nothing was tried on a real phone, where the hold time, the feel of the drag and whether the browser's own menu or scrolling interferes (it is blocked, but browsers differ) are the things most likely to differ. The "hold, then drag" gesture is not discoverable by itself: the "..." menu and Select are the visible ways, dragging is the shortcut.
16. **Housekeeping.** The `/api/gutenberg` and `/api/archive` rewrites are unused. The README still describes an epub.js rendition and does not mention the Internet Archive or importing. Progress percentage accuracy was checked on one real epub only (section 6.2).
17. **Sharing hands out copies of files the owner may not have the right to share.** The Share dialog asks the owner to tick that they have the right, and it keeps links short-lived (1 to 30 days) and limited (25 people), but Folio cannot tell whether a file is copyrighted. The account that runs the project is the host of those copies and is the one a takedown notice goes to; the hosting providers can also suspend a project over it. Stopping a link, or removing the book, stops new copies but does not take back ones already added. There is no report button and no review of what is shared.
18. **A share link is a secret that anyone holding it can use.** The token is 122 bits of randomness, so it cannot be guessed, but it can be forwarded, and a forwarded link works for as many people as its limit allows. There is no rate limit on `preview_book_share` or on the function beyond what Supabase applies, and a link that is shared widely uses the owner's storage bandwidth (25 downloads of up to 50 MB at most per link, 20 links per owner). The database functions that run as their owner (`create_book_share`, `revoke_book_share`, `preview_book_share`) show up as warnings in Supabase's security advisor because signed-in or signed-out people can call them; that is intended, and each one checks who is asking and what it may return.
19. **Sharing was tested with stand-ins and the database directly.** The database part (`supabase-sharing.sql`) was tested against the real project inside a transaction that was rolled back (24 checks: making, limits, expiry, stopping, who can read or write what). The function's logic was tested with a fake client. The pages were tested in an emulated browser against a fake account that follows the same rules, with an owner and several recipients. Nothing has been tried with two real accounts, and the deployed function has not been called with a real person's token.

---

## 11. Where to change what

| To change | Edit |
|---|---|
| Add another book source | New module in `src/lib/` that returns the book object shape; add it to the fetchers in `Discover.jsx`; add its id prefix to the lookups in `BookDetail.jsx`; add its file-fetch fallback in `Reader.jsx` |
| Sync behavior or conflict rules | `src/contexts/LibraryContext.jsx` |
| Local storage layout | `src/lib/db.js` (bump `DB_VERSION` and add an upgrade step) |
| What is stored in Supabase | `supabase-schema.sql`, plus the two `collection_items` upserts (adding a book and flushing the queue) and the reconcile mapping in `LibraryContext.jsx` |
| Reading view, progress and resume | `src/pages/Reader.jsx` |
| Copying imported books to the account, and fetching them on another device | `src/lib/cloudFiles.js`, the file sync in `src/contexts/LibraryContext.jsx`, `src/pages/Reader.jsx` and `src/pages/BookDetail.jsx` |
| How and when progress and the library sync between devices (polling, queue, merge rules) | `src/contexts/LibraryContext.jsx`, `src/lib/progressMerge.js`, the queue helpers in `src/lib/db.js`, `keepalive` in `src/lib/supabase.js`, the save-on-leaving logic in `src/pages/Reader.jsx` |
| Library folders: the rules (names, order, merging, reordering, layout) | `src/lib/folders.js` |
| Dragging in the library (what can be picked up and dropped on, how a drag starts on a mouse and a finger, the copy, the marks, scrolling) | `src/lib/useLibraryDrag.js`, `src/lib/dragDrop.js`, `src/components/DropTray.jsx`, the data attributes on `BookCard.jsx` and `FolderTile.jsx`, and the `[data-drag-id]`, `.drag-ghost` and `[data-drop-*]` rules in `src/index.css` |
| Library folders: storing, syncing and the actions (create, rename, delete, move) | `src/contexts/FolderProvider.jsx`, `src/lib/db.js` (stores `folders` and `placements`), `supabase-folders.sql` |
| The Library page: folder view, search, select, dialogs | `src/pages/Collection.jsx`, `src/components/FolderTile.jsx`, `FolderPicker.jsx`, `FolderNameDialog.jsx`, `ConfirmDialog.jsx`, `Modal.jsx`, `ActionMenu.jsx` |
| Library and shelf ordering (most recently added or read first) | `src/lib/recency.js`, used by `Collection.jsx` and `Home.jsx` |
| Update banner, build stamp | `src/components/UpdatePrompt.jsx`, `registerType` and `define` in `vite.config.js`, `Account.jsx` |
| Importing epub files | `src/lib/importEpub.js` and `src/contexts/ImportProvider.jsx` |
| Where imports start and what they report (button, dropped files, shared files, the status message) | `src/contexts/ImportProvider.jsx`, `src/components/DropZone.jsx`, `src/components/ImportStatus.jsx`, `src/components/ImportEpubButton.jsx` |
| Sharing files to the installed app (Android Share menu) | `share_target` in `vite.config.js`, `public/share-target-sw.js`, `src/lib/sharedFiles.js` |
| Google Books source | `src/lib/googlebooks.js`, and the download-first step in `src/pages/BookDetail.jsx` |
| PDF import: paragraph rules, chapters | `src/lib/pdf/layout.js` |
| PDF import: per-page flow, figures, scans | `src/lib/pdf/convert.js`, `render.js`, `ocr.js` |
| Scan accuracy (picture cleanup before recognition, text cleanup after) | `src/lib/pdf/enhance.js`, `src/lib/pdf/ocrClean.js`, and where `convert.js` calls them |
| PDF import: the dialog and resuming | `src/components/PdfImportDialog.jsx`, `src/lib/importPdf.js` |
| Sharing a book by link: the rules (length, limits, who may do what) | `supabase-sharing.sql` (and run it again after changing it), `supabase/functions/book-share-file/handler.js` (then deploy it again) |
| Sharing a book by link: the dialog and the page behind a link | `src/components/ShareDialog.jsx`, `src/pages/SharedBook.jsx`, `src/lib/shares.js` |
| Server relay behavior | `api/fetch-book.js` |
| Offline caching and the PWA manifest | `vite.config.js` |
| Colors, fonts | `tailwind.config.js` and `src/index.css` |
| The progress percentage (chapter weights, rounding, fallbacks) | `src/lib/readingProgress.js`, and `chapterFileSize` and `saveCurrentSpot` in `src/pages/Reader.jsx` |
| Reader settings (theme, text size, text width, reading hand): saving, loading and checking stored values | `src/lib/readerPrefs.js`, used by `src/pages/Reader.jsx` |
| Text width options, their pictures, and the keep-your-place logic in the reader | `WIDTH_PX`, `WIDTH_TOUCH`, `readBlockAnchor`, `keepPlace` and the `ResizeObserver` effect in `src/pages/Reader.jsx`, `src/components/WidthIcon.jsx` |
| Landscape phone layout (icon rail, two-column settings panel, notch padding, installed-app orientation) | `rail` screen in `tailwind.config.js`, `src/components/NavShell.jsx`, the `<style>` block in `src/pages/Reader.jsx`, `orientation` in `vite.config.js` |
| Scrollbar look (slim, no arrows; the reader tints it per theme through `--scroll-thumb`) | `src/index.css`, and the reading surface in `src/pages/Reader.jsx` |
| Routes and guards | `src/App.jsx` |
