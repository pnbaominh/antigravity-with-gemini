import { z } from "zod";
import path from "node:path";
import type { GeminiGenerationClient } from "../gemini/client-interface.js";
import { GeminiPlanner } from "../gemini/planner.js";
import { GeminiReviewer } from "../gemini/reviewer.js";
import { WorkspaceManager } from "../workspace/manager.js";
import { getGitDiff, getGitStatus } from "../workspace/git.js";
import { getExecutionSummary, getTestStatus } from "../execution/output.js";
import { PlanHistoryStore } from "../gemini/history.js";
import { DEFAULT_GEMINI_MODELS } from "../config/constants.js";
import { RulesEngine } from "../governance/rules-engine.js";
import { DynamicModelRegistry } from "../gemini/model-registry.js";
import { AgencyDiscoveryEngine } from "../gemini/agency-discovery.js";

export function registerThinkingTools(
  server: any,
  workspaceRoot: string,
  geminiClient: GeminiGenerationClient
) {
  const planner = new GeminiPlanner(geminiClient);
  const reviewer = new GeminiReviewer(geminiClient);
  const workspaceManager = new WorkspaceManager(workspaceRoot);
  const historyStore = new PlanHistoryStore(workspaceRoot);
  const discoveryEngine = new AgencyDiscoveryEngine(geminiClient);

  server.tool(
    "gemini_plan",
    "Request Gemini Deep Thinking to analyze a task and generate a structured, phased implementation plan. By default, returns a zero-token pointer ticket (<50 tokens) to protect Antigravity's context limit.",
    {
      task: z.string().describe("The user task or feature description to plan for"),
      workspacePath: z
        .string()
        .optional()
        .describe("Target workspace root directory. If omitted, uses current workspace."),
      additionalContext: z
        .string()
        .optional()
        .describe("Additional architectural guidelines, technical constraints, or preferences"),
      returnMode: z
        .enum(["pointer", "compact", "full"])
        .optional()
        .describe("Return format: 'pointer' (<50 tokens ticket, default for zero context bloat), 'compact' (~75% reduction checklist), or 'full'"),
      model: z
        .string()
        .optional()
        .describe("Gemini model to use (default: '4 Argon', or '3.8 Flash', '3.1 Pro', '3.5 Flash-Lite')"),
      continueConversation: z
        .boolean()
        .optional()
        .describe("If true, continue in active Gemini Web conversation thread without creating a new chat session"),
      compact: z
        .boolean()
        .optional()
        .describe("Legacy option: if true, returns compact checklist; if false, returns full spec"),
    },
    async ({
      task,
      workspacePath,
      additionalContext,
      returnMode,
      compact,
      model,
      continueConversation,
    }: {
      task: string;
      workspacePath?: string;
      additionalContext?: string;
      returnMode?: "pointer" | "compact" | "full";
      compact?: boolean;
      model?: string;
      continueConversation?: boolean;
    }) => {
      try {
        const targetRoot = workspacePath ? path.resolve(workspacePath) : workspaceRoot;
        const targetWorkspace = workspacePath ? new WorkspaceManager(targetRoot) : workspaceManager;
        const targetHistory = workspacePath ? new PlanHistoryStore(targetRoot) : historyStore;

        const info = targetWorkspace.getInfo();
        const gitStatus = getGitStatus(targetRoot);
        const workspaceSummary = `Project: ${info.name}, Branch: ${info.branch || "unknown"}, Package Manager: ${info.packageManager}, Frameworks: ${info.frameworks.join(", ") || "none"}`;

        const targetModel = model || process.env.GEMINI_MODEL || "4 Argon";
        const plan = await planner.createPlan({
          task,
          workspaceSummary,
          gitStatus: gitStatus.summary,
          additionalContext,
          workspaceRoot: targetRoot,
          model: targetModel,
          continueConversation,
          maxDurationMs: 145_000,
        });

        const stored = targetHistory.savePlan({
          task,
          source: "mcp",
          model: targetModel,
          title: plan.title,
          summary: plan.summary,
          phases: plan.phases,
          rawMarkdown: plan.rawMarkdown,
          compactMarkdown: plan.compactMarkdown,
          draftMarkdown: plan.draftMarkdown,
          reviewScore: plan.audit?.score,
          reviewVerdict: plan.audit?.verdict,
          reviewCritique: plan.audit?.critique,
          identifiedIssues: plan.audit?.identifiedIssues,
          improvementsApplied: plan.audit?.improvementsApplied,
          tokenReductionPercent: plan.tokenReductionPercent,
          additionalContext,
        });

        const selectedMode = returnMode || (compact === false ? "full" : compact === true ? "compact" : "pointer");

        let text: string;
        if (selectedMode === "full") {
          text = plan.rawMarkdown;
        } else if (selectedMode === "compact") {
          text = `${plan.compactMarkdown}\n\n> 🛡️ *Quality Audit Score:* ${plan.audit?.score || 95}/100 | *Token Savings:* ~${plan.tokenReductionPercent}%\n> 📁 *Full Specification File:* [${stored.id}.md](file:///${stored.artifactPath ? stored.artifactPath.replace(/\\/g, "/") : ""})`;
        } else {
          // Zero-token pointer ticket (< 50 tokens)
          text = planner.generatePointerTicket({
            planId: stored.id,
            title: plan.title,
            artifactPath: stored.artifactPath || "",
            totalPhases: plan.phases.length,
            auditScore: plan.audit?.score,
            auditVerdict: plan.audit?.verdict,
            governanceValid: plan.governance?.valid,
            violationsCount: plan.governance?.violations.length,
            haltRequired: plan.governance?.haltRequired,
          });
        }

        return {
          content: [
            {
              type: "text",
              text,
            },
          ],
        };
      } catch (error: any) {
        return {
          isError: true,
          content: [
            {
              type: "text",
              text: `Gemini planning failed: ${error?.message || String(error)}\n\n[G2A Architecture Notice]: G2A operates exclusively via local Gemini Web (zero Google AI Studio API keys, zero 20 req/day quota). Antigravity MUST NOT attempt to self-plan or synthesize implementation_plan.md itself. Please ensure Gemini Web login via 'g2a login-web' or retry with 'g2a plan "<task>"'.`,
            },
          ],
        };
      }
    }
  );

  server.tool(
    "gemini_get_phase",
    "Fetch a specific phase from the active plan on-demand (Just-In-Time Phase Delivery). Uses minimal tokens (~80 tokens) to keep Antigravity context clean.",
    {
      phaseIndex: z.number().int().min(1).describe("The 1-based index of the phase to retrieve (e.g. 1, 2, 3)"),
      planId: z.string().optional().describe("Optional specific plan ID. If omitted, uses the active plan."),
      workspacePath: z
        .string()
        .optional()
        .describe("Target workspace root directory. If omitted, uses current workspace."),
    },
    async ({ phaseIndex, planId, workspacePath }: { phaseIndex: number; planId?: string; workspacePath?: string }) => {
      try {
        const targetHistory = workspacePath ? new PlanHistoryStore(path.resolve(workspacePath)) : historyStore;
        const plan = planId ? targetHistory.getPlanById(planId) : targetHistory.getActivePlan();
        if (!plan) {
          return {
            content: [
              {
                type: "text",
                text: "No active plan found. Please generate a plan first using gemini_plan.",
              },
            ],
          };
        }

        const phase = planner.extractPhase(plan.rawMarkdown, phaseIndex);
        if (!phase) {
          return {
            content: [
              {
                type: "text",
                text: `Phase ${phaseIndex} not found in plan "${plan.title}". Total phases available: ${plan.phases.length}.`,
              },
            ],
          };
        }

        return {
          content: [
            {
              type: "text",
              text: `# Plan: ${plan.title} (Phase ${phase.phaseIndex} of ${phase.totalPhases})\n\n${phase.markdown}\n\n> 💡 *When Phase ${phase.phaseIndex} is completed, fetch Phase ${phase.phaseIndex + 1} with \`gemini_get_phase({ phaseIndex: ${phase.phaseIndex + 1} })\`.*`,
            },
          ],
        };
      } catch (error: any) {
        return {
          isError: true,
          content: [
            {
              type: "text",
              text: `Failed to fetch phase: ${error?.message || String(error)}`,
            },
          ],
        };
      }
    }
  );

  server.tool(
    "gemini_active_plan",
    "Inspect the current active plan metadata, audit score, phases list, and disk artifact path with near-zero Antigravity token usage.",
    {
      mode: z
        .enum(["ticket", "summary", "full"])
        .optional()
        .describe("Return mode: 'ticket' (<50 tokens), 'summary' (~200 tokens), or 'full'"),
      workspacePath: z
        .string()
        .optional()
        .describe("Target workspace root directory. If omitted, uses current workspace."),
    },
    async ({ mode = "ticket", workspacePath }: { mode?: "ticket" | "summary" | "full"; workspacePath?: string }) => {
      try {
        const targetHistory = workspacePath ? new PlanHistoryStore(path.resolve(workspacePath)) : historyStore;
        const plan = targetHistory.getActivePlan();
        if (!plan) {
          return {
            content: [
              {
                type: "text",
                text: "No active plan found in workspace. Run gemini_plan to create one.",
              },
            ],
          };
        }

        if (mode === "full") {
          return {
            content: [{ type: "text", text: plan.rawMarkdown }],
          };
        }

        if (mode === "summary") {
          const phasesSummary = plan.phases
            .map((p, idx) => `Phase ${idx + 1}: ${p.phase} (${p.tasks.length} tasks)`)
            .join("\n- ");
          const text = `# Active Plan: ${plan.title}\n- Audit Score: ${plan.reviewScore ?? 90}/100\n- Artifact: [${plan.id}.md](file:///${plan.artifactPath?.replace(/\\/g, "/")})\n- Total Phases: ${plan.phases.length}\n- ${phasesSummary}`;
          return {
            content: [{ type: "text", text }],
          };
        }

        const ticket = planner.generatePointerTicket({
          planId: plan.id,
          title: plan.title,
          artifactPath: plan.artifactPath || "",
          totalPhases: plan.phases.length,
          auditScore: plan.reviewScore,
          auditVerdict: plan.reviewVerdict,
        });
        return {
          content: [{ type: "text", text: ticket }],
        };
      } catch (error: any) {
        return {
          isError: true,
          content: [
            {
              type: "text",
              text: `Failed to retrieve active plan: ${error?.message || String(error)}`,
            },
          ],
        };
      }
    }
  );

  server.tool(
    "gemini_review",
    "Request Gemini to perform an adversarial code review of the current git diff and test results against quality, security, and regression checklists.",
    {
      taskDescription: z.string().describe("Description of what this change was intended to accomplish"),
      file: z.string().optional().describe("Optional specific file to restrict the diff review to"),
      workspacePath: z
        .string()
        .optional()
        .describe("Target workspace root directory. If omitted, uses current workspace."),
      model: z
        .string()
        .optional()
        .describe("Gemini model to use (default: '4 Argon', or '3.8 Flash', '3.1 Pro', '3.5 Flash-Lite')"),
    },
    async ({
      taskDescription,
      file,
      workspacePath,
      model,
    }: {
      taskDescription: string;
      file?: string;
      workspacePath?: string;
      model?: string;
    }) => {
      try {
        const targetRoot = workspacePath ? path.resolve(workspacePath) : workspaceRoot;
        const diff = getGitDiff(targetRoot, { file });
        const testStatus = getTestStatus(targetRoot);
        const executionSummary = getExecutionSummary(targetRoot);

        if (!diff || diff === "(No diff)") {
          return {
            content: [
              {
                type: "text",
                text: "No git diff detected to review. Make sure your changes are modified in the workspace.",
              },
            ],
          };
        }

        const targetModel = model || process.env.GEMINI_MODEL || "4 Argon";
        const review = await reviewer.reviewDiff({
          gitDiff: diff,
          testStatus,
          taskDescription,
          executionSummary,
          model: targetModel,
        });

        return {
          content: [
            {
              type: "text",
              text: review.rawMarkdown,
            },
          ],
        };
      } catch (error: any) {
        return {
          isError: true,
          content: [
            {
              type: "text",
              text: `Gemini review failed: ${error?.message || String(error)}`,
            },
          ],
        };
      }
    }
  );

  server.tool(
    "gemini_think",
    "Ask Google Gemini Thinking model to reason deeply about a difficult bug, architectural design question, or system tradeoff.",
    {
      question: z.string().describe("The complex question, bug symptom, or architectural tradeoff to think about"),
      context: z.string().optional().describe("Relevant context, error logs, or code snippets"),
      thinkingBudget: z
        .number()
        .optional()
        .default(8192)
        .describe("Reasoning token budget (default 8192)"),
      model: z
        .string()
        .optional()
        .describe("Gemini model to use (default: '4 Argon', or '3.8 Flash', '3.1 Pro', '3.5 Flash-Lite')"),
    },
    async ({
      question,
      context,
      thinkingBudget,
      model,
    }: {
      question: string;
      context?: string;
      thinkingBudget?: number;
      model?: string;
    }) => {
      try {
        const prompt = `${question}\n\n${context ? `Context:\n${context}` : ""}`;
        const targetModel = model || process.env.GEMINI_MODEL || "4 Argon";
        const response = await geminiClient.generate(prompt, {
          thinkingBudget: thinkingBudget || 8192,
          model: targetModel,
          segmentedMode: "chat",
          timeoutMs: 145_000,
        });

        return {
          content: [
            {
              type: "text",
              text: response.text,
            },
          ],
        };
      } catch (error: any) {
        return {
          isError: true,
          content: [
            {
              type: "text",
              text: `Gemini thinking failed: ${error?.message || String(error)}`,
            },
          ],
        };
      }
    }
  );

  server.tool(
    "gemini_validate_plan",
    "Validate an implementation plan against the RULES.MD technical governance framework (Non-Goals >= 3, AS-IS Evidence, Single DRI, PERT math, RAID log, Halt-on-Unknown).",
    {
      planMarkdown: z
        .string()
        .optional()
        .describe("Markdown text of the plan to validate. If omitted, validates the active workspace plan."),
      planId: z
        .string()
        .optional()
        .describe("Optional specific plan ID to validate from workspace history."),
      workspacePath: z
        .string()
        .optional()
        .describe("Target workspace root directory. If omitted, uses current workspace."),
    },
    async ({ planMarkdown, planId, workspacePath }: { planMarkdown?: string; planId?: string; workspacePath?: string }) => {
      try {
        const targetRoot = workspacePath ? path.resolve(workspacePath) : workspaceRoot;
        const targetHistory = workspacePath ? new PlanHistoryStore(targetRoot) : historyStore;

        let markdownToValidate = planMarkdown;
        if (!markdownToValidate) {
          const plan = planId ? targetHistory.getPlanById(planId) : targetHistory.getActivePlan();
          if (!plan) {
            return {
              content: [
                {
                  type: "text",
                  text: "No active plan found to validate. Please provide `planMarkdown` or run `gemini_plan` first.",
                },
              ],
            };
          }
          markdownToValidate = plan.rawMarkdown;
        }

        const result = RulesEngine.validateMarkdownPlan(markdownToValidate, targetRoot);

        const statusText = result.haltRequired
          ? "🛑 HALT ON UNKNOWN REQUIRED"
          : result.valid
          ? "✅ RULES.MD COMPLIANT"
          : "⚠️ GOVERNANCE VIOLATIONS DETECTED";

        const lines: string[] = [
          `# Plan Governance Validation Report: ${statusText}`,
          `- **Validation Result:** ${result.valid ? "PASSED (100% Invariants Satisfied)" : "FAILED"}`,
          `- **Halt-on-Unknown Status:** ${result.haltRequired ? "HALT REQUIRED (Clarification needed before code generation)" : "CLEAR"}`,
          `- **Violations Count:** ${result.violations.length}`,
        ];

        if (result.violations.length > 0) {
          lines.push(``, `## Violations to Correct:`);
          for (const v of result.violations) {
            lines.push(`- ❌ ${v}`);
          }
        } else {
          lines.push(``, `> All RULES.MD invariant axioms (AS-IS Grounding, Non-Goals >= 3, Single DRI, PERT math, RAID log) verified successfully.`);
        }

        return {
          content: [
            {
              type: "text",
              text: lines.join("\n"),
            },
          ],
        };
      } catch (error: any) {
        return {
          isError: true,
          content: [
            {
              type: "text",
              text: `Plan validation failed: ${error?.message || String(error)}`,
            },
          ],
        };
      }
    }
  );

  server.tool(
    "gemini_calculate_pert",
    "Calculate statistical PERT estimate (Expected Hours E and Standard Deviation Sigma) using formula E = (O + 4M + P) / 6 and Sigma = (P - O) / 6.",
    {
      optimistic: z.number().min(0).describe("Optimistic duration in hours (O)"),
      mostLikely: z.number().min(0).describe("Most likely duration in hours (M)"),
      pessimistic: z.number().min(0).describe("Pessimistic duration in hours (P)"),
    },
    async ({
      optimistic,
      mostLikely,
      pessimistic,
    }: {
      optimistic: number;
      mostLikely: number;
      pessimistic: number;
    }) => {
      try {
        const estimate = RulesEngine.calculatePERT(optimistic, mostLikely, pessimistic);
        const low68 = Math.max(0, Number((estimate.expectedHours - estimate.sigmaHours).toFixed(2)));
        const high68 = Number((estimate.expectedHours + estimate.sigmaHours).toFixed(2));
        const low95 = Math.max(0, Number((estimate.expectedHours - 2 * estimate.sigmaHours).toFixed(2)));
        const high95 = Number((estimate.expectedHours + 2 * estimate.sigmaHours).toFixed(2));

        const text = [
          `# PERT Statistical Estimate`,
          `- **Optimistic (O):** ${estimate.optimisticHours}h`,
          `- **Most Likely (M):** ${estimate.mostLikelyHours}h`,
          `- **Pessimistic (P):** ${estimate.pessimisticHours}h`,
          `- **Expected Duration (E):** **${estimate.expectedHours} hours** (Formula: \`(O + 4M + P) / 6\`)`,
          `- **Standard Deviation (σ):** **${estimate.sigmaHours} hours** (Formula: \`(P - O) / 6\`)`,
          `- **68% Confidence Interval (1σ):** [${low68}h, ${high68}h]`,
          `- **95% Confidence Interval (2σ):** [${low95}h, ${high95}h]`,
          `- **8/80 Rule Compliance:** ${estimate.expectedHours >= 0.5 && estimate.expectedHours <= 80 ? "Compliant ✓" : "Out of bounds (must be 0.5h - 80h) ⚠️"}`,
        ].join("\n");

        return {
          content: [
            {
              type: "text",
              text,
            },
          ],
        };
      } catch (error: any) {
        return {
          isError: true,
          content: [
            {
              type: "text",
              text: `PERT calculation failed: ${error?.message || String(error)}`,
            },
          ],
        };
      }
    }
  );

  server.tool(
    "gemini_list_models",
    "List all discovered modern Gemini models (> 3.0), their tiers, and cooldown/throttle status. Confirms all legacy models <= 3.0 are discarded.",
    {},
    async () => {
      try {
        const registry = DynamicModelRegistry.getInstance();
        const rawClient = (geminiClient as any).getRawClient ? (geminiClient as any).getRawClient() : undefined;
        const cache = registry.loadCache() || await registry.discoverModels(rawClient);

        const lines: string[] = [
          `# Gemini Modern Models Registry (Strictly > 3.0)`,
          `- **Discovered At:** ${cache.discoveredAt}`,
          `- **Minimum Version Enforced:** > 3.0 (Discarded: 3.0, 2.5, 2.0, 1.5)`,
          ``,
          `### Active Modern Models:`,
        ];

        for (const m of cache.models) {
          const isThrottled = registry.isThrottled(m.id);
          const status = isThrottled ? "⏳ Throttled (429 Cooldown)" : "✅ Active";
          lines.push(`- **${m.id}** (v${m.version}, Tier: ${m.tier}) — ${status}`);
        }

        if (cache.discardedLegacyModels.length > 0) {
          lines.push(``, `### Discarded Legacy / Specialized Models (<= 3.0 or non-text):`);
          for (const d of cache.discardedLegacyModels.slice(0, 10)) {
            lines.push(`- 🚫 ${d}`);
          }
          if (cache.discardedLegacyModels.length > 10) {
            lines.push(`- ...and ${cache.discardedLegacyModels.length - 10} more`);
          }
        }

        return {
          content: [
            {
              type: "text",
              text: lines.join("\n"),
            },
          ],
        };
      } catch (error: any) {
        return {
          isError: true,
          content: [
            {
              type: "text",
              text: `Failed to list models: ${error?.message || String(error)}`,
            },
          ],
        };
      }
    }
  );

  server.tool(
    "gemini_refresh_models",
    "Force a live auto-discovery refresh from Google GenAI API to discover newly released models and update the local registry.",
    {},
    async () => {
      try {
        const registry = DynamicModelRegistry.getInstance();
        const rawClient = (geminiClient as any).getRawClient ? (geminiClient as any).getRawClient() : null;
        if (!rawClient) {
          return {
            content: [
              {
                type: "text",
                text: "Gemini API client not configured with API key. Cannot fetch live models from Google.",
              },
            ],
          };
        }

        const refreshed = await registry.discoverModels(rawClient, true);
        const supportedList = refreshed.models.map((m) => `${m.id} (v${m.version})`).join(", ");

        return {
          content: [
            {
              type: "text",
              text: `✅ Successfully refreshed Gemini Model Registry from Google GenAI API!\n\n- **Discovered Modern Models (> 3.0):** ${supportedList}\n- **Discarded Legacy Models (<= 3.0):** ${refreshed.discardedLegacyModels.length} models filtered out.`,
            },
          ],
        };
      } catch (error: any) {
        return {
          isError: true,
          content: [
            {
              type: "text",
              text: `Model discovery refresh failed: ${error?.message || String(error)}`,
            },
          ],
        };
      }
    }
  );

  server.tool(
    "gemini_agency_questions",
    "Formulate structured discovery, architectural scoping, and reality-checking questions for a task using the msitarzewski/agency-agents methodology.",
    {
      task: z.string().describe("The user task, feature request, or problem statement to scope"),
      persona: z
        .enum(["architect", "reality-checker", "product-coach", "security-auditor"])
        .optional()
        .describe("The Agency-Agents persona style (default: 'architect')"),
      workspacePath: z
        .string()
        .optional()
        .describe("Target workspace root directory. If omitted, uses current workspace."),
      language: z
        .enum(["vi", "en"])
        .optional()
        .describe("Language for the discovery questions ('vi' or 'en')"),
      model: z
        .string()
        .optional()
        .describe("Gemini model to use (default: '4 Argon')"),
    },
    async ({
      task,
      persona,
      workspacePath,
      language,
      model,
    }: {
      task: string;
      persona?: "architect" | "reality-checker" | "product-coach" | "security-auditor";
      workspacePath?: string;
      language?: "vi" | "en";
      model?: string;
    }) => {
      try {
        const targetRoot = workspacePath ? path.resolve(workspacePath) : workspaceRoot;
        const targetWorkspace = workspacePath ? new WorkspaceManager(targetRoot) : workspaceManager;
        const info = targetWorkspace.getInfo();
        const workspaceSummary = `Project: ${info.name}, Branch: ${info.branch || "unknown"}, Package Manager: ${info.packageManager}, Frameworks: ${info.frameworks.join(", ") || "none"}`;

        const result = await discoveryEngine.discover({
          task,
          workspaceSummary,
          persona,
          language,
          model: model || process.env.GEMINI_MODEL || "4 Argon",
        });

        return {
          content: [
            {
              type: "text",
              text: result.rawMarkdown,
            },
          ],
        };
      } catch (error: any) {
        return {
          isError: true,
          content: [
            {
              type: "text",
              text: `Agency discovery failed: ${error?.message || String(error)}`,
            },
          ],
        };
      }
    }
  );
}
