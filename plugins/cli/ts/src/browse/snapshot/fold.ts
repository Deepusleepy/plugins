import { joinedWords, pyLen } from "../../pylib/str.ts";
import type { Tier, TierCounts } from "./budget.ts";
import { attrs, quoted, shownName } from "./render.ts";
import type { Line } from "./take.ts";
import type { Node } from "./tree.ts";

export const MIN_FOLD_RUN = 4;
export const MAX_FOLD_SUBTREE = 16;

type Block = readonly Line[];

function buildParentMap(roots: readonly Node[] | null): Map<Node, Node | null> | null {
  if (roots === null) return null;
  const parents = new Map<Node, Node | null>();
  const visit = (node: Node, parent: Node | null): void => {
    parents.set(node, parent);
    for (const child of node.children) visit(child, node);
  };
  for (const root of roots) visit(root, null);
  return parents;
}

type Span = { start: number; end: number };

function splitSpans(lines: readonly Line[], start: number, end: number): Span[] {
  const spans: Span[] = [];
  let index = start;
  while (index < end) {
    const first = index;
    const level = (lines[first] as Line).level;
    index += 1;
    while (index < end && (lines[index] as Line).level > level) index += 1;
    spans.push({ start: first, end: index });
  }
  return spans;
}

function shapeKey(lines: readonly Line[], span: Span): string | null {
  if (span.end <= span.start || span.end - span.start > MAX_FOLD_SUBTREE) return null;
  const root = lines[span.start] as Line;
  if (root.node === null) return null;
  const base = root.level;
  const parts: string[] = [];
  for (let index = span.start; index < span.end; index += 1) {
    const entry = lines[index] as Line;
    if (entry.node === null) return null;
    const rel = entry.level - base;
    if (index > span.start && rel <= 0) return null;
    parts.push(`${rel}:${entry.node.role}`);
  }
  return parts.join("|");
}

function noteNearTarget(note: string | null | undefined): string | null {
  if (!note || !note.startsWith('near "') || !note.endsWith('"')) return null;
  const inner = note.slice(6, -1);
  if (inner.includes('"') || inner.includes("\\")) return null;
  return joinedWords(inner);
}

function safeToken(text: string): string {
  return text.includes("|") || text.includes('"') || text.includes("]") ? quoted(text) : text;
}

function formatCell(entry: Line, urls: boolean, rowNames: ReadonlySet<string> | null, isLeaf: boolean): string {
  const node = entry.node as Node;
  const parts: string[] = [];
  if (node.name) parts.push(quoted(node.role === "StaticText" ? node.name : shownName(node.name)));
  const shown = attrs(node, urls).map((item) => {
    if (node.ref && item === `ref=${node.ref}`) return `@${node.ref}`;
    if (urls && node.url && item === `url=${node.url}` && (node.url.includes("|") || node.url.includes(",") || node.url.includes("]"))) {
      return `url=${quoted(node.url)}`;
    }
    return item.includes("|") ? safeToken(item) : item;
  });
  if (shown.length > 0) parts.push(`[${shown.join(", ")}]`);
  let out = parts.join(" ");
  if (node.value && node.value !== node.name && node.role !== "StaticText" && node.role !== "link" && node.role !== "heading") {
    const flat = node.value.replaceAll("\n", " ");
    const safe = flat.includes("|") || flat.includes('"') || flat.trim() !== flat ? quoted(flat) : flat;
    out = out ? `${out}: ${safe}` : safe;
  }
  if (node.hints && node.hints.length > 0) {
    const hint = `clickable [${node.hints.map(safeToken).join(", ")}]`;
    out = out ? `${out} ${hint}` : hint;
  }
  if (entry.near) {
    const redundant = rowNames !== null && rowNames.has(joinedWords(entry.near));
    if (!redundant) {
      const nearText = `(near ${quoted(entry.near)})`;
      out = out ? `${out} ${nearText}` : nearText;
    }
  }
  if (entry.note) {
    const nearTarget = rowNames !== null ? noteNearTarget(entry.note) : null;
    if (nearTarget === null || !rowNames!.has(nearTarget)) {
      const safeNote = entry.note.includes("|") ? entry.note.replaceAll("|", "\\|") : entry.note;
      const noteText = `(${safeNote})`;
      out = out ? `${out} ${noteText}` : noteText;
    }
  }
  if (!out && isLeaf && node.role !== "generic" && node.role !== "none") return node.role;
  return out;
}

function rowNamesFor(block: Block, excludeCol: number): Set<string> {
  const names = new Set<string>();
  for (let col = 0; col < block.length; col += 1) {
    if (col === excludeCol) continue;
    const name = joinedWords((block[col] as Line).node?.name ?? "");
    if (name) names.add(name);
  }
  return names;
}

function blockParents(block: Block): number[] {
  const parents: number[] = [];
  const stack: number[] = [];
  for (let i = 0; i < block.length; i += 1) {
    const level = (block[i] as Line).level;
    while (stack.length > 0 && (block[stack.at(-1) as number] as Line).level >= level) stack.pop();
    parents.push(stack.length > 0 ? (stack.at(-1) as number) : -1);
    stack.push(i);
  }
  return parents;
}

const BOUNDARY_ROLES = new Set(["cell", "gridcell", "columnheader", "rowheader"]);

function siblingRoleOrdinals(sample: Block, parents: readonly number[]): { ordinal: number[]; totals: Map<string, number> } {
  const counts = new Map<string, number>();
  const ordinal = new Array<number>(sample.length).fill(1);
  for (let i = 0; i < sample.length; i += 1) {
    const role = ((sample[i] as Line).node as Node).role;
    const key = `${parents[i]}:${role}`;
    const next = (counts.get(key) ?? 0) + 1;
    counts.set(key, next);
    ordinal[i] = next;
  }
  return { ordinal, totals: counts };
}

function columnLabel(
  sample: Block,
  col: number,
  parents: readonly number[],
  activeSet: ReadonlySet<number>,
  ordinals: { ordinal: number[]; totals: Map<string, number> },
): string {
  const chain: string[] = [((sample[col] as Line).node as Node).role];
  let parent = parents[col] as number;
  while (parent > 0) {
    const role = ((sample[parent] as Line).node as Node).role;
    const key = `${parents[parent]}:${role}`;
    const multi = (ordinals.totals.get(key) ?? 0) > 1;
    if (activeSet.has(parent) || BOUNDARY_ROLES.has(role)) {
      chain.push(multi ? `${role}[${ordinals.ordinal[parent]}]` : role);
    }
    parent = parents[parent] as number;
  }
  chain.reverse();
  return chain.join(" > ");
}

function foldRun(run: readonly Block[], urls: boolean): Line[] | null {
  const sample = run[0] as Block;
  const root = sample[0] as Line;
  const rootNode = root.node as Node;
  const level = root.level;
  const cols = sample.length;
  const hasChild = sample.map((entry, idx) => idx + 1 < cols && (sample[idx + 1] as Line).level > entry.level);
  const rawMatrix = run.map((block) => block.map((entry, col) => formatCell(entry, urls, null, !hasChild[col])));
  const activeCols: number[] = [];
  for (let col = 0; col < cols; col += 1) {
    if (rawMatrix.some((row) => (row[col] as string).length > 0)) activeCols.push(col);
  }
  if (activeCols.length === 0) return null;
  const multiCol = activeCols.length >= 2;
  const matrix = multiCol
    ? run.map((block) => block.map((entry, col) => formatCell(entry, urls, rowNamesFor(block, col), !hasChild[col])))
    : rawMatrix;
  const indent = "  ".repeat(level);
  const rowIndent = "  ".repeat(level + 1);
  const singleSelf = activeCols.length === 1 && activeCols[0] === 0;
  const parents = blockParents(sample);
  const ordinals = siblingRoleOrdinals(sample, parents);
  const activeSet = new Set(activeCols);
  const roles = activeCols.map((col) => columnLabel(sample, col, parents, activeSet, ordinals)).join(", ");
  const headerText = singleSelf
    ? `${indent}- ${run.length}× ${rootNode.role}:`
    : `${indent}- ${run.length}× ${rootNode.role} [${roles}]:`;
  const header: Line = { text: headerText, level, ref: null, bare: true, counts: [0, 0, 0], node: null, tier: 2 };
  const foldedRows: Line[] = [];
  for (let idx = 0; idx < run.length; idx += 1) {
    const block = run[idx] as Block;
    const cells = matrix[idx] as string[];
    const rowBody = singleSelf ? (cells[0] || '""') : activeCols.map((col) => cells[col] || '""').join(" | ");
    const refs: string[] = [];
    const counts: TierCounts = [0, 0, 0];
    let tier: Tier = 3;
    for (const entry of block) {
      if (entry.ref) refs.push(entry.ref);
      if (entry.tier < tier) tier = entry.tier;
      counts[entry.tier - 1] = (counts[entry.tier - 1] as number) + 1;
    }
    foldedRows.push({
      text: `${rowIndent}- ${rowBody}`,
      level: level + 1,
      ref: refs[0] ?? null,
      refs: refs.length > 0 ? refs : undefined,
      bare: false,
      counts,
      node: block[0]?.node ?? null,
      tier,
      source: block,
    });
  }
  let unfoldedChars = 0;
  for (const block of run) {
    for (const entry of block) unfoldedChars += pyLen(entry.text) + 1;
  }
  let foldedChars = pyLen(header.text) + 1;
  for (const row of foldedRows) foldedChars += pyLen(row.text) + 1;
  if (foldedChars >= unfoldedChars) return null;
  return [header, ...foldedRows];
}

function sameParent(a: Node | null, b: Node | null, parentMap: ReadonlyMap<Node, Node | null> | null): boolean {
  if (parentMap === null) return true;
  if (a === null || b === null) return false;
  if (!parentMap.has(a) || !parentMap.has(b)) return false;
  return parentMap.get(a) === parentMap.get(b);
}

function emitUnfolded(out: Line[], lines: readonly Line[], spans: readonly Span[], from: number, to: number, urls: boolean, parentMap: ReadonlyMap<Node, Node | null> | null): void {
  for (let pos = from; pos < to; pos += 1) {
    const span = spans[pos] as Span;
    out.push(lines[span.start] as Line);
    if (span.end - span.start > 1) foldSequence(out, lines, span.start + 1, span.end, urls, parentMap);
  }
}

function foldSequence(out: Line[], lines: readonly Line[], start: number, end: number, urls: boolean, parentMap: ReadonlyMap<Node, Node | null> | null): void {
  if (end <= start) return;
  const spans = splitSpans(lines, start, end);
  const keys = spans.map((span) => shapeKey(lines, span));
  let index = 0;
  while (index < spans.length) {
    const rootLine = lines[(spans[index] as Span).start] as Line;
    const key = keys[index] ?? null;
    if (key !== null) {
      let stop = index + 1;
      while (stop < spans.length) {
        const nextRoot = lines[(spans[stop] as Span).start] as Line;
        if (nextRoot.level !== rootLine.level || keys[stop] !== key || !sameParent(rootLine.node, nextRoot.node, parentMap)) break;
        stop += 1;
      }
      if (stop - index >= MIN_FOLD_RUN) {
        const folded = foldRun(spans.slice(index, stop).map((span) => lines.slice(span.start, span.end)), urls);
        if (folded !== null) for (const line of folded) out.push(line);
        else emitUnfolded(out, lines, spans, index, stop, urls, parentMap);
        index = stop;
        continue;
      }
    }
    emitUnfolded(out, lines, spans, index, index + 1, urls, parentMap);
    index += 1;
  }
}

export function foldLines(lines: readonly Line[], urls: boolean, roots: readonly Node[] | null = null): Line[] {
  if (lines.length < MIN_FOLD_RUN) return [...lines];
  const out: Line[] = [];
  foldSequence(out, lines, 0, lines.length, urls, buildParentMap(roots));
  return out;
}
