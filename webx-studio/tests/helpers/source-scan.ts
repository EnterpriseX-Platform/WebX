// Studio's source files as syntax trees, and the questions the plan-limits guards ask of them: tests/plan-limits-switch.test.ts reads every
// file outside an `enterprise` folder, and the Enterprise edition's own test of the same switch reads the files of that folder. Comments are
// not code and are not looked at; only identifiers, strings and the shape of a comparison are.
import fs from "node:fs";
import path from "node:path";
import * as ts from "typescript";

export const ROOT = path.resolve(__dirname, "..", "..");

const SKIP = new Set(["node_modules", "design", "public", "tests"]);
const KINDS: Record<string, ts.ScriptKind> = { ".ts": ts.ScriptKind.TS, ".tsx": ts.ScriptKind.TSX, ".js": ts.ScriptKind.JS, ".mjs": ts.ScriptKind.JS, ".cjs": ts.ScriptKind.JS, ".jsx": ts.ScriptKind.JSX };

export type Source = { file: string; sf: ts.SourceFile };

export const rel = (p: string) => path.relative(ROOT, p).split(path.sep).join("/");

function walk(dir: string, out: string[] = []): string[] {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    if (SKIP.has(e.name) || (e.isDirectory() && e.name.startsWith("."))) continue;
    const p = path.join(dir, e.name);
    if (e.isDirectory()) walk(p, out);
    else if (KINDS[path.extname(e.name)]) out.push(p);
  }
  return out;
}

/** Every source file of Studio (not its tests, its design folder, its public files or its packages), parsed. Paths are relative to Studio's folder, with `/`. */
export function allSources(): Source[] {
  return walk(ROOT).map((file) => ({ file: rel(file), sf: ts.createSourceFile(file, fs.readFileSync(file, "utf8"), ts.ScriptTarget.Latest, true, KINDS[path.extname(file)]) }));
}

/** A file in a folder named `enterprise`: the Community edition has none, so a test that runs in both editions does not name or judge one. */
export const inEnterprise = (file: string) => file.split("/").includes("enterprise");

export const where = (sf: ts.SourceFile, n: ts.Node) => `${rel(sf.fileName)}:${sf.getLineAndCharacterOfPosition(n.getStart(sf)).line + 1}`;

/** Every identifier, and every string, with one of these texts. */
export function named(sf: ts.SourceFile, texts: Set<string>): ts.Node[] {
  const found: ts.Node[] = [];
  (function visit(n: ts.Node) {
    if ((ts.isIdentifier(n) || ts.isStringLiteralLike(n)) && texts.has(n.text)) found.push(n);
    ts.forEachChild(n, visit);
  })(sf);
  return found;
}

export const ancestor = (n: ts.Node, test: (a: ts.Node) => boolean): ts.Node | undefined => { for (let a = n.parent; a; a = a.parent) if (test(a)) return a; return undefined; };

/** A file that starts "use client": it runs in the browser, which has no server environment to read. */
export const isClientFile = (sf: ts.SourceFile) => {
  const first = sf.statements[0];
  return Boolean(first && ts.isExpressionStatement(first) && ts.isStringLiteral(first.expression) && first.expression.text === "use client");
};

/** What a file imports, re-exports from or `import()`s, as written. `import type` is left out: it has no code to send anywhere. */
function importedSpecifiers(sf: ts.SourceFile): string[] {
  const out: string[] = [];
  (function visit(n: ts.Node) {
    if (ts.isImportDeclaration(n) && ts.isStringLiteral(n.moduleSpecifier) && !n.importClause?.isTypeOnly) out.push(n.moduleSpecifier.text);
    else if (ts.isExportDeclaration(n) && n.moduleSpecifier && ts.isStringLiteral(n.moduleSpecifier) && !n.isTypeOnly) out.push(n.moduleSpecifier.text);
    else if (ts.isCallExpression(n) && n.expression.kind === ts.SyntaxKind.ImportKeyword && n.arguments[0] && ts.isStringLiteralLike(n.arguments[0])) out.push(n.arguments[0].text);
    ts.forEachChild(n, visit);
  })(sf);
  return out;
}

/** What the browser is sent: every file that starts "use client" and, however far down, every file of `sources` that those import (by
 * `@/`, by a relative path, or by `@edition/`, which is the Enterprise edition's file where it has one and Community's where it has
 * not: tsconfig.json). A helper no screen declares as a client file is still in the browser if a screen imports it. */
export function clientBundle(sources: Source[]): Source[] {
  const byFile = new Map(sources.map((s) => [s.file, s]));
  const found = (base: string) => [base, ...[".ts", ".tsx", ".js", ".mjs", "/index.ts", "/index.tsx"].map((e) => base + e)].find((f) => byFile.has(f));
  const resolve = (from: string, spec: string): string | undefined => {
    if (spec.startsWith("@/")) return found(spec.slice(2));
    if (spec.startsWith(".")) return found(path.posix.normalize(path.posix.join(path.posix.dirname(from), spec)));
    // the Community edition has no Enterprise folder, so this file does not write its name as a path (the export check reads paths)
    if (spec.startsWith("@edition/")) return ["enterprise", "community"].map((edition) => found(`components/${edition}/${spec.slice(9)}`)).find(Boolean);
    return undefined; // a package
  };
  const bundle = new Map<string, Source>();
  const queue = sources.filter((s) => isClientFile(s.sf));
  for (let s = queue.pop(); s; s = queue.pop()) {
    if (bundle.has(s.file)) continue;
    bundle.set(s.file, s);
    for (const spec of importedSpecifiers(s.sf)) {
      const to = resolve(s.file, spec);
      if (to && !bundle.has(to)) queue.push(byFile.get(to)!);
    }
  }
  return [...bundle.values()];
}

/** The functions that read the server's environment (lib/plans.ts): nothing the browser is sent (clientBundle) may call them. */
export const SERVER_SIDE_PLAN_FUNCTIONS = new Set(["planLimitsOn", "planLimitsMode", "planLimitsProblems", "planLimit", "planIncludesAssistant", "agentJobCap", "seatLimitExceeded", "tokenBudgetExceeded", "agentUsagePercent"]);

/** Where a file compares a plan with the name of one of the plans: `plan === "free"`, `"pro" != tenant.plan`, `case "enterprise":` of a switch on a plan. */
export function planNameComparisons(s: Source): string[] {
  const names = new Set(["free", "pro", "enterprise"]);
  const operators = new Set([ts.SyntaxKind.EqualsEqualsToken, ts.SyntaxKind.EqualsEqualsEqualsToken, ts.SyntaxKind.ExclamationEqualsToken, ts.SyntaxKind.ExclamationEqualsEqualsToken]);
  const found: string[] = [];
  (function visit(n: ts.Node) {
    if (ts.isBinaryExpression(n) && operators.has(n.operatorToken.kind)) {
      for (const [lit, other] of [[n.left, n.right], [n.right, n.left]]) {
        if (ts.isStringLiteralLike(lit) && names.has(lit.text.toLowerCase()) && /plan/i.test(other.getText(s.sf))) found.push(where(s.sf, n) + "  " + n.getText(s.sf).slice(0, 80));
      }
    }
    if (ts.isCaseClause(n) && ts.isStringLiteralLike(n.expression) && names.has(n.expression.text.toLowerCase()) && /plan/i.test(n.parent.parent.expression.getText(s.sf))) found.push(where(s.sf, n) + "  case " + n.expression.text);
    ts.forEachChild(n, visit);
  })(s.sf);
  return found;
}
