# LyreLabs

**Version 1.0.0** · [Install LyreLabs](https://github.com/lyrelabs-app/lyrelabs#install-all-applications)

LyreLabs assembles nine domain packs on top of the shared workspace and Flow engine. This repository owns the full workbench profile, branding, and cross-pack integration tests.

Inspect a recording in Explore, annotate an event and use the same session in an analysis Flow.

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="showcase/explore-workspace-dark.png">
  <img src="showcase/explore-workspace-light.png" alt="Explore workspace with a session and its timeline">
</picture>

## Install all applications

Use Node.js 24 or later, Git, tar and unzip. Until the component repositories are public, your GitHub account needs read access to the private repositories in the LyreLabs organisation. Use a new directory so the installer can place each component beside this checkout.

```sh
git clone https://github.com/lyrelabs-app/lyrelabs.git
cd lyrelabs
npm run install:apps
npm run build:full:apps
npm run preview:apps
```

The installer uses the release tag matching this application, checks existing revisions and installs the workspace and documentation dependencies. It leaves existing source files alone. For a pinned contributor checkout, see [the submodule workspace](https://github.com/lyrelabs-app/lyrelabs-monorepo).

## Run the workbench

After installation, run `npm run build:full` and `npm run preview` to build and open just the combined workspace.

The first full build downloads several gigabytes of browser runtimes and export tools, so leave disk space for the download cache, the staged application tree, and both release targets. The preview server prints its local URL, normally `http://localhost:4173/`. Web release files are written to `dist/web`, and `dist/extension` can be loaded as an unpacked browser extension.

For iterative work across sibling checkouts, run `npm run dev -- --local` so edits in active packs trigger automatic rebuilds. Re-run `npm install` whenever dependency declarations change, since each application maintains its own lockfile.

### Deploy a smaller web build

Run `npm run build:full -- --web-only --on-demand` to fetch optional binaries on first use. Each enabled pack declares its own sources. The build still needs space to stage and verify the original files.

To serve project archives separately, set `LYRELABS_PROJECT_ASSETS_URL` to an HTTPS directory ending in `/` before building. Publish the contents of `dist/project-assets` there before deploying `dist/web`. The host must allow cross-origin requests and byte ranges. Keep the previous archives available while clients use earlier builds. See [asset delivery](https://github.com/lyrelabs-app/lyrelabs.github.io/blob/main/docs/core/developer/reference/asset-downloads.md) for offline access and host requirements.

## Build the app suite

With the sibling checkouts installed, use `npm run build:full:apps` to stage the workbench and each standalone app under `dist/site/<id>/`. Capture the example videos before building the applications. Run `npm run docs:build:apps` afterwards for the matching guides under `dist/site/docs/<id>/`. The LyreLabs guide build also generates the homepage with links to the apps present in the build. Deploy the contents of `dist/site/` at the web root and serve `index.html` at `/`. The workspace remains at `/lyrelabs/`.

The three suite commands accept `-- --list-apps` or a selection such as `-- --app texlyre --app circlyre`. Capture uses each profile’s `lyrelabs.app.ts`. The option `--screenshot-concurrency 2` runs up to two screenshot workers and keeps video recording sequential. See the [deployment and capture guide](https://github.com/lyrelabs-app/lyrelabs.github.io/blob/main/docs/core/developer/documentation.md) for configuration and overrides.

Run `npm run preview:apps` to serve the staged site locally. With both LyreLabs and TeXlyre built, `npm run test:apps` checks the shared project list, saved file transfer and simultaneous Typst editing in separate browser profiles. The test uses a local signalling server and disposable accounts.

## Capture and publish

Run the following commands from this checkout on a machine with Chromium, a display and GPU acceleration. Each app uses its configured light and dark palettes. The eight workers capture screenshots. Walkthroughs record one at a time.

```sh
export LYRELABS_CAPTURE_HEADED=1 LYRELABS_CAPTURE_GPU=hardware
npm run capture:all:apps -- --theme both --screenshot-concurrency 8 --download-inputs
npm run capture:readme:apps -- --from-media ../lyrelabs.github.io/static/media
npm run build:full:apps
npm run docs:build:apps
```

To refresh only the repository illustrations, run `npm run capture:readme:apps -- --screenshot-concurrency 8`. Add `--app texlyre` to capture only TeXlyre. Each README selects its own files from `showcase/`. Keep the full media collection and generated project archives out of Git.

### Restore a release

[Download the version 1.0.0 media](https://github.com/lyrelabs-app/lyrelabs/releases/tag/v1.0.0-media.1) or restore the files with Python 3 and an authenticated GitHub CLI. After `npm run install:apps`, run `LYRELABS_MEDIA_TAG=v1.0.0-media.1 npm run restore:media` for the combined English, German, Arabic and Simplified Chinese collection. Standalone guides retain their app-specific captures. Add `-- --app texlyre` to restore one app. The command verifies each archive and preserves local edits.

Maintainers can run `npm run publish:release -- --dry-run` to check archive sizes and `npm run publish:release` to upload to the matching draft release. Review the assets before publishing the draft. Each project archive includes its walkthroughs. The guide archives contain screenshots, posters, videos and capture metadata.

### Deploy the site

For SSH, use `npm run publish:site -- --dry-run --destination ssh://user@host:2222/srv/www/lyrelabs/`. Both hosts need rsync. For a separate media host, set `LYRELABS_DOCS_MEDIA_ORIGIN=https://media.example.org` when running `npm run docs:build:apps`. Leave it unset to serve media with the guides.

Check `npm run publish:pages -- --dry-run` before publishing. For an eligible site, configure GitHub Pages to serve the root of the `gh-pages` branch on a dedicated domain, then run `npm run publish:pages`. This replaces that branch with the public files from `dist/site`. Keep unpublished work out of the release directory.

The complete suite exceeds the [Pages size limit](https://docs.github.com/en/pages/getting-started-with-github-pages/github-pages-limits). Use `npm run publish:site -- --dry-run --destination user@host:/srv/www/lyrelabs/` to check an rsync upload to a static host. Remove `--dry-run` to send the files. Use a fresh release directory because existing files are retained. Serve that directory at the origin root. A public build exposes client code, project examples and media even when the source repositories are private.

To use S3 or an S3-compatible host, configure the AWS CLI with a deployment profile and a private staging bucket. Supply `--endpoint https://…` for a provider with a custom endpoint. Use a new release prefix for each site build.

```sh
npm run publish:site -- --dry-run --destination s3://my-site/releases/1.0.0/
```

Use `publish:media` with the same arguments to transfer only the guide media and example project directories, including project indexes and checksums. Publish the matching site build before switching the CDN to that release. Configure the web server to serve directory indexes, byte ranges and the correct content types for WASM and WebM. See the [publication guide](https://github.com/lyrelabs-app/lyrelabs.github.io/blob/main/docs/core/developer/documentation.md#publish-local-captures).

### Measure a web build

Run the following commands in a clean checkout to measure the applications and guides without adding recordings or captured images. Keep the versioned example projects in the build so readers can still open them.

```sh
npm run build:full:apps -- --web-only --without-media
npm run docs:build:apps -- --without-media
npm run measure:site
```

The report counts bytes at each published path. A host that preserves hard links can use less disk space. Add `-- --pages` to the measurement command to check the GitHub Pages limit. Omit `--without-media` from both builds for publication.

### Publish from GitHub Actions

Run **Publish site** from the main repository. Choose **release** to restore verified media from the matching GitHub release, or **without-media** to build from source alone. Choose **check** to build and measure without uploading. The **pages** target checks the size before uploading an Actions artifact. It requires a site that fits the Pages limit and serves the suite at the origin root.

Set `SITE_ORIGIN` to the public HTTPS origin and `SITE_TARGET` to `ssh`, `s3` or `pages` to enable automatic publication. A package manifest change on the main branch or a published release starts the version check. The same workflow checks sibling package versions every three hours. Component workflows stay disabled in the organisation. A manual run always rebuilds.

| Target | Repository variables | Actions secrets |
| --- | --- | --- |
| SSH | `SITE_DESTINATION` with an SSH URL or a restricted rsync path such as `user@host:site/` | `SITE_SSH_KEY` and `SITE_KNOWN_HOSTS` |
| S3 | `SITE_DESTINATION`, `AWS_REGION` and optional `SITE_S3_ENDPOINT` | `AWS_ACCESS_KEY_ID` and `AWS_SECRET_ACCESS_KEY` |
| Pages | Select GitHub Actions as the Pages source | None for deployment |

For private components, set `LYRELABS_DEPLOY_KEYS` to a JSON object mapping each private repository name to its own read-only SSH deploy key. The checkout removes these temporary keys before installation. Use a separate restricted identity for the web server. Set `SITE_ASSETS` to change the automatic media source and `SITE_RUNNER` to select a runner with sufficient space for the release archives, application builds and documentation.

## Deployment settings

Set `siteUrl` in each application's `lyrelabs.app.ts` to the public origin. Use `--origin` on the suite build commands to override it for a deployment. The combined profile inherits `airgap.allowedDomains` from its installed packs. Set `inheritPacks` to `false` and use an empty list for cache-only access.

The site root contains `404.html`, `favicon.ico`, `.well-known/security.txt`, the IndexNow verification file and the blog. Keep the hidden directories when copying a build. GitHub Pages uses the root error page automatically. The production host serves this same directory with Caddy on loopback. nginx terminates TLS and forwards requests to Caddy. Keep the static root unchanged when updating the host so that the publishing job can reuse existing assets.

For a standalone nginx deployment, add the following directive to the site’s server block.

```nginx
error_page 404 /404.html;
```

Check the configuration with `nginx -t` before reloading. Request a missing URL and check that the server returns HTTP 404 with the content of `/404.html`. Publishing over SSH copies the site files and leaves the host configuration unchanged.

## Install one application

Place a standalone application beside `core` and `examples`. Run `npm ci` in the application directory, or install from a packed `@lyrelabs/core` tarball when no sibling checkout exists. Each application's README covers both paths.

Run `npm test` inside an application to execute its own test suite. The workbench runs every contributing suite alongside cross-pack integration tests. See [selective recipe imports](https://github.com/lyrelabs-app/core/blob/main/BUILDING.md#import-selected-recipes) for an example host that combines Modelica and Typst without loading the Flows editor. Use `npm run test:plugins` to run each enabled plugin's Node tests and `npm run test:absence` to verify builds with optional features removed. Model catalogue exports go to `dist/models`, and editor upgrade commands operate on the `core` checkout.

## Run the workbench from packages

To assemble a separate workbench checkout without sibling source directories, pack `core`, `examples`, and the nine domain repositories and the IDE extension into a fresh directory using `npm pack --pack-destination /path/to/packs`. Then install and build inside the workbench checkout:

```sh
npm install --no-save /path/to/packs/lyrelabs-*.tgz
npm run sync-packs
npm run generate
npm run build:full
```

Installing with `--no-save` leaves the source lockfile unchanged. Local checkouts take precedence when present, and `--local` requires the requested sibling directories to exist. Use the full sibling source layout when running cross-pack integration suites or generating documentation captures.

## Source ownership

| Repository | Responsibility |
| --- | --- |
| [core](https://github.com/lyrelabs-app/core) | CLI, storage, accounts, shared editors, Flow engine, Explore, base pages, and themes |
| [texlyre](https://github.com/lyrelabs-app/texlyre) | Publishing, citations, document viewers, and writing tools |
| [codelyre](https://github.com/lyrelabs-app/codelyre) | Programming languages, tasks, debuggers, and notebooks |
| [data](https://github.com/lyrelabs-app/data) | Datasets, media, and signal views |
| [mlyre](https://github.com/lyrelabs-app/mlyre) | Models, training, and evaluation |
| [scilyre](https://github.com/lyrelabs-app/scilyre) | Scientific viewers and analysis tools |
| [cadlyre](https://github.com/lyrelabs-app/cadlyre) | CAD editing and import |
| [circlyre](https://github.com/lyrelabs-app/circlyre) | Circuits, SPICE, and numerical models |
| [simlyre](https://github.com/lyrelabs-app/simlyre) | Environments, physics, robotics, and simulation engines |
| [explyre](https://github.com/lyrelabs-app/explyre) | Studies, protocols, behavioural analysis, and extension entry points |
| [examples](https://github.com/lyrelabs-app/examples) | Centralized, versioned example catalogues (`apps/<app>/`), templates, and catalogue validator |
| [lyrelabs.github.io](https://github.com/lyrelabs-app/lyrelabs.github.io) | User guides, developer references and offline downloads |
| [chelys-recipes](https://github.com/lyrelabs-app/chelys-recipes) | Unified Chelys recipe registry (`recipes/<app>/`) for remote compilers, LSPs, agents, and services |
| lyrelabs | Full workbench assembly and cross-pack integration checks |

## Configure an application

Edit `lyrelabs.app.ts` to change the initial page, visible plugins, default layout, colour palette, project scopes, documentation links, icons, account modes, and privacy notice. To experiment with an alternate configuration, copy `lyrelabs.app.ts` to `minimal.app.ts` and build with `npm run build -- --profile minimal.app.ts`. Adding `disabledPlugins: ['flows']` removes the visual graph editor and its sidebar entry while keeping the Flow engine available for saved graphs, and disabling any plugin automatically strips contributions that depend on it.

Default account layers are defined under `userdataProfiles` in each application's `lyrelabs.app.ts`. Running `npm run generate` emits the four resolved `userdata*.json` files under `.lyrelabs/generated/`. See the [account profiles reference](https://github.com/lyrelabs-app/lyrelabs.github.io/blob/main/docs/core/developer/authentication.md) for the default, local, mobile, and local-mobile layers, override precedence, and deployment examples. Keep secrets and records empty in public layers.

Three layouts are bundled: desktop, compact, and mobile. When automatic switching is enabled, the mobile layout activates at 768 CSS pixels or narrower while palette choices remain independent. Review the privacy text, external URLs, and guest session settings before public deployment. By default, guest sessions last 24 hours with a ten-minute warning, and you can adjust guest options to remove expiry, restrict storage or plugins, or disable upgrades.

The workbench merges examples and walkthroughs from `../examples/apps/<app>/` for every installed pack, while standalone applications include only entries whose required recipes are installed. Run `npm run capture:all` to regenerate screenshots and walkthroughs for the active catalogue, `npm run benchmarks -- --list` to list benchmark suites, and `npm run docs:export` to assemble active documentation manifests. Build the [documentation portal](https://github.com/lyrelabs-app/lyrelabs.github.io) directly to publish the complete site.

## Verify a change

```sh
npm run typecheck
npm test
npm run test:plugins
npm run test:absence
npm run test:browser -- --list
```

Browser suites launch Chromium. Export `CHROMIUM` pointing to your browser binary if auto-detection misses it. Checks that rely on an external service or optional runtime skip automatically when that dependency is absent, so provision the required runtime first when testing those paths. See the [build guide](https://github.com/lyrelabs-app/core/blob/main/BUILDING.md) and [verification notes](VERIFICATION.md) for details.

## Package managers

Use Node.js 24 or later. Run `npm ci` for the locked installation, or use `pnpm install` or `yarn install`. Use the same manager for subsequent commands, for example `pnpm run test` or `yarn run test`.
