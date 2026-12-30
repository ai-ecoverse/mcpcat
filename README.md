# mcpcat

![A black cat is about to plug its own tail into a wall socket](https://raw.githubusercontent.com/ai-ecoverse/mcpcat/main/docs/hero.webp)

A curl for the Model Context Protocol. One command that talks to any MCP server from a shell, and turns any shell command into an MCP server.

## Install

```sh
curl -fsSL https://get.sliccy.ai/mcpcat | sh
```

The same installer from the GitHub release, if the short URL is unreachable:

```sh
curl -fsSL https://github.com/ai-ecoverse/mcpcat/releases/latest/download/install.sh | sh
```

Options pass through, for example `curl -fsSL https://get.sliccy.ai/mcpcat | sh -s -- --help`.

`mcpcat upgrade` (alias `update`) replaces an installer install with the latest release, after checking it against the release's `SHA256SUMS`; `mcpcat upgrade --check` only reports. It reads the latest release from github.com's `releases/latest` redirect, so GitHub's API rate limit doesn't stop it, and falls back to the API (with `GH_TOKEN` or `GITHUB_TOKEN` when set) only when that fails (see [Upgrade](docs/spec.html#upgrade)).

Or via npm:

```sh
npm install -g @ai-ecoverse/mcpcat
```

mcpcat runs natively on macOS, Linux and Windows (Node ≥ 26), and inside Sliccy Seven as a kernel program, with the same flags, the same output and the same config file in both places. Orphan-free shutdown of stdio server trees in the kernel needs slicc-kernel ≥ 1.74.0; on older kernels only the direct child is signalled. A SIGKILLed mcpcat runs no handler. On slicc-kernel ≥ 1.88.0, mcpcat spawns stdio servers and served commands with a parent death signal (like Linux `PR_SET_PDEATHSIG`), so the kernel SIGKILLs each server's process group when mcpcat dies. On older kernels, and on the host, where there is no portable equivalent, servers that exit on stdin EOF (most MCP servers) still stop, but servers that ignore it keep running.

## CI and releases

`.github/workflows/ci.yml` is the only workflow. It calls [slicc-shared-web's pipeline](https://github.com/ai-ecoverse/slicc-shared-web#pipeline): lint (Biome, tsc and the shared rules) on every event; on pull requests and in the merge queue the integration suite (`npm test`, every `test/integration/*.test.mjs` on Node 26, split over Linux shards); on pull requests a Claude and a Codex review. The checks to require are `ci / integration` and `ci / review`. Every merge to `main` is released to npm as `latest` by semantic-release, with provenance, through trusted publishing bound to `ci.yml`; the release job runs on Node 26.13 or newer (the pipeline's `release-node-version`), which semantic-release 26 needs. When a merge releases (a new `v*` tag at the commit), the `binaries` job packs the published tarball, runs the installer tests on Ubuntu (with and without Node) and Alpine, and attaches the tarball, `install.sh` and `SHA256SUMS` to the GitHub release. `kernel-floor.test.mjs` runs the kernel tests on the `engines.slicc-kernel` floor; `MCPCAT_KERNEL_DIR` points the kernel tests at any installed `@ai-ecoverse/slicc-kernel`.

## Quick start

```sh
mcpcat https://mcp.example.com/mcp
mcpcat weather get-forecast --lat 51.5 --lon -0.12
mcpcat serve --http 8808 ./scripts/jira.jsh
```

## Sign-in

`mcpcat login <server>` signs in with OAuth and receives the redirect on a loopback listener (`http://127.0.0.1/callback`, or `oauth.callbackUrl` when that is a loopback URL). For an authorization server that only accepts a registered web redirect, set `oauth.callbackUrl` to that URL, on a non-loopback host and without a port:

```json
"example": {
  "url": "https://mcp.example.com/mcp",
  "oauth": { "clientId": "…", "callbackUrl": "https://app.example.com/oauth/callback" }
}
```

mcpcat then sends it verbatim as `redirect_uri`, binds no listener, and asks you to paste the URL of the page you land on after signing in; it checks `state` and `iss` as for `--no-browser`. Such entries always use mcpcat's own sign-in. Adding `oauth.callbackPort` opts back into a local listener: mcpcat adds the port to the URL and listens on that host. See `mcpcat login --help` and [the spec](docs/spec.html).

## Agent skill

The package ships an [Agent Skill](https://agentskills.io/specification) that teaches an agent mcpcat in one file: `dist/skills/mcpcat/SKILL.md`, built from [`src/skill/SKILL.txt`](src/skill/SKILL.txt) (the repo keeps no Markdown besides README.md and AGENTS.md). It covers targets, listing and calling tools, `mcp.json`, exit codes, and the secrets rule: `${NAME}` placeholders in single quotes, never a value in a command, a file or the conversation, and never a token in `mcp.json`. `mcpcat help --skill` prints the copy that matches the installed version. `package.json` declares it as a pi package skill (`"pi": { "skills": ["dist/skills"] }`). In seven, bios links it into `/usr/share/skills` for the catalog install.

The default `mcp.json` is `~/.pi/agent/mcp.json`, or `$PI_CODING_AGENT_DIR/mcp.json` when that is set. In seven the agent reads only `/etc/slicc/agent/mcp.json`: `mcpcat` running as root uses that file (mode 0600), and a regular user adds servers for the agent in Settings › MCP servers.

## Go module

The repository is also the Go module `github.com/ai-ecoverse/mcpcat`, so Go hosts embed the annotation editor without npm. Package `github.com/ai-ecoverse/mcpcat/annotations` embeds `annotations/annotations.json`, which `npm run build` writes from `dist/annotations.mjs`. `annotations.Bundled()` returns a `Bundle` with `AnnotationsVersion`, `Bytes` and `Keys` (`ANNOTATION_BYTES` and `ANNOTATION_KEYS`), and `API`, `Editor` and `Accept`, the `toString()` of `annotationApi`, `annotationEditor` and `acceptAnnotation` (`Accept` reads `ANNOTATION_BYTES` and `ANNOTATION_KEYS` from its scope); `annotations.JSON()` returns the file. Module versions are mcpcat's release tags, so `go get github.com/ai-ecoverse/mcpcat@vX.Y.Z` takes the bundle of npm version X.Y.Z. The file names no npm version: `runtime/debug.ReadBuildInfo` reports the module version. An integration test fails when the committed file differs from the build.

## License

Apache-2.0
