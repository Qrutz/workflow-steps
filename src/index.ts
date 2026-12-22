/**
 * workflow-steps: static step diagrams for Temporal TypeScript workflows.
 *
 * This entry is pure: no file system, no process. `workflow-steps/node` adds the file
 * system host and project discovery; `workflow-steps/summary` is the tiny runtime helper
 * that is safe to import from workflow code.
 */

export { analyseProject, analyseSource, GENERATOR } from "./analyse.js";
export type { AnalyseOptions, Host } from "./analyse.js";
export { IR_VERSION } from "./ir.js";
export type { Diagnostic, Edge, Handler, LabelSource, Loc, NodeKind, Region, RegionKind, Site, StepNode, StepsIR, Unknown, UnknownCode, Workflow } from "./ir.js";
export { matchPath } from "./config.js";
export type { ArmsSpec, CallInfo, ChainSegment, LabelSpec, RuleHelpers, RuleMatch, StepOverride, StepRule, StepsConfig } from "./config.js";
export { toMermaid, toJSON, mermaidText } from "./mermaid.js";
export type { MermaidOptions } from "./mermaid.js";
export { overlay } from "./overlay.js";
export type { History, HistoryEvent, NodeRun, NodeStatus, OverlayOptions, OverlayResult, UnmatchedEvent } from "./overlay.js";
export { diffIR, formatDiff, replayNote, DIFF_MARKER, GITHUB_COMMENT_LIMIT } from "./diff.js";
export type { Change, ChangeType, ContainerRef, FieldChange, FormatDiffOptions, IRDiff, ItemRef, Place, WorkflowDiff } from "./diff.js";
export { toDiffMermaid } from "./diff-mermaid.js";
export type { DiffMermaidOptions } from "./diff-mermaid.js";
export { check } from "./check.js";
export type { CheckFinding, CheckOptions, CheckResult } from "./check.js";
export { withStepSummary } from "./summary.js";
export { cap, clip, durationText, kebab, parseDuration, plural, verbNoun, words } from "./text.js";
