# Local verification

This record summarizes the full local verification pass run on 22 December 2026 across all sibling repositories using Node.js 24 on Linux with `npm ci --prefer-offline`. Each host started from clean dependency and build directories, reusing cached npm packages and asset downloads while keeping download verification active for every build. Subsequent workspace refactoring centralized examples under `examples/apps/<app>/`, documentation under `lyrelabs.github.io/docs/<app>/`, and Chelys recipes under `chelys-recipes/recipes/<app>/`, adding a 14th sibling repository while preserving all build and contract guarantees.

| Host | Build command | Asset groups | Recipes |
| --- | --- | ---: | ---: |
| LyreLabs Core | `npm run build` | 6 | 6 |
| CADLyre | `npm run build` | 6 | 10 |
| CircLyre | `npm run build` | 8 | 13 |
| CodeLyre | `npm run build` | 11 | 13 |
| DataLyre | `npm run build` | 10 | 27 |
| ExpLyre | `npm run build` | 10 | 21 |
| MLyre | `npm run build` | 9 | 24 |
| SciLyre | `npm run build` | 8 | 23 |
| SimLyre | `npm run build` | 10 | 24 |
| TeXlyre | `npm run build` | 16 | 7 |
| LyreLabs | `npm run build:full` | 32 | 113 |

The asset column counts primary application download groups, while browser extensions may stage additional assets. The full workbench build ran `npm run sync-packs` before `npm run build:full`. Generated sites, installed dependencies, caches, and local screenshots are excluded from source archives.

## Navigation and rendering

TeXlyre configures its mobile and desktop navigation through `projectNavigation` in `lyrelabs.app.ts`. In LyreLabs Mobile, Files, IDE, and Output share the IDE page while Chat uses the shared chat plugin. On desktop widths, the docked explorer and preview panes remain visible. Both menus hide Plugins from navigation without uninstalling it. See [project navigation](../core/BUILDING.md#project-navigation) for the configuration format.

Browser verification covered opening files from Files, retaining editor state across Chat switches, and resizing across layout breakpoints. Mobile previews rendered a Typst SVG in English and a LaTeX PDF under the Arabic interface, and the full workbench separately compiled and exported both documents. Text extraction on the resulting one-page PDFs verified the titles "Checking a spring scale" and "Reading the gaps in a sensor log". When editor text direction follows the app language in an Arabic interface, Latin source uses an RTL base direction, which users can override with the editor's left-to-right toggle.

## Test results

| Suite | Result |
| --- | --- |
| Unit, integration, contract, and example tests | 3,845 passed, 0 failed, 0 skipped |
| Plugin discovery | 18 passed, 0 failed, 0 skipped |
| Plugin tests | 265 passed, 0 failed, 0 skipped |
| Chromium browser suite | 183 files passed, plus 1 file passing with automatic preloading disabled |
| Acceptance suite | All 17 files exercised with required inputs (1 native provisioning test skipped) |
| Documentation portal | 72 files from 12 sources, typecheck, production build, and browser checks passed |
| Example catalogues | 192 versioned examples (193 versions) across 11 app folders validated |
| Chelys recipe registry | 58 recipes (78 versions) across 9 app folders, 56 registry tests passed |
| Module boundaries | 2,535 modules across 10 packs verified |

Browser and acceptance suites ran against the generated workbench in targeted batches because no single invocation spans every optional runtime. Browser model inference used the pinned SegFormer B0 ADE20K archive, and Python package tests ran through the test environment's web proxy. The offline restart check passed in Chromium 158 with `--disable-features=ServiceWorkerAutoPreload`, because Chromium's default preload behaviour issues one credentialed navigation request on cold restart and fails the zero-request assertion. Strict offline navigation therefore depends on browser configuration.

Native transport acceptance ran against the development endpoint in `chelys-recipes`, passing 86 checks and skipping UID-separated wheel provisioning because the environment runs without root. The Chelys source suite passed 36 checks, Garage storage verification ran against `garage-storage` 2.6.0, and ROS replay matched 11,499 message payloads against the original 28,628-message recording. External third-party accounts and live hosted AI providers were not exercised.

## Benchmarks

Every registered import, viewer, and physical benchmark suite ran in separate batches. Chromium matched all 755 import checks across 787 public source files and replayed all 41 Builder projects, while the 104-document Builder survey recorded seven empty routines and one expected exception. All 1,266 reference viewer previews across 56 formats passed, and the 714-file public survey opened 521 files and rejected 193 with logged reasons. CAD verification exercised 42 sketch controls, 39 assembly controls, and 93 model edits with BREP round trips. Execution timings reflect concurrent build load on the host machine.

## Reproduction

Place all sibling repositories in the same parent directory and run the full workbench build from `lyrelabs`:

```sh
npm ci
npm run sync-packs
npm run build:full
npm run preview
```

For standalone TeXlyre, run the commands below inside `texlyre`:

```sh
npm ci
npm run build
npm run preview
```

After building TeXlyre, run targeted Chromium checks from its generated tree with Chromium on `PATH` or pointed to by `CHROMIUM`:

```sh
cd .lyrelabs/generated
node tests/browser/authoring/project-heading.browser.mjs
node tests/browser/authoring/typst.browser.mjs
```
