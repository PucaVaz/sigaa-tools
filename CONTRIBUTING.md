# Contributing

Thanks for wanting to help `sigaa-tools`. This is an unofficial open-source
project that makes SIGAA UFPB data more useful in local workflows, including a
CLI and an MCP server for agents.

Small contributions matter: parser fixes, sanitized fixtures, documentation,
clearer error messages, tests for real cases, or well-described issues all help.

## Before You Start

- This project is not affiliated with, endorsed by, or maintained by UFPB or
  SIGAA.
- Use SIGAA responsibly, avoid aggressive automation, and keep request rates
  low.
- Never publish credentials, cookies, live HTML with personal data, local SQLite
  databases, downloaded PDFs, screenshots with academic data, or `.env` files.
- When opening issues or pull requests, remove names, student IDs, sensitive
  class details, and any third-party data.

## Fork and Pull Request Workflow

We use the standard fork-and-PR workflow to keep contributions organized:

1. **Fork** the repository on GitHub.
2. **Clone** your fork locally:
   ```bash
   git clone https://github.com/YOUR-USERNAME/sigaa-for-ai-agents.git
   cd sigaa-for-ai-agents
   ```
3. **Create a branch** for your change:
   ```bash
   git checkout -b fix/description-of-change
   ```
4. **Make your changes**, test them, and commit:
   ```bash
   git add .
   git commit -m "description of what you fixed"
   ```
5. **Push** to your fork:
   ```bash
   git push origin fix/description-of-change
   ```
6. **Open a Pull Request** on GitHub. The PR template and CI checks will guide you.

CI tests and linting run automatically on every PR. If tests fail, push fixes to the same branch—the PR updates automatically.

## Development Setup

Requirements:

- Node.js 24+
- Git
- A SIGAA account only if you need to test networked commands
- Optional: [uv](https://docs.astral.sh/uv/) and Python 3.13, to run the
  comparisons with the Python reference locally (CI always runs them)

Clone the repository, install, build and link the commands:

```bash
git clone https://github.com/PucaVaz/sigaa-tools.git
cd sigaa-tools
npm ci
npm run build
npm link        # puts `sigaa` and `sigaa-mcp` from your checkout on PATH
```

To configure local credentials:

```bash
sigaa init
```

You can also use `SIGAA_USER`, `SIGAA_PASS`, and `SIGAA_DB`, but keep those
values out of Git.

The repository's committed `.mcp.json` runs the MCP server from your checkout's
build (`node dist/apps/mcp-local/src/main.js`), so agents you point at this repo
exercise your local changes rather than the published package. Run
`npm run build` after changing code.

### First-Time Contributor?

Welcome! If this is your first contribution, here's what to expect:

- **CI checks run automatically** on your PR. The workflow runs tests and linting
  (see `.github/workflows/ci.yml`). If it fails, you'll see details in the PR
  status—push fixes to your branch and the PR updates automatically.
- **At least one review is required** before merging. This keeps code quality high
  and is not personal—reviewers are here to help.
- **Start small.** A parser fix, a new test case, or improved documentation is
  easier to review than a large feature. Questions? Open an issue first.

## Running Tests

Tests should be offline and based on sanitized fixtures:

```bash
npm test
npm run lint
npm run typecheck
```

To also compare every surface with the Python reference in `sigaa/`, as CI does:

```bash
uv sync --locked --python 3.13.12 --extra mcp --extra dev
SIGAA_REFERENCE_PYTHON="$PWD/.venv/bin/python" npm test
```

If a change needs new SIGAA HTML, only commit a sanitized version under
`tests/fixtures/`, with personal data removed.

## Where To Change Things

The project is organized in layers:

- `packages/sigaa-client/src/parsers/`: SIGAA HTML into structured data.
- `packages/sigaa-client/src/client.ts`: authenticated navigation and high-level calls.
- `packages/storage-sqlite/`: local SQLite persistence.
- `packages/sigaa-client/src/services/`: sync and application rules.
- `apps/cli/`: terminal commands.
- `packages/mcp/`: MCP tools for agents; `apps/mcp-local/` starts the server.
- `tests/`: offline tests with fixtures and a mock SIGAA.
- `docs/`: user documentation.
- `sigaa/`: the original Python implementation, kept as the reference the
  TypeScript build is compared against. New features go in TypeScript; a
  feature the reference lacks is listed under "TS-only features" in
  `docs/migration/compatibility.md`.

A typical feature change looks like this:

1. Add or update a sanitized fixture.
2. Create or adjust the parser with a unit test.
3. Expose the data through the needed client or service.
4. Persist it in the store when appropriate.
5. Expose it through the CLI and/or MCP.
6. Update README/docs if the user-facing interface changed.

## MCP Guidelines

MCP tools should be predictable for agents:

- Prefer fast reads from the local database.
- Make it clear in the docstring when a tool touches the network.
- Avoid side effects in tools that look like read-only queries.
- Return simple, JSON-friendly, stable structures.
- Write error messages that help the agent find the next step, such as running
  `sigaa_sync` or configuring credentials.

## Code Style

- Keep changes small and focused.
- Preserve existing APIs and naming where possible.
- Isolate HTML-specific changes inside `packages/sigaa-client/src/parsers/`.
- Prefer deterministic fixture-based tests over tests against the live SIGAA
  site.
- Write useful error messages for both CLI and MCP users.
- Do not add new dependencies without a clear reason.

## Opening An Issue

When reporting a bug, include:

- The command or MCP tool you used.
- The expected result.
- The actual result.
- Your Python version and operating system.
- A sanitized HTML or output snippet, if it helps.

Do not include personal data or credentials.

## Opening A Pull Request

Before opening a PR:

```bash
npm test && npm run lint && npm run typecheck
```

Recommended checklist:

- The change has a clear scope.
- Tests were added or updated when needed.
- New fixtures are sanitized.
- Networked commands remain explicit.
- Documentation was updated if the user-facing interface changed.
- No secrets, local databases, live HTML, or academic PDFs were included.

In the PR, explain the problem, the solution, and how you tested it. If the
change depends on behavior observed in the live SIGAA site, describe the case
without exposing personal data.

## Security And Privacy

This project handles local academic data. Treat everything that comes from SIGAA
as sensitive by default. When in doubt, do not publish the data: reproduce the
format with fake information or ask for guidance in the issue.

## Release Process

Releases are published to npm as `sigaa-tools` by GitHub Actions, through npm
trusted publishing (no token is stored in the repository):

1. **Update the version** in `package.json` (e.g. `npm version 0.3.1 --no-git-tag-version`,
   which also updates `package-lock.json`).
2. **Commit and push** the change to `main`.
3. **Create a git tag** matching the version: `git tag v0.3.1 && git push origin v0.3.1`.
4. **GitHub Actions** (`publish.yml`) checks that the tag matches `package.json`,
   runs the tests (with the Python comparisons), lint and the pack smoke test, and
   publishes to npm with provenance.

The trusted publisher is configured on npmjs.com, in the `sigaa-tools` package
settings: repository `PucaVaz/sigaa-tools`, workflow `publish.yml`. The workflow
filename must match.
