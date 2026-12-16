import { describe, expect, it } from 'vitest';
import {
  compileBestOfNNodes,
  compileMakerCheckerNodes,
  compileMapReduceNodes,
  createCheckerNodeForRound,
  createReworkMakerNodeForRound,
  parseCheckerVerdict,
} from '../src/server/workflows/patterns.js';
import type { WorkflowNode, WorkflowRecord } from '../src/shared/types.js';

function makeWorkflow(overrides: Partial<WorkflowRecord> = {}): WorkflowRecord {
  return {
    workflowId: 'wf-pattern',
    name: 'Pattern Workflow',
    pattern: 'maker_checker',
    cwd: 'D:/repo',
    status: 'running',
    onNodeError: 'continue_independent',
    nodes: [],
    createdAt: 1,
    updatedAt: 1,
    ...overrides,
  };
}

function makeTaskNode(nodeId: string, overrides: Partial<WorkflowNode> = {}): WorkflowNode {
  return {
    nodeId,
    kind: 'task',
    dependsOn: [],
    workspaceMode: 'inherit',
    status: 'pending',
    attemptTaskIds: [],
    ...overrides,
  };
}

describe('parseCheckerVerdict', () => {
  it('parses approve verdict variants', () => {
    expect(parseCheckerVerdict('Looks good.\nVERDICT: APPROVE').verdict).toBe('approve');
    expect(parseCheckerVerdict('VERDICT: APPROVED').verdict).toBe('approve');
    expect(parseCheckerVerdict('verdict: pass').verdict).toBe('approve');
  });

  it('parses reject verdict variants', () => {
    expect(parseCheckerVerdict('VERDICT: REJECT\nFix tests').verdict).toBe('reject');
    expect(parseCheckerVerdict('VERDICT: REJECTED').verdict).toBe('reject');
    expect(parseCheckerVerdict('Verdict：fail').verdict).toBe('reject');
  });

  it('supports markdown-wrapped verdict lines', () => {
    const bold = parseCheckerVerdict('Review complete.\n**VERDICT: APPROVE**');
    expect(bold.verdict).toBe('approve');
    expect(bold.rawLine).toBe('**VERDICT: APPROVE**');

    const code = parseCheckerVerdict('`VERDICT: REJECT`');
    expect(code.verdict).toBe('reject');
    expect(code.rawLine).toBe('`VERDICT: REJECT`');

    expect(parseCheckerVerdict('**VERDICT:** APPROVE').verdict).toBe('approve');
  });

  it('uses the last occurrence when the verdict format is mentioned earlier', () => {
    const output = [
      'The required format is VERDICT: APPROVE or VERDICT: REJECT.',
      'After checking the diff I found a bug.',
      'VERDICT: REJECT',
      'Please add a regression test.',
    ].join('\n');
    const parsed = parseCheckerVerdict(output);
    expect(parsed.verdict).toBe('reject');
    expect(parsed.rawLine).toBe('VERDICT: REJECT');
  });

  it('returns unknown when no verdict line is present', () => {
    const parsed = parseCheckerVerdict('  I could not determine a verdict.  ');
    expect(parsed.verdict).toBe('unknown');
    expect(parsed.feedback).toBe('I could not determine a verdict.');
    expect(parsed.rawLine).toBeUndefined();
  });

  it('trims and truncates feedback to 4000 characters', () => {
    const longText = `${'x'.repeat(4500)} VERDICT: APPROVE`;
    const parsed = parseCheckerVerdict(`  ${longText}  `);
    expect(parsed.verdict).toBe('approve');
    expect(parsed.feedback.length).toBe(4000);
    expect(parsed.feedback.startsWith('x')).toBe(true);
    const short = parseCheckerVerdict('  VERDICT: PASS  ');
    expect(short.feedback).toBe('VERDICT: PASS');
  });
});

describe('compileMakerCheckerNodes', () => {
  const makerConfig = {
    agentId: 'maker-agent',
    model: 'maker-model',
    reasoningEffort: 'high',
    permission: 'workspace-write' as const,
    timeoutMs: 120000,
    maxRetries: 2,
    fallbackChain: [{ agentId: 'fallback-maker', model: 'fallback-model' }],
  };
  const checkerConfig = {
    agentId: 'checker-agent',
    model: 'checker-model',
    reasoningEffort: 'medium',
    criteria: 'Check edge cases and test coverage.',
    timeoutMs: 60000,
    maxRetries: 1,
    fallbackChain: [{ agentId: 'fallback-checker' }],
  };

  it('creates the initial isolated maker node and pattern metadata', () => {
    const { nodes, patternMeta } = compileMakerCheckerNodes({
      cwd: 'D:/repo',
      prompt: 'Implement the widget.',
      maker: makerConfig,
      checker: checkerConfig,
      maxRounds: 4,
      verifyCommand: 'npm test',
    });

    expect(nodes).toHaveLength(1);
    expect(nodes[0]).toMatchObject({
      nodeId: 'maker_r1',
      title: 'Maker (Round 1)',
      kind: 'task',
      dependsOn: [],
      workspaceMode: 'isolated',
      promptTemplate: 'Implement the widget.',
      status: 'pending',
      attemptTaskIds: [],
      agentId: 'maker-agent',
      model: 'maker-model',
      reasoningEffort: 'high',
      permission: 'workspace-write',
      timeoutMs: 120000,
      maxRetries: 2,
      fallbackChain: [{ agentId: 'fallback-maker', model: 'fallback-model' }],
    });
    expect(patternMeta).toEqual({
      pattern: 'maker_checker',
      maxRounds: 4,
      currentRound: 1,
      verifyCommand: 'npm test',
      maker: makerConfig,
      checker: checkerConfig,
      rounds: [],
    });
  });

  it('clamps maxRounds to 1..10 and defaults to 3', () => {
    const base = { cwd: 'D:/repo', prompt: 'Do work' };
    expect(compileMakerCheckerNodes(base).patternMeta.maxRounds).toBe(3);
    expect(compileMakerCheckerNodes({ ...base, maxRounds: 0 }).patternMeta.maxRounds).toBe(1);
    expect(compileMakerCheckerNodes({ ...base, maxRounds: -5 }).patternMeta.maxRounds).toBe(1);
    expect(compileMakerCheckerNodes({ ...base, maxRounds: 99 }).patternMeta.maxRounds).toBe(10);
    expect(compileMakerCheckerNodes({ ...base, maxRounds: 5 }).patternMeta.maxRounds).toBe(5);
  });
});

describe('maker_checker dynamic round helpers', () => {
  const makerConfig = {
    agentId: 'maker-agent',
    model: 'maker-model',
    reasoningEffort: 'high',
    permission: 'workspace-write' as const,
    timeoutMs: 120000,
    maxRetries: 2,
    fallbackChain: [{ agentId: 'fallback-maker' }],
  };
  const checkerConfig = {
    agentId: 'checker-agent',
    model: 'checker-model',
    reasoningEffort: 'medium',
    criteria: 'Verify error handling and tests.',
    timeoutMs: 60000,
    maxRetries: 1,
    fallbackChain: [{ agentId: 'fallback-checker' }],
  };

  function compileWorkflow(): WorkflowRecord {
    const { nodes, patternMeta } = compileMakerCheckerNodes({
      cwd: 'D:/repo',
      prompt: 'Implement feature X.',
      maker: makerConfig,
      checker: checkerConfig,
      verifyCommand: 'npm test',
    });
    return makeWorkflow({ pattern: 'maker_checker', nodes, patternMeta });
  }

  it('creates a read-only checker node that inherits the workspace', () => {
    const workflow = compileWorkflow();
    const makerNode = workflow.nodes[0]!;
    const checker = createCheckerNodeForRound(workflow, makerNode, 1, 'verify exit code 0');

    expect(checker).toMatchObject({
      nodeId: 'checker_r1',
      title: 'Checker (Round 1)',
      kind: 'task',
      dependsOn: ['maker_r1'],
      workspaceMode: 'inherit',
      permission: 'read-only',
      status: 'pending',
      attemptTaskIds: [],
      agentId: 'checker-agent',
      model: 'checker-model',
      reasoningEffort: 'medium',
      timeoutMs: 60000,
      maxRetries: 1,
      fallbackChain: [{ agentId: 'fallback-checker' }],
    });
    const prompt = checker.promptTemplate ?? '';
    expect(prompt).toContain('{{deps.maker_r1.output}}');
    expect(prompt).toContain('{{deps.maker_r1.diffStat}}');
    expect(prompt).toContain('{{deps.maker_r1.diff}}');
    expect(prompt).toContain(checkerConfig.criteria);
    expect(prompt).toContain('verify exit code 0');
    expect(prompt).toContain(
      'End your review with a standalone line: `VERDICT: APPROVE` or `VERDICT: REJECT` followed by concrete action items.',
    );
  });

  it('supports arbitrary round numbers and omits missing verify summaries', () => {
    const workflow = compileWorkflow();
    const makerNode = workflow.nodes[0]!;
    const checker = createCheckerNodeForRound(workflow, makerNode, 3);
    expect(checker.nodeId).toBe('checker_r3');
    expect(checker.title).toBe('Checker (Round 3)');
    expect(checker.promptTemplate).not.toContain('Verification Results');
    expect(checker.promptTemplate).not.toContain('undefined');
  });

  it('creates a rework maker node that resumes the session with priority 10', () => {
    const workflow = compileWorkflow();
    const prevMaker = makeTaskNode('maker_r1', {
      workspaceMode: 'isolated',
      sessionId: 'session-123',
      agentId: 'maker-agent',
    });
    const checker = createCheckerNodeForRound(workflow, prevMaker, 1);
    const feedback = 'Fix the null check in src/widget.ts and add a regression test.';
    const rework = createReworkMakerNodeForRound(
      workflow,
      checker,
      prevMaker,
      2,
      feedback,
      'npm test failed: 1 failing test',
    );

    expect(rework).toMatchObject({
      nodeId: 'maker_r2',
      title: 'Maker (Round 2)',
      kind: 'task',
      dependsOn: ['checker_r1'],
      workspaceMode: 'inherit',
      sessionId: 'session-123',
      priority: 10,
      status: 'pending',
      attemptTaskIds: [],
      agentId: 'maker-agent',
      model: 'maker-model',
      reasoningEffort: 'high',
      permission: 'workspace-write',
      timeoutMs: 120000,
      maxRetries: 2,
      fallbackChain: [{ agentId: 'fallback-maker' }],
    });
    const prompt = rework.promptTemplate ?? '';
    expect(prompt).toMatch(/round 1/i);
    expect(prompt).toContain('fix all issues raised in Checker round 1');
    expect(prompt).toContain(feedback);
    expect(prompt).toContain('npm test failed: 1 failing test');
    expect(prompt).toContain('{{deps.checker_r1.output}}');
    expect(prompt).not.toContain('undefined');
  });

  it('references the correct checker round for later rework rounds', () => {
    const workflow = compileWorkflow();
    const prevMaker = makeTaskNode('maker_r2', {
      workspaceMode: 'inherit',
      sessionId: 'session-456',
    });
    const checker = makeTaskNode('checker_r2', { dependsOn: ['maker_r2'] });
    const rework = createReworkMakerNodeForRound(workflow, checker, prevMaker, 3, 'Still failing');
    expect(rework.nodeId).toBe('maker_r3');
    expect(rework.dependsOn).toEqual(['checker_r2']);
    expect(rework.sessionId).toBe('session-456');
    expect(rework.promptTemplate).toContain('round 2');
    expect(rework.promptTemplate).toContain('Still failing');
    expect(rework.promptTemplate).not.toContain('Verification Results');
  });
});

describe('compileBestOfNNodes', () => {
  const candidates = [
    {
      id: 'fast',
      title: 'Fast approach',
      agentId: 'agent-fast',
      model: 'fast-model',
      reasoningEffort: 'low',
      permission: 'workspace-write' as const,
      timeoutMs: 30000,
      maxRetries: 1,
      fallbackChain: [{ agentId: 'agent-backup' }],
    },
    {
      agentId: 'agent-thorough',
      model: 'thorough-model',
      reasoningEffort: 'high',
      permission: 'read-only' as const,
    },
  ];

  it('requires at least two candidates', () => {
    expect(() =>
      compileBestOfNNodes({ cwd: 'D:/repo', prompt: 'Build it', candidates: [] }),
    ).toThrow(/at least 2 candidates/);
    expect(() =>
      compileBestOfNNodes({ cwd: 'D:/repo', prompt: 'Build it', candidates: [candidates[0]!] }),
    ).toThrow(/at least 2 candidates/);
  });

  it('creates parallel isolated candidates and an arena gate without a judge', () => {
    const { nodes, patternMeta } = compileBestOfNNodes({
      cwd: 'D:/repo',
      prompt: 'Build the feature.',
      candidates,
      verifyCommand: 'npm test',
    });

    expect(nodes.map((node) => node.nodeId)).toEqual(['fast', 'cand_2', 'arena_decision']);
    expect(nodes[0]).toMatchObject({
      nodeId: 'fast',
      title: 'Fast approach',
      kind: 'task',
      dependsOn: [],
      workspaceMode: 'isolated',
      promptTemplate: 'Build the feature.',
      agentId: 'agent-fast',
      model: 'fast-model',
      reasoningEffort: 'low',
      permission: 'workspace-write',
      timeoutMs: 30000,
      maxRetries: 1,
      fallbackChain: [{ agentId: 'agent-backup' }],
      status: 'pending',
      attemptTaskIds: [],
    });
    expect(nodes[1]).toMatchObject({
      nodeId: 'cand_2',
      title: 'Candidate 2',
      kind: 'task',
      dependsOn: [],
      workspaceMode: 'isolated',
      promptTemplate: 'Build the feature.',
      agentId: 'agent-thorough',
      model: 'thorough-model',
      reasoningEffort: 'high',
      permission: 'read-only',
    });

    expect(nodes[2]).toMatchObject({
      nodeId: 'arena_decision',
      kind: 'gate',
      dependsOn: ['fast', 'cand_2'],
      workspaceMode: 'none',
      gatePrompt:
        'Compare all candidate implementations and select a winner via manage_workflow(action="select_winner", winnerNodeId="...").',
      status: 'pending',
      attemptTaskIds: [],
    });
    expect(patternMeta).toEqual({
      candidateNodeIds: ['fast', 'cand_2'],
      verifyCommand: 'npm test',
      judgeNodeId: undefined,
      winnerNodeId: undefined,
    });
  });

  it('adds a read-only judge and routes the arena gate through it', () => {
    const { nodes, patternMeta } = compileBestOfNNodes({
      cwd: 'D:/repo',
      prompt: 'Build the feature.',
      candidates,
      verifyCommand: 'npm run verify',
      judge: {
        agentId: 'judge-agent',
        model: 'judge-model',
        reasoningEffort: 'high',
        criteria: 'Prefer the simplest correct implementation.',
      },
    });

    expect(nodes.map((node) => node.nodeId)).toEqual([
      'fast',
      'cand_2',
      'judge',
      'arena_decision',
    ]);
    expect(nodes[2]).toMatchObject({
      nodeId: 'judge',
      kind: 'task',
      dependsOn: ['fast', 'cand_2'],
      workspaceMode: 'none',
      permission: 'read-only',
      agentId: 'judge-agent',
      model: 'judge-model',
      reasoningEffort: 'high',
      status: 'pending',
      attemptTaskIds: [],
    });
    const prompt = nodes[2]!.promptTemplate ?? '';
    for (const id of ['fast', 'cand_2']) {
      expect(prompt).toContain(`{{deps.${id}.output}}`);
      expect(prompt).toContain(`{{deps.${id}.diffStat}}`);
    }
    expect(prompt).toContain('Prefer the simplest correct implementation.');
    expect(prompt.toLowerCase()).toContain('side-by-side ranking');
    expect(prompt.toLowerCase()).toContain('recommend');

    expect(nodes[3]!.dependsOn).toEqual(['judge']);
    expect(patternMeta).toEqual({
      candidateNodeIds: ['fast', 'cand_2'],
      verifyCommand: 'npm run verify',
      judgeNodeId: 'judge',
      winnerNodeId: undefined,
    });
  });

  it('rejects duplicate candidate ids', () => {
    expect(() =>
      compileBestOfNNodes({
        cwd: 'D:/repo',
        prompt: 'Build it',
        candidates: [
          { id: 'same', agentId: 'a' },
          { id: 'same', agentId: 'b' },
        ],
      }),
    ).toThrow(/Duplicate candidate nodeId/);
  });
});

describe('compileMapReduceNodes', () => {
  it('requires at least one item', () => {
    expect(() =>
      compileMapReduceNodes({
        cwd: 'D:/repo',
        items: [],
        mapPromptTemplate: 'Process {{item}}',
      }),
    ).toThrow(/at least 1 item/);
  });

  it('expands one isolated map node per item and renders the prompt template', () => {
    const { nodes, patternMeta } = compileMapReduceNodes({
      cwd: 'D:/repo',
      items: ['alpha', 'beta', 'gamma'],
      mapPromptTemplate: 'Analyze: {{item}}',
      mapAgent: {
        agentId: 'map-agent',
        model: 'map-model',
        reasoningEffort: 'low',
        permission: 'read-only',
        timeoutMs: 45000,
        maxRetries: 1,
        fallbackChain: [{ agentId: 'map-backup' }],
      },
    });

    expect(nodes.map((node) => node.nodeId)).toEqual(['map_1', 'map_2', 'map_3']);
    expect(nodes[0]).toMatchObject({
      nodeId: 'map_1',
      kind: 'task',
      dependsOn: [],
      workspaceMode: 'isolated',
      promptTemplate: 'Analyze: alpha',
      agentId: 'map-agent',
      model: 'map-model',
      reasoningEffort: 'low',
      permission: 'read-only',
      timeoutMs: 45000,
      maxRetries: 1,
      fallbackChain: [{ agentId: 'map-backup' }],
      status: 'pending',
      attemptTaskIds: [],
    });
    expect(nodes[1]?.promptTemplate).toBe('Analyze: beta');
    expect(nodes[2]?.promptTemplate).toBe('Analyze: gamma');
    expect(patternMeta).toEqual({
      mapNodeIds: ['map_1', 'map_2', 'map_3'],
      reduceNodeId: undefined,
      itemCount: 3,
    });
  });

  it('uses sanitized item ids for map node ids and renders object fields', () => {
    const { nodes, patternMeta } = compileMapReduceNodes({
      cwd: 'D:/repo',
      items: [
        { id: 'alpha-1', name: 'Alpha' },
        { id: 'beta 2/3', name: 'Beta' },
        { name: 'No id' },
      ],
      mapPromptTemplate: 'Inspect {{item.name}} ({{item}})',
      mapAgent: { workspaceMode: 'inherit' },
    });

    expect(nodes.map((node) => node.nodeId)).toEqual(['map_alpha-1', 'map_beta_2_3', 'map_3']);
    expect(nodes[0]?.promptTemplate).toBe('Inspect Alpha ({"id":"alpha-1","name":"Alpha"})');
    expect(nodes[2]?.promptTemplate).toBe('Inspect No id ({"name":"No id"})');
    expect(nodes[0]?.workspaceMode).toBe('inherit');
    expect(patternMeta.mapNodeIds).toEqual(['map_alpha-1', 'map_beta_2_3', 'map_3']);
    expect(patternMeta.reduceNodeId).toBeUndefined();
  });

  it('appends a map summary reference block to a generic reduce prompt', () => {
    const { nodes, patternMeta } = compileMapReduceNodes({
      cwd: 'D:/repo',
      items: [
        { id: 'one', text: 'first' },
        { id: 'two', text: 'second' },
      ],
      mapPromptTemplate: 'Map {{item.text}}',
      reducePromptTemplate: 'Synthesize all map results into one answer.',
      reduceAgent: {
        agentId: 'reduce-agent',
        model: 'reduce-model',
        permission: 'read-only',
        timeoutMs: 90000,
        maxRetries: 2,
        fallbackChain: [{ agentId: 'reduce-backup' }],
      },
    });

    expect(nodes.map((node) => node.nodeId)).toEqual(['map_one', 'map_two', 'reduce']);
    expect(nodes[2]).toMatchObject({
      nodeId: 'reduce',
      kind: 'task',
      dependsOn: ['map_one', 'map_two'],
      workspaceMode: 'none',
      agentId: 'reduce-agent',
      model: 'reduce-model',
      permission: 'read-only',
      timeoutMs: 90000,
      maxRetries: 2,
      fallbackChain: [{ agentId: 'reduce-backup' }],
      status: 'pending',
      attemptTaskIds: [],
    });
    const prompt = nodes[2]!.promptTemplate ?? '';
    expect(prompt).toContain('Synthesize all map results into one answer.');
    expect(prompt).toContain('## Map Results');
    expect(prompt).toContain('{{deps.map_one.output}}');
    expect(prompt).toContain('{{deps.map_two.output}}');
    expect(prompt).toContain('{{deps.map_one.diffStat}}');
    expect(prompt).toContain('{{deps.map_two.diffStat}}');
    expect(patternMeta).toEqual({
      mapNodeIds: ['map_one', 'map_two'],
      reduceNodeId: 'reduce',
      itemCount: 2,
    });
  });

  it('supports integrate workspace mode and direct dependency placeholders', () => {
    const reducePromptTemplate =
      'Merge {{deps.map_1.output}} with {{deps.map_2.output}} (diff: {{deps.map_2.diffStat}}).';
    const { nodes, patternMeta } = compileMapReduceNodes({
      cwd: 'D:/repo',
      items: [{ id: 'a' }, { id: 'b' }],
      mapPromptTemplate: 'Work on {{item.id}}',
      reducePromptTemplate,
      reduceAgent: { workspaceMode: 'integrate' },
    });

    expect(nodes.map((node) => node.nodeId)).toEqual(['map_a', 'map_b', 'reduce']);
    const reduce = nodes[2]!;
    expect(reduce.workspaceMode).toBe('integrate');
    expect(reduce.dependsOn).toEqual(['map_a', 'map_b']);
    expect(reduce.promptTemplate).toBe(reducePromptTemplate);
    expect(patternMeta.reduceNodeId).toBe('reduce');
    expect(patternMeta.itemCount).toBe(2);
  });

  it('rejects duplicate sanitized map node ids', () => {
    expect(() =>
      compileMapReduceNodes({
        cwd: 'D:/repo',
        items: [{ id: 'a b' }, { id: 'a_b' }],
        mapPromptTemplate: 'Work on {{item.id}}',
      }),
    ).toThrow(/Duplicate map nodeId/);
  });
});
