/**
 * Runs the baseline (one direct prompt, no structured reasoning) against
 * all 5 planted-bug scenarios and saves each result. Requires network
 * access and ANTHROPIC_API_KEY.
 *
 * Usage: node dist/run_baseline_all.js
 */

import * as fs from "fs";
import * as path from "path";
import "./env";
import { runBaseline } from "./baseline";

const SCENARIOS = ["token_early_expiry", "cookie_dropped", "race_condition", "header_stripped", "hard_case"];

const TRACES_DIR = path.resolve(__dirname, "..", "..", "traces");
const OUT_DIR = path.resolve(__dirname, "..", "..", "baseline_results");

async function main() {
  if (!fs.existsSync(OUT_DIR)) fs.mkdirSync(OUT_DIR, { recursive: true });

  const workingPath = path.join(TRACES_DIR, "none_working.json");

  for (const [i, scenario] of SCENARIOS.entries()) {
    const brokenPath = path.join(TRACES_DIR, `${scenario}_broken.json`);
    process.stdout.write(`running baseline on ${scenario}... `);
    try {
      const result = await runBaseline(scenario, workingPath, brokenPath);
      fs.writeFileSync(path.join(OUT_DIR, `${scenario}.json`), JSON.stringify(result, null, 2));
      console.log(`-> guessed "${result.root_cause_label}"`);
    } catch (err) {
      console.log(`FAILED: ${err instanceof Error ? err.message : String(err)}`);
    }
    // small pacing gap between calls -- avoids tripping per-second rate
    // limits on free/low tiers when running all 5 scenarios back to back
    if (i < SCENARIOS.length - 1) {
      await new Promise((resolve) => setTimeout(resolve, 500));
    }
  }

  console.log(`\nDone. Results in ${OUT_DIR}. Run "npm run score" next.`);
}

main();
