import { findRepoRoot } from './lib/common.mjs';
import { runVerifier } from './lib/verifier.mjs';

try {
  runVerifier(findRepoRoot());
} catch (err) {
  console.error(`[FAIL] Verifier: ${err.message}`);
  process.exitCode = err.exitCode || 1;
}
