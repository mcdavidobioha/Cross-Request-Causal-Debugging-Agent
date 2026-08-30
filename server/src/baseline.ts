/**
 * THE BASELINE.
 *
 * This is deliberately the simplest thing that could plausibly work: dump
 * both traces as JSON, ask a single direct question, take whatever comes
 * back. No structured diffing, no dependency tracing, no verification pass.
 * This is what the hackathon brief calls "one direct prompt with basic
 * instructions" -- the point of comparison for everything the agent adds.
 *
 * Usage:
 *   node dist/baseline.js <working_trace.json> <broken_trace.json>
 *
 * Model/provider is configurable -- see model.ts for the full list of env
 * vars (Anthropic, OpenAI, Gemini's OpenAI-compat layer, OpenRouter, Groq,
 * local Ollama, ...).
 */

import * as fs from "fs";
import { TraceEntry, Diagnosis } from "./trace-types";
import { callModel } from "./model";
import "./env";

export interface BaselineResult extends Diagnosis {
  scenario: string;
  raw_model_output: string;
}

function loadTrace(path: string): TraceEntry[] {
  return JSON.parse(fs.readFileSync(path, "utf-8"));
}

function stripTraceForPrompt(trace: TraceEntry[]) {
  return trace.map(
    ({ label, method, url, request_headers, request_body, status, response_headers, response_body }) => ({
      label,
      method,
      url,
      request_headers,
      request_body,
      status,
      response_headers,
      response_body,
    })
  );
}

function buildPrompt(working: TraceEntry[], broken: TraceEntry[]): string {
  return `You are debugging a web app. Below are two network traces captured from the exact same user flow (login -> profile -> refresh_1 -> data -> refresh_2 -> checkout): one WORKING run, and one BROKEN run where something failed.

WORKING TRACE:
${JSON.stringify(stripTraceForPrompt(working), null, 2)}

BROKEN TRACE:
${JSON.stringify(stripTraceForPrompt(broken), null, 2)}

Diagnose why the broken run failed. Respond with ONLY a JSON object, no other text, in exactly this shape:
{"root_cause_label": "<the label field of the ONE request that is the actual root cause>", "explanation": "<1-3 sentences explaining why>"}`;
}

export async function runBaseline(
  scenario: string,
  workingPath: string,
  brokenPath: string
): Promise<BaselineResult> {
  const working = loadTrace(workingPath);
  const broken = loadTrace(brokenPath);
  const prompt = buildPrompt(working, broken);
  const raw = await callModel(prompt);

  let parsed: Partial<Diagnosis> = {};
  try {
    const cleaned = raw.replace(/```json|```/g, "").trim();
    parsed = JSON.parse(cleaned);
  } catch {
    // Model may have output reasoning text before the JSON. Try to extract JSON.
    const jsonMatch = raw.match(/\{[^{}]*(?:\{[^{}]*\}[^{}]*)*\}/);
    if (jsonMatch) {
      try {
        parsed = JSON.parse(jsonMatch[0]);
      } catch {
        // leave parsed empty
      }
    }
  }

  return {
    scenario,
    root_cause_label: parsed.root_cause_label ?? "PARSE_ERROR",
    explanation: parsed.explanation ?? "",
    raw_model_output: raw,
  };
}

// CLI entry point (standard CommonJS "run directly" check)
if ((require.main as any) === (module as any)) {
  runCli();
}

function runCli(): void {
  const [, , workingPath, brokenPath] = process.argv;
  if (!workingPath || !brokenPath) {
    console.error("Usage: node dist/baseline.js <working_trace.json> <broken_trace.json>");
    process.exit(1);
  }
  runBaseline("adhoc", workingPath, brokenPath)
    .then((result) => console.log(JSON.stringify(result, null, 2)))
    .catch((err) => {
      console.error(err instanceof Error ? err.message : String(err));
      process.exit(1);
    });
}
