# Third-party notices

This project uses the work of other projects. This file lists each one, where this repository uses it, and its licence.

## rs-sdk

- Source: <https://github.com/MaxBittker/rs-sdk>
- Licence: MIT
- Maintained fork: <https://github.com/Giftedx/rs-sdk>
- Pinned commit: `fc108506ed6a3210abc33fa72277f9b849315871`

This repository uses rs-sdk in two places:

- `vendor/rs-sdk` is a git submodule that points at the rs-sdk repository. This repository does not change any file in it. A source archive from GitHub does not contain the submodule.
- `scripts/proof-script.ts` is a copy of the rs-sdk file `bots/_template/script.ts`. The copy has two changes: an attribution header, and the path of the import.

The rs-sdk licence, copied from `vendor/rs-sdk/LICENSE`:

```
MIT License

Copyright (c) 2025 Lost City

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
```

## World knowledge data (`knowledge/world/`)

`scripts/build-links.ts` generates `links.json` from the scripts and maps of the pinned [rs-sdk](#rs-sdk). It holds tiles, option names and conditions, not code.

For the other files, `scripts/import-rs-sdk-bot-knowledge.ts` generates the JSON from the generated knowledge of the rs-sdk-bot project (same owner, same rev-289 content). The files hold facts and source references, not code and not game art. Each file has an `_about.source` field that names its origin. Two inputs are third-party work under the MIT licence:

### UberMouse/rs-sdk world map data

- Source: <https://github.com/UberMouse/rs-sdk/blob/f9c758d7c4391d90c2fc0081a9da457a12143ad8/wiki/world.json>
- Pinned commit: `f9c758d7c4391d90c2fc0081a9da457a12143ad8`, built from LostCity content commit `fb264971`
- Used in: `knowledge/world/sites.json`, `npcs.json`, `areas.json`, `banks.json`, and the toll gate rows of `crossings.json`
- Licence: MIT, copied from the `LICENSE` file beside that data:

```
MIT License

Copyright (c) 2025 Lost City

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
```

### rs2b0t special crossings

- Source: rs2b2t/rs2b0t commit `ae56ccc9`, `src/bot/event/webwalk/data/specialCrossings.ts`
- Used in: the `crossings` rows of `knowledge/world/crossings.json` (gate tiles, answers, fees)
- Licence: MIT, Copyright (c) 2026 N64Jive. The licence text is the MIT text above, with that copyright line.

## AppArmor profile form

`deploy/apparmor/rsbot-chrome-for-testing` has the same form as the `chrome` profile that Ubuntu 26.04 installs in `/etc/apparmor.d/chrome`. The two files share a few lines of standard profile syntax. The profile name, the program path and the comments at the top are from this project.

## Run-time dependencies

`package.json` and `bun.lock` list the npm packages that `bun install` downloads. Each package has its own licence in `node_modules/`. This repository does not contain a copy of any of them.

`bunx puppeteer browsers install chrome` (through puppeteer; `bun install` skips it by default because `package.json` has no `trustedDependencies`) and phase `chrome` of `scripts/server-bootstrap.sh` download Chrome for Testing from Google. This repository does not contain a copy of it.

## Game content

This repository contains no game art, no sprites, no screenshots, no recordings and no game fonts. See `CONTRIBUTING.md`.
