import { readFile, mkdir, writeFile, rename } from "node:fs/promises";
import { basename, resolve } from "node:path";
import { z } from "zod";
import { extractPdf } from "../lib/pdf.js";
import { redactTitlePagePii } from "../lib/ai-data-policy.js";
import { parseScreenplay } from "../lib/parser.js";
import { assertScreenplayContent } from "../lib/screenplay-content-validation.js";
import { chunkScreenplay } from "../lib/chunker.js";
import { sampleRepresentativeExcerpts } from "../lib/excerpt-sampler.js";
import { reduceScreenplaySummaries } from "../lib/reducer.js";
import { summarizeChunks, InMemorySummaryCache } from "../lib/summarizer.js";
import { scoreScreenplay } from "../lib/scorer.js";
import { OpenAiProvider } from "../lib/llm/openai.js";
import type { LlmProvider, StructuredOutputRequest } from "../lib/llm/provider.js";
import { parseModelPricing } from "../lib/model-pricing.js";
import { ScriptBudget } from "../lib/budget.js";
import { InMemoryAtomicSpendStore } from "../lib/spend-circuit-breaker.js";
import { versions } from "../lib/version.js";

// Deliberately imports no production server, Redis client, or CMS integration.
// Only scores, token counts, costs, hashes, and safe failure codes are persisted.
const EntrySchema = z.object({
  path: z.string(),
  title: z.string(),
  genre: z.string(),
  format: z.enum(["feature", "halfHourPilot", "hourPilot"]),
  cohort: z.enum(["produced", "unproduced"]),
});
const ManifestSchema = z.object({
  settings: z.object({
    summaryOutputTokens: z.number().int().positive(),
    scoringOutputTokens: z.number().int().positive(),
    scoringInputTokens: z.number().int().positive(),
    excerptTokens: z.number().int().positive(),
    maximumInputTokens: z.number().int().positive(),
    maximumOutputTokens: z.number().int().positive(),
    timeoutMs: z.number().int().positive(),
    maximumPages: z.number().int().positive().default(150),
    minimumPages: z.number().int().positive().default(25),
  }),
  entries: z.array(EntrySchema).min(1),
});
const args = process.argv.slice(2);
const value = (flag: string, fallback: string) => {
  const index = args.indexOf(flag);
  return index < 0 ? fallback : (args[index + 1] ?? fallback);
};
const manifestPath = resolve(value("--manifest", ".local-evaluations/manifest.json"));
const outDir = resolve(value("--out", ".local-evaluations/results"));
const run = args.includes("--run");
const resume = args.includes("--resume");
const baselineRepeats = Number(value("--baseline-repeats", "1"));
if (![1, 3].includes(baselineRepeats)) throw new Error("Baseline repeats must be 1 or 3.");
const scoringOnly = args.includes("--scoring-only");
const lunaOnly = args.includes("--luna-only");
if (scoringOnly && lunaOnly) throw new Error("Choose scoring-only or Luna-only.");
const compareSampling = args.includes("--compare-sampling");
const compareCraft = args.includes("--compare-craft");
const compareTerra = args.includes("--compare-terra");
if ([compareSampling, compareCraft, compareTerra].filter(Boolean).length > 1)
  throw new Error("Test sampling and craft instructions separately.");
const lunaSampling: "provider-default" | "zero" = args.includes("--provider-default")
  ? "provider-default"
  : "zero";
const summaryModels = lunaOnly
  ? ["gpt-6-luna"]
  : scoringOnly
    ? ["gpt-4o-mini-2024-07-18"]
    : ["gpt-4o-mini-2024-07-18", "gpt-6-luna"];
const design = {
  baselineRepeats,
  scoringOnly,
  lunaOnly,
  lunaRepeats: 3,
  compareSampling,
  lunaSampling,
  compareCraft,
  compareTerra,
};
const craftInstruction = `
SUBJECT MATTER AND COMIC EXECUTION
Judge the execution of the intended comedy, not personal approval of its subject matter.
Profanity, sexual humor, drug use, taboo subjects, irreverence, and deliberately unpleasant
fictional characters are not, by themselves, evidence of weak writing. A character's
behavior is not an endorsement by the writer. Do not give a bonus merely for provocation.
Assess specificity, timing, escalation, reversals, character logic, setup and payoff, and
whether the material creates the intended comic effect. Repetitive shock, incoherent
motivation, or one-note characterization may still be execution weaknesses when supported
by the evidence. Apply those judgments to the relevant criteria, not as a screenplay-wide
penalty. Theme does not require an affirming moral lesson. Assess audience appeal for the
intended audience supported by the evidence; do not assume only family-friendly or broadly
inoffensive work is marketable. Keep all existing score anchors and criterion weights.`;
const spendingCap = Number(value("--budget", "5"));
if (!Number.isFinite(spendingCap) || spendingCap <= 0) throw new Error("Invalid batch budget.");
const manifest = ManifestSchema.parse(JSON.parse(await readFile(manifestPath, "utf8")));
const settings = manifest.settings;
await mkdir(outDir, { recursive: true });
const pricing = parseModelPricing({
  models: {
    "gpt-4o-mini-2024-07-18": {
      inputPerMillion: 0.15,
      outputPerMillion: 0.6,
      cachedInputPerMillion: 0.075,
    },
    "gpt-4.1-2025-04-14": { inputPerMillion: 2, outputPerMillion: 8, cachedInputPerMillion: 0.5 },
    "gpt-6-luna": { inputPerMillion: 0.1, outputPerMillion: 0.5, cachedInputPerMillion: 0.01 },
    "gpt-6.1-terra": { inputPerMillion: 1, outputPerMillion: 5, cachedInputPerMillion: 0.05 },
  },
});
const apiKey = process.env["OPENAI_API_KEY"]?.trim();
if (run && !apiKey) throw new Error("Set OPENAI_API_KEY in .env.local before using --run.");
const baseProvider = new OpenAiProvider({
  ...(apiKey ? { apiKey } : {}),
  fetchImplementation: (url, init) => {
    if (typeof init?.body !== "string") throw new Error("Expected a JSON request body.");
    const body = JSON.parse(init.body) as { model: string; temperature?: number };
    if (body.model === "gpt-6.1-terra") body.temperature = 0;
    return fetch(url, { ...init, body: JSON.stringify(body) });
  },
});
const defaultSamplingProvider = new OpenAiProvider({
  ...(apiKey ? { apiKey } : {}),
  fetchImplementation: (url, init) => {
    if (typeof init?.body !== "string") throw new Error("Expected a JSON request body.");
    const body = JSON.parse(init.body) as { model: string; temperature?: number };
    if (body.model === "gpt-6-luna") delete body.temperature;
    return fetch(url, { ...init, body: JSON.stringify(body) });
  },
});
const spend = new InMemoryAtomicSpendStore();
type SavedRow = Record<string, unknown> & {
  path: string;
  fileHash?: string;
  experiments?: (Record<string, unknown> & { summaryModel: string; status?: string })[];
  usage?: { actualCostUsd: number; inputTokens: number; outputTokens: number };
};
let previousRows: SavedRow[] = [];
if (run && resume) {
  const previous = JSON.parse(await readFile(resolve(outDir, "comparison.json"), "utf8")) as {
    settings: unknown;
    versions: unknown;
    results: SavedRow[];
    design?: Partial<typeof design>;
  };
  if (
    JSON.stringify(previous.settings) !== JSON.stringify(settings) ||
    JSON.stringify(previous.versions) !== JSON.stringify(versions) ||
    JSON.stringify({
      baselineRepeats: previous.design?.baselineRepeats ?? 1,
      scoringOnly: previous.design?.scoringOnly ?? false,
      lunaOnly: previous.design?.lunaOnly ?? false,
      lunaRepeats: 3,
      compareSampling: previous.design?.compareSampling ?? false,
      lunaSampling: previous.design?.lunaSampling ?? "provider-default",
      compareCraft: previous.design?.compareCraft ?? false,
      compareTerra: previous.design?.compareTerra ?? false,
    }) !== JSON.stringify(design)
  ) {
    throw new Error(
      "Cannot resume after changing evidence settings or prompt versions. Use a new output directory.",
    );
  }
  previousRows = previous.results;
}
const priorSpendUsd = previousRows.reduce((sum, row) => sum + (row.usage?.actualCostUsd ?? 0), 0);
const remainingSpendUsd = spendingCap - priorSpendUsd;
if (run && remainingSpendUsd <= 0) throw new Error("The saved batch already reached its budget.");
const spendLimits = {
  hourlySpendLimitUsd: remainingSpendUsd,
  dailySpendLimitUsd: remainingSpendUsd,
  maxAnalysesPerHour: 1000,
};
const results: Record<string, unknown>[] = [];
const seen = new Set<string>();
let blockingError: Error | undefined;
let finished = false;
const safeFailure = (error: unknown) => {
  const failure = error as { name?: string; code?: string; details?: Record<string, unknown> };
  return {
    errorClass: failure.name,
    code: failure.code,
    details: Object.fromEntries(
      Object.entries(failure.details ?? {}).filter(([key]) =>
        [
          "reasonCode",
          "status",
          "providerCode",
          "providerParam",
          "providerFailureKind",
          "failureKind",
          "requestId",
        ].includes(key),
      ),
    ),
  };
};
let saving = Promise.resolve();
const save = async () => {
  const destination = resolve(outDir, run ? "comparison.json" : "preflight.json");
  const payload =
    JSON.stringify(
      {
        generatedAt: new Date().toISOString(),
        mode: run ? "live" : "preflight",
        settings,
        versions,
        design,
        spendingCapUsd: spendingCap,
        priorSpendUsd,
        status: blockingError ? "blocked" : finished ? "complete" : "running",
        ...(blockingError ? { blockingFailure: safeFailure(blockingError) } : {}),
        spend: await spend.snapshot(new Date()),
        results,
      },
      null,
      2,
    ) + "\n";
  saving = saving.then(async () => {
    await writeFile(`${destination}.tmp`, payload, { mode: 0o600 });
    await rename(`${destination}.tmp`, destination);
  });
  return saving;
};

async function evaluateEntry(entry: z.infer<typeof EntrySchema>) {
  const started = performance.now();
  const previous = previousRows.find((row) => row.path === entry.path);
  const row: Record<string, unknown> = { ...previous, ...entry };
  results.push(row);
  try {
    const pdf = await extractPdf(
      new Uint8Array(await readFile(entry.path)),
      basename(entry.path),
      "application/pdf",
      { maxPages: settings.maximumPages, minPages: settings.minimumPages },
    );
    Object.assign(row, { fileHash: pdf.fileHash, pageCount: pdf.pageCount });
    if (previous?.fileHash && previous.fileHash !== pdf.fileHash) {
      throw new Error("A screenplay changed since the saved run. Use a new output directory.");
    }
    if (seen.has(pdf.fileHash)) {
      row["status"] = "duplicate";
      return;
    }
    seen.add(pdf.fileHash);
    if (
      run &&
      previous?.experiments?.length === summaryModels.length &&
      previous.experiments.every((experiment) => experiment.status === "completed")
    ) {
      console.log(JSON.stringify({ title: entry.title, status: "resumed-completed" }));
      return;
    }
    const redacted = redactTitlePagePii(pdf.extractedText, pdf.textByPage);
    const screenplay = parseScreenplay({
      extractedText: redacted.redactedModelText,
      textByPage: redacted.redactedTextByPage,
      pageCount: pdf.pageCount,
    });
    assertScreenplayContent(screenplay);
    const chunks = chunkScreenplay(screenplay);
    Object.assign(row, {
      status: "ready",
      chunkCount: chunks.length,
      wordCount: screenplay.objective.wordCount,
      titlePageContactRedacted: redacted.titlePageContactDetected,
    });
    if (!run) {
      console.log(
        JSON.stringify({
          title: entry.title,
          status: "ready",
          pages: pdf.pageCount,
          chunks: chunks.length,
        }),
      );
      return;
    }
    const budget = new ScriptBudget(
      {
        maximumCostUsd: Math.min(0.75, spendingCap),
        maximumInputTokens: settings.maximumInputTokens * 2,
        maximumOutputTokens: settings.maximumOutputTokens * 2,
      },
      spend,
      spendLimits,
      false,
      true,
    );
    const inFlight = new Set<Promise<unknown>>();
    let completedCalls = 0;
    let currentSampling: "zero" | "provider-default" = lunaSampling;
    let currentInstruction: "base" | "craft-only" = "base";
    const provider: LlmProvider = {
      name: baseProvider.name,
      privacyCapabilities: (model) => baseProvider.privacyCapabilities(model),
      generateStructured: async <T>(request: StructuredOutputRequest<T>) => {
        if (blockingError) throw blockingError;
        const effectiveRequest =
          currentInstruction === "craft-only" && request.schemaName === "screenplay_score"
            ? { ...request, systemPrompt: `${request.systemPrompt}\n\n${craftInstruction}` }
            : request;
        const pending = (
          currentSampling === "provider-default" ? defaultSamplingProvider : baseProvider
        ).generateStructured(effectiveRequest);
        inFlight.add(pending);
        try {
          const response = await pending;
          if (++completedCalls % 10 === 0)
            console.log(JSON.stringify({ title: entry.title, completedCalls }));
          return response;
        } catch (error) {
          const details = (error as { details?: Record<string, unknown> }).details;
          if (
            [
              "credit_balance_exhausted",
              "insufficient_quota",
              "spend_limit_reached",
              "invalid_api_key",
            ].includes(String(details?.["providerCode"]))
          )
            blockingError =
              error instanceof Error ? error : new Error("Provider billing is unavailable.");
          throw error;
        } finally {
          inFlight.delete(pending);
        }
      },
    };
    const experiments: Record<string, unknown>[] = [];
    row["experiments"] = experiments;
    for (const summaryModel of summaryModels) {
      const completed = previous?.experiments?.find(
        (experiment) =>
          experiment.summaryModel === summaryModel && experiment.status === "completed",
      );
      if (completed) {
        experiments.push(completed);
        continue;
      }
      const experiment: Record<string, unknown> = { summaryModel, lunaSampling };
      experiments.push(experiment);
      try {
        currentSampling = lunaSampling;
        currentInstruction = "base";
        const before = budget.usage().actualCostUsd;
        const summaries = await summarizeChunks(chunks, {
          provider,
          pricing,
          budget,
          cache: new InMemorySummaryCache(),
          model: summaryModel,
          concurrency: 3,
          maximumOutputTokens: settings.summaryOutputTokens,
          timeoutMs: settings.timeoutMs,
        });
        experiment["summaryCostUsd"] = budget.usage().actualCostUsd - before;
        const representation = reduceScreenplaySummaries(summaries, screenplay.objective, {
          format: screenplay.inferred.detectedFormat.value,
          declaredGenre: entry.genre,
        });
        const excerpts = sampleRepresentativeExcerpts(screenplay, {
          maximumTokens: settings.excerptTokens,
          declaredGenre: entry.genre,
        });
        const scores: Record<string, unknown>[] = [];
        experiment["scores"] = scores;
        // Frozen baseline summaries isolate scorer changes. New summaries are tested separately.
        const models: {
          model: string;
          sampling: "zero" | "provider-default";
          instructionVariant?: "base" | "craft-only";
        }[] =
          summaryModel === "gpt-6-luna"
            ? [{ model: "gpt-6-luna", sampling: lunaSampling }]
            : [
                ...Array.from({ length: baselineRepeats }, () => ({
                  model: "gpt-4.1-2025-04-14",
                  sampling: "zero" as const,
                })),
                ...Array.from({ length: 3 }, () => ({
                  model: "gpt-6-luna",
                  sampling: lunaSampling,
                })),
                ...(compareSampling
                  ? Array.from({ length: 3 }, () => ({
                      model: "gpt-6-luna",
                      sampling:
                        lunaSampling === "zero" ? ("provider-default" as const) : ("zero" as const),
                    }))
                  : []),
                ...(compareCraft
                  ? Array.from({ length: 3 }, () => ({
                      model: "gpt-6-luna",
                      sampling: "zero" as const,
                      instructionVariant: "craft-only" as const,
                    }))
                  : []),
                ...(compareTerra
                  ? Array.from({ length: 3 }, () => ({
                      model: "gpt-6.1-terra",
                      sampling: "zero" as const,
                    }))
                  : []),
              ];
        for (const { model, sampling, instructionVariant = "base" } of models) {
          try {
            currentSampling = sampling;
            currentInstruction = instructionVariant;
            const result = await scoreScreenplay(representation, screenplay.objective, excerpts, {
              provider,
              pricing,
              budget,
              model,
              summaryModel,
              maximumInputTokens: settings.scoringInputTokens,
              maximumOutputTokens: settings.scoringOutputTokens,
              timeoutMs: settings.timeoutMs,
              fileHash: pdf.fileHash,
              declaredFormat: entry.format,
              declaredGenre: entry.genre,
              ...(model.startsWith("gpt-6") ? { reasoningEffort: "none" as const } : {}),
            });
            scores.push({
              model,
              sampling,
              instructionVariant,
              overall: result.public.overallScore,
              categories: result.public.categoryScores,
              confidence: result.internal.confidence,
              usage: result.usage,
              costUsd: result.cost.totalCostUsd,
              latencyMs: result.latencyMs,
            });
            console.log(
              JSON.stringify({
                title: entry.title,
                summaryModel,
                model,
                sampling,
                instructionVariant,
                overall: result.public.overallScore,
              }),
            );
          } catch (error) {
            scores.push({
              model,
              sampling,
              instructionVariant,
              status: "failed",
              ...safeFailure(error),
            });
          }
          await save();
          if (blockingError) break;
        }
        experiment["status"] =
          scores.length === models.length &&
          scores.every((score) => typeof score["overall"] === "number")
            ? "completed"
            : "partial";
      } catch (error) {
        Object.assign(experiment, { status: "failed", ...safeFailure(error) });
      } finally {
        await Promise.allSettled([...inFlight]);
      }
      await save();
      if (blockingError) break;
    }
    const usage = budget.usage();
    Object.assign(row, {
      status:
        experiments.length === summaryModels.length &&
        experiments.every((experiment) => experiment["status"] === "completed")
          ? "completed"
          : "partial",
      usage: {
        ...usage,
        actualCostUsd: usage.actualCostUsd + (previous?.usage?.actualCostUsd ?? 0),
        inputTokens: usage.inputTokens + (previous?.usage?.inputTokens ?? 0),
        outputTokens: usage.outputTokens + (previous?.usage?.outputTokens ?? 0),
      },
    });
  } catch (error) {
    Object.assign(row, { status: "failed", ...safeFailure(error) });
    console.log(JSON.stringify({ title: entry.title, status: "failed", ...safeFailure(error) }));
  } finally {
    row["elapsedMs"] = performance.now() - started;
    await save();
  }
}
let nextEntry = 0;
await Promise.all(
  Array.from({ length: run ? 2 : 1 }, async () => {
    while (nextEntry < manifest.entries.length && !blockingError) {
      if (run && (await spend.snapshot(new Date())).dailyReservedUsd >= remainingSpendUsd) break;
      const entry = manifest.entries[nextEntry++];
      if (entry) await evaluateEntry(entry);
    }
  }),
);
finished = true;
await save();
console.log(
  JSON.stringify({
    status: blockingError ? "blocked" : "complete",
    mode: run ? "live" : "preflight",
    count: results.length,
    output: outDir,
  }),
);
