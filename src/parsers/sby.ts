import { FormalVerdict, FailedAssertion } from "./types.js";

export interface SbyTaskSpec {
  taskName: string;
  mode: "bmc" | "prove";
  depth: number;
  engineLine: string;
  topModule: string;
  sources: string[];
  defines: string[];
  workSubdir: string;
}

/**
 * Generates a SymbiYosys task file. Engine line is bare (no colon prefix:
 * `smtbmc z3`); a colon turns the line into a task tag and SBY rejects it.
 * NOTE: never append `--noprogress` — SBY forwards it to the solver via
 * `-S` and z3 exits on the unknown flag, breaking the pipe.
 */
export function generateSbyFile(spec: SbyTaskSpec): string {
  // SBY copies [files] into <task>/src/ and runs [script] from there:
  // the script must reference basenames, never the caller's paths.
  const baseNames = spec.sources.map((s) => s.split("/").pop() ?? s);
  const defineFlags = spec.defines.map((d) => `-D ${d}`).join(" ");
  return `[tasks]
${spec.taskName}: ${spec.mode} -d ${spec.workSubdir}

[options]
${spec.taskName}: mode ${spec.mode}
${spec.taskName}: depth ${spec.depth}

[engines]
${spec.engineLine}

[script]
read -sv ${defineFlags ? defineFlags + " " : ""}${baseNames.join(" ")}
prep -top ${spec.topModule}
# Yosys represents assertions as either $assert or $check with FLAVOR=assert.
select -assert-any t:$assert t:$check r:FLAVOR=assert %i %u

[files]
${spec.sources.join("\n")}
`;
}

export interface FailedAssertionMatch {
  name: string;
  file: string;
  line?: number;
  step?: number;
}

function matchFailedLine(line: string): FailedAssertionMatch | null {
  // SBY summary form: `failed assertion MOD.$assert$FILE:LINE$N at FILE:LINE.C-LINE.C step S`
  let m = line.match(/failed\s+assertion\s+(\S+)\s+at\s+(\S+?\.sv):(\d+)[^\s]*\s+step\s+(\d+)/i);
  if (m) {
    return { name: m[1], file: m[2], line: parseInt(m[3], 10), step: parseInt(m[4], 10) };
  }
  // Engine form: `Assert failed in MOD: FILE:LINE...`
  m = line.match(/Assert\s+failed\s+in\s+(\S+):\s*(\S+?\.sv):(\d+)/i);
  if (m) {
    return { name: m[1], file: m[2], line: parseInt(m[3], 10) };
  }
  return null;
}

export function parseFailedAssertions(log: string): FailedAssertion[] {
  const out: FailedAssertion[] = [];
  const seen = new Set<string>();
  for (const line of log.split("\n")) {
    const m = matchFailedLine(line);
    if (!m) continue;
    const key = `${m.name}@${m.file}:${m.line ?? "?"}:${m.step ?? "?"}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({
      name: m.name,
      location: m.line !== undefined ? `${m.file}:${m.line}` : m.file,
      step: m.step,
    });
    if (out.length >= 10) break;
  }
  return out;
}

export function parseSbyVerdict(
  exitCode: number,
  timedOut: boolean,
  log: string,
  mode: "bmc" | "prove" = "bmc"
): { verdict: FormalVerdict; errors: string[] } {
  const lines = log.split(/\r?\n/).map((line) => line.trim());
  const errors = lines.filter((line) => /(?:^|\s)ERROR:/i.test(line)).map((line) => line.slice(0, 300));
  if (timedOut) return { verdict: "TIMEOUT", errors };
  const error = (message: string) => ({ verdict: "ERROR" as const, errors: [...errors, message] });

  // Each invocation runs one SBY task. Never infer completion from an engine line.
  const summaries = lines.filter((line) => /^(?:SBY\s+.*)?DONE\s*\(/.test(line));
  if (summaries.length === 0) {
    if (exitCode !== 0 || errors.length) return error(`SBY stopped without a verdict (exit ${exitCode}).`);
    return { verdict: "UNKNOWN", errors: ["SBY produced no DONE verdict line."] };
  }
  if (summaries.length !== 1) return error("Expected exactly one SBY task summary.");
  const done = summaries[0].match(/^(?:SBY\s+.*)?DONE \((PASS|FAIL|ERROR|UNKNOWN|TIMEOUT),\s*rc=(\d+)\)$/);
  if (!done || Number(done[2]) !== exitCode) return error("Invalid or inconsistent SBY summary and exit code.");
  const status = done[1];
  if (status === "TIMEOUT") return { verdict: "TIMEOUT", errors };
  if (errors.length || status === "ERROR") return error("SBY reported an execution error.");
  if (status === "UNKNOWN") return { verdict: "UNKNOWN", errors };
  if (status === "FAIL") {
    return exitCode === 2 ? { verdict: "FAILED", errors } : error("Inconsistent SBY FAIL exit code.");
  }
  if (exitCode !== 0 || /Status:\s*(failed|unknown|error)|Assert failed in|failed assertion/i.test(log)) {
    return error("SBY PASS conflicts with process or solver diagnostics.");
  }
  return { verdict: mode === "prove" ? "PROVEN" : "BOUNDED_PASS", errors };
}

export function logTail(log: string, maxLines: number = 12): string[] {
  return log
    .split("\n")
    .map((l) => l.trim())
    .filter(Boolean)
    .filter((l) => /SBY .* \[(check|engine_0|summary)\]|DONE \(|Assert failed|BMC |Status:|Solver:/.test(l))
    .slice(-Math.max(1, maxLines));
}
