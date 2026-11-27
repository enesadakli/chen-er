import { copyFileSync, mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mapFile } from "../src/app/map.js";
import { mapCommand } from "../src/cli/commands.js";
import { mapEr } from "../src/mcp/tools.js";
import type { Box, Point } from "../src/core/geometry.js";
import {
  formatMapping, layoutRelationalSchema, relationalSchemaSvg, renderRelationalSchemaSvg,
  type MappingResult, type SchemaLayout,
} from "../src/core/map/index.js";

const examples = readdirSync("examples").filter((n) => n.endsWith(".er.yaml")).sort();
const mapping = (name: string): MappingResult => mapFile(`examples/${name}`).mapping!;

const inside = (p: Point, b: Box) => p.x > b.x && p.x < b.x + b.w && p.y > b.y && p.y < b.y + b.h;
/** True when the open segment a-b enters the open interior of box b. Segments are axis-parallel. */
function crosses(a: Point, c: Point, b: Box): boolean {
  if (a.y === c.y) return a.y > b.y && a.y < b.y + b.h && Math.max(a.x, c.x) > b.x && Math.min(a.x, c.x) < b.x + b.w;
  return a.x > b.x && a.x < b.x + b.w && Math.max(a.y, c.y) > b.y && Math.min(a.y, c.y) < b.y + b.h;
}
const segments = (ps: Point[]) => ps.slice(1).map((p, i) => [ps[i]!, p] as const);

function spanOf(layout: SchemaLayout, relation: string, columns: string[]) {
  const cells = layout.rows.find((r) => r.relation === relation)!.cells.filter((c) => columns.includes(c.column));
  return { left: Math.min(...cells.map((c) => c.box.x)), right: Math.max(...cells.map((c) => c.box.x + c.box.w)), top: cells[0]!.box.y, bottom: cells[0]!.box.y + cells[0]!.box.h };
}

describe("layoutRelationalSchema", () => {
  it("orders rows by relation and cells with PK columns first", () => {
    const result = mapping("library.er.yaml");
    const layout = layoutRelationalSchema(result);
    expect(layout.rows.map((r) => r.relation)).toEqual(result.relations.map((r) => r.name));
    const borrows = layout.rows.find((r) => r.relation === "BORROWS")!;
    expect(borrows.cells.map((c) => c.column)).toEqual(["MEMBER_MemberId", "COPY_BOOK_ISBN", "COPY_CopyNo", "LoanDate", "DueDate"]);
    expect(borrows.cells.map((c) => c.pk)).toEqual([true, true, true, false, false]);
    for (const row of layout.rows) {
      const first = row.cells[0]!.box;
      expect(row.nameBox.x).toBe(first.x);
      expect(row.nameBox.y + row.nameBox.h).toBeLessThanOrEqual(first.y - 6);
      row.cells.forEach((c, i) => {
        expect(c.box.y).toBe(first.y);
        expect(c.box.h).toBe(30);
        expect(c.box.w).toBeGreaterThanOrEqual(48);
        if (i) expect(c.box.x).toBe(row.cells[i - 1]!.box.x + row.cells[i - 1]!.box.w);
      });
    }
    expect(new Set(layout.rows.map((r) => r.cells[0]!.box.x)).size).toBe(1);
    // Rows stack top to bottom.
    layout.rows.slice(1).forEach((r, i) => expect(r.nameBox.y).toBeGreaterThan(layout.rows[i]!.cells[0]!.box.y + 30));
  });

  it.each(examples)("%s: arrows are orthogonal, start and end on the right spans and avoid every box", (name) => {
    const result = mapping(name);
    const layout = layoutRelationalSchema(result);
    expect(layout.arrows).toHaveLength(result.relations.reduce((n, r) => n + r.foreignKeys.length, 0));
    const boxes = layout.rows.flatMap((r) => [r.nameBox, ...r.cells.map((c) => c.box)]);
    for (const box of boxes) {
      expect(box.x).toBeGreaterThanOrEqual(0);
      expect(box.y).toBeGreaterThanOrEqual(0);
      expect(box.x + box.w).toBeLessThanOrEqual(layout.width);
      expect(box.y + box.h).toBeLessThanOrEqual(layout.height);
    }
    for (const relation of result.relations) {
      relation.foreignKeys.forEach((fk, index) => {
        const arrow = layout.arrows.find((a) => a.id === `FK:${relation.name}.${index}`)!;
        expect(arrow).toMatchObject({ relation: relation.name, index, target: fk.references.relation });
        const ps = arrow.points;
        for (const p of ps) {
          expect(p.x).toBeGreaterThanOrEqual(0);
          expect(p.x).toBeLessThanOrEqual(layout.width);
          expect(p.y).toBeGreaterThanOrEqual(0);
          expect(p.y).toBeLessThanOrEqual(layout.height);
        }
        for (const [a, b] of segments(ps)) {
          expect(a.x === b.x || a.y === b.y).toBe(true);
          for (const box of boxes) expect(crosses(a, b, box), `${arrow.id} crosses a box`).toBe(false);
        }
        const out = spanOf(layout, relation.name, fk.columns);
        expect(ps[0]!.y).toBe(out.bottom);
        expect(ps[0]!.x).toBeGreaterThan(out.left);
        expect(ps[0]!.x).toBeLessThan(out.right);
        expect(ps[1]!.y).toBeGreaterThan(ps[0]!.y);
        const tip = ps[ps.length - 1]!;
        const into = spanOf(layout, fk.references.relation, fk.references.columns);
        expect(tip.y).toBe(into.top);
        expect(tip.x).toBeGreaterThan(into.left);
        expect(tip.x).toBeLessThan(into.right);
        expect(ps[ps.length - 2]!.y).toBeLessThan(tip.y);
        expect(ps.some((p) => boxes.some((b) => inside(p, b)))).toBe(false);
      });
    }
  });

  it.each(examples)("%s: no two arrows share a collinear stretch", (name) => {
    const layout = layoutRelationalSchema(mapping(name));
    const segs = layout.arrows.flatMap((a) => segments(a.points).filter(([p, q]) => p.x !== q.x || p.y !== q.y).map(([p, q]) => ({ id: a.id, p, q })));
    for (const s of segs) {
      for (const t of segs) {
        if (s.id >= t.id) continue;
        const overlap = (a1: number, a2: number, b1: number, b2: number) => Math.min(Math.max(a1, a2), Math.max(b1, b2)) > Math.max(Math.min(a1, a2), Math.min(b1, b2));
        const sh = s.p.y === s.q.y, th = t.p.y === t.q.y;
        if (sh && th && s.p.y === t.p.y) expect(overlap(s.p.x, s.q.x, t.p.x, t.q.x), `${s.id} / ${t.id}`).toBe(false);
        if (!sh && !th && s.p.x === t.p.x) expect(overlap(s.p.y, s.q.y, t.p.y, t.q.y), `${s.id} / ${t.id}`).toBe(false);
      }
    }
    // Trunk lanes are unique and 10 px apart.
    const trunks = layout.arrows.map((a) => a.points[2]!.x).sort((a, b) => a - b);
    expect(new Set(trunks).size).toBe(trunks.length);
    trunks.slice(1).forEach((x, i) => expect(x - trunks[i]!).toBe(10));
  });

  it("routes a self-reference down, out to its trunk, and back into the same row from above", () => {
    const layout = layoutRelationalSchema(mapping("company-project.er.yaml"));
    const self = layout.arrows.find((a) => a.relation === "EMPLOYEE")!;
    expect(self.target).toBe("EMPLOYEE");
    const row = layout.rows.find((r) => r.relation === "EMPLOYEE")!;
    const [start, down, out, up, over, tip] = self.points;
    expect(start!.y).toBe(row.cells[0]!.box.y + 30);
    expect(down!.y).toBeGreaterThan(start!.y);
    expect(out!.x).toBeLessThan(row.cells[0]!.box.x);
    expect(up!.y).toBeLessThan(row.cells[0]!.box.y);
    expect(up!.y).toBeGreaterThan(row.nameBox.y + row.nameBox.h);
    expect(over!.x).toBe(tip!.x);
    expect(tip!.y).toBe(row.cells[0]!.box.y);
  });

  it("spreads arrows leaving or entering the same span", () => {
    const layout = layoutRelationalSchema(mapping("watercraft-lattice.er.yaml"));
    const amphibian = layout.arrows.filter((a) => a.relation === "AMPHIBIAN");
    expect(amphibian).toHaveLength(2);
    expect(amphibian[0]!.points[0]!.x).not.toBe(amphibian[1]!.points[0]!.x);
    const tips = layout.arrows.filter((a) => a.target === "VEHICLE").map((a) => a.points.at(-1)!.x);
    expect(new Set(tips).size).toBe(tips.length);
  });

  it("gives the innermost trunk to the shortest arrow", () => {
    const layout = layoutRelationalSchema(mapping("company-project.er.yaml"));
    const travel = (ps: Point[]) => Math.abs(ps[3]!.y - ps[2]!.y);
    const sorted = [...layout.arrows].sort((a, b) => b.points[2]!.x - a.points[2]!.x);
    sorted.slice(1).forEach((a, i) => expect(travel(a.points)).toBeGreaterThanOrEqual(travel(sorted[i]!.points)));
  });
});

describe("relational schema SVG", () => {
  it("is deterministic and carries the documented groups", () => {
    const result = mapping("company-project.er.yaml");
    const svg = relationalSchemaSvg(result);
    expect(relationalSchemaSvg(mapping("company-project.er.yaml"))).toBe(svg);
    expect(renderRelationalSchemaSvg(layoutRelationalSchema(result))).toBe(svg);
    expect(formatMapping(result, "svg")).toBe(svg);
    const layout = layoutRelationalSchema(result);
    expect(svg).toMatch(new RegExp(`^<svg xmlns="http://www.w3.org/2000/svg" width="${layout.width}" height="${layout.height}" viewBox="0 0 ${layout.width} ${layout.height}" font-family="Inter, Helvetica, Arial, sans-serif">`));
    expect(svg).toContain('<g data-id="R:EMPLOYEE" class="rel-relation">');
    expect(svg).toContain('<g data-id="C:EMPLOYEE.EmployeeId" class="rel-column rel-pk"><rect');
    expect(svg).toContain('<g data-id="C:EMPLOYEE.Name" class="rel-column"><rect');
    expect(svg).toMatch(/<g data-id="FK:EMPLOYEE\.0" class="rel-fk"><polyline points="[^"]+" fill="none"[^>]*\/><polygon /);
    expect(svg.match(/class="rel-fk"/g)).toHaveLength(layout.arrows.length);
    expect(svg.match(/rel-pk/g)).toHaveLength(layout.rows.flatMap((r) => r.cells).filter((c) => c.pk).length);
    expect(svg.match(/<line /g)).toHaveLength(layout.rows.flatMap((r) => r.cells).filter((c) => c.pk).length);
    expect(svg).not.toMatch(/#eef1f4/);
  });

  it("escapes names", () => {
    const result: MappingResult = {
      notes: [],
      relations: [{
        name: "A<&>", step: 1, elementIds: [], reason: "", steps: [],
        columns: [{ name: "x\"'", sourceIds: [], notNull: true }], primaryKey: ["x\"'"], uniqueKeys: [], foreignKeys: [],
      }],
    };
    const svg = relationalSchemaSvg(result);
    expect(svg).toContain("A&lt;&amp;&gt;");
    expect(svg).toContain('data-id="C:A&lt;&amp;&gt;.x&quot;&#39;"');
  });
});

describe("chen map svg/png", () => {
  let dir: string;
  beforeEach(() => { dir = mkdtempSync(join(tmpdir(), "chen-schema-")); });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));
  const model = "examples/company-project.er.yaml";

  it("prints or writes SVG", async () => {
    const printed = await mapCommand(model, { format: "svg" });
    expect(printed.exitCode).toBe(0);
    expect(printed.stdout + "\n").toBe(relationalSchemaSvg(mapping("company-project.er.yaml")));
    const out = join(dir, "schema.svg");
    const written = await mapCommand(model, { format: "svg", out });
    expect(written).toMatchObject({ exitCode: 0, stdout: out });
    expect(readFileSync(out, "utf8")).toBe(printed.stdout + "\n");
  });

  it("writes PNG only with -o", async () => {
    const missing = await mapCommand(model, { format: "png" });
    expect(missing).toEqual({ exitCode: 2, stdout: "", stderr: "PNG output needs -o <file.png>." });
    const out = join(dir, "schema.png");
    const written = await mapCommand(model, { format: "png", out });
    expect(written).toMatchObject({ exitCode: 0, stdout: out });
    expect(readFileSync(out).subarray(0, 8)).toEqual(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]));
    const copy = join(dir, "copy.er.yaml");
    copyFileSync(model, copy);
    expect((await mapCommand(copy, { format: "png", out: copy })).exitCode).toBe(2);
    expect(readFileSync(copy, "utf8")).toBe(readFileSync(model, "utf8"));
  });

  it("MCP map_er adds svg only when diagram is true", async () => {
    const io = { readText: async (path: string) => readFileSync(path, "utf8"), write: async () => {} };
    const text = (r: Awaited<ReturnType<typeof mapEr>>) => JSON.parse((r.content[0] as { text: string }).text);
    expect(text(await mapEr({ path: model, diagram: true }, io)).svg).toBe(relationalSchemaSvg(mapping("company-project.er.yaml")));
    expect(text(await mapEr({ path: model }, io))).not.toHaveProperty("svg");
    expect(text(await mapEr({ path: model, diagram: false }, io))).not.toHaveProperty("svg");
  });
});
