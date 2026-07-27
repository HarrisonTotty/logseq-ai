# logseq-ai — task runner
#
# Thin wrappers over the pnpm scripts. Run `just` for the list.

# Show available recipes.
default:
    @just --list --unsorted

# ---------------------------------------------------------------------------
# Setup
# ---------------------------------------------------------------------------

# Install workspace dependencies.
install:
    pnpm install

# Install exactly what the lockfile pins (use in CI).
install-frozen:
    pnpm install --frozen-lockfile

# ---------------------------------------------------------------------------
# Build
# ---------------------------------------------------------------------------

# Compile every package.
build:
    pnpm build

# Remove build output and incremental caches.
clean:
    pnpm clean

# Clean, then build from scratch.
rebuild: clean build

# ---------------------------------------------------------------------------
# Checks
# ---------------------------------------------------------------------------

# Typecheck all packages (core and mcp-server via project references, plugin standalone).
typecheck:
    pnpm typecheck

# Run the test suites.
test *ARGS:
    pnpm test {{ ARGS }}

# Re-run tests on change, for one package (default: core).
test-watch PACKAGE="@logseq-ai/core":
    pnpm --filter {{ PACKAGE }} test:watch

# Run tests with a coverage report.
coverage:
    pnpm test:coverage

# Lint sources.
lint:
    pnpm lint

# Lint and apply fixable rules.
lint-fix:
    pnpm lint:fix

# Verify formatting without writing.
format-check:
    pnpm format:check

# Reformat sources in place.
format:
    pnpm format

# Everything CI enforces, in the order that fails cheapest first.
check: format-check lint typecheck test

# Fix what can be fixed, then check.
fix: format lint-fix check

# ---------------------------------------------------------------------------
# Development
# ---------------------------------------------------------------------------

# Rebuild the MCP server on change.
dev-mcp:
    pnpm dev:mcp

# Rebuild the Logseq plugin on change.
dev-plugin:
    pnpm dev:plugin

# Run the built MCP server on stdio (expects a Logseq 2.x DB graph with the API enabled).
run-mcp:
    pnpm --filter @logseq-ai/mcp-server start

# List the tools the MCP server advertises.
tools:
    @pnpm --silent --filter @logseq-ai/mcp-server exec node -e \
        "import('./dist/tools/index.js').then(m => m.tools.forEach(t => console.log(t.name)))"
