/**
 * Agent v2 pure helpers: plan parsing/validation, test-failure summaries,
 * and the iteration state machine. No I/O here so every rule is unit-testable
 * with a fake model and fake test runner (see test/agentV2.test.ts).
 */

export const MAX_PLAN_STEPS = 8;
export const MAX_PLAN_STEP_CHARS = 240;
export const DEFAULT_MAX_ITERATIONS = 3;
export const HARD_MAX_ITERATIONS = 5;
export const MAX_TEST_COMMAND_CHARS = 500;
export const MAX_FAILURE_SUMMARY_CHARS = 2_500;

export type PlanStepStatus = 'pending' | 'active' | 'done' | 'skipped';

export interface AgentPlanStep {
  text: string;
  status: PlanStepStatus;
}

export interface AgentPlan {
  steps: AgentPlanStep[];
}

export interface PlanDecision {
  approved: boolean;
  /** User-edited steps; when present they replace the model plan. */
  steps?: string[];
}

export interface PatchReviewDecision {
  applied: boolean;
  feedback?: string;
}

export interface AgentTestResult {
  iteration: number;
  command: string;
  exitCode: number | null;
  timedOut: boolean;
  passed: boolean;
  summary: string;
}

export function clampMaxIterations(value: number | undefined): number {
  if (value === undefined || !Number.isFinite(value)) return DEFAULT_MAX_ITERATIONS;
  return Math.min(HARD_MAX_ITERATIONS, Math.max(1, Math.floor(value)));
}

/** Validate raw step strings (model output or user edits). Returns cleaned steps or undefined. */
export function validatePlanSteps(value: unknown): string[] | undefined {
  if (!Array.isArray(value) || value.length === 0 || value.length > MAX_PLAN_STEPS)
    return undefined;
  const steps: string[] = [];
  for (const entry of value) {
    const text =
      typeof entry === 'string'
        ? entry
        : entry !== null &&
            typeof entry === 'object' &&
            typeof (entry as { text?: unknown }).text === 'string'
          ? ((entry as { text: string }).text as string)
          : undefined;
    if (text === undefined) return undefined;
    const cleaned = text.trim().replace(/\s+/g, ' ');
    if (!cleaned || cleaned.length > MAX_PLAN_STEP_CHARS || cleaned.includes('\0'))
      return undefined;
    steps.push(cleaned);
  }
  return [...new Set(steps)].length === steps.length ? steps : [...new Set(steps)];
}

/**
 * Parse a model plan reply: {"type":"plan","steps":["...", ...]}.
 * Fenced JSON is tolerated like other agent actions; anything else is rejected.
 */
export function parseAgentPlan(raw: string): AgentPlan | undefined {
  const fenced = raw.match(/```(?:json)?\s*([\s\S]*?)```/i)?.[1]?.trim();
  const candidate = fenced ?? raw.trim();
  const start = candidate.indexOf('{');
  const end = candidate.lastIndexOf('}');
  if (start < 0 || end < start) return undefined;
  let value: unknown;
  try {
    value = JSON.parse(candidate.slice(start, end + 1));
  } catch {
    return undefined;
  }
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return undefined;
  const record = value as Record<string, unknown>;
  if (record.type !== 'plan') return undefined;
  const steps = validatePlanSteps(record.steps);
  if (!steps) return undefined;
  return { steps: steps.map((text) => ({ text, status: 'pending' as PlanStepStatus })) };
}

export function planFromSteps(steps: string[]): AgentPlan {
  return { steps: steps.map((text) => ({ text, status: 'pending' as PlanStepStatus })) };
}

/** Mark steps before `activeIndex` done, that one active, the rest pending. */
export function advancePlan(plan: AgentPlan, activeIndex: number): AgentPlan {
  return {
    steps: plan.steps.map((step, index) => ({
      text: step.text,
      status:
        index < activeIndex ? 'done' : index === activeIndex ? 'active' : ('pending' as const),
    })),
  };
}

export function finishPlan(plan: AgentPlan, completed: boolean): AgentPlan {
  return {
    steps: plan.steps.map((step) => ({
      text: step.text,
      status: completed ? 'done' : step.status === 'done' ? 'done' : 'skipped',
    })),
  };
}

/**
 * Summarize a failing test run for the next model iteration: keep the tail
 * (where runners print failures), drop ANSI codes, cap the size.
 */
export function summarizeTestFailure(
  command: string,
  exitCode: number | null,
  timedOut: boolean,
  stdout: string,
  stderr: string,
): string {
  const strip = (text: string): string =>
    text
      .replace(/\[[0-9;]*m/g, '')
      .replace(/\r\n/g, '\n')
      .trim();
  const output = [strip(stderr), strip(stdout)].filter(Boolean).join('\n');
  const tail =
    output.length > MAX_FAILURE_SUMMARY_CHARS
      ? `…(truncated)\n${output.slice(-MAX_FAILURE_SUMMARY_CHARS)}`
      : output;
  const head = timedOut
    ? `Test command timed out: ${command}`
    : `Test command failed (exit ${exitCode ?? 'unknown'}): ${command}`;
  return tail ? `${head}\n${tail}` : `${head}\n(no output)`;
}

export type IterationOutcome =
  | { kind: 'complete'; reason: string }
  | { kind: 'iterate'; reason: string }
  | { kind: 'stop'; reason: string };

/**
 * Pure stop/continue decision after an applied patch + optional test run.
 * `iteration` is 1-based (the iteration that just finished).
 */
export function decideAfterTest(input: {
  iteration: number;
  maxIterations: number;
  hasTestCommand: boolean;
  testPassed?: boolean;
  patchApplied: boolean;
}): IterationOutcome {
  const max = clampMaxIterations(input.maxIterations);
  if (!input.patchApplied)
    return input.iteration >= max
      ? { kind: 'stop', reason: `patch was not applied and the ${max}-iteration limit was reached` }
      : { kind: 'iterate', reason: 'patch was not applied; revising with your feedback' };
  if (!input.hasTestCommand)
    return { kind: 'complete', reason: 'patch applied; no test command configured' };
  if (input.testPassed)
    return { kind: 'complete', reason: `tests passed on iteration ${input.iteration}` };
  return input.iteration >= max
    ? {
        kind: 'stop',
        reason: `tests still failing after ${max} iteration(s); applied changes remain backed up for rollback`,
      }
    : {
        kind: 'iterate',
        reason: `tests failed on iteration ${input.iteration}; asking the model to fix`,
      };
}

export function validateTestCommand(value: string | undefined): string | undefined {
  const command = value?.trim();
  if (!command) return undefined;
  if (command.length > MAX_TEST_COMMAND_CHARS || command.includes('\0') || /[\r\n]/.test(command))
    return undefined;
  return command;
}
