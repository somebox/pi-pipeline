/**
 * Pipeline Extension
 *
 * Effort-scaled multi-agent pipeline. Cheap models (util) do mechanical work;
 * mid-tier (research) does review/debug/docs; high-tier is reserved for
 * planning, judgment, and acceptance.
 *
 * Two modes:
 *   - implementation (default for code changes): high plans, util does,
 *     research reviews, high accepts. The 5-step standard / 7-step deep
 *     templates below.
 *   - research (default for read-only/extraction): parent writes the spec
 *     itself, util partitions by theme, N research subagents fan out in
 *     parallel, research merges. No high-tier calls in surface/standard.
 *     Saves the plan/accept overhead when there is no implementation to
 *     gate.
 *
 * Three effort levels within each mode:
 *   - surface: 1–2 calls total.
 *   - standard: util → research (or high → util → research → high).
 *   - deep: estimator + parallel drafts + merge + accept loop.
 *
 * Three surfaces:
 *   1. Startup banner via session_start + a persistent status line.
 *   2. `pipeline` tool for the LLM — returns a structured plan that the
 *      parent executes with its existing subagent tool.
 *   3. `/pipeline` slash command for explicit user invocation.
 *
 * Cost display: each step shows its cost class ($ / $$ / $$$) so the user
 * can see what they're about to spend before the parent dispatches.
 * Mapping: util = $ (M3-class), research = $$ (glm-5.2-class), high = $$$
 * (sonnet-5-class). The parent can override per-step via the subagent
 * `[model=...]` syntax.
 *
 * Agent identity lives in `agents/{high,research,util}.md` (discovered by
 * pi-subagents). The tier templates that build plans are inlined here as TS
 * strings — see IMPLEMENTATION_TEMPLATES and RESEARCH_TEMPLATES below.
 */

import { Type } from "typebox";
import { StringEnum } from "@earendil-works/pi-ai";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import os from "node:os";
import fs from "node:fs";
import path from "node:path";
import {
	type PipelineParams,
	type PipelineCostReport,
	type Plan,
	type Profile,
	STANDARD_PROFILES,
	buildPlan,
	summarizeCost,
	renderPlan,
	fallbacksFor,
	renderCostReport,
	renderAuditReport,
	renderStepAudit,
	STATIC_STATUS,
	copyToClipboard,
	loadTierModels,
} from "./lib.ts";
import { buildPlanFromRecipe, checkRecipeInputs, declaredInputs, formatInputProblems, validatePlanTargets } from "./recipes.ts";
import { discoverRecipes, findProjectPipelineDirs, resolvePackagePipelineDirs, resolvePackageAgentDirs } from "./discovery.ts";
import {
	loadAgentProfileFromDirs,
	resolveAgentModel,
	outOfScopeModels,
	type ResolvedAgentModel,
	dispatchStep,
	dispatchIterate,
	buildManifestStep,
	recordStepResult,
	loadUnits,
	recordUnitProgress,
	composeTask,
} from "./dispatcher.ts";
import type { StepResult, StepUsage, IterateUnit, PipelineProgress } from "./dispatcher.ts";
import {
	createWorkspace,
	writeManifestShell,
	updateManifestStep,
	finalizeManifest,
	hashRecipe,
	gitHead,
	bootstrapGitignore,
	enforceFullWorkspaceCap,
	listRuns,
	findRun,
	latestIncomplete,
	pruneToReport,
	clearScratch,
	cleanScratchTrees,
	pruneLeftoverCompleted,
	pruneIncompleteToReport,
	cleanAllRuns,
	patchManifest,
	readManifest,
} from "./workspace.ts";
import type { WorkspaceInfo, ManifestStep, Manifest, CheckpointRecord } from "./workspace.ts";
import {
	writeRunReadme,
	writeMetrics,
	writeStepLog,
	writeRootIndex,
	userFacingSummary,
} from "./report.ts";
import { planDelta, recipeHashMismatch, filterUnits, stepId } from "./resume.ts";
import {
	validateResumeDecision,
	applyCheckpointFeedback,
	renderPausedResult,
	renderRejectionResult,
	renderRevisionResult,
} from "./checkpoint.ts";

/* ──────────────────────── discovery helper ────────────────────────
 *
 * Build the discovery options from the live settings.json `packages` field
 * + the standard pi install roots. Used by resolvePlan, /pipeline, and
 * /pipelines so they all see the same recipe set. */
function readConfiguredPackages(settingsDir: string): string[] {
	try {
		const settings = JSON.parse(fs.readFileSync(path.join(settingsDir, "settings.json"), "utf8"));
		return Array.isArray(settings?.packages) ? settings.packages.filter((p: unknown) => typeof p === "string") : [];
	} catch {
		return [];
	}
}

function packageRoots(settingsDir: string) {
	return {
		npmRoot: path.join(settingsDir, "npm", "node_modules"),
		gitRoot: path.join(settingsDir, "git"),
	};
}

function discoverAllRecipes(cwd = process.cwd()) {
	const home = os.homedir();
	const settingsDir = path.join(home, ".pi", "agent");
	const packages = readConfiguredPackages(settingsDir);
	const { npmRoot, gitRoot } = packageRoots(settingsDir);
	return discoverRecipes({
		userDir: path.join(settingsDir, "pipelines"),
		projectDirs: findProjectPipelineDirs(cwd),
		// Pass settingsDir so relative paths in settings (`../../src/foo`)
		// resolve against the settings file's directory, not process.cwd().
		// Without this, the TUI's cwd breaks discovery when it differs
		// from the directory the user edited settings.json from.
		packageDirs: resolvePackagePipelineDirs(packages, npmRoot, gitRoot, settingsDir),
	});
}

function discoverAgentDirs(projectDir: string): string[] {
	const home = os.homedir();
	const settingsDir = path.join(home, ".pi", "agent");
	const packages = readConfiguredPackages(settingsDir);
	const { npmRoot, gitRoot } = packageRoots(settingsDir);
	return [
		path.resolve(projectDir, "agents"),
		path.join(settingsDir, "agents"),
		...resolvePackageAgentDirs(packages, npmRoot, gitRoot, settingsDir),
	];
}

/* ──────────────────────── session-scoped state ────────────────────────
 *
 * Workspace + cost state. The dispatcher populates the manifest inline; cost
 * rollup is rebuilt from the dispatcher's `StepResult`s (not sniffed from
 * `subagent` tool events, which were dead code against the installed
 * runtime). */

let currentWorkspace: WorkspaceInfo | undefined;
let lastRunSteps: Array<{ step: ManifestStep; result: StepResult }> = [];

/* ──────────────────────── plan resolution ────────────────────────
 *
 * Resolve a `pipeline` tool invocation to a Plan. If `pipeline` (a recipe
 * name) is given, load it from the discovered recipes; else fall back to the
 * generic built-in inference path (mode/effort). Returns {plan, name?, error?, blocked?}.
 */
interface ResolvedPlan {
	plan: Plan;
	name?: string;       // recipe name, if a named recipe was used
	error?: string;       // human-readable error when the plan couldn't be built (shown, non-blocking)
	blocked?: string;     // reason the run must not start (missing inputs / unresolved placeholders)
}

function resolvePlan(input: PipelineParams & { pipeline?: string; inputs?: Record<string, string> }): ResolvedPlan {
	if (input.pipeline) {
		const recipes = discoverAllRecipes();
		const recipe = recipes.find((r) => r.name === input.pipeline);
		if (!recipe) {
			return {
				plan: buildPlan(input), // fall back to generic so the tool still returns something
				error: `No pipeline recipe named "${input.pipeline}" was found. Available: ${recipes.map((r) => r.name).join(", ") || "(none)"}. Falling back to the generic pipeline.`,
			};
		}
		const plan = buildPlanFromRecipe({
			raw: recipe.raw,
			nameFallback: recipe.name,
			inputs: input.inputs,
			hints: input.hints,
		});
		const validation = validatePlanTargets(plan);
		const inputProblems = checkRecipeInputs(recipe.raw, input.inputs);
		return {
			plan,
			name: recipe.name,
			error: validation.length > 0 ? validation.join("; ") : undefined,
			blocked: inputProblems ? formatInputProblems(recipe.name, inputProblems) : undefined,
		};
	}
	return { plan: buildPlan(input) }; // generic inference path
}


/* ──────────────────────── tool & command ──────────────────────── */

/* ──────────────────────── helpers ──────────────────────── */

function emptyUsage(): StepUsage {
	return { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0, turns: 0 };
}

/** Short display label for a model id: drop a leading `openrouter/` and the
 *  vendor prefix, keeping the model family (e.g.
 *  `openrouter/z-ai/glm-5.3` → `glm-5.3`, `openrouter/anthropic/claude-sonnet-5`
 *  → `claude-sonnet-5`). Falls back to the raw id for anything unexpected. */
function shortModelLabel(id: string): string {
	let s = id.trim();
	if (s.startsWith("openrouter/")) s = s.slice("openrouter/".length);
	// Drop the vendor segment (e.g. `z-ai/`, `anthropic/`, `qwen/`).
	const slash = s.indexOf("/");
	if (slash >= 0) s = s.slice(slash + 1);
	// Strip a leading `~` (pi's "any auth" marker).
	return s.replace(/^~/, "");
}

/** One-line profiles summary derived from settings.json via loadTierModels(),
 *  e.g. `dev (gpt-5.6-luna), util (qwen3.8-27b), research (gemini-3.7-flash),
 *  high (glm-5.3)`. Recomputed each session start so settings edits show up
 *  without a code change. */
function profilesLine(): string {
	const tiers = loadTierModels();
	return STANDARD_PROFILES.map((p: Profile) => `${p} (${tiers[p] ? shortModelLabel(tiers[p]) : "unset"})`).join(", ");
}

function lastRunReport(): PipelineCostReport {
	if (lastRunSteps.length === 0) {
		return { steps: [] };
	}
	// Use a minimal plan-shaped object; only step count is used downstream.
	const fakePlan: Plan = {
		effort: "standard",
		mode: "research",
		summary: "",
		steps: lastRunSteps.map((s) => ({
			phase: s.step.phase,
			agent: s.step.agent,
			label: s.step.phase,
			task: s.step.phase,
		} as any)),
	};
	return buildCostReport(fakePlan, undefined, lastRunSteps, false);
}

function buildCostReport(
	plan: Plan,
	name: string | undefined,
	steps: Array<{ step: ManifestStep; result: StepResult }>,
	dryRun: boolean,
): PipelineCostReport {
	const stepEntries = steps.map(({ step, result }, i) => ({
		stepIndex: i + 1,
		mode: result.units ? "parallel" : "single",
		agent: step.agent,
		task: step.phase,
		results: [{
			agent: step.agent,
			model: result.model ?? "(unknown)",
			task: step.phase,
			exitCode: result.status === "completed" ? 0 : 1,
			error: result.error,
			usage: {
				input: result.usage.input,
				output: result.usage.output,
				cacheRead: result.usage.cacheRead,
				cacheWrite: result.usage.cacheWrite,
				cost: result.usage.cost,
				turns: result.usage.turns,
			},
			durationMs: result.durationMs,
			toolCount: 0,
			finalOutput: result.text,
			attempts: [],
		}],
	}));
	return {
		planName: name,
		planMode: plan.mode,
		planEffort: plan.effort,
		planStepCount: plan.steps.length,
		planCostShape: summarizeCost(plan),
		dryRun,
		steps: stepEntries,
	};
}

function pipelineDetails(plan: Plan, name: string | undefined, dryRun: boolean) {
	return {
		pipeline: name,
		mode: plan.mode,
		effort: plan.effort,
		stepCount: plan.steps.length,
		agents: plan.steps.reduce(
			(acc, s) => { acc[s.agent] = (acc[s.agent] ?? 0) + 1; return acc; },
			{} as Record<string, number>,
		),
		costShape: summarizeCost(plan),
		dryRun,
	};
}

export default function (pi: ExtensionAPI) {
	// 1. Persistent status indicator + session reset.
pi.on("session_start", (_event, ctx) => {
	lastRunSteps = [];
	currentWorkspace = undefined;
	if (ctx.ui.theme) {
		ctx.ui.setStatus("pipeline", ctx.ui.theme.fg("dim", STATIC_STATUS));
	}
	ctx.ui.notify(
		`Pipeline extension loaded.\n/pipeline <recipe-name> <task> — run a specific recipe (browse with /pipelines).\n/pipeline <task> — generic pipeline, infers mode+effort.\n/pipeline dryrun <task> — show the plan with cost shape, no execution.\n/pipeline-runs — list runs in .pi/pipeline/.\n/pipeline-resume [id] — resume an aborted or failed run.\n/pipeline-clean — prune completed workspaces; --failed / --all.\n/pipeline-costs — cost breakdown of the last run.\n/pipeline-audit — per-step audit (tasks/errors/tool-calls/artifacts).\nProfiles: ${profilesLine()}.`,
		"info",
	);
});

// 1b. Model fallback: inject OpenRouter's native `models` array so the
// server falls through on rate-limits/downtime (see DEFAULT_MODEL_FALLBACKS).
// OpenRouter caps `models` at 3; slice defensively in case a user override
// or future default exceeds the limit.
const OR_MAX_MODELS = 3;
pi.on("before_provider_request", (event) => {
	const payload = event.payload as Record<string, unknown> | undefined;
	if (!payload || typeof payload !== "object") return;
	const model = payload["model"];
	if (typeof model !== "string") return;
	const chain = fallbacksFor(model);
	if (!chain || chain.length === 0) return;
	if (Array.isArray(payload["models"]) && payload["models"].length > 0) return;
	return { ...payload, models: chain.slice(0, OR_MAX_MODELS) };
});

// The dead `subagent`/`Agent` event hooks are removed. The pipeline tool
// now owns dispatch (see Stage D); usage comes from the dispatcher, not
// from event sniffing. Status reporting happens inline in `execute`.

// 2. The `pipeline` tool — the LLM-facing surface.
	pi.registerTool({
		name: "pipeline",
		label: "Pipeline",
		executionMode: "sequential",
		description:
			"Run an effort-scaled multi-agent pipeline. Two ways to pick one: (1) pass `pipeline` with a recipe name to run a specific opinionated process (e.g. 'code-quality', 'verify-source'); (2) omit it to use the generic inferred pipeline (mode: research/implementation, effort: surface/standard/deep). Recipes are user/project/package-defined markdown files; call with { action: 'list' } is NOT supported — use the /pipelines command to browse them. Named recipes execute inside this tool via the owned dispatcher. A checkpoint pauses execution and must be surfaced to the user; do not approve, resume, or manually execute the displayed plan without an explicit user decision. If execution fails, report the error and stop — never hand-execute the returned plan. Use dryRun: true only when you want a plan without dispatching any subagents.",
		parameters: Type.Object({
			pipeline: Type.Optional(
				Type.String({
					description: "Name of a pipeline recipe to run (e.g. 'code-quality', 'verify-source'). Omit to infer a generic pipeline from the task.",
				}),
			),
			task: Type.Optional(
				Type.String({
					description: "The task to perform, in plain language. For a named recipe, the recipe's {{placeholders}} are filled from `inputs`; `task` is only needed for generic (unnamed) pipelines. Defaults to the recipe name when omitted.",
				}),
			),
			inputs: Type.Optional(
				Type.Record(Type.String(), Type.String(), {
					description: "Named inputs for a recipe's {{placeholders}} (e.g. { scope: 'frontend code' }). Required for every input the recipe declares: a run refuses to start while a declared input is missing or empty, or a {{placeholder}} is left unresolved. Extract values from the user's request; ask the user if a value is not given.",
				}),
			),
			effort: Type.Optional(
				StringEnum(["surface", "standard", "deep"] as const, {
					description:
						"Depth of the pipeline. Omit to infer from the task wording.",
				}),
			),
			mode: Type.Optional(
				StringEnum(["research", "implementation"] as const, {
					description:
						"'research' for read-only/extraction tasks (no high-tier calls in surface/standard). 'implementation' for code changes (high plans and accepts). Omit to infer from the task wording.",
				}),
			),
			hints: Type.Optional(
				Type.Array(Type.String(), {
					description:
						"Optional constraints or context to pass into every step (e.g. 'preserve the public API', 'no new deps').",
				}),
			),
			dryRun: Type.Optional(
				Type.Boolean({
					description:
						"If true, return the plan with cost shape but do not execute any subagent calls. Useful for the user to see the bill before dispatching.",
				}),
			),
			review: Type.Optional(
				Type.Boolean({
					description:
						"If true, show an interactive confirmation with the rendered plan before executing a named recipe. Cancelling returns the plan without dispatching.",
				}),
			),
			resume: Type.Optional(
				Type.String({
					description:
						'Run id or unique prefix to resume. Pass "latest" to resume the newest incomplete run in .pi/pipeline/. Recipe and inputs are loaded from the run manifest. Paused (checkpoint) runs are discoverable as incomplete.',
				}),
			),
			checkpoint: Type.Optional(
				Type.String({
					description:
						"Checkpoint token of a paused run (e.g. 'candidate-sprint'). Must match the run's pending checkpoint. Only valid together with resume on a paused run.",
				}),
			),
			checkpointDecision: Type.Optional(
				StringEnum(["approve", "reject", "revise"] as const, {
					description:
						"Decision for a paused run's pending checkpoint: approve (continue, injecting a non-empty checkpointNote as USER CHECKPOINT FEEDBACK), reject (finalize the run, no later steps), or revise (stop the run and start a fresh run of the same recipe with checkpointNote as steering). Only valid together with resume + checkpoint on a paused run.",
				}),
			),
			checkpointNote: Type.Optional(
				Type.String({
					description:
						"Free-form feedback/steering recorded with the checkpoint decision. For approve it is injected into every remaining step as USER CHECKPOINT FEEDBACK; for revise it becomes the steering of the fresh run.",
				}),
			),
		}),

		async execute(_toolCallId, params, signal, onUpdate, ctx) {
			const p = params as PipelineParams & { pipeline?: string; inputs?: Record<string, string>; review?: boolean; resume?: string; checkpoint?: string; checkpointDecision?: string; checkpointNote?: string };
			// The SDK types the tool `signal` as optional; normalize once so the
			// abort wiring is total (the runtime always provides one).
			const sig = signal ?? new AbortController().signal;
			const projectDir = ctx.cwd || process.cwd();
			const wantsReview = p.review === true || (p.hints ?? []).some((h) => /\b(review|confirm|approve|ask)\b/i.test(h));

			let resumeWs: WorkspaceInfo | undefined;
			if (!p.dryRun && p.resume !== undefined) {
				const token = (p.resume ?? "").trim();
				if (!token || token === "latest") {
					resumeWs = latestIncomplete(projectDir) ?? undefined;
					if (!resumeWs) {
						return {
							content: [{ type: "text" as const, text: "No incomplete pipeline run found under `.pi/pipeline/`.\n" }],
							details: pipelineDetails({ effort: "standard", mode: "research", summary: "", steps: [] }, undefined, true),
						};
					}
				} else {
					const found = findRun(projectDir, token);
					if ("error" in found) {
						return {
							content: [{ type: "text" as const, text: `**Error:** ${found.error}\n` }],
							details: pipelineDetails({ effort: "standard", mode: "research", summary: "", steps: [] }, undefined, true),
						};
					}
					resumeWs = found.ws;
				}
				try {
					const man = JSON.parse(fs.readFileSync(resumeWs.manifestPath, "utf-8"));
					if (!p.pipeline) p.pipeline = man.recipe;
					else if (p.pipeline !== man.recipe) {
						return {
							content: [{ type: "text" as const, text: `**Error:** Resume run is recipe "${man.recipe}" but pipeline="${p.pipeline}" was requested.\n` }],
							details: pipelineDetails({ effort: "standard", mode: "research", summary: "", steps: [] }, p.pipeline, true),
						};
					}
					if (!p.inputs && man.inputs) p.inputs = man.inputs;
					if (!p.task && man.task) p.task = man.task;
				} catch (err) {
					const msg = err instanceof Error ? err.message : String(err);
					return {
						content: [{ type: "text" as const, text: `**Error:** Could not read run manifest: ${msg}\n` }],
						details: pipelineDetails({ effort: "standard", mode: "research", summary: "", steps: [] }, undefined, true),
					};
				}
			}

			const resolved = resolvePlan(p);
			let plan = resolved.plan;
			const effectiveTask = p.task ?? (resolved.name ?? "(unnamed)");
			// Missing inputs block every launch path (tool call, /pipeline, resume)
			// before any workspace is created. A dry run only shows the problem.
			if (resolved.blocked && !p.dryRun) {
				const resumeHint = resumeWs ? "\n\nThis run's manifest does not supply them either; start a fresh run with `inputs` instead of resuming." : "";
				return {
					content: [{ type: "text" as const, text: `**Error: pipeline not started.** ${resolved.blocked}${resumeHint}\n` }],
					details: pipelineDetails(plan, resolved.name, true),
				};
			}
			let text = (resolved.blocked ? `**Warning:** ${resolved.blocked}\n\n` : "")
				+ (resolved.error ? `**Note:** ${resolved.error}\n\n` : "")
				+ renderPlan(plan, effectiveTask, p.dryRun ?? false);

			// Surface available recipes so the LLM (and user) can discover them
			// without running /pipelines separately.
			const availableRecipes = discoverAllRecipes();
			if (availableRecipes.length > 0) {
				text += "\n\n**Available recipes:** " + availableRecipes.map((r) => `\`${r.name}\``).join(", ");
				text += " (run with `pipeline=<name>` to use one)";
			}

			// Reset per-op run state
			lastRunSteps = [];

			// Dry run / generic path: return the plan only, no execution, no workspace
			if (p.dryRun || !resolved.name) {
				if (!resolved.name && !p.dryRun) {
					text += "\n\nIf you write intermediate files while executing this generic plan, put them in `.pi/pipeline/scratch/` (wiped by `/pipeline-clean`).";
				}
				return {
					content: [{ type: "text" as const, text }],
					details: pipelineDetails(plan, resolved.name, p.dryRun ?? false),
				};
			}

			if (wantsReview) {
				const ok = await ctx.ui.confirm(
					`Run pipeline ${resolved.name}?`,
					`${text}\n\nConfirm to execute ${plan.steps.length} step(s). Press Esc or choose No to cancel before dispatch.`,
					{ signal },
				);
				if (!ok) {
					text += "\n\n**Cancelled:** Review was declined before dispatch; no pipeline steps were executed.";
					return {
						content: [{ type: "text" as const, text }],
						details: pipelineDetails(plan, resolved.name, true),
					};
				}
			}

			// Named, non-dryRun recipe: create or reopen workspace, dispatch, finalize.
			const recipeFile = availableRecipes.find((r) => r.name === resolved.name);
			const recipeRaw = recipeFile?.raw ?? "";
			if (resumeWs) {
				let man: Manifest;
				try {
					man = readManifest(resumeWs.manifestPath);
				} catch (err) {
					const msg = err instanceof Error ? err.message : String(err);
					return {
						content: [{ type: "text" as const, text: `**Error:** Could not read run manifest: ${msg}\n` }],
						details: pipelineDetails(plan, resolved.name, true),
					};
				}
				// Recipe hash drift remains refused even for paused runs.
				const drift = recipeHashMismatch(man, recipeRaw);
				if (drift) {
					return {
						content: [{ type: "text" as const, text: `**Error:** ${drift}\n` }],
						details: pipelineDetails(plan, resolved.name, true),
					};
				}
				currentWorkspace = resumeWs;
				// Checkpoint decision gate: paused runs require a validated
				// token + decision; reject/revise finalize the run and return.
				const verdict = validateResumeDecision({
					manifest: man,
					plan,
					checkpoint: p.checkpoint,
					decision: p.checkpointDecision,
					note: p.checkpointNote,
				});
				if (verdict.kind === "error") {
					return {
						content: [{ type: "text" as const, text: `**Error:** ${verdict.error}\n` }],
						details: pipelineDetails(plan, resolved.name, true),
					};
				}
				if (verdict.kind === "decision") {
					const record: CheckpointRecord = {
						step_id: stepId(plan.steps[verdict.stepIndex]!),
						decision: verdict.decision,
						decided_at: new Date().toISOString(),
					};
					if (verdict.note) record.note = verdict.note;
					const checkpoints = { ...(man.checkpoints ?? {}), [verdict.token]: record };
					if (verdict.decision === "approve") {
						if (verdict.note) plan = applyCheckpointFeedback(plan, verdict.stepIndex, verdict.note);
						patchManifest(currentWorkspace, { checkpoints, finalized_at: undefined, status: "running" });
					} else {
						// reject / revise: record the decision and finalize the old
						// run without executing later steps.
						patchManifest(currentWorkspace, { checkpoints });
						finalizeManifest(currentWorkspace, "rejected");
						try {
							writeMetrics(currentWorkspace, readManifest(currentWorkspace.manifestPath));
							writeRunReadme(currentWorkspace, plan);
							writeRootIndex(projectDir, listRuns(projectDir));
						} catch { /* best effort */ }
						const body = verdict.decision === "reject"
							? renderRejectionResult(man.run_id, verdict.token, verdict.note)
							: renderRevisionResult(man.run_id, verdict.token, resolved.name!, verdict.note);
						return {
							content: [{ type: "text" as const, text: body + "\n" }],
							details: pipelineDetails(plan, resolved.name, true),
						};
					}
				} else {
					// Ordinary (non-checkpoint) resume of an incomplete run.
					patchManifest(currentWorkspace, { finalized_at: undefined, status: "running" });
				}
			} else {
				try { bootstrapGitignore(projectDir); } catch { /* best effort */ }
				enforceFullWorkspaceCap(projectDir);
				currentWorkspace = createWorkspace(projectDir, resolved.name);
				writeManifestShell(currentWorkspace, resolved.name, projectDir, {
					task: effectiveTask,
					inputs: p.inputs,
					recipeHash: recipeRaw ? hashRecipe(recipeRaw) : undefined,
					gitHead: gitHead(projectDir),
				});
			}

			const resumeDelta = resumeWs ? planDelta(plan, JSON.parse(fs.readFileSync(currentWorkspace.manifestPath, "utf-8")), currentWorkspace) : undefined;

			// Pre-populate manifest with pending step shells on a fresh run.
			const manifestStepIds: string[] = [];
			for (const step of plan.steps) {
				const ms = buildManifestStep(step, currentWorkspace);
				manifestStepIds.push(ms.id);
				if (!resumeWs) updateManifestStep(currentWorkspace, ms);
			}
			writeRunReadme(currentWorkspace, plan);
			writeRootIndex(projectDir, listRuns(projectDir));

			// Set up the dispatch context. The SDK is dynamically imported to
			// keep this module importable in test contexts where the SDK is
			// not resolvable.
			let authStorage: any, modelRegistry: any;
			try {
				const sdk = await import("@earendil-works/pi-coding-agent") as any;
				// The SDK moved from AuthStorage + ModelRegistry.create() to the
				// ModelRuntime + new ModelRegistry(runtime) API. Support both so a
				// package update does not make pipeline execution unavailable.
				if (sdk.AuthStorage?.create && sdk.ModelRegistry?.create) {
					authStorage = sdk.AuthStorage.create();
					modelRegistry = sdk.ModelRegistry.create(authStorage);
				} else if (sdk.ModelRuntime?.create && sdk.ModelRegistry) {
					const agentDir = path.join(os.homedir(), ".pi", "agent");
					const runtime = await sdk.ModelRuntime.create({
						authPath: path.join(agentDir, "auth.json"),
						modelsPath: path.join(agentDir, "models.json"),
					});
					modelRegistry = new sdk.ModelRegistry(runtime);
					authStorage = undefined;
				} else {
					throw new Error("Unsupported pi SDK: no compatible model/auth runtime API");
				}
			} catch (err) {
				const msg = err instanceof Error ? err.message : String(err);
				if (ctx.ui?.setStatus) ctx.ui.setStatus("pipeline", `Pipeline failed before starting · ${msg}`);
				text += `\n\n**PIPELINE EXECUTION FAILED before dispatch:** ${msg}\n\nDo not manually execute the displayed plan or call subagents as a fallback. Fix the pipeline runtime/authentication issue, then retry the pipeline.\n`;
				return { content: [{ type: "text" as const, text }], details: pipelineDetails(plan, resolved.name, false) };
			}

			const agentDirs = discoverAgentDirs(projectDir);

			// Model preflight: resolve every step's model before dispatching
			// anything. An unconfigured agent, a model missing from the registry,
			// or a model outside settings.json `enabledModels` refuses the run
			// rather than falling back to some other model mid-run.
			{
				const problems: string[] = [];
				const resolvedModels: Array<{ agent: string } & ResolvedAgentModel> = [];
				const seenAgents = new Set<string>();
				plan.steps.forEach((step, i) => {
					if (resumeDelta?.[i]?.action === "skip" || seenAgents.has(step.agent)) return;
					seenAgents.add(step.agent);
					const loaded = loadAgentProfileFromDirs(step.agent, agentDirs);
					if (!loaded) return; // reported per step by the dispatch loop
					try {
						resolvedModels.push({ agent: step.agent, ...resolveAgentModel(loaded.profile, modelRegistry) });
					} catch (err) {
						problems.push(err instanceof Error ? err.message : String(err));
					}
				});
				try {
					problems.push(...await outOfScopeModels(resolvedModels, modelRegistry));
				} catch (err) {
					problems.push(`Could not check enabledModels: ${err instanceof Error ? err.message : String(err)}`);
				}
				if (problems.length > 0) {
					const msg = problems.map((p) => `- ${p}`).join("\n");
					try {
						patchManifest(currentWorkspace, { model_errors: problems });
						finalizeManifest(currentWorkspace, "failed");
						writeMetrics(currentWorkspace, readManifest(currentWorkspace.manifestPath));
						writeRunReadme(currentWorkspace, plan);
						writeRootIndex(projectDir, listRuns(projectDir));
					} catch { /* best effort */ }
					if (ctx.ui?.setStatus) ctx.ui.setStatus("pipeline", "Pipeline not started · model check failed");
					text += `\n\n**PIPELINE NOT STARTED: model check failed.**\n${msg}\n\nFix the model settings in ~/.pi/agent/settings.json (\`subagents.agentOverrides\` and \`enabledModels\`), run /reload, and start the pipeline again. Do not run the steps manually or pick a different model yourself.\n`;
					return { content: [{ type: "text" as const, text }], details: pipelineDetails(plan, resolved.name, false) };
				}
				text += "\n\n**Models:** " + resolvedModels
					.map((r) => `${r.agent} → \`${r.modelId}\`${r.thinking ? ` (${r.thinking})` : ""}`)
					.join(", ");
			}

			let aborted = false;
			const abortListener = () => {
				aborted = true;
				if (ctx.ui?.setStatus) ctx.ui.setStatus("pipeline", "Pipeline abort requested — waiting for current step to stop…");
			};
			sig.addEventListener("abort", abortListener, { once: true });

			// Dispatch each step in order. Iterate steps read their unit list
			// from the prior step's output; reduce steps read the collection.
			for (let i = 0; i < plan.steps.length; i++) {
				if (sig.aborted || aborted) {
					text += "\n\n**Aborted:** Pipeline execution was interrupted before the next step started.\n";
					break;
				}
				const step = plan.steps[i]!;
				const stepId = manifestStepIds[i]!;
				const delta = resumeDelta?.[i];
				if (delta?.action === "skip") continue;

				// Update status to running
				const runningMs = buildManifestStep(step, currentWorkspace);
				runningMs.status = "running";
				updateManifestStep(currentWorkspace, runningMs);
				if (ctx.ui?.setStatus) ctx.ui.setStatus("pipeline", `Step ${i + 1}/${plan.steps.length}: ${step.phase} (${step.agent})…`);

				// Load the agent profile for this step's tier. Search project/user/package
				// agent dirs so package recipes remain self-contained when run from a
				// target repo that has no local `agents/` directory.
				const loaded = loadAgentProfileFromDirs(step.agent, agentDirs);
				if (!loaded) {
					const err = `Agent profile not found: ${step.agent} (searched ${agentDirs.join(", ")})`;
					const failed: StepResult = {
						status: "failed",
						text: "",
						error: err,
						usage: emptyUsage(),
						durationMs: 0,
					};
					recordStepResult(currentWorkspace, stepId, failed, step.outputs?.[0]?.name);
					lastRunSteps.push({ step: runningMs, result: failed });
					text += `\n\n**Error:** ${err}\n`;
					break; // abort the run
				}

				// For iterate steps, load the unit list
				let units: IterateUnit[] | undefined;
				if (step.iterate) {
					units = loadUnits(currentWorkspace, step.iterate, projectDir);
					if (delta?.action === "retry-units" && delta.unitKeys) {
						units = filterUnits(units, delta.unitKeys);
					}
					if (units.length === 0) {
						const unitFile = [path.join(currentWorkspace.targetsDir, `${step.iterate}.json`), path.join(projectDir, `${step.iterate}.json`)].find((f) => {
							try { return fs.existsSync(f); } catch { return false; }
						});
						if (unitFile) {
							// A valid but empty unit list: the step has nothing to do.
							const empty: StepResult = { status: "completed", text: "0 units — nothing to do", usage: emptyUsage(), durationMs: 0 };
							recordStepResult(currentWorkspace, stepId, empty, step.outputs?.[0]?.name);
							lastRunSteps.push({ step: runningMs, result: empty });
							writeRunReadme(currentWorkspace, plan);
							text += `\n\nStep ${i + 1}: 0 units (empty \`${step.iterate}\` list) — step completed without dispatch.\n`;
							continue;
						}
						const expected = path.join(currentWorkspace.targetsDir, `${step.iterate}.json`);
						const err = `Iterate step "${step.phase}" references "${step.iterate}" but no unit list was found. Expected ${expected} to contain either { "items": [...] } or a bare array.`;
						const failed: StepResult = { status: "failed", text: "", error: err, usage: emptyUsage(), durationMs: 0 };
						recordStepResult(currentWorkspace, stepId, failed, step.outputs?.[0]?.name);
						lastRunSteps.push({ step: runningMs, result: failed });
						text += `\n\n**Error:** ${err}\n`;
						break;
					}
				}

				// Dispatch (single or iterate)
				let result: StepResult;
				try {
					const startedAt = Date.now();
					let latestProgress: PipelineProgress | undefined;
					const showProgress = (progress: PipelineProgress) => {
						latestProgress = progress;
						const ws = currentWorkspace;
						if ((progress.kind === "unit-complete" || progress.kind === "unit-failed") && progress.unitKey && ws) {
							try {
								recordUnitProgress(ws, stepId, {
									key: progress.unitKey,
									status: progress.kind === "unit-failed" ? "failed" : "completed",
									error: progress.text,
								}, step.outputs?.[0]?.name);
								writeRunReadme(ws, plan);
							} catch { /* live reporting is best effort */ }
						}
						if (progress.kind === "step-text" && progress.text && onUpdate) {
							onUpdate({ content: [{ type: "text" as const, text: `Step ${i + 1}/${plan.steps.length}: ${step.phase}\n\n${progress.text}` }], details: {} });
						}
						if (!ctx.ui?.setStatus) return;
						const elapsed = Math.round((Date.now() - startedAt) / 1000);
						if (progress.total !== undefined) {
							const unit = progress.unitKey ? ` · ${progress.kind === "unit-start" ? "working" : "last"}: ${progress.unitKey}` : "";
							ctx.ui.setStatus("pipeline", `Step ${i + 1}/${plan.steps.length}: ${step.phase} (${step.agent}) · ${progress.completed ?? 0}/${progress.total} done · ${progress.failed ?? 0} failed · ${elapsed}s${unit}`);
						}
					};
					const heartbeat = setInterval(() => {
						if (!ctx.ui?.setStatus) return;
						const elapsed = Math.round((Date.now() - startedAt) / 1000);
						const suffix = latestProgress?.total !== undefined
							? ` · ${latestProgress.completed ?? 0}/${latestProgress.total} done · ${latestProgress.failed ?? 0} failed`
							: "";
						ctx.ui.setStatus("pipeline", `Step ${i + 1}/${plan.steps.length}: ${step.phase} (${step.agent}) · ${elapsed}s${suffix}`);
					}, 1000);
					const opts = {
						projectDir,
						agentsDir: loaded.agentsDir,
						configDir: path.join(os.homedir(), ".pi", "agent"),
						modelRegistry,
						authStorage,
						abortSignal: sig,
						onProgress: showProgress,
					};
					try {
						result = units
							? await dispatchIterate(step, currentWorkspace, loaded.profile, units, opts)
							: await dispatchStep(step, currentWorkspace, loaded.profile, opts);
					} finally {
						clearInterval(heartbeat);
					}
				if (sig.aborted) aborted = true;
				} catch (err) {
					const msg = err instanceof Error ? err.message : String(err);
					result = { status: "failed", text: "", error: msg, usage: emptyUsage(), durationMs: 0 };
				}

				// Update manifest with the real result
				recordStepResult(currentWorkspace, stepId, result, step.outputs?.[0]?.name);
				lastRunSteps.push({ step: runningMs, result });
				try {
					const man = JSON.parse(fs.readFileSync(currentWorkspace.manifestPath, "utf-8"));
					const logged = man.steps?.find((s: ManifestStep) => s.id === stepId) as ManifestStep | undefined;
					if (logged) writeStepLog(currentWorkspace, i + 1, logged, composeTask(step, currentWorkspace), result.text);
				} catch { /* best effort */ }
				writeRunReadme(currentWorkspace, plan);
				if (result.status === "completed") clearScratch(currentWorkspace.scratchRoot);

				// Checkpoint: fires AFTER this step completes. No blocking UI —
				// persist the run as paused and return the resume instructions.
				if (step.checkpoint && result.status === "completed") {
					sig.removeEventListener("abort", abortListener);
					try {
						patchManifest(currentWorkspace, { status: "paused" });
						const man = readManifest(currentWorkspace.manifestPath);
						const cpStep = man.steps?.find((s: ManifestStep) => s.id === stepId) as ManifestStep | undefined;
						const outPaths: string[] = [];
						for (const o of cpStep?.outputs ?? []) {
							outPaths.push(path.isAbsolute(o.path) ? o.path : path.join(currentWorkspace.dir, o.path));
						}
						try { writeMetrics(currentWorkspace, man); } catch { /* best effort */ }
						writeRunReadme(currentWorkspace, plan);
						writeRootIndex(projectDir, listRuns(projectDir));
						if (ctx.ui?.setStatus) ctx.ui.setStatus("pipeline", `Pipeline paused · checkpoint ${step.checkpoint} · awaiting approval`);
						text += "\n\n" + renderPausedResult({
							runId: currentWorkspace.runId,
							token: step.checkpoint,
							runDir: currentWorkspace.dir,
							outputPaths: outPaths,
							readmePath: currentWorkspace.readmePath,
						});
						const costReport = buildCostReport(plan, resolved.name, lastRunSteps, false);
						text += "\n\n### Execution summary\n" + renderCostReport(costReport).lines.join("\n");
					} catch (err) {
						const msg = err instanceof Error ? err.message : String(err);
						text += `\n\n**Paused at checkpoint \`${step.checkpoint}\`** (run ${currentWorkspace.runId}). ` +
							`Resume with resume="${currentWorkspace.runId}", checkpoint="${step.checkpoint}", checkpointDecision="approve" | "reject" | "revise". ${msg}\n`;
					}
					return {
						content: [{ type: "text" as const, text }],
						details: pipelineDetails(plan, resolved.name, false),
					};
				}

				// Stop the run on first failure (mirrors the old "subsequent steps blocked" behavior)
				if (result.status === "failed") {
					if (ctx.ui?.setStatus) ctx.ui.setStatus("pipeline", `Pipeline failed · step ${i + 1}/${plan.steps.length}: ${step.phase}`);
					// Make the reason later steps did not run explicit in the durable
					// run log; only aborts previously marked pending steps blocked.
					for (const sid of manifestStepIds.slice(i + 1)) {
						try {
							const manifest = readManifest(currentWorkspace.manifestPath);
							const pending = manifest.steps.find((s) => s.id === sid);
							if (pending?.status === "pending") {
								pending.status = "blocked";
								updateManifestStep(currentWorkspace, pending);
							}
						} catch { /* best effort */ }
					}
					text += `\n\n**PIPELINE EXECUTION FAILED at step ${i + 1}:** ${result.error ?? "unknown error"}\n\nDo not manually execute the remaining plan or call subagents as a fallback. Resume this run after fixing the dispatcher issue, or start a fresh run.\n`;
					break;
				}
			}

			if (aborted || sig.aborted) {
				for (const sid of manifestStepIds) {
					try {
						const manifest = JSON.parse(fs.readFileSync(currentWorkspace.manifestPath, "utf-8"));
						const ms = manifest.steps?.find((s: ManifestStep) => s.id === sid) as ManifestStep | undefined;
						if (!ms) continue;
						if (ms.status === "running") ms.status = "aborted";
						else if (ms.status === "pending") ms.status = "blocked";
						else continue;
						updateManifestStep(currentWorkspace, ms);
					} catch { /* best effort */ }
				}
			}
			sig.removeEventListener("abort", abortListener);

			let finalized: ReturnType<typeof finalizeManifest> | undefined;
			try {
				finalized = finalizeManifest(currentWorkspace, aborted || sig.aborted ? "aborted" : undefined);
			} catch { /* best effort */ }
			let metrics;
			try { metrics = writeMetrics(currentWorkspace, finalized); } catch { /* best effort */ }
			writeRunReadme(currentWorkspace, plan);
			if (finalized?.status === "completed") {
				try { pruneToReport(currentWorkspace); } catch { /* best effort */ }
			}
			writeRootIndex(projectDir, listRuns(projectDir));
			if (ctx.ui?.setStatus) {
				const finalStatus = finalized?.status ?? (aborted || sig.aborted ? "aborted" : "finished");
				ctx.ui.setStatus("pipeline", `Pipeline ${finalStatus} · ${currentWorkspace.runId}`);
			}

			const costReport = buildCostReport(plan, resolved.name, lastRunSteps, false);
			text += "\n\n### Execution summary\n";
			if (metrics) text += userFacingSummary(currentWorkspace, metrics) + "\n\n";
			text += renderCostReport(costReport).lines.join("\n");

			return {
				content: [{ type: "text" as const, text }],
				details: pipelineDetails(plan, resolved.name, false),
			};
		},
	});

	// 3. Slash command for explicit user invocation.
	pi.registerCommand("pipeline", {
		description:
			"Run a pipeline. Usage: /pipeline <recipe-name> <task>  |  /pipeline [mode] [effort] [dryrun] <task>. Browse recipes with /pipelines.",
		getArgumentCompletions: (prefix) => {
			const fixed = ["research", "implementation", "surface", "standard", "deep", "dryrun"];
			const recipes = discoverAllRecipes().map((r) => r.name);
			const candidates = [...recipes, ...fixed];
			const matches = candidates.filter((c) => c.startsWith(prefix));
			return matches.length > 0
				? matches.map((c) => ({ value: c, label: c }))
				: null;
		},
		handler: async (args, ctx) => {
			const trimmed = args.trim();
			if (!trimmed) {
				ctx.ui.notify(
					"Usage:\n  /pipeline <recipe-name> <task>\n  /pipeline <task>  (generic, infers mode+effort)\n  /pipeline [mode] [effort] [dryrun] <task>\nBrowse: /pipelines",
					"warning",
				);
				return;
			}
			// If the first token is a known recipe name, peel it off and tell the
			// LLM to run that specific recipe with the rest as the task.
			const recipes = discoverAllRecipes();
			const firstTok = trimmed.split(/\s+/, 1)[0]!;
			const rest = trimmed.slice(firstTok.length).trim();
			const recipe = recipes.find((r) => r.name === firstTok);
			if (recipe) {
				const required = declaredInputs(recipe.raw);
				const inputsNote = required.length > 0
					? ` This recipe requires inputs: ${required.map((n) => `\`${n}\``).join(", ")}. Pass them in the tool's \`inputs\` parameter, taking values from the task below; if the task does not give a value, ask the user instead of guessing.`
					: "";
				await pi.sendUserMessage(
					`Use the pipeline tool with pipeline="${recipe.name}" for this task.${inputsNote} The tool owns execution through its dispatcher; do not manually execute returned steps. If it pauses at a checkpoint, present the checkpoint and wait for the user's explicit decision. If it reports an execution failure, stop and report it rather than falling back to subagent calls. Report the run path, status, and cost when it finishes.\n\nTask: ${rest || "(use the recipe defaults)"}`,
				);
				return;
			}
			// Generic path: forward the whole string as the task.
			await pi.sendUserMessage(
				`Use the pipeline tool for this task. The tool owns execution through its dispatcher; do not manually execute returned steps. If it pauses at a checkpoint, present the checkpoint and wait for the user's explicit decision. If it reports an execution failure, stop and report it rather than falling back to subagent calls. Report the run path, status, and cost when it finishes.\n\nTask: ${trimmed}`,
			);
		},
	});

	// 4. `/pipeline-costs` — breakdown of the last pipeline operation.
	// Shows per-step (agent / model / task / tokens / cost / duration) and a
	// per-model rollup, plus totals. Reads the in-memory report accumulated
	// from subagent tool_result events since the last `pipeline` tool call.
	pi.registerCommand("pipeline-costs", {
		description:
			"Show a cost breakdown of the last pipeline operation by step and model (tokens/cost per model and per pipeline step).",
		handler: async (_args, ctx) => {
			const report = lastRunReport();
			const { title, lines } = renderCostReport(report);
			if (ctx?.ui?.select) {
				await ctx.ui.select(title, lines);
			} else if (ctx?.ui?.notify) {
				ctx.ui.notify(lines.join("\n"), "info");
			}
		},
	});

	// 4b. `/pipeline-audit` — per-step audit of the last pipeline operation:
	// the full task each subagent received, resolved model, per-attempt outcomes
	// (with raw errors and a context-overflow flag), tool calls, final output,
	// and artifact paths. Surfaces 429→400 cascades and context-bloat failures.
	pi.registerCommand("pipeline-audit", {
		description:
			"Audit the last pipeline run: per-step task/model/errors/tool-calls/artifacts. Surfaces context-overflow failures.",
		handler: async (_args, ctx) => {
			const report = lastRunReport();
			if (report.steps.length === 0) {
				ctx.ui.notify("No pipeline operation recorded yet.", "warning");
				return;
			}

			// If select TUI isn't available, fall back to simple notification flat-dump.
			if (!ctx.ui.select) {
				const { title, lines } = renderAuditReport(report);
				ctx.ui.notify(lines.join("\n"), "info");
				return;
			}

			// Interactive outer step selector loop.
			while (true) {
				const { title, lines } = renderAuditReport(report);
				const stepOptions = [
					"← Go Back",
					"View Full Flat Audit Report",
					...report.steps.map((s) => `#${s.stepIndex} [${s.agent}] — ${s.task.slice(0, 50).replace(/\r?\n/g, " ").trim()}...`),
				];

				const choice = await ctx.ui.select("Select a step to inspect or copy details:", stepOptions);
				if (!choice || choice === "← Go Back") break;

				if (choice === "View Full Flat Audit Report") {
					await ctx.ui.select(title, lines);
					continue;
				}

				// Resolve the selected step index from choice (e.g. "#2 [dev] ...")
				const match = choice.match(/^#(\d+)\s+\[/);
				if (!match) continue;
				const stepIndex = parseInt(match[1]!, 10);
				const step = report.steps.find((s) => s.stepIndex === stepIndex);
				if (!step) continue;

				// Sub-menu for the selected step: view details or copy files/fields.
				while (true) {
					const { lines: detailLines, paths } = renderStepAudit(step);
					const menuOptions = [
						"← Back to Steps List",
						"View Detailed Text Output",
						...(step.results[0]?.task ? ["Copy: Full Task Prompt"] : []),
						...(step.results[0]?.finalOutput ? ["Copy: Final Text Output"] : []),
						...(paths.input ? ["Copy Path: Input Markdown File"] : []),
						...(paths.output ? ["Copy Path: Output Markdown File"] : []),
						...(paths.session ? ["Copy Path: Session JSONL Log"] : []),
						...(paths.metadata ? ["Copy Path: Metadata JSON Summary"] : []),
					];

					const action = await ctx.ui.select(`Step #${step.stepIndex} Options:`, menuOptions);
					if (!action || action === "← Back to Steps List") break;

					if (action === "View Detailed Text Output") {
						await ctx.ui.select(`Step #${step.stepIndex} Detailed View`, detailLines);
						continue;
					}

					let toCopy: string | undefined;
					let label = "";

					if (action === "Copy: Full Task Prompt") {
						toCopy = step.results[0]?.task;
						label = "Task Prompt";
					} else if (action === "Copy: Final Text Output") {
						toCopy = step.results[0]?.finalOutput;
						label = "Final Output";
					} else if (action === "Copy Path: Input Markdown File") {
						toCopy = paths.input;
						label = "Input Path";
					} else if (action === "Copy Path: Output Markdown File") {
						toCopy = paths.output;
						label = "Output Path";
					} else if (action === "Copy Path: Session JSONL Log") {
						toCopy = paths.session;
						label = "Session Log Path";
					} else if (action === "Copy Path: Metadata JSON Summary") {
						toCopy = paths.metadata;
						label = "Metadata Path";
					}

					if (toCopy !== undefined) {
						const ok = copyToClipboard(toCopy);
						if (ok) {
							ctx.ui.notify(`Copied ${label} to clipboard!`, "info");
						} else {
							ctx.ui.notify(`Failed to write ${label} to clipboard.`, "error");
						}
					}
				}
			}
		},
	});

	// 5. `/pipelines` — list available pipelines (interim text command until
	// the list TUI ships in Phase 3). Lists recipes (user/project/package) plus
	// the built-in generic path.
	pi.registerCommand("pipelines", {
		description:
			"List available pipeline recipes and built-in pipelines.",
		handler: async (_args, ctx) => {
			const recipes = discoverAllRecipes();
			const lines: string[] = [];
			if (recipes.length > 0) {
				lines.push("── Recipes ──");
				for (const r of recipes) {
					const plan = buildPlanFromRecipe({ raw: r.raw, nameFallback: r.name });
					const shape = summarizeCost(plan);
					const src = r.source === "user" ? "~" : r.source === "project" ? "." : "pkg";
					lines.push(`${r.name} [${src}] — ${plan.steps.length} steps · ${shape}${r.description ? ` · ${r.description}` : ""}`);
				}
			} else {
				lines.push("── Recipes ──");
				lines.push("(none yet. Add one to ~/.pi/agent/pipelines/ or .pi/pipelines/)");
			}
			lines.push("");
			lines.push("── Built-in ──");
			lines.push("generic [impl/research × surface/standard/deep] — infer mode+effort from the task (the /pipeline <task> path)");
			lines.push("");
			lines.push("Run a pipeline with: /pipeline <name> <task>  or  /pipeline <task>");
			if (ctx?.ui?.select) {
				await ctx.ui.select("Pipelines", lines);
			} else if (ctx?.ui?.notify) {
				ctx.ui.notify(lines.join("\n"), "info");
			}
		},
	});

	pi.registerCommand("pipeline-runs", {
		description: "List pipeline runs in .pi/pipeline/ (newest first).",
		handler: async (_args, ctx) => {
			const cwd = ctx.cwd || process.cwd();
			const runs = listRuns(cwd);
			const lines = runs.length === 0
				? ["No runs in .pi/pipeline/ yet."]
				: runs.map((r) => {
					const st = r.status ?? (r.pruned ? "completed" : "running");
					const cost = r.cost != null ? ` · $${r.cost.toFixed(4)}` : "";
					return `${r.runId}  ${st}  ${r.recipe ?? "?"}${cost}`;
				});
			if (ctx?.ui?.select) await ctx.ui.select("Pipeline runs", lines);
			else ctx.ui.notify(lines.join("\n"), "info");
		},
	});

	pi.registerCommand("pipeline-resume", {
		description: "Resume the newest incomplete run, or /pipeline-resume <run-id>.",
		handler: async (args, ctx) => {
			const id = args.trim();
			await pi.sendUserMessage(
				id
					? `Use the pipeline tool with resume="${id}". Do not start a new run. Report the run path, status, and totals when it finishes.`
					: `Use the pipeline tool with resume="latest" to resume the newest incomplete run in .pi/pipeline/. Do not start a new run. Report the run path, status, and totals when it finishes.`,
			);
		},
	});

	pi.registerCommand("pipeline-clean", {
		description: "Prune completed run workspaces to README+metrics. --failed also prunes incomplete runs; --all deletes .pi/pipeline/.",
		handler: async (args, ctx) => {
			const cwd = ctx.cwd || process.cwd();
			const tokens = args.trim().split(/\s+/).filter(Boolean);
			const all = tokens.includes("--all");
			const failed = tokens.includes("--failed");
			let msg: string;
			if (all) {
				cleanAllRuns(cwd);
				writeRootIndex(cwd, []);
				msg = "Deleted .pi/pipeline/. It will be recreated on the next run.";
			} else {
				const nDone = pruneLeftoverCompleted(cwd);
				const nFail = failed ? pruneIncompleteToReport(cwd) : 0;
				cleanScratchTrees(cwd);
				writeRootIndex(cwd, listRuns(cwd));
				msg = failed
					? `Pruned ${nDone} completed and ${nFail} incomplete run(s) to README+metrics; scratch cleared.`
					: `Pruned ${nDone} completed run(s) to README+metrics; scratch cleared. Pass --failed to also collapse aborted/failed runs.`;
			}
			ctx.ui.notify(msg, "info");
		},
	});
}
