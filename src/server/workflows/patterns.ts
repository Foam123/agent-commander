import type {
  FallbackTarget,
  NodeWorkspaceMode,
  PermissionTier,
  WorkflowNode,
  WorkflowRecord,
} from '../../shared/types.js';
import { renderPromptTemplate } from './template.js';

export interface CheckerVerdictResult {
  verdict: 'approve' | 'reject' | 'unknown';
  feedback: string;
  rawLine?: string;
}

const CHECKER_FEEDBACK_MAX_CHARS = 4000;
const MAKER_CHECKER_DEFAULT_ROUNDS = 3;
const MAKER_CHECKER_MIN_ROUNDS = 1;
const MAKER_CHECKER_MAX_ROUNDS = 10;
const DEFAULT_CHECKER_CRITERIA =
  'Correctness, completeness against the task prompt, code quality, and test coverage.';
const DEFAULT_JUDGE_CRITERIA =
  'Correctness, completeness, code quality, maintainability, and fit to the original task.';
const VERDICT_INSTRUCTION =
  'End your review with a standalone line: `VERDICT: APPROVE` or `VERDICT: REJECT` followed by concrete action items.';

const CHECKER_VERDICT_PATTERN =
  /(?:^|[^A-Za-z0-9_])(?:\*{1,3}|`{1,3}|~{2}|_{1,3})?\s*VERDICT\s*(?:\*{1,3}|`{1,3}|~{2}|_{1,3})?\s*[:：]\s*(?:\*{1,3}|`{1,3}|~{2}|_{1,3})?\s*(APPROVED|APPROVE|PASS|REJECTED|REJECT|FAIL)(?![A-Za-z])/gi;

export function parseCheckerVerdict(outputText: string): CheckerVerdictResult {
  const feedback = outputText.trim().slice(0, CHECKER_FEEDBACK_MAX_CHARS);
  const matches = [...outputText.matchAll(CHECKER_VERDICT_PATTERN)];
  const lastMatch = matches[matches.length - 1];
  const matchIndex = lastMatch?.index;
  if (!lastMatch || matchIndex === undefined) {
    return { verdict: 'unknown', feedback };
  }

  const token = (lastMatch[1] ?? '').toUpperCase();
  const verdict =
    token === 'APPROVE' || token === 'APPROVED' || token === 'PASS' ? 'approve' : 'reject';

  const matchedText = lastMatch[0];
  const keywordOffset = matchedText.search(/VERDICT/i);
  const verdictStart = matchIndex + (keywordOffset >= 0 ? keywordOffset : 0);
  const lineStart = outputText.lastIndexOf('\n', verdictStart - 1) + 1;
  const nextNewline = outputText.indexOf('\n', verdictStart);
  const lineEnd = nextNewline === -1 ? outputText.length : nextNewline;
  const rawLine = outputText.slice(lineStart, lineEnd).trim();

  return rawLine.length > 0
    ? { verdict, feedback, rawLine }
    : { verdict, feedback };
}

export interface MakerCheckerMakerConfig {
  agentId?: string;
  model?: string;
  reasoningEffort?: string;
  permission?: PermissionTier;
  timeoutMs?: number;
  maxRetries?: number;
  fallbackChain?: FallbackTarget[];
}

export interface MakerCheckerCheckerConfig {
  agentId?: string;
  model?: string;
  reasoningEffort?: string;
  criteria?: string;
  timeoutMs?: number;
  maxRetries?: number;
  fallbackChain?: FallbackTarget[];
}

export interface MakerCheckerInput {
  name?: string;
  cwd: string;
  prompt: string;
  maker?: MakerCheckerMakerConfig;
  checker?: MakerCheckerCheckerConfig;
  maxRounds?: number;
  verifyCommand?: string;
}

interface AgentRunConfig {
  agentId?: string;
  model?: string;
  reasoningEffort?: string;
  permission?: PermissionTier;
  timeoutMs?: number;
  maxRetries?: number;
  fallbackChain?: FallbackTarget[];
}

function assignAgentRunConfig(node: WorkflowNode, config: AgentRunConfig | undefined): void {
  if (!config) return;
  if (config.agentId !== undefined) node.agentId = config.agentId;
  if (config.model !== undefined) node.model = config.model;
  if (config.reasoningEffort !== undefined) node.reasoningEffort = config.reasoningEffort;
  if (config.permission !== undefined) node.permission = config.permission;
  if (config.timeoutMs !== undefined) node.timeoutMs = config.timeoutMs;
  if (config.maxRetries !== undefined) node.maxRetries = config.maxRetries;
  if (config.fallbackChain !== undefined) node.fallbackChain = [...config.fallbackChain];
}

function readMetaRecord(value: unknown): Record<string, unknown> {
  if (value !== null && typeof value === 'object' && !Array.isArray(value)) {
    return value as Record<string, unknown>;
  }
  return {};
}

function readStringField(record: Record<string, unknown>, key: string): string | undefined {
  const value = record[key];
  return typeof value === 'string' ? value : undefined;
}

function readNumberField(record: Record<string, unknown>, key: string): number | undefined {
  const value = record[key];
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
}

function readPermissionField(record: Record<string, unknown>): PermissionTier | undefined {
  const value = record.permission;
  if (value === 'read-only' || value === 'workspace-write' || value === 'full-access') {
    return value;
  }
  return undefined;
}

function readFallbackChainField(
  record: Record<string, unknown>,
  key: string,
): FallbackTarget[] | undefined {
  const value = record[key];
  if (!Array.isArray(value)) return undefined;
  const chain: FallbackTarget[] = [];
  for (const entry of value) {
    if (entry === null || typeof entry !== 'object') continue;
    const candidate = entry as Record<string, unknown>;
    const agentId = readStringField(candidate, 'agentId');
    if (!agentId) continue;
    const target: FallbackTarget = { agentId };
    const model = readStringField(candidate, 'model');
    if (model !== undefined) target.model = model;
    const reasoningEffort = readStringField(candidate, 'reasoningEffort');
    if (reasoningEffort !== undefined) target.reasoningEffort = reasoningEffort;
    chain.push(target);
  }
  return chain;
}

function readAgentRunConfig(value: unknown): AgentRunConfig {
  const record = readMetaRecord(value);
  const config: AgentRunConfig = {};
  const agentId = readStringField(record, 'agentId');
  if (agentId !== undefined) config.agentId = agentId;
  const model = readStringField(record, 'model');
  if (model !== undefined) config.model = model;
  const reasoningEffort = readStringField(record, 'reasoningEffort');
  if (reasoningEffort !== undefined) config.reasoningEffort = reasoningEffort;
  const permission = readPermissionField(record);
  if (permission !== undefined) config.permission = permission;
  const timeoutMs = readNumberField(record, 'timeoutMs');
  if (timeoutMs !== undefined) config.timeoutMs = timeoutMs;
  const maxRetries = readNumberField(record, 'maxRetries');
  if (maxRetries !== undefined) config.maxRetries = maxRetries;
  const fallbackChain = readFallbackChainField(record, 'fallbackChain');
  if (fallbackChain !== undefined) config.fallbackChain = fallbackChain;
  return config;
}

export function compileMakerCheckerNodes(input: MakerCheckerInput): {
  nodes: WorkflowNode[];
  patternMeta: Record<string, unknown>;
} {
  const maxRounds = Math.max(
    MAKER_CHECKER_MIN_ROUNDS,
    Math.min(MAKER_CHECKER_MAX_ROUNDS, input.maxRounds ?? MAKER_CHECKER_DEFAULT_ROUNDS),
  );

  const makerNode: WorkflowNode = {
    nodeId: 'maker_r1',
    title: 'Maker (Round 1)',
    kind: 'task',
    dependsOn: [],
    workspaceMode: 'isolated',
    promptTemplate: input.prompt,
    status: 'pending',
    attemptTaskIds: [],
  };
  assignAgentRunConfig(makerNode, input.maker);

  return {
    nodes: [makerNode],
    patternMeta: {
      pattern: 'maker_checker',
      maxRounds,
      currentRound: 1,
      verifyCommand: input.verifyCommand,
      maker: input.maker ?? {},
      checker: input.checker ?? {},
      rounds: [],
    },
  };
}

export function createCheckerNodeForRound(
  workflow: WorkflowRecord,
  makerNode: WorkflowNode,
  round: number,
  verifySummary?: string,
): WorkflowNode {
  const meta = readMetaRecord(workflow.patternMeta);
  const checkerRecord = readMetaRecord(meta.checker);
  const criteria = readStringField(checkerRecord, 'criteria')?.trim() || DEFAULT_CHECKER_CRITERIA;

  const promptLines: string[] = [
    `You are the Checker for maker_checker round ${round}. Review the Maker's work critically and independently without modifying files.`,
    '',
    '## Maker Output',
    `{{deps.${makerNode.nodeId}.output}}`,
    '',
    '## Diff Stat',
    `{{deps.${makerNode.nodeId}.diffStat}}`,
    '',
    '## Diff',
    `{{deps.${makerNode.nodeId}.diff}}`,
  ];
  if (verifySummary !== undefined && verifySummary.trim().length > 0) {
    promptLines.push('', '## Verification Results', verifySummary);
  }
  promptLines.push(
    '',
    '## Review Criteria',
    criteria,
    '',
    '## Verdict Format',
    VERDICT_INSTRUCTION,
  );

  const checkerNode: WorkflowNode = {
    nodeId: `checker_r${round}`,
    title: `Checker (Round ${round})`,
    kind: 'task',
    dependsOn: [makerNode.nodeId],
    workspaceMode: 'inherit',
    permission: 'read-only',
    promptTemplate: promptLines.join('\n'),
    status: 'pending',
    attemptTaskIds: [],
  };
  assignAgentRunConfig(checkerNode, readAgentRunConfig(checkerRecord));
  // The checker must never mutate the Maker's workspace.
  checkerNode.permission = 'read-only';
  return checkerNode;
}

export function createReworkMakerNodeForRound(
  workflow: WorkflowRecord,
  checkerNode: WorkflowNode,
  prevMakerNode: WorkflowNode,
  nextRound: number,
  feedback: string,
  verifySummary?: string,
): WorkflowNode {
  const meta = readMetaRecord(workflow.patternMeta);
  const previousRound = nextRound - 1;
  const feedbackText =
    feedback.trim().length > 0
      ? feedback
      : 'The Checker rejected the previous attempt. Address every issue described in the Checker output below.';

  const promptLines: string[] = [
    `You are the Maker for maker_checker round ${nextRound}. The Checker rejected your previous attempt in Checker round ${previousRound}.`,
    '',
    `Review the Checker feedback below and fix all issues raised in Checker round ${previousRound}. Continue from your existing session context, make targeted fixes in the inherited workspace, and do not discard working changes.`,
    '',
    `## Checker Feedback (Round ${previousRound})`,
    feedbackText,
  ];
  if (verifySummary !== undefined && verifySummary.trim().length > 0) {
    promptLines.push('', '## Verification Results', verifySummary);
  }
  promptLines.push('', '## Full Checker Output', `{{deps.${checkerNode.nodeId}.output}}`);

  const makerNode: WorkflowNode = {
    nodeId: `maker_r${nextRound}`,
    title: `Maker (Round ${nextRound})`,
    kind: 'task',
    dependsOn: [checkerNode.nodeId],
    workspaceMode: 'inherit',
    sessionId: prevMakerNode.sessionId,
    priority: 10,
    promptTemplate: promptLines.join('\n'),
    status: 'pending',
    attemptTaskIds: [],
  };
  assignAgentRunConfig(makerNode, readAgentRunConfig(meta.maker));
  return makerNode;
}

export interface BestOfNCandidate {
  id?: string;
  title?: string;
  agentId: string;
  model?: string;
  reasoningEffort?: string;
  permission?: PermissionTier;
  timeoutMs?: number;
  maxRetries?: number;
  fallbackChain?: FallbackTarget[];
}

export interface BestOfNJudge {
  agentId: string;
  model?: string;
  reasoningEffort?: string;
  criteria?: string;
}

export interface BestOfNInput {
  name?: string;
  cwd: string;
  prompt: string;
  candidates: BestOfNCandidate[];
  verifyCommand?: string;
  judge?: BestOfNJudge;
}

const JUDGE_NODE_ID = 'judge';
const ARENA_DECISION_NODE_ID = 'arena_decision';
const ARENA_GATE_PROMPT =
  'Compare all candidate implementations and select a winner via manage_workflow(action="select_winner", winnerNodeId="...").';

export function compileBestOfNNodes(input: BestOfNInput): {
  nodes: WorkflowNode[];
  patternMeta: Record<string, unknown>;
} {
  if (input.candidates.length < 2) {
    throw new Error(
      `best_of_n requires at least 2 candidates, received ${input.candidates.length}.`,
    );
  }

  const candidateNodes: WorkflowNode[] = [];
  const candidateNodeIds: string[] = [];
  const seenNodeIds = new Set<string>();

  input.candidates.forEach((candidate, index) => {
    const rawId = candidate.id?.trim();
    const nodeId = rawId && rawId.length > 0 ? rawId : `cand_${index + 1}`;
    if (seenNodeIds.has(nodeId)) {
      throw new Error(`Duplicate candidate nodeId "${nodeId}" in best_of_n workflow.`);
    }
    if (
      nodeId === ARENA_DECISION_NODE_ID ||
      (input.judge !== undefined && nodeId === JUDGE_NODE_ID)
    ) {
      throw new Error(`Candidate nodeId "${nodeId}" conflicts with a reserved best_of_n node.`);
    }
    seenNodeIds.add(nodeId);
    candidateNodeIds.push(nodeId);

    const node: WorkflowNode = {
      nodeId,
      title: candidate.title ?? `Candidate ${index + 1}`,
      kind: 'task',
      dependsOn: [],
      workspaceMode: 'isolated',
      promptTemplate: input.prompt,
      status: 'pending',
      attemptTaskIds: [],
    };
    assignAgentRunConfig(node, candidate);
    candidateNodes.push(node);
  });

  let judgeNode: WorkflowNode | undefined;
  if (input.judge) {
    const judge = input.judge;
    const criteria = judge.criteria?.trim() || DEFAULT_JUDGE_CRITERIA;
    const candidateSections = candidateNodes.map((node, index) =>
      [
        `### Candidate ${index + 1}: ${node.nodeId}${node.title ? ` — ${node.title}` : ''}`,
        '',
        '#### Output',
        `{{deps.${node.nodeId}.output}}`,
        '',
        '#### Diff Stat',
        `{{deps.${node.nodeId}.diffStat}}`,
      ].join('\n'),
    );
    const judgePrompt = [
      `You are the Judge comparing ${candidateNodes.length} candidate implementations side by side.`,
      'Evaluate each candidate against the task, then provide a side-by-side ranking and a clear recommendation.',
      '',
      ...candidateSections.flatMap((section) => [section, '']),
      '## Evaluation Criteria',
      criteria,
      '',
      '## Required Output',
      'Provide a side-by-side ranking of every candidate from best to worst and clearly recommend a single winner by nodeId with concrete justification.',
    ].join('\n');

    judgeNode = {
      nodeId: JUDGE_NODE_ID,
      title: 'Judge',
      kind: 'task',
      dependsOn: [...candidateNodeIds],
      workspaceMode: 'none',
      permission: 'read-only',
      promptTemplate: judgePrompt,
      agentId: judge.agentId,
      status: 'pending',
      attemptTaskIds: [],
    };
    if (judge.model !== undefined) judgeNode.model = judge.model;
    if (judge.reasoningEffort !== undefined) judgeNode.reasoningEffort = judge.reasoningEffort;
  }

  const arenaNode: WorkflowNode = {
    nodeId: ARENA_DECISION_NODE_ID,
    title: 'Arena Decision',
    kind: 'gate',
    dependsOn: judgeNode ? [judgeNode.nodeId] : [...candidateNodeIds],
    workspaceMode: 'none',
    gatePrompt: ARENA_GATE_PROMPT,
    status: 'pending',
    attemptTaskIds: [],
  };

  const nodes = judgeNode
    ? [...candidateNodes, judgeNode, arenaNode]
    : [...candidateNodes, arenaNode];

  return {
    nodes,
    patternMeta: {
      candidateNodeIds,
      verifyCommand: input.verifyCommand,
      judgeNodeId: judgeNode?.nodeId,
      winnerNodeId: undefined,
    },
  };
}

export interface MapReduceMapAgent {
  agentId?: string;
  model?: string;
  reasoningEffort?: string;
  permission?: PermissionTier;
  workspaceMode?: NodeWorkspaceMode;
  timeoutMs?: number;
  maxRetries?: number;
  fallbackChain?: FallbackTarget[];
}

export interface MapReduceReduceAgent {
  agentId?: string;
  model?: string;
  reasoningEffort?: string;
  permission?: PermissionTier;
  workspaceMode?: 'none' | 'integrate';
  timeoutMs?: number;
  maxRetries?: number;
  fallbackChain?: FallbackTarget[];
}

export interface MapReduceInput {
  name?: string;
  cwd: string;
  items: Array<Record<string, unknown> | string>;
  mapPromptTemplate: string;
  mapAgent?: MapReduceMapAgent;
  reducePromptTemplate?: string;
  reduceAgent?: MapReduceReduceAgent;
}

function sanitizeNodeIdSegment(raw: string): string {
  return raw
    .trim()
    .replace(/[^A-Za-z0-9_-]+/g, '_')
    .replace(/^_+|_+$/g, '');
}

function readStringItemId(item: unknown): string | undefined {
  if (item === null || typeof item !== 'object') return undefined;
  const value = (item as Record<string, unknown>).id;
  return typeof value === 'string' ? value : undefined;
}

export function compileMapReduceNodes(input: MapReduceInput): {
  nodes: WorkflowNode[];
  patternMeta: Record<string, unknown>;
} {
  if (input.items.length < 1) {
    throw new Error('map_reduce requires at least 1 item.');
  }

  const mapNodes: WorkflowNode[] = [];
  const mapNodeIds: string[] = [];
  const usedNodeIds = new Set<string>();

  input.items.forEach((item, index) => {
    const itemId = readStringItemId(item);
    const sanitizedId = itemId !== undefined ? sanitizeNodeIdSegment(itemId) : '';
    const nodeId = sanitizedId.length > 0 ? `map_${sanitizedId}` : `map_${index + 1}`;
    if (usedNodeIds.has(nodeId)) {
      throw new Error(`Duplicate map nodeId "${nodeId}" in map_reduce workflow.`);
    }
    usedNodeIds.add(nodeId);
    mapNodeIds.push(nodeId);

    const mapNode: WorkflowNode = {
      nodeId,
      title: `Map ${index + 1}`,
      kind: 'task',
      dependsOn: [],
      workspaceMode: input.mapAgent?.workspaceMode ?? 'isolated',
      promptTemplate: renderPromptTemplate(input.mapPromptTemplate, { item }),
      status: 'pending',
      attemptTaskIds: [],
    };
    assignAgentRunConfig(mapNode, input.mapAgent);
    mapNodes.push(mapNode);
  });

  const reduceTemplate = input.reducePromptTemplate;
  let reduceNode: WorkflowNode | undefined;
  if (typeof reduceTemplate === 'string' && reduceTemplate.trim().length > 0) {
    const referencesDeps = /\{\{\s*deps\./.test(reduceTemplate);
    let reducePrompt = reduceTemplate;
    if (!referencesDeps) {
      const summaryLines: string[] = [
        '## Map Results',
        'Use the outputs from every map node below to produce the final reduced result.',
        '',
      ];
      for (const mapNode of mapNodes) {
        summaryLines.push(
          `### ${mapNode.nodeId}`,
          'Output:',
          `{{deps.${mapNode.nodeId}.output}}`,
          '',
          'Diff stat:',
          `{{deps.${mapNode.nodeId}.diffStat}}`,
          '',
        );
      }
      reducePrompt = `${reduceTemplate.trimEnd()}\n\n${summaryLines.join('\n').trimEnd()}`;
    }

    reduceNode = {
      nodeId: 'reduce',
      title: 'Reduce',
      kind: 'task',
      dependsOn: [...mapNodeIds],
      workspaceMode: input.reduceAgent?.workspaceMode ?? 'none',
      promptTemplate: reducePrompt,
      status: 'pending',
      attemptTaskIds: [],
    };
    assignAgentRunConfig(reduceNode, input.reduceAgent);
  }

  const nodes = reduceNode ? [...mapNodes, reduceNode] : mapNodes;
  return {
    nodes,
    patternMeta: {
      mapNodeIds,
      reduceNodeId: reduceNode?.nodeId,
      itemCount: input.items.length,
    },
  };
}
