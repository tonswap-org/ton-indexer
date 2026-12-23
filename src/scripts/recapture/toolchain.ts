import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { CURRENT_CAPTURE_RUNTIME, type CaptureRuntime } from '../current-capture-build';

/**
 * The toolchain a capture of this run records (contracts tests/helpers/captureRun.ts: the Node that runs it, the build's
 * Tolk and the contracts checkout's @ton/sandbox). The re-capture starts every capture with this process's Node.
 */
export function captureToolchain(contracts: string, tolk: string, node = process.version): CaptureRuntime {
  const sandbox = JSON.parse(readFileSync(join(contracts, 'node_modules/@ton/sandbox/package.json'), 'utf8')).version;
  return { node, tolk, sandbox };
}

/**
 * A run records its corpora on the toolchain the capture verifier pins (current-capture-build.ts CURRENT_CAPTURE_RUNTIME),
 * or packing refuses them after every capture has run; so the re-capture checks it before recording anything. Another
 * toolchain (a package manager moved the machine's Node, the contracts moved @ton/sandbox) is a decision: move the pin
 * first, and the corpora of the run carry it.
 */
export function assertCaptureToolchain(toolchain: CaptureRuntime, pinned: CaptureRuntime = CURRENT_CAPTURE_RUNTIME) {
  assert.deepEqual(toolchain, pinned, `This run would record its captures on Node ${toolchain.node}, Tolk ${toolchain.tolk} and @ton/sandbox `
    + `${toolchain.sandbox}, but the capture verifier pins Node ${pinned.node}, Tolk ${pinned.tolk} and @ton/sandbox ${pinned.sandbox} `
    + '(CURRENT_CAPTURE_RUNTIME in src/scripts/current-capture-build.ts); run on that toolchain, or move the pin first; nothing was recorded');
}
