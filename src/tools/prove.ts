import * as fs from "node:fs/promises";
import { randomUUID } from "node:crypto";
import * as path from "node:path";
import { ToolRunner } from "../runner.js";
import { generateSbyFile, parseFailedAssertions, parseSbyVerdict, logTail } from "../parsers/sby.js";
import { FormalProveResult } from "../parsers/types.js";

export interface ProveOptions {
  verilogSources: string[];
  topModule: string;
  mode?: "bmc" | "prove";
  depth?: number;
  defines?: string[];
  engine?: "smtbmc_z3";
  keepWorkdir?: boolean;
  cwd?: string;
  timeoutMs?: number;
}

const TOP_RE = /^[A-Za-z_][A-Za-z0-9_$]*$/;

/**
 * Runs a SymbiYosys BMC/prove task (smtbmc+z3) over assertions embedded in
 * the RTL and reports BOUNDED_PASS / PROVEN / FAILED (with counterexample asserts) /
 * UNKNOWN / ERROR / TIMEOUT. Pair with `rtl_generate_assertion`
 * (mcp-rtl-review) to author the properties first.
 */
export async function runFormalProve(
  runner: ToolRunner,
  options: ProveOptions
): Promise<FormalProveResult> {
  const mode = options.mode ?? "bmc";
  const depth = options.depth ?? 10;
  const fail = (errors: string[]): FormalProveResult => ({
    success: false, verdict: "ERROR", topModule: options.topModule, mode, depth,
    engine: "smtbmc_z3", failedAssertions: [], warnings: [], errors, logTail: [],
  });

  if (options.verilogSources.length === 0) return fail(["No Verilog sources specified."]);
  if (mode !== "bmc" && mode !== "prove") return fail(["mode must be bmc or prove."]);
  if (!TOP_RE.test(options.topModule)) return fail([`Invalid top module name: "${options.topModule}".`]);
  if (!Number.isInteger(depth) || depth < 1 || depth > 100) {
    return fail(["depth must be an integer in [1, 100] (deeper bounds cost solver time)."]);
  }
  if (options.engine && options.engine !== "smtbmc_z3") {
    return fail([`Unsupported engine "${options.engine}". Supported: smtbmc_z3.`]);
  }

  const base = path.resolve(options.cwd || process.cwd());
  const stem = `formal_tmp_${randomUUID()}`;
  const workdir = `${stem}_check`;
  const taskFile = `${stem}.sby`;
  const taskPath = path.join(base, taskFile);

  try {
    await fs.writeFile(
      taskPath,
      generateSbyFile({
        taskName: "check",
        mode,
        depth,
        engineLine: "smtbmc z3",
        topModule: options.topModule,
        sources: options.verilogSources,
        defines: options.defines ?? [],
        workSubdir: "run",
      }),
      "utf-8"
    );

    const res = await runner.execute("sby", ["-f", taskFile], {
      cwd: base,
      timeoutMs: options.timeoutMs ?? 300000,
    });
    const log = `${res.stdout}\n${res.stderr}`;
    const { verdict, errors } = parseSbyVerdict(res.exitCode, res.timedOut, log, mode);
    if (res.timedOut) errors.push(`Formal task timed out.`);

    return {
      success: verdict === "PROVEN" || verdict === "BOUNDED_PASS" || verdict === "FAILED",
      exitCode: res.exitCode,
      timedOut: res.timedOut,
      verdict,
      topModule: options.topModule,
      mode,
      depth,
      engine: "smtbmc_z3",
      failedAssertions: verdict === "FAILED" ? parseFailedAssertions(log) : [],
      workDir: options.keepWorkdir ? workdir : undefined,
      warnings: [],
      errors,
      logTail: logTail(log),
    };
  } finally {
    if (!options.keepWorkdir) {
      await fs.rm(taskPath, { force: true });
      await fs.rm(path.join(base, workdir), { recursive: true, force: true });
      // SBY also writes a sibling status database with no task suffix.
      await fs.rm(path.join(base, stem), { recursive: true, force: true });
    }
  }
}
