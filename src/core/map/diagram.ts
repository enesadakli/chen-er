import type { Box, Point } from "../geometry.js";
import { esc } from "../render/svg.js";
import { FONT_FAMILY, style } from "../style.js";
import { interMetrics } from "../text/metrics.js";
import type { MappingRelation, MappingResult } from "./types.js";

/**
 * Relational schema diagram in the Elmasri & Navathe style: each relation's name above a row of
 * adjacent column cells, PK names underlined, and an orthogonal arrow from every FK to the referenced key.
 * Layout and drawing are separate, as for ER diagrams: the renderer draws the layout as given.
 */
export interface SchemaCell { relation: string; column: string; pk: boolean; box: Box }
export interface SchemaRow { relation: string; nameBox: Box; cells: SchemaCell[] }
export interface SchemaArrow { id: string; relation: string; index: number; target: string; points: Point[] }
export interface SchemaLayout { width: number; height: number; rows: SchemaRow[]; arrows: SchemaArrow[] }

const S = {
  cell: { fontSize: 14, padX: 12, minWidth: 48, height: 30 },
  name: { fontSize: 14, height: 18 },
  lane: 10, // spacing of horizontal lanes and vertical trunks
  trunkInset: 14, // innermost trunk to the rows' left edge
  leaveFirst: 12, // row bottom to its first leaving lane
  enterLast: 14, // nearest entering lane to the row top (leaves room for the arrowhead)
  gapBase: 18, // band height before its lanes: row bottom to the next name, name to the cells
  nameGap: 6, // name box bottom to the cells when no lane runs between
  head: { length: 8, width: 6 },
} as const;

const cellWidth = (column: string) =>
  Math.max(S.cell.minWidth, Math.ceil(interMetrics.width(column, S.cell.fontSize, "regular") + 2 * S.cell.padX));
const orderedColumns = (r: MappingRelation) => [...r.primaryKey, ...r.columns.map((c) => c.name).filter((n) => !r.primaryKey.includes(n))];

interface Span { left: number; right: number }
interface Draft { id: string; relation: string; index: number; target: string; from: number; to: number; out: Span; in: Span }

/** Horizontal span of the named cells; the whole row when none match. */
function spanOf(cells: { column: string; x: number; w: number }[], columns: string[]): Span {
  const hit = cells.filter((c) => columns.includes(c.column));
  const use = hit.length ? hit : cells;
  return { left: Math.min(...use.map((c) => c.x)), right: Math.max(...use.map((c) => c.x + c.w)) };
}

/**
 * Distinct x positions for vertical stubs on one row edge, each strictly inside its span. Items sharing a
 * span are spread evenly; positions closer than 6 px to another stub or 5 px to a cell edge are nudged.
 */
function stubXs(spans: Span[], edges: number[]): number[] {
  const groups = new Map<string, number[]>();
  spans.forEach((s, i) => groups.set(`${s.left}:${s.right}`, [...(groups.get(`${s.left}:${s.right}`) ?? []), i]));
  const xs = spans.map(() => 0);
  for (const members of groups.values()) {
    members.forEach((i, k) => {
      const s = spans[i]!;
      xs[i] = Math.round(s.left + ((s.right - s.left) * (k + 1)) / (members.length + 1));
    });
  }
  const used: number[] = [];
  return xs.map((x, i) => {
    const s = spans[i]!;
    const free = (v: number) => v > s.left + 3 && v < s.right - 3 && used.every((u) => Math.abs(u - v) >= 6) && edges.every((e) => Math.abs(e - v) >= 5);
    const candidates = [x, ...Array.from({ length: 40 }, (_, k) => x + (k % 2 ? -1 : 1) * 3 * (Math.floor(k / 2) + 1))];
    const pick = candidates.find(free) ?? candidates.find((v) => v > s.left && v < s.right && !used.includes(v)) ?? x;
    used.push(pick);
    return pick;
  });
}

export function layoutRelationalSchema(result: MappingResult): SchemaLayout {
  const relations = result.relations;
  const rowIndex = new Map(relations.map((r, i) => [r.name, i]));
  const fkCount = relations.reduce((n, r) => n + r.foreignKeys.length, 0);
  const rowX = style.margin + (fkCount ? S.trunkInset + S.lane * (fkCount - 1) : 0);

  // Horizontal cell geometry first; y follows once the lane counts per gap are known.
  const rowCells = relations.map((r) => {
    let x = rowX;
    return orderedColumns(r).map((column) => {
      const w = cellWidth(column);
      const cell = { column, pk: r.primaryKey.includes(column), x, w };
      x += w;
      return cell;
    });
  });
  const drafts: Draft[] = relations.flatMap((r, from) => r.foreignKeys.map((fk, index) => {
    const to = rowIndex.get(fk.references.relation) ?? from;
    const target = relations[to]!;
    return {
      id: `FK:${r.name}.${index}`, relation: r.name, index, target: fk.references.relation, from, to,
      out: spanOf(rowCells[from]!, fk.columns),
      in: spanOf(rowCells[to]!, fk.references.columns.length ? fk.references.columns : target.primaryKey),
    };
  }));

  // Stub x positions per row edge; the leftmost stub gets the lane nearest the row so stubs and lanes never cross.
  const startX = new Map<string, number>();
  const tipX = new Map<string, number>();
  const leaving = relations.map((_, i) => drafts.filter((d) => d.from === i));
  const entering = relations.map((_, i) => drafts.filter((d) => d.to === i));
  relations.forEach((_, i) => {
    const edges = rowCells[i]!.slice(1).map((c) => c.x);
    stubXs(leaving[i]!.map((d) => d.out), edges).forEach((x, k) => startX.set(leaving[i]![k]!.id, x));
    stubXs(entering[i]!.map((d) => d.in), edges).forEach((x, k) => tipX.set(entering[i]![k]!.id, x));
  });
  const byX = (xs: Map<string, number>) => (a: Draft, b: Draft) => xs.get(a.id)! - xs.get(b.id)!;
  const leaveOrder = leaving.map((ds) => [...ds].sort(byX(startX)));
  const enterOrder = entering.map((ds) => [...ds].sort(byX(tipX)));

  // Vertical stack per relation: name, entering lanes, cells, leaving lanes. Entering lanes run under the name,
  // so the drop to a PK cell never crosses it.
  const rows: SchemaRow[] = [];
  const top: number[] = [];
  const leaveY = new Map<string, number>();
  const enterY = new Map<string, number>();
  let y: number = style.margin;
  relations.forEach((r, i) => {
    const nameBox: Box = { x: rowX, y, w: Math.ceil(interMetrics.width(r.name, S.name.fontSize, "bold")), h: S.name.height };
    const enter = enterOrder[i]!;
    const cellsTop = nameBox.y + nameBox.h + (enter.length ? S.gapBase + S.lane * enter.length : S.nameGap);
    enter.forEach((d, k) => enterY.set(d.id, cellsTop - S.enterLast - S.lane * k));
    top.push(cellsTop);
    rows.push({
      relation: r.name, nameBox,
      cells: rowCells[i]!.map((c) => ({ relation: r.name, column: c.column, pk: c.pk, box: { x: c.x, y: cellsTop, w: c.w, h: S.cell.height } })),
    });
    const bottom = cellsTop + S.cell.height;
    const leave = leaveOrder[i]!;
    leave.forEach((d, k) => leaveY.set(d.id, bottom + S.leaveFirst + S.lane * k));
    y = i < relations.length - 1 ? bottom + S.gapBase + S.lane * leave.length : leave.length ? leaveY.get(leave[leave.length - 1]!.id)! : bottom;
  });

  // Trunks: the shortest vertical travel takes the innermost lane, so short arrows nest inside long ones.
  const travel = (d: Draft) => Math.abs(enterY.get(d.id)! - leaveY.get(d.id)!);
  const trunkOrder = [...drafts].sort((a, b) => travel(a) - travel(b));
  const trunkX = new Map(trunkOrder.map((d, k) => [d.id, rowX - S.trunkInset - S.lane * k]));

  const arrows: SchemaArrow[] = drafts.map((d) => {
    const sx = startX.get(d.id)!, tx = tipX.get(d.id)!, ly = leaveY.get(d.id)!, ey = enterY.get(d.id)!, kx = trunkX.get(d.id)!;
    const points = [
      { x: sx, y: top[d.from]! + S.cell.height }, { x: sx, y: ly }, { x: kx, y: ly },
      { x: kx, y: ey }, { x: tx, y: ey }, { x: tx, y: top[d.to]! },
    ];
    return { id: d.id, relation: d.relation, index: d.index, target: d.target, points };
  });

  const right = Math.max(rowX, ...rows.map((r) => Math.max(r.nameBox.x + r.nameBox.w, ...r.cells.map((c) => c.box.x + c.box.w))));
  return { width: right + style.margin, height: y + style.margin, rows, arrows };
}

const f = (n: number) => (Math.round(n * 10) / 10).toString();

export function renderRelationalSchemaSvg(layout: SchemaLayout): string {
  const c = style.colors;
  const stroke = `stroke="${c.ink}" stroke-width="${style.stroke}"`;
  const out: string[] = [
    `<svg xmlns="http://www.w3.org/2000/svg" width="${f(layout.width)}" height="${f(layout.height)}" viewBox="0 0 ${f(layout.width)} ${f(layout.height)}" font-family="${FONT_FAMILY}">`,
    `<rect width="100%" height="100%" fill="${c.background}"/>`,
  ];
  for (const row of layout.rows) {
    const n = row.nameBox;
    out.push(`<g data-id="${esc(`R:${row.relation}`)}" class="rel-relation"><text x="${f(n.x)}" y="${f(n.y + 14)}" font-size="${S.name.fontSize}" font-weight="700" fill="${c.ink}">${esc(row.relation)}</text>`);
    for (const cell of row.cells) {
      const b = cell.box;
      const cx = b.x + b.w / 2;
      const baseline = b.y + b.h / 2 + 5;
      const parts = [
        `<g data-id="${esc(`C:${cell.relation}.${cell.column}`)}" class="rel-column${cell.pk ? " rel-pk" : ""}">`,
        `<rect x="${f(b.x)}" y="${f(b.y)}" width="${f(b.w)}" height="${f(b.h)}" fill="${c.background}" ${stroke}/>`,
        `<text x="${f(cx)}" y="${f(baseline)}" font-size="${S.cell.fontSize}" font-weight="400" text-anchor="middle" fill="${c.ink}">${esc(cell.column)}</text>`,
      ];
      if (cell.pk) {
        const w = interMetrics.width(cell.column, S.cell.fontSize, "regular");
        parts.push(`<line x1="${f(cx - w / 2)}" y1="${f(baseline + 3)}" x2="${f(cx + w / 2)}" y2="${f(baseline + 3)}" stroke="${c.ink}" stroke-width="1.2"/>`);
      }
      out.push(parts.join("") + `</g>`);
    }
    out.push(`</g>`);
  }
  for (const a of layout.arrows) {
    const tip = a.points[a.points.length - 1]!;
    const { length: l, width: w } = S.head;
    // The line stops at the arrowhead's base so its round end never pokes past the tip.
    const line = [...a.points.slice(0, -1), { x: tip.x, y: tip.y - l }];
    out.push(
      `<g data-id="${esc(a.id)}" class="rel-fk"><polyline points="${line.map((p) => `${f(p.x)},${f(p.y)}`).join(" ")}" fill="none" ${stroke} stroke-linejoin="round"/>` +
      `<polygon points="${f(tip.x - w / 2)},${f(tip.y - l)} ${f(tip.x + w / 2)},${f(tip.y - l)} ${f(tip.x)},${f(tip.y)}" fill="${c.ink}"/></g>`,
    );
  }
  out.push(`</svg>`);
  return out.join("\n") + "\n";
}

export const relationalSchemaSvg = (result: MappingResult): string => renderRelationalSchemaSvg(layoutRelationalSchema(result));
