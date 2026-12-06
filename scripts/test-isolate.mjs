// Test-process isolation, loaded with `--import` before any test file.
//
// `new Agent()` defaults its data directory to `./data/agent` relative to the
// working directory, which is right for the process and wrong for a test suite:
// `node --test` runs every file in its own process, so several of them were
// writing the same `task-outbox.json` at once. The staging file is per-process
// now, but the rename target is not, and Windows refuses a rename onto a file
// another process has open — so the loser of that race failed an assertion in a
// test that has nothing to do with the ledger.
//
// A test that writes into the repository's data directory is the defect. This
// gives every test process its own, so no test has to remember to do it and a
// test added later cannot forget. A test that wants a specific directory still
// sets `AGENT_DATA_DIR` itself and overrides this.
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

if (!process.env.AGENT_DATA_DIR) {
  process.env.AGENT_DATA_DIR = mkdtempSync(join(tmpdir(), '0kay-test-'))
}

// Asset enrichment probes the network as a side effect of `insert_assets`.
// A test that inserts an asset is not asking for a DNS lookup, and a suite that
// makes thousands of them is not a scan. Off by default here; a test that wants
// the engine installs one with its own resolvers.
process.env.OKAY_ENRICH = 'off'
