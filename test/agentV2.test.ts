import assert from 'node:assert/strict';
import test from 'node:test';
import type { CompletionResult } from '../src/llamaRuntime.js';
import type { WorkspaceContext } from '../src/domain.js';
import type { TerminalResult } from '../src/tools.js';
import { runAgentTask, type AgentRunnerOptions } from '../src/agentRunner.js';
import {
  clampMaxIterations,
  decideAfterTest,
  parseAgentPlan,
  summarizeTestFailure,
  validatePlanSteps,
  validateTestCommand,
} from '../src/agentV2.js';

const workspace: WorkspaceContext = {
  rootPath: '/tmp/zap-agent-v2-project',
  files: [{ relativePath: 'src/index.ts', sizeBytes: 30, kind: 'file' }],
  estimatedTokens: 10,
};

const PLAN = '{"type":"plan","steps":["Inspect src/index.ts","Fix the value","Run tests"]}';
const patch = (value: number, before: number): string =>
  JSON.stringify({
    type: 'propose_changes',
    diffs: [
      {
        path: 'src/index.ts',
        isNew: false,
        before: `export const value = ${before};\n`,
        after: `export const value = ${value};\n`,
      },
    ],
  });

function sequence(...contents: string[]): AgentRunnerOptions['complete'] {
  const responses = [...contents];
  return async (): Promise<CompletionResult> => {
    const content = responses.shift();
    if (content === undefined) throw new Error('No fake model response remains.');
    return { content };
  };
}

function terminal(exitCode: number, stderr = ''): TerminalResult {
  return { stdout: '', stderr, exitCode, durationMs: 1, timedOut: false, cancelled: false };
}

function options(
  complete: AgentRunnerOptions['complete'],
  overrides: Partial<AgentRunnerOptions> = {},
): AgentRunnerOptions {
  let disk = 'export const value = 1;\n';
  return {
    workspace,
    instruction: 'Fix the value.',
    complete,
    readFile: async () => disk,
    readFileIfExists: async () => disk,
    approveTerminal: async () => true,
    runTerminal: async () => terminal(0),
    approvePlan: async () => ({ approved: true }),
    reviewPatch: async (diffs) => {
      for (const diff of diffs) disk = diff.after;
      return { applied: true };
    },
    testCommand: 'npm test',
    ...overrides,
  };
}

test('parses and validates plans, rejects malformed ones', () => {
  assert.deepEqual(
    parseAgentPlan(PLAN)?.steps.map((step) => step.text),
    ['Inspect src/index.ts', 'Fix the value', 'Run tests'],
  );
  assert.equal(parseAgentPlan('{"type":"answer","message":"hi"}'), undefined);
  assert.equal(parseAgentPlan('{"type":"plan","steps":[]}'), undefined);
  assert.equal(parseAgentPlan('not json'), undefined);
  assert.equal(validatePlanSteps(['ok', '']), undefined);
  assert.equal(validatePlanSteps(Array(9).fill('step')), undefined);
  assert.deepEqual(validatePlanSteps(['  a  b ']), ['a b']);
  assert.equal(clampMaxIterations(undefined), 3);
  assert.equal(clampMaxIterations(99), 5);
  assert.equal(clampMaxIterations(0), 1);
  assert.equal(validateTestCommand('npm test'), 'npm test');
  assert.equal(validateTestCommand('npm test\nrm -rf .'), undefined);
  assert.match(summarizeTestFailure('npm test', 1, false, '', '[31mboom[0m'), /boom/);
  assert.equal(
    decideAfterTest({
      iteration: 1,
      maxIterations: 3,
      hasTestCommand: true,
      testPassed: true,
      patchApplied: true,
    }).kind,
    'complete',
  );
  assert.equal(
    decideAfterTest({
      iteration: 3,
      maxIterations: 3,
      hasTestCommand: true,
      testPassed: false,
      patchApplied: true,
    }).kind,
    'stop',
  );
});

test('plan approval gate: edited plan is used, cancelled plan runs nothing', async () => {
  let modelCalls = 0;
  const edited = await runAgentTask(
    options(
      async (prompt) => {
        modelCalls += 1;
        if (prompt.includes('"type":"plan"')) return { content: PLAN };
        assert.match(prompt, /Edited step/);
        return { content: '{"type":"answer","message":"done"}' };
      },
      { approvePlan: async () => ({ approved: true, steps: ['Edited step', 'Verify'] }) },
    ),
  );
  assert.equal(edited.task.status, 'complete');
  assert.deepEqual(
    edited.plan?.steps.map((step) => step.text),
    ['Edited step', 'Verify'],
  );

  modelCalls = 0;
  const cancelled = await runAgentTask(
    options(sequence(PLAN), {
      approvePlan: async () => ({ approved: false }),
    }),
  );
  assert.equal(cancelled.task.status, 'failed');
  assert.match(cancelled.message, /cancelled/i);
  assert.deepEqual(cancelled.testResults, []);
});

test('test pass stops after one iteration', async () => {
  const result = await runAgentTask(options(sequence(PLAN, patch(2, 1))));
  assert.equal(result.task.status, 'complete');
  assert.equal(result.iterations, 1);
  assert.equal(result.testResults?.length, 1);
  assert.equal(result.testResults?.[0]?.passed, true);
  assert.ok(result.plan?.steps.every((step) => step.status === 'done'));
});

test('test failure feeds back and the fix loop iterates', async () => {
  const prompts: string[] = [];
  const responses = sequence(PLAN, patch(2, 1), patch(3, 2));
  let runs = 0;
  const result = await runAgentTask(
    options(
      async (prompt) => {
        prompts.push(prompt);
        return responses(prompt);
      },
      {
        runTerminal: async () => {
          runs += 1;
          return runs === 1 ? terminal(1, 'expected 3, got 2') : terminal(0);
        },
      },
    ),
  );
  assert.equal(result.task.status, 'complete');
  assert.equal(result.iterations, 2);
  assert.deepEqual(
    result.testResults?.map((entry) => entry.passed),
    [false, true],
  );
  assert.match(prompts.at(-1) ?? '', /expected 3, got 2/);
});

test('iteration limit stops a still-failing loop', async () => {
  const result = await runAgentTask(
    options(sequence(PLAN, patch(2, 1), patch(3, 2)), {
      maxIterations: 2,
      runTerminal: async () => terminal(1, 'still broken'),
    }),
  );
  assert.equal(result.task.status, 'failed');
  assert.equal(result.iterations, 2);
  assert.match(result.message, /still failing after 2/);
});

test('patch rejection feedback goes back to the model', async () => {
  const prompts: string[] = [];
  const responses = sequence(PLAN, patch(2, 1), patch(4, 1));
  let reviews = 0;
  let disk = 'export const value = 1;\n';
  const result = await runAgentTask(
    options(
      async (prompt) => {
        prompts.push(prompt);
        return responses(prompt);
      },
      {
        readFileIfExists: async () => disk,
        reviewPatch: async (diffs) => {
          reviews += 1;
          if (reviews === 1) return { applied: false, feedback: 'Use 4, not 2.' };
          for (const diff of diffs) disk = diff.after;
          return { applied: true };
        },
      },
    ),
  );
  assert.equal(result.task.status, 'complete');
  assert.equal(result.iterations, 2);
  assert.match(prompts.at(-1) ?? '', /Use 4, not 2/);
});

test('disallowed test command is blocked by terminal policy, never run', async () => {
  let ran = false;
  const result = await runAgentTask(
    options(sequence(PLAN, patch(2, 1)), {
      terminalPolicy: { mode: 'allow-list', allowList: ['git status'], allowAgentCommands: true },
      runTerminal: async () => {
        ran = true;
        return terminal(0);
      },
    }),
  );
  assert.equal(ran, false);
  assert.equal(result.task.status, 'failed');
  assert.match(result.message, /blocked by terminal policy/);
});

test('cancel during plan approval stops the run', async () => {
  const controller = new AbortController();
  const result = await runAgentTask(
    options(sequence(PLAN), {
      signal: controller.signal,
      approvePlan: async () => {
        controller.abort();
        return { approved: true };
      },
    }),
  );
  assert.equal(result.task.status, 'failed');
  assert.match(result.message, /cancelled/i);
});
