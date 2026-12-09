# openwebui-parser

A document parser for [Open WebUI](https://github.com/open-webui/open-webui) that plugs into its built-in **External** content extraction engine. It needs no changes to Open WebUI: you run it as one more container and point a setting at it.

It does two things the default extraction doesn't:

- **Routes by role.** Uploads from roles you choose (admins, by default) go to [LlamaParse](https://www.llamaindex.ai/llamaparse), a paid cloud parser that handles hard layouts well. Everyone else's uploads are parsed locally by [LiteParse](https://www.npmjs.com/package/@llamaindex/liteparse) with Tesseract OCR and LibreOffice, so routine chat attachments cost nothing. With no LlamaParse key, everything stays local.

- **Makes tables searchable.** Retrieval splits documents into chunks, and a table cut in half loses its header row, so a chunk ends up holding a row of bare values. This parser rewrites every table row as one self-describing line, so each value carries its column name wherever the chunk lands:

  ```
  | Color | Code |          - Color: Red; Code: R1
  |-------|------|    →     - Color: Blue; Code: B2
  | Red   | R1   |
  | Blue  | B2   |
  ```

  It handles the layouts product catalogs and data sheets actually use: grouped headers ("Options" spanning several columns, with column names under it), up to three header levels, cells merged across rows and columns, section rows inside a table, and option matrices where a ● marks which option applies.

## How an upload flows

Everything runs in this one container: LiteParse is an npm package installed in the image, not a separate service.

```
                       ┌─► LlamaParse (cloud) ─── markdown, the text that gets indexed ───┐
PDF from a chosen role ┤                                                                  ├─► merge ─► Open WebUI
                       └─► LiteParse (local) ─── the PDF's own text layer, no OCR ─────────┘

Any other upload ─► LiteParse (local, with OCR) ─► Open WebUI
```

For PDFs from a chosen role, both run at the same time. Nothing from LiteParse is sent to LlamaParse. The local text layer recovers numbers LlamaParse dropped and shows where each line sits on the page, which is how running headers and footers are found. If LlamaParse fails, the upload falls back to the local path.

## What else it does

- **Caches LlamaParse output by file hash.** The same file never pays twice, even after you delete and re-upload it or change the cleanup steps. Set `CACHE_DIR` to turn this on.

- **Recovers numbers LlamaParse drops.** LlamaParse sometimes describes a dimension drawing in words and leaves out the numbers printed on it. When a page's own PDF text layer holds codes or dimensions that are missing from LlamaParse's output, those lines are appended to the page.

- **Keeps recovered text free of repeats.** In the lines recovered from the PDF's text layer, a line that appears on at least half of a document's pages (a contact block, "Product Guide page 12") is kept on its first page and dropped from the rest. This also catches a footer with its page number stuck to it ("12 Price List 7 www.google.com"). Lines that are only numbers, and lines naming a certification or rating, are never dropped. LlamaParse's own text is cleaned by the position-based detector below and the patterns file, not by this rule.

- **Finds running headers and footers by position.** For LlamaParse PDFs, the parser reads where each line sits on the page in the PDF's text layer. A line in the top or bottom 12% of the page that repeats on at least half the pages is treated as a header or footer. Contact lines (a URL, domain, email, phone or fax number) and the printed page number are kept once and removed from later pages. Title lines ("Price List 12", "Prices effective May 1") stay in the text and are also set as `metadata.title` on every page. With Open WebUI's enriched hybrid search on, that adds the title to every chunk's keyword search. A band holding more than three different repeated lines is treated as content, not a header. A repeated line whose number changes from page to page ("Part 3", "Part 4") is never made the title or rewritten. A line naming a certification or rating (UL, cULus, ETL, listed, labeled, classified, certified, rated), or carrying a copyright or patent notice, is never removed. Both word lists can be changed: see `PROTECT_WORDS` and `CHROME_WORDS` under [Settings](#settings). Set `FOOTER_DETECT=off` (or `0`, `false`, `no`) to turn this off.

- **Removes boilerplate you list.** Some repeats get past the automatic filter, like a logo caption LlamaParse writes on every page. Add a pattern for it to the patterns file and it's kept once per document. See [Boilerplate patterns](#boilerplate-patterns).

- **Cleans up after itself at the vendor.** Each LlamaParse job is deleted once its result is read, so your files don't sit in the vendor's storage.

- **Decodes plain-text files** (CSV, Markdown, JSON, code) directly, including UTF-16 and Windows-1252 exports.

## Setup

1. Copy this folder next to your Open WebUI compose file, as `./parser`. Then create the cache and config folders and give the cache to the container's user (uid 1000), or caching silently does nothing: `mkdir -p parser-cache parser-config && sudo chown 1000:1000 parser-cache`. Tested with Open WebUI 0.14.

2. Copy `parser.env.example` to `parser.env`, set `PARSER_API_KEY` to a long random string, and add `LLAMA_CLOUD_API_KEY` if you want LlamaParse. Then run `chmod 600 parser.env`.

3. Add the service from `compose.example.yaml` to your compose file, then run `docker compose up -d --build parser`.

4. In Open WebUI, go to **Admin Settings → Documents** and set:

   | Setting | Value |
   |---|---|
   | Content Extraction Engine | `External` |
   | URL | `http://parser:8080` |
   | API Key | the `PARSER_API_KEY` value |
   | Headers | `{"X-Parse-Role": "{{USER_ROLE}}"}` |

   The header is what makes role routing work: Open WebUI fills in the uploader's role. To send everyone's uploads to LlamaParse, set `LLAMA_ROLES: "*"` in the compose file instead. The header can then be left out. Every PDF, Office file and image anyone uploads then costs credits. Plain-text files (CSV, Markdown, JSON, code) are always decoded locally.

5. Upload a document and check the parser's log with `docker compose logs parser`. `GET /health` shows the queue depth and how many LlamaParse calls fell back to local parsing.

Files that are already in a knowledge base keep their old text. Re-upload a file to parse it again.

## Boilerplate patterns

Repeated text that isn't content (logo captions, a footer the automatic filter misses) crowds every search chunk and pushes real answers down. Put a pattern for it in `parser-config/patterns.txt`, which the compose example mounts at `/config/patterns.txt`. Start from `patterns.example.txt`, which explains the format.

- One regular expression per line, case ignored. Lines starting with `#` are comments.

- Each pattern's first match in a document is kept. Every later match is removed, and a line left empty goes with it. A match inside a longer line is cut out and the rest of the line stays.

- The file is read on every upload, so a change applies to the next upload with no restart. Re-upload a file to apply it to text that's already indexed. With caching on, the re-upload costs no LlamaParse credits.

- A pattern that isn't a valid regular expression is skipped and logged as `badPattern`. Each upload that had text removed logs `patterns` with the count.

Keep patterns narrow and test them on a real document first. A loose pattern removes content from every page after the first. Don't list certification marks or safety ratings: they tell you which product carries the rating.

## Settings

| Variable | Default | What it does |
|---|---|---|
| `PARSER_API_KEY` | (required) | Bearer key Open WebUI must send |
| `LLAMA_CLOUD_API_KEY` | empty | LlamaParse key; empty means local only |
| `LLAMA_ROLES` | `admin` | Comma-separated Open WebUI roles sent to LlamaParse (`admin,user` for both). `*` sends every upload, and then the role header isn't needed |
| `LLAMA_TIER` | `cost_effective` | LlamaParse tier |
| `LLAMA_VERSION` | `latest` | LlamaParse parser version |
| `CACHE_DIR` | empty | Folder for cached LlamaParse output; empty turns caching off |
| `PATTERNS_FILE` | `/config/patterns.txt` | Boilerplate patterns file; missing means none |
| `FOOTER_DETECT` | on | `off` turns off the header and footer detector for LlamaParse PDFs |
| `PROTECT_WORDS` | certification and rating words, ©, copyright, patent | Comma-separated words or phrases that keep a line whole: never removed, never made the title. Replaces the default list, so include any defaults you want to keep. Add your field's standards here (for example a building code or test standard) |
| `CHROME_WORDS` | `phone,tel,telephone,fax,toll free,toll-free` | Comma-separated words or phrases that mark a repeated header or footer line as contact chrome, kept once. Replaces the default list. URLs, domains, emails and phone numbers always count |
| `LLAMA_SLOTS` | `8` | LlamaParse jobs allowed at once |
| `LOCAL_SLOTS` | `3` | Local parses allowed at once |
| `JOB_LIMIT_MS` | `1200000` | Longest a LlamaParse job may run |
| `PORT` | `8080` | Listen port |

## Cost and data

LlamaParse is a paid service, and parsing costs credits per page. Check its current pricing before pointing a large knowledge base at it. Files sent to LlamaParse leave your server, so decide whether that's acceptable for your documents before you set a key. Local parsing sends nothing anywhere.

If LlamaParse fails (an outage, a bad key, no credits left), the upload is parsed locally instead and marked `fallback_from: llamaparse` in its metadata, so it never fails outright.

## Security

Run it on a private network that only Open WebUI can reach. The compose example publishes no port. `/process` requires the bearer key, but `/health` is open and shows the last fallback error.

## Known limits

- **Memory.** Uploads are held in memory while they're parsed, up to 200 MB each. Many large uploads at once can use a lot of memory.

- **No page numbers from local parsing.** LiteParse output comes back as one document, so citations from locally parsed files don't carry page numbers. LlamaParse output does.

- **Restarts.** If the container restarts mid-parse, that LlamaParse job isn't deleted at the vendor and expires on its own.

- **Table heuristics are heuristics.** Header detection is based on common table layouts. A table with an unusual structure can still come out with the wrong column names.

## Tests

```
bun install
bun test ./
```

The tests need no network and no keys.

## Credits and third-party licenses

This folder contains only this project's own code. Everything below is downloaded when you build the image, and none of it is copied into the repo.

| Component | How it's used | License |
|---|---|---|
| [LiteParse](https://github.com/run-llama/liteparse) | npm dependency for local parsing; the header and footer rule is adapted from its repetition detector | Apache-2.0 |
| commander | installed with LiteParse | MIT |
| [Bun](https://bun.sh) (`oven/bun` image) | runtime | MIT (includes WebKit's JavaScriptCore, LGPL-2) |
| Tesseract OCR | installed by the Dockerfile | Apache-2.0 |
| LibreOffice | installed by the Dockerfile, converts Office files | MPL-2.0 |
| ImageMagick | installed by the Dockerfile | ImageMagick License |
| DejaVu fonts | installed by the Dockerfile | Bitstream Vera license (free) |

LiteParse and the `oven/bun` Debian base image bring their own dependencies, each under its own license. See those projects for the full lists.

LlamaParse is a paid service you reach with your own key. Its terms of service apply to what you send it. Open WebUI is not included or modified: the parser talks to it only through its External content extraction setting.

## License

MIT, same as the rest of this repo.
