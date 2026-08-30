/**
 * Scores a set of diagnosis results against ground_truth.json and prints a
 * simple pass/fail table plus overall accuracy. Works for the baseline
 * today; point it at the agent's results directory once that exists too --
 * same scoring logic, so the two are directly comparable.
 *
 * Usage: node dist/score.js <results_dir> [label]
 *   e.g. node dist/score.js ../baseline_results "baseline"
 */

import * as fs from "fs";
import * as path from "path";

interface GroundTruthEntry {
  root_cause_label: string;
  first_visible_failure_label: string;
  difficulty: string;
}

interface ResultEntry {
  scenario: string;
  root_cause_label: string;
  explanation: string;
}

const GROUND_TRUTH_PATH = path.resolve(__dirname, "..", "..", "ground_truth.json");

function main() {
  const resultsDir = process.argv[2];
  const runLabel = process.argv[3] ?? path.basename(resultsDir);

  if (!resultsDir) {
    console.error("Usage: node dist/score.js <results_dir> [label]");
    process.exit(1);
  }

  const groundTruth: Record<string, GroundTruthEntry> = JSON.parse(fs.readFileSync(GROUND_TRUTH_PATH, "utf-8"));

  const files = fs.readdirSync(resultsDir).filter((f) => f.endsWith(".json"));
  let correct = 0;
  let symptomOnly = 0; // guessed the failing request itself, not the true cause

  console.log(`\nScoring "${runLabel}" against ground truth:\n`);
  console.log("scenario".padEnd(22) + "guessed".padEnd(14) + "actual".padEnd(14) + "result");
  console.log("-".repeat(70));

  for (const file of files) {
    const scenario = path.basename(file, ".json");
    const truth = groundTruth[scenario];
    if (!truth) continue;

    const raw = fs.readFileSync(path.join(resultsDir, file), "utf-8");
    const result: ResultEntry = JSON.parse(raw);

    const isCorrect = result.root_cause_label === truth.root_cause_label;
    const isSymptomOnly = !isCorrect && result.root_cause_label === truth.first_visible_failure_label;

    if (isCorrect) correct++;
    if (isSymptomOnly) symptomOnly++;

    const verdict = isCorrect ? "CORRECT" : isSymptomOnly ? "symptom only (not root cause)" : "WRONG";

    console.log(
      scenario.padEnd(22) + result.root_cause_label.padEnd(14) + truth.root_cause_label.padEnd(14) + verdict
    );
  }

  console.log("-".repeat(70));
  console.log(`\n${runLabel}: ${correct}/${files.length} root causes correct`);
  if (symptomOnly > 0) {
    console.log(`  (${symptomOnly} more identified the visible failure but not the true upstream cause)`);
  }
}

main();
