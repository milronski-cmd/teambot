/** Line-based unified diff (LCS). Skill files are small; very large inputs fall back to a whole-file replace. */
export function unifiedDiff(a: string, b: string, labelA: string, labelB: string, context = 3): string {
  const x = a.replace(/\r\n?/g, "\n").split("\n");
  const y = b.replace(/\r\n?/g, "\n").split("\n");
  if (a === b) return "";
  type Op = { t: " " | "-" | "+"; s: string };
  let ops: Op[];
  if (x.length * y.length > 4_000_000) {
    ops = [...x.map((s) => ({ t: "-" as const, s })), ...y.map((s) => ({ t: "+" as const, s }))];
  } else {
    const n = x.length;
    const m = y.length;
    const lcs: Uint32Array[] = Array.from({ length: n + 1 }, () => new Uint32Array(m + 1));
    for (let i = n - 1; i >= 0; i--) {
      const row = lcs[i]!;
      const next = lcs[i + 1]!;
      for (let j = m - 1; j >= 0; j--) row[j] = x[i] === y[j] ? next[j + 1]! + 1 : Math.max(next[j]!, row[j + 1]!);
    }
    ops = [];
    let i = 0;
    let j = 0;
    while (i < n && j < m) {
      if (x[i] === y[j]) {
        ops.push({ t: " ", s: x[i]! });
        i++;
        j++;
      } else if (lcs[i + 1]![j]! >= lcs[i]![j + 1]!) ops.push({ t: "-", s: x[i++]! });
      else ops.push({ t: "+", s: y[j++]! });
    }
    while (i < n) ops.push({ t: "-", s: x[i++]! });
    while (j < m) ops.push({ t: "+", s: y[j++]! });
  }
  const out = [`--- ${labelA}`, `+++ ${labelB}`];
  let k = 0;
  while (k < ops.length) {
    if (ops[k]!.t === " ") {
      k++;
      continue;
    }
    let start = Math.max(0, k - context);
    let end = k;
    while (end < ops.length) {
      if (ops[end]!.t !== " ") {
        end++;
        continue;
      }
      let run = 0;
      while (end + run < ops.length && ops[end + run]!.t === " ") run++;
      if (end + run >= ops.length || run > context * 2) {
        end = Math.min(ops.length, end + context);
        break;
      }
      end += run;
    }
    let aLine = 1;
    let bLine = 1;
    for (let p = 0; p < start; p++) {
      if (ops[p]!.t !== "+") aLine++;
      if (ops[p]!.t !== "-") bLine++;
    }
    const hunk = ops.slice(start, end);
    const aLen = hunk.filter((o) => o.t !== "+").length;
    const bLen = hunk.filter((o) => o.t !== "-").length;
    out.push(`@@ -${aLine},${aLen} +${bLine},${bLen} @@`);
    for (const o of hunk) out.push(`${o.t}${o.s}`);
    start = end;
    k = end;
  }
  return `${out.join("\n")}\n`;
}
