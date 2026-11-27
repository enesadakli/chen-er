import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { stringify } from "yaml";
import { mapText } from "../src/app/map.js";
import { normalize, parseModel } from "../src/core/normalize.js";
import { formatMapping, mapModel, mappingMarkdown, mappingSql, mappingText, type MappingResult } from "../src/core/map/index.js";
import type { CategoryInput, ModelInput } from "../src/core/schema.js";

const entity = (name: string) => ({ attrs: [name, "Description"], keys: [[name]] });
function mapping(input: Omit<ModelInput, "version">): MappingResult {
  const result = mapModel(normalize({ version: 1, ...input }));
  expect(result.diagnostics.filter((d) => d.severity === "error")).toEqual([]);
  expect(result.mapping).toBeDefined();
  return result.mapping!;
}
const table = (result: MappingResult, name: string) => result.relations.find((r) => r.name === name)!;
const binary = (a: string, b: string) => mapping({
  entities: { CLINIC: entity("ClinicId"), VISIT: entity("VisitId") },
  relationships: { RECEIVES: { ends: [{ entity: "CLINIC", card: a }, { entity: "VISIT", card: b }], attrs: ["ReceivedOn"] } },
});

describe("ER-to-relational mapping", () => {
  it("step 1 flattens composite keys, preserves alternate keys, omits derived attributes", () => {
    const result = mapping({ entities: { SHOP: {
      attrs: [{ name: "Address", parts: ["City", "Street"] }, "Registration", { name: "Age", derived: true }],
      keys: [["Address"], ["Registration"]],
    } } });
    const shop = table(result, "SHOP");
    expect(shop.step).toBe(1);
    expect(shop.primaryKey).toEqual(["Address_City", "Address_Street"]);
    expect(shop.uniqueKeys).toEqual([["Registration"]]);
    expect(shop.columns.every((c) => c.notNull)).toBe(true);
    expect(result.notes.join("\n")).toContain("A:SHOP.Age: derived attribute omitted");
  });

  it("step 2 builds nested weak owners in dependency order and carries identifying attrs", () => {
    const result = mapping({ entities: {
      PAGE: { weak: true, attrs: ["PageNo"], partialKey: ["PageNo"] },
      VOLUME: { weak: true, attrs: ["VolumeNo"], partialKey: ["VolumeNo"] },
      BOOK: entity("BookId"),
    }, relationships: {
      PAGE_OF: { identifies: "PAGE", ends: [{ entity: "PAGE", card: "1..1" }, { entity: "VOLUME", card: "0..N" }], attrs: ["PrintedOn"] },
      VOLUME_OF: { identifies: "VOLUME", ends: [{ entity: "BOOK", card: "0..N" }, { entity: "VOLUME", card: "1..1" }] },
    } });
    expect(result.relations.map((r) => r.name)).toEqual(["BOOK", "VOLUME", "PAGE"]);
    expect(table(result, "PAGE").primaryKey).toEqual(["VOLUME_BOOK_BookId", "VOLUME_VolumeNo", "PageNo"]);
    expect(table(result, "PAGE").columns.some((c) => c.name === "PrintedOn")).toBe(true);
    expect(table(result, "VOLUME").foreignKeys[0]!.references.columns).toEqual(["BookId"]);
  });

  it("step 2 supports a jointly identifying owner set", () => {
    const result = mapping({ entities: {
      SHOP: entity("ShopId"), ITEM: entity("ItemId"),
      STOCK: { weak: true, attrs: ["Batch"], partialKey: ["Batch"] },
    }, relationships: { STOCK_OF: { identifies: "STOCK", ends: [
      { entity: "SHOP", card: "0..N" }, { entity: "ITEM", card: "0..N" }, { entity: "STOCK", card: "1..1" },
    ] } } });
    expect(table(result, "STOCK").primaryKey).toEqual(["SHOP_ShopId", "ITEM_ItemId", "Batch"]);
    expect(table(result, "STOCK").foreignKeys).toHaveLength(2);
  });

  it.each([
    ["0..1", "1..1", "VISIT", true, false],
    ["1..1", "0..1", "CLINIC", true, false],
    ["0..1", "0..1", "CLINIC", false, true],
    ["1..1", "1..1", "CLINIC", true, true],
  ])("step 3 chooses the total end or breaks a tie (%s, %s)", (a, b, destination, notNull, tie) => {
    const result = binary(a, b);
    const out = table(result, destination);
    expect(out.steps.at(-1)!.step).toBe(3);
    const fk = out.foreignKeys[0]!;
    expect(out.uniqueKeys).toContainEqual(fk.columns);
    expect(out.columns.find((c) => c.name === fk.columns[0])!.notNull).toBe(notNull);
    expect(out.columns.some((c) => c.name === "ReceivedOn")).toBe(true);
    expect(out.steps.at(-1)!.reason.includes("lexical order")).toBe(tie);
    expect(mappingSql(result)).toContain(`UNIQUE (${fk.columns.join(", ")})`);
  });

  it.each([["0..N", "1..1"], ["1..3", "0..1"], ["0..M", "0..1"], ["0..*", "0..1"]])(
    "step 4 pins own-end participation: CLINIC %s VISIT %s puts FK on VISIT", (a, b) => {
      const result = binary(a, b);
      expect(table(result, "CLINIC").foreignKeys).toEqual([]);
      const visit = table(result, "VISIT");
      expect(visit.steps.at(-1)!.step).toBe(4);
      expect(visit.foreignKeys[0]!.references.relation).toBe("CLINIC");
      expect(visit.columns.find((c) => c.name === "CLINIC_ClinicId")!.notNull).toBe(b === "1..1");
    },
  );

  it("step 4 also pins reversed end order and reports unenforceable owner participation", () => {
    const result = binary("1..1", "1..N");
    expect(table(result, "CLINIC").foreignKeys[0]!.references.relation).toBe("VISIT");
    expect(result.notes.join("\n")).toContain("RECEIVES#1 (E:VISIT 1..N)");
  });

  it("step 5 uses both PKs and relationship attrs, and reports finite bounds", () => {
    const result = binary("2..3", "0..N");
    const out = table(result, "RECEIVES");
    expect(out.step).toBe(5);
    expect(out.primaryKey).toEqual(["CLINIC_ClinicId", "VISIT_VisitId"]);
    expect(out.foreignKeys).toHaveLength(2);
    expect(out.columns.some((c) => c.name === "ReceivedOn")).toBe(true);
    expect(result.notes.join("\n")).toContain("finite maximum 3");
    expect(result.notes.join("\n")).toContain("minimum participation 2");
  });

  it("step 6 maps multivalued composite values and relationship-owned values", () => {
    const result = mapping({ entities: {
      SHOP: { attrs: ["ShopId", { name: "Contact", multivalued: true, parts: ["Kind", "Number"] }], keys: [["ShopId"]] },
      ITEM: entity("ItemId"),
    }, relationships: { SELLS: { ends: [{ entity: "SHOP", card: "0..N" }, { entity: "ITEM", card: "0..N" }], attrs: [{ name: "Tags", multivalued: true }] } } });
    expect(table(result, "SHOP_Contact").primaryKey).toEqual(["SHOP_ShopId", "Contact_Kind", "Contact_Number"]);
    expect(table(result, "SELLS_Tags").primaryKey).toEqual(["SELLS_SHOP_ShopId", "SELLS_ITEM_ItemId", "Tags"]);
    expect(table(result, "SHOP").columns.some((c) => c.name.startsWith("Contact"))).toBe(false);
    expect(table(result, "SELLS_Tags").step).toBe(6);
  });

  it("step 7 excludes max=1 end FKs from PK but keeps all FKs and marks the convention", () => {
    const result = mapping({ entities: { SHOP: entity("ShopId"), ITEM: entity("ItemId"), COURIER: entity("CourierId") },
      relationships: { DELIVERS: { ends: [{ entity: "SHOP", card: "0..N" }, { entity: "ITEM", card: "1..N" }, { entity: "COURIER", card: "0..1" }] } } });
    const out = table(result, "DELIVERS");
    expect(out.step).toBe(7);
    expect(out.primaryKey).toEqual(["SHOP_ShopId", "ITEM_ItemId"]);
    expect(out.foreignKeys).toHaveLength(3);
    expect(out.uniqueKeys).toEqual([["COURIER_CourierId"]]);
    expect(out.reason).toContain("max=1 ends excluded");
    expect(result.notes.join("\n")).toContain("functional-dependency assumption");
  });

  it("step 7 handles all-to-one ends without inventing an empty PK", () => {
    const result = mapping({ entities: { SHOP: entity("ShopId"), ITEM: entity("ItemId"), COURIER: entity("CourierId") },
      relationships: { DELIVERS: { ends: ["SHOP", "ITEM", "COURIER"].map((name) => ({ entity: name, card: "0..1" })) } } });
    expect(table(result, "DELIVERS").primaryKey).toHaveLength(3);
    expect(table(result, "DELIVERS").uniqueKeys).toHaveLength(3);
    expect(result.notes.join("\n")).toContain("many-end PK is empty");
  });

  it("step 8A inherits identity down a specialization chain and mentions alternatives", () => {
    const result = mapping({ entities: { STAFF: entity("StaffId"), CLINICIAN: { attrs: ["License"], keys: [["License"]] }, SURGEON: { attrs: ["Specialty"] } },
      specializations: [
        { supertype: "STAFF", subtypes: ["CLINICIAN"], disjointness: "disjoint", completeness: "total" },
        { supertype: "CLINICIAN", subtypes: ["SURGEON"], disjointness: "overlapping", completeness: "partial" },
      ] });
    expect(result.relations.map((r) => r.name)).toEqual(["STAFF", "CLINICIAN", "SURGEON"]);
    expect(table(result, "SURGEON").primaryKey).toEqual(["StaffId"]);
    expect(table(result, "CLINICIAN").uniqueKeys).toEqual([["License"]]);
    expect(table(result, "CLINICIAN").step).toBe(8);
    expect(result.notes.join("\n")).toContain("8B");
    expect(result.notes.join("\n")).toContain("8C");
    expect(result.notes.join("\n")).toContain("8D");
  });

  it("step 8A reuses an explicitly declared superclass PK column", () => {
    const result = mapping({ entities: { STAFF: entity("StaffId"), CLINICIAN: entity("StaffId") }, specializations: [
      { supertype: "STAFF", subtypes: ["CLINICIAN"], disjointness: "disjoint", completeness: "partial" },
    ] });
    expect(table(result, "CLINICIAN").columns.filter((c) => c.name === "StaffId")).toHaveLength(1);
    expect(table(result, "CLINICIAN").uniqueKeys).toEqual([]);
  });

  it("uses referenced end roles for recursive FK names", () => {
    const result = mapping({ entities: { STAFF: entity("StaffId") }, relationships: { SUPERVISES: { ends: [
      { id: "boss", entity: "STAFF", role: "supervisor", card: "0..N" },
      { id: "junior", entity: "STAFF", role: "trainee", card: "0..1" },
    ] }, MENTORS: { ends: [
      { entity: "STAFF", role: "mentor", card: "0..N" }, { entity: "STAFF", role: "mentee", card: "0..N" },
    ] } } });
    expect(table(result, "STAFF").foreignKeys[0]!.columns).toEqual(["supervisor_StaffId"]);
    expect(table(result, "MENTORS").primaryKey).toEqual(["mentor_StaffId", "mentee_StaffId"]);
  });

  it("suffixes table and column collisions deterministically and reports them", () => {
    const result = mapping({ entities: {
      SHOP: { attrs: ["ShopId", "ITEM_ItemId", "a_b", { name: "a", parts: ["b", "c"] }, { name: "Tags", multivalued: true }], keys: [["ShopId"]] },
      ITEM: entity("ItemId"), SHOP_Tags: entity("TagId"),
    }, relationships: {
      SELLS: { ends: [{ entity: "SHOP", card: "0..1" }, { entity: "ITEM", card: "0..N" }] },
      SHOP: { ends: [{ entity: "SHOP", card: "0..N" }, { entity: "ITEM", card: "0..N" }] },
    } });
    expect(table(result, "SHOP").columns.map((c) => c.name)).toContain("a_b_2");
    expect(table(result, "SHOP").foreignKeys[0]!.columns).toEqual(["SELLS_ItemId"]);
    expect(result.relations.map((r) => r.name)).toContain("SHOP_2");
    expect(result.relations.map((r) => r.name)).toContain("SHOP_Tags_2");
    expect(result.notes.filter((n) => n.includes("name collision"))).toHaveLength(3);
  });

  it("names every repeated target FK by relationship, including every composite PK component", () => {
    const input: Omit<ModelInput, "version"> = { entities: {
      CLINIC: entity("ClinicId"), STAFF: { attrs: ["Region", "StaffNo"], keys: [["Region", "StaffNo"]] },
    }, relationships: {
      DISCHARGES: { ends: [{ entity: "STAFF", card: "0..N" }, { entity: "CLINIC", card: "0..1" }] },
      ATTENDS: { ends: [{ entity: "CLINIC", card: "1..1" }, { entity: "STAFF", card: "0..N" }] },
    } };
    const result = mapping(input);
    const out = table(result, "CLINIC");
    expect(out.foreignKeys.map((fk) => fk.columns)).toEqual([
      ["ATTENDS_Region", "ATTENDS_StaffNo"], ["DISCHARGES_Region", "DISCHARGES_StaffNo"],
    ]);
    expect(out.foreignKeys.every((fk) => fk.references.columns.join(",") === "Region,StaffNo")).toBe(true);
    expect(out.columns.find((c) => c.name === "ATTENDS_StaffNo")!.notNull).toBe(true);
    expect(out.columns.find((c) => c.name === "DISCHARGES_StaffNo")!.notNull).toBe(false);
    expect(result.notes.some((n) => n.includes("name collision"))).toBe(false);
    expect(mapping({ ...input, relationships: Object.fromEntries(Object.entries(input.relationships!).reverse()) })).toEqual(result);
  });

  it("preserves an explicit role while naming the unroled reference by relationship", () => {
    const result = mapping({ entities: { CLINIC: entity("ClinicId"), STAFF: entity("StaffId") }, relationships: {
      ATTENDS: { ends: [{ entity: "CLINIC", card: "1..1" }, { entity: "STAFF", card: "0..N", role: "attending" }] },
      DISCHARGES: { ends: [{ entity: "CLINIC", card: "0..1" }, { entity: "STAFF", card: "0..N" }] },
    } });
    expect(table(result, "CLINIC").foreignKeys.map((fk) => fk.columns)).toEqual([["attending_StaffId"], ["DISCHARGES_StaffId"]]);
  });

  it("reserves future relationship attrs and explicit-role names before allocating unroled FKs", () => {
    const result = mapping({ entities: { SHOP: entity("ShopId"), ITEM: entity("ItemId"), SUPPLIER: entity("ItemId") }, relationships: {
      BUYS: { ends: [{ entity: "SHOP", card: "0..1" }, { entity: "ITEM", card: "0..N" }] },
      ORDERS: { ends: [{ entity: "SHOP", card: "0..1" }, { entity: "SUPPLIER", card: "0..N", role: "BUYS" }], attrs: ["ITEM_ItemId"] },
    } });
    // Entity and relationship prefixes both collide; the numeric suffix is a last resort.
    expect(table(result, "SHOP").foreignKeys.map((fk) => fk.columns)).toEqual([["BUYS_ItemId_2"], ["BUYS_ItemId"]]);
    expect(table(result, "SHOP").columns.some((c) => c.name === "ITEM_ItemId")).toBe(true);
    expect(result.notes.join("\n")).toContain("BUYS_ItemId renamed to BUYS_ItemId_2");
  });

  it("uses a relationship prefix when another target's explicit role collides with the entity prefix", () => {
    const result = mapping({ entities: { SHOP: entity("ShopId"), ITEM: entity("ItemId"), SUPPLIER: entity("ItemId") }, relationships: {
      BUYS: { ends: [{ entity: "SHOP", card: "0..1" }, { entity: "ITEM", card: "0..N" }] },
      ORDERS: { ends: [{ entity: "SHOP", card: "0..1" }, { entity: "SUPPLIER", card: "0..N", role: "ITEM" }] },
    } });
    expect(table(result, "SHOP").foreignKeys.map((fk) => fk.columns)).toEqual([["BUYS_ItemId"], ["ITEM_ItemId"]]);
    expect(result.notes.some((n) => n.includes("name collision"))).toBe(false);
  });

  it("uses numeric suffixes only after both entity and relationship prefixes collide", () => {
    const result = mapping({ entities: {
      SHOP: { attrs: ["ShopId", "item_ItemId", "BUYS_ItemId"], keys: [["ShopId"]] }, ITEM: entity("ItemId"),
    }, relationships: { BUYS: { ends: [{ entity: "SHOP", card: "0..1" }, { entity: "ITEM", card: "0..N" }] } } });
    expect(table(result, "SHOP").foreignKeys[0]!.columns).toEqual(["BUYS_ItemId_2"]);
    expect(result.notes.join("\n")).toContain("R:BUYS, BUYS#1, E:ITEM: name collision; BUYS_ItemId renamed to BUYS_ItemId_2");
  });

  it("propagates descriptive identifying FK names through weak PK chains", () => {
    const result = mapping({ entities: {
      BOOK: entity("BookId"), VOLUME: { weak: true, attrs: ["VolumeNo"], partialKey: ["VolumeNo"] },
      PAGE: { weak: true, attrs: ["PageNo"], partialKey: ["PageNo"] },
    }, relationships: {
      VOLUME_OF: { identifies: "VOLUME", ends: [{ entity: "BOOK", card: "0..N" }, { entity: "VOLUME", card: "1..1" }] },
      INDEXES: { ends: [{ entity: "BOOK", card: "0..N" }, { entity: "VOLUME", card: "0..1" }] },
      PAGE_OF: { identifies: "PAGE", ends: [{ entity: "VOLUME", card: "0..N" }, { entity: "PAGE", card: "1..1" }] },
    } });
    const volume = table(result, "VOLUME"), page = table(result, "PAGE");
    expect(volume.primaryKey).toEqual(["VOLUME_OF_BookId", "VolumeNo"]);
    expect(volume.foreignKeys.map((fk) => fk.columns)).toEqual([["VOLUME_OF_BookId"], ["INDEXES_BookId"]]);
    expect(page.primaryKey).toEqual(["VOLUME_VOLUME_OF_BookId", "VOLUME_VolumeNo", "PageNo"]);
    expect(page.foreignKeys[0]!.references.columns).toEqual(volume.primaryKey);
  });

  it("rejects invalid lint input and unrepresentable keys instead of returning partial tables", () => {
    for (const input of [
      { entities: { SHOP: { attrs: ["Name"] } } },
      { entities: { SHOP: { attrs: [{ name: "Id", derived: true }], keys: [["Id"]] } } },
      { entities: { SHOP: { attrs: [{ name: "Id", multivalued: true }], keys: [["Id"]] } } },
      { entities: { SHOP: entity("Id") }, relationships: { VISITS: { ends: [{ entity: "SHOP", card: "0..N" }, { entity: "MISSING", card: "0..1" }] } } },
    ]) {
      const result = mapText(stringify({ version: 1, ...input }));
      expect(result.mapping).toBeUndefined();
      expect(result.diagnostics.some((d) => d.severity === "error")).toBe(true);
    }
  });

  it("rejects specialization cycles", () => {
    for (const pairs of [[["SHOP", "ITEM"], ["ITEM", "SHOP"]]]) {
      const result = mapModel(normalize({ version: 1, entities: { SHOP: entity("ShopId"), ITEM: entity("ItemId"), COURIER: entity("CourierId") },
        specializations: pairs.map(([supertype, subtype]) => ({ supertype: supertype!, subtypes: [subtype!], disjointness: "disjoint", completeness: "partial" })) }));
      expect(result.mapping).toBeUndefined();
      expect(result.diagnostics.some((d) => d.rule === "specialization-cycle" && d.severity === "error")).toBe(true);
    }
  });

  it("step 8A reuses a common ancestor key in a multiple-inheritance lattice", () => {
    const result = mapping({ entities: { STAFF: entity("StaffId"), CLINICIAN: {}, RESEARCHER: {}, SPECIALIST: {} }, specializations: [
      { supertype: "STAFF", subtypes: ["CLINICIAN", "RESEARCHER"], disjointness: "overlapping", completeness: "partial" },
      { supertype: "CLINICIAN", subtypes: ["SPECIALIST"], disjointness: "disjoint", completeness: "partial" },
      { supertype: "RESEARCHER", subtypes: ["SPECIALIST"], disjointness: "disjoint", completeness: "partial" },
    ] });
    const out = table(result, "SPECIALIST");
    expect(out.primaryKey).toEqual(["StaffId"]);
    expect(out.columns).toHaveLength(1);
    expect(out.foreignKeys.map((fk) => fk.references.relation)).toEqual(["CLINICIAN", "RESEARCHER"]);
    expect(out.foreignKeys.every((fk) => fk.columns[0] === "StaffId")).toBe(true);
  });

  it("step 8A preserves independent superclass identities as candidate keys", () => {
    const result = mapping({ entities: { CLINICIAN: entity("License"), RESEARCHER: entity("ResearcherId"), SPECIALIST: {} }, specializations: [
      { supertype: "RESEARCHER", subtypes: ["SPECIALIST"], disjointness: "disjoint", completeness: "partial" },
      { supertype: "CLINICIAN", subtypes: ["SPECIALIST"], disjointness: "disjoint", completeness: "partial" },
    ] });
    const out = table(result, "SPECIALIST");
    expect(out.primaryKey).toEqual(["License"]);
    expect(out.uniqueKeys).toEqual([["RESEARCHER_ResearcherId"]]);
    expect(out.foreignKeys).toHaveLength(2);
    expect(result.notes.join("\n")).toContain("Their correspondence is represented by the subclass row");
  });

  it("emits deferred SQL FKs for a dependency cycle and quotes identifiers safely", () => {
    const result = mapping({ entities: { ORDER: entity("Order-Id"), MEMBER: entity("MemberId") }, relationships: {
      PLACES: { ends: [{ entity: "ORDER", card: "0..1" }, { entity: "MEMBER", card: "0..N" }] },
      PREFERS: { ends: [{ entity: "ORDER", card: "0..N" }, { entity: "MEMBER", card: "0..1" }] },
    } });
    const sql = mappingSql(result, "VARCHAR(100)");
    expect(sql).toContain('CREATE TABLE "ORDER"');
    expect(sql).toContain('"Order-Id" VARCHAR(100) NOT NULL');
    expect(sql).toContain("ALTER TABLE");
    expect(sql.lastIndexOf("CREATE TABLE")).toBeLessThan(sql.indexOf("ALTER TABLE"));
    expect(() => mappingSql(result, "TEXT); DROP TABLE MEMBER; --")).toThrow();
  });

  it("remains deterministic when entity and relationship declarations are reordered", () => {
    const input: ModelInput = { version: 1, entities: { SHOP: entity("ShopId"), ITEM: entity("ItemId") }, relationships: {
      STOCKS: { ends: [{ entity: "SHOP", card: "0..N" }, { entity: "ITEM", card: "0..1" }] },
      SELLS: { ends: [{ entity: "SHOP", card: "0..N" }, { entity: "ITEM", card: "0..N" }] },
    } };
    const reverse = { ...input, entities: Object.fromEntries(Object.entries(input.entities).reverse()), relationships: Object.fromEntries(Object.entries(input.relationships!).reverse()) };
    expect(mapModel(normalize(reverse)).mapping).toEqual(mapModel(normalize(input)).mapping);
  });

  it.each(["campus", "ternary"])("snapshots Markdown and SQL for %s", async (name) => {
    const result = mapText(readFileSync(`bench/fixtures/${name}.er.yaml`, "utf8"));
    expect(result.mapping).toBeDefined();
    await expect(mappingMarkdown(result.mapping!)).toMatchFileSnapshot(`../docs/mapping/${name}.md`);
    await expect(mappingSql(result.mapping!)).toMatchFileSnapshot(`../docs/mapping/${name}.sql`);
  });
});

describe("EER mapping diagnostics and notes", () => {
  it("step 9 gives a category with different superclass keys a surrogate key referenced by each superclass", () => {
    const result = mapping({ entities: { PERSON: entity("Ssn"), CLUB: entity("Code"), PAYER: { attrs: ["Email"] }, BILL: entity("No") },
      relationships: { PAYS: { ends: [{ entity: "PAYER", card: "0..N" }, { entity: "BILL", card: "1..1" }] } },
      categories: [{ supertypes: ["PERSON", "CLUB"], subtype: "PAYER", completeness: "partial" }] });
    const payer = result.relations.find((r) => r.name === "PAYER")!;
    expect(payer).toMatchObject({ step: 9, elementIds: ["E:PAYER", "U:PAYER.0", "E:PERSON", "E:CLUB"], primaryKey: ["PAYER_id"] });
    expect(payer.columns.map((c) => [c.name, c.notNull])).toEqual([["PAYER_id", true], ["Email", false]]);
    for (const name of ["PERSON", "CLUB"]) {
      const superclass = result.relations.find((r) => r.name === name)!;
      expect(superclass.columns.find((c) => c.name === "PAYER_id")).toMatchObject({ notNull: false, sourceIds: ["U:PAYER.0", `E:${name}`] });
      expect(superclass.foreignKeys).toContainEqual({ columns: ["PAYER_id"], references: { relation: "PAYER", columns: ["PAYER_id"] }, sourceIds: ["U:PAYER.0", `E:${name}`] });
      expect(superclass.uniqueKeys).toContainEqual(["PAYER_id"]);
      expect(superclass.steps.map((step) => step.step)).toEqual([1, 9]);
    }
    expect(result.relations.findIndex((r) => r.name === "PAYER")).toBeLessThan(result.relations.findIndex((r) => r.name === "PERSON"));
    expect(result.relations.find((r) => r.name === "BILL")!.foreignKeys[0]!.references).toEqual({ relation: "PAYER", columns: ["PAYER_id"] });
    expect(result.notes.some((n) => n.startsWith("categories.0 (E:PAYER): step 9") && n.includes("surrogate key PAYER.PAYER_id") && n.includes("exactly one superclass table"))).toBe(true);
  });

  it("step 9 makes the surrogate FK NOT NULL for a total category", () => {
    const result = mapping({ entities: { A: entity("Id"), B: entity("Code"), C: {} }, categories: [{ supertypes: ["A", "B"], subtype: "C", completeness: "total" }] });
    for (const name of ["A", "B"]) expect(result.relations.find((r) => r.name === name)!.columns.find((c) => c.name === "C_id")!.notNull).toBe(true);
    expect(result.notes.some((n) => n.includes("Total: every superclass row belongs to the category."))).toBe(true);
  });

  it("step 9 reuses a key shared by every superclass and references the category only when it is total", () => {
    const input = (completeness: "total" | "partial") => ({ entities: { SEDAN: entity("Vin"), VAN: entity("Vin"), LEASED: { attrs: ["Until"], keys: [["Until"]] } },
      categories: [{ supertypes: ["SEDAN", "VAN"], subtype: "LEASED", completeness }] });
    const total = mapping(input("total"));
    const leased = total.relations.find((r) => r.name === "LEASED")!;
    expect(leased).toMatchObject({ step: 9, primaryKey: ["Vin"], uniqueKeys: [["Until"]] });
    expect(leased.columns.map((c) => c.name)).toEqual(["Vin", "Until"]);
    expect(total.relations.find((r) => r.name === "SEDAN")!.foreignKeys).toEqual([{ columns: ["Vin"], references: { relation: "LEASED", columns: ["Vin"] }, sourceIds: ["U:LEASED.0", "E:SEDAN"] }]);
    const partial = mapping(input("partial"));
    expect(partial.relations.find((r) => r.name === "VAN")!.foreignKeys).toEqual([]);
    expect(partial.relations.find((r) => r.name === "VAN")!.steps.at(-1)!.reason).toContain("partial category cannot reference them by FK");
  });

  it.each([
    { name: "weak category", input: { entities: { A: entity("Id"), B: entity("Id"), C: { weak: true, attrs: ["No"], partialKey: ["No"] } },
      relationships: { OWNS: { identifies: "C", ends: [{ entity: "A", card: "0..N" }, { entity: "C", card: "1..1" }] } } }, message: "a weak category" },
    { name: "category subclass", input: { entities: { A: entity("Id"), B: entity("Id"), C: {} },
      specializations: [{ supertype: "A", subtypes: ["C"], disjointness: "disjoint" as const, completeness: "partial" as const }] }, message: "also a specialization subclass" },
    { name: "second category", input: { entities: { A: entity("Id"), B: entity("Id"), C: {} },
      extra: [{ supertypes: ["B", "A"], subtype: "C", completeness: "partial" as const }] }, message: "one category per entity" },
  ])("step 9 rejects a $name", ({ input, message }) => {
    const { extra = [], ...rest } = input as typeof input & { extra?: CategoryInput[] };
    const response = mapModel(normalize({ version: 1, ...rest, categories: [{ supertypes: ["A", "B"], subtype: "C", completeness: "partial" }, ...extra] }));
    expect(response.mapping).toBeUndefined();
    expect(response.diagnostics.some((d) => d.rule === "mapping" && d.message.includes(message))).toBe(true);
  });

  it("includes the defining attribute in option 8A notes", () => {
    const result = mapping({ entities: { A: entity("Id"), B: {} }, specializations: [
      { supertype: "A", subtypes: [{ entity: "B", predicate: "'cargo'" }], attribute: "Description", disjointness: "disjoint", completeness: "total" },
    ] });
    expect(result.notes.some((n) => n.includes("option 8A") && n.includes("Defining attribute: Description"))).toBe(true);
  });

  it.each([
    { subtypes: ["A"], rule: "specialization-self" },
    { subtypes: ["B", "B"], rule: "duplicate-subtype" },
  ])("blocks $rule before producing tables", ({ subtypes, rule }) => {
    const response = mapModel(normalize({ version: 1, entities: { A: entity("Id"), B: {} }, specializations: [
      { supertype: "A", subtypes, disjointness: "disjoint", completeness: "partial" },
    ] }));
    expect(response.mapping).toBeUndefined();
    expect(response.diagnostics.some((d) => d.rule === rule && d.severity === "error")).toBe(true);
  });
});

describe("attribute types", () => {
  it("carries typed entity, composite part, and relationship attributes into SQL and JSON without changing text/md", () => {
    const result = mapping({
      entities: {
        SHOP: {
          attrs: [
            { name: "ShopId", type: "INTEGER" },
            { name: "Address", parts: [{ name: "City", type: "VARCHAR(80)" }, "Street"] },
            { name: "Turnover", type: "DECIMAL(10,2)", derived: true },
          ],
          keys: [["ShopId"]],
        },
        ITEM: {
          attrs: [{ name: "ItemId", type: "BIGINT" }],
          keys: [["ItemId"]],
        },
      },
      relationships: {
        SELLS: {
          ends: [{ entity: "SHOP", card: "0..N" }, { entity: "ITEM", card: "0..N" }],
          attrs: [{ name: "Price", type: "DECIMAL(8,2)" }],
        },
      },
    });
    const shop = table(result, "SHOP");
    expect(shop.columns.find((c) => c.name === "ShopId")?.type).toBe("INTEGER");
    expect(shop.columns.find((c) => c.name === "Address_City")?.type).toBe("VARCHAR(80)");
    const street = shop.columns.find((c) => c.name === "Address_Street")!;
    expect("type" in street).toBe(false);
    expect(table(result, "SELLS").columns.find((c) => c.name === "Price")?.type).toBe("DECIMAL(8,2)");

    const sql = mappingSql(result);
    expect(sql).toContain("ShopId INTEGER NOT NULL");
    expect(sql).toContain("Address_City VARCHAR(80)");
    expect(sql).toContain("Address_Street TEXT");
    expect(sql).toContain("Price DECIMAL(8,2)");

    const json = JSON.parse(formatMapping(result, "json")) as MappingResult;
    const jsonShop = json.relations.find((r) => r.name === "SHOP")!;
    expect(jsonShop.columns.find((c) => c.name === "ShopId")).toMatchObject({ name: "ShopId", type: "INTEGER" });
    expect("type" in jsonShop.columns.find((c) => c.name === "Address_Street")!).toBe(false);

    expect(mappingText(result)).not.toContain("INTEGER");
    expect(mappingMarkdown(result)).not.toContain("INTEGER");
  });

  it("inherits FK column types across relationships, weak owners, subclasses (including reuse), and categories", () => {
    const result = mapping({
      entities: {
        OWNER: { attrs: [{ name: "OwnerId", type: "UUID" }], keys: [["OwnerId"]] },
        UNIT: { weak: true, attrs: [{ name: "UnitNo", type: "SMALLINT" }], partialKey: ["UnitNo"] },
        STAFF: { attrs: [{ name: "StaffId", type: "INTEGER" }], keys: [["StaffId"]] },
        CLINICIAN: { attrs: ["StaffId", { name: "License", type: "VARCHAR(32)" }], keys: [["License"]] },
        SEDAN: { attrs: [{ name: "Vin", type: "CHAR(17)" }], keys: [["Vin"]] },
        VAN: { attrs: [{ name: "Vin", type: "VARCHAR(20)" }], keys: [["Vin"]] },
        LEASED: { attrs: [{ name: "Until", type: "DATE" }] },
        CLUB: { attrs: [{ name: "ClubCode", type: "VARCHAR(12)" }], keys: [["ClubCode"]] },
        PAYER: { attrs: [{ name: "Email", type: "VARCHAR(120)" }] },
      },
      relationships: {
        OWNS: { identifies: "UNIT", ends: [{ entity: "OWNER", card: "0..N" }, { entity: "UNIT", card: "1..1" }] },
        MANAGES: { ends: [{ entity: "STAFF", card: "0..N" }, { entity: "OWNER", card: "0..1" }] },
      },
      specializations: [
        { supertype: "STAFF", subtypes: ["CLINICIAN"], disjointness: "disjoint", completeness: "partial" },
      ],
      categories: [
        { supertypes: ["SEDAN", "VAN"], subtype: "LEASED", completeness: "partial" },
        { supertypes: ["OWNER", "CLUB"], subtype: "PAYER", completeness: "partial" },
      ],
    });

    expect(table(result, "OWNER").columns.find((c) => c.name === "STAFF_StaffId")?.type).toBe("INTEGER");
    expect(table(result, "UNIT").columns.find((c) => c.name === "OWNER_OwnerId")?.type).toBe("UUID");
    // Subclass 8A reuse branch copies superclass PK type when the declared subclass column is untyped.
    expect(table(result, "CLINICIAN").columns.find((c) => c.name === "StaffId")?.type).toBe("INTEGER");
    // Category with shared key inherits from first superclass table (SEDAN).
    expect(table(result, "LEASED").columns.find((c) => c.name === "Vin")?.type).toBe("CHAR(17)");
    // Category with surrogate key has no type on the surrogate key or its superclass FKs.
    expect("type" in table(result, "PAYER").columns.find((c) => c.name === "PAYER_id")!).toBe(false);
    expect("type" in table(result, "CLUB").columns.find((c) => c.name === "PAYER_id")!).toBe(false);
  });

  it("applies types to multivalued value columns and inherits the owner FK type", () => {
    const result = mapping({
      entities: {
        SHOP: {
          attrs: [
            { name: "ShopId", type: "INTEGER" },
            { name: "Phones", type: "VARCHAR(30)", multivalued: true },
            { name: "Contact", multivalued: true, parts: [{ name: "Kind", type: "VARCHAR(20)" }, { name: "Number", type: "VARCHAR(30)" }] },
          ],
          keys: [["ShopId"]],
        },
      },
    });
    const phones = table(result, "SHOP_Phones");
    expect(phones.columns.find((c) => c.name === "SHOP_ShopId")?.type).toBe("INTEGER");
    expect(phones.columns.find((c) => c.name === "Phones")?.type).toBe("VARCHAR(30)");

    const contact = table(result, "SHOP_Contact");
    expect(contact.columns.find((c) => c.name === "SHOP_ShopId")?.type).toBe("INTEGER");
    expect(contact.columns.find((c) => c.name === "Contact_Kind")?.type).toBe("VARCHAR(20)");
    expect(contact.columns.find((c) => c.name === "Contact_Number")?.type).toBe("VARCHAR(30)");
  });

  it("emits the three SQL header variants for untyped, fully typed, and mixed models", () => {
    const none = mapping({ entities: { A: { attrs: ["Id", "Name"], keys: [["Id"]] } } });
    expect(mappingSql(none).split("\n")[0]).toBe(
      "-- Types are placeholders: the ER model declares no data types. Review before execution.",
    );

    const all = mapping({
      entities: { A: { attrs: [{ name: "Id", type: "INTEGER" }, { name: "Name", type: "VARCHAR(100)" }], keys: [["Id"]] } },
    });
    expect(mappingSql(all).split("\n")[0]).toBe("-- Column types come from the ER model.");

    const mixed = mapping({
      entities: { A: { attrs: [{ name: "Id", type: "INTEGER" }, "Name"], keys: [["Id"]] } },
    });
    expect(mappingSql(mixed, "VARCHAR(255)").split("\n")[0]).toBe(
      "-- Untyped columns use the placeholder VARCHAR(255): the ER model declares no type for them. Review before execution.",
    );
  });

  it("rejects invalid SQL types during model parsing", () => {
    for (const bad of ["TEXT NOT NULL", "INTEGER); DROP TABLE A; --", "VARCHAR(10) DEFAULT 'x'", ""]) {
      const parsed = parseModel(stringify({
        version: 1,
        entities: { A: { attrs: [{ name: "Id", type: bad }], keys: [["Id"]] } },
      }));
      expect(parsed.model).toBeUndefined();
      expect(parsed.diagnostics.some((d) => d.severity === "error" && d.message.includes("SQL type name"))).toBe(true);
    }
  });

  it("rejects a type declared on a composite attribute", () => {
    const parsed = parseModel(stringify({
      version: 1,
      entities: {
        A: {
          attrs: ["Id", { name: "Address", type: "TEXT", parts: ["City", "Street"] }],
          keys: [["Id"]],
        },
      },
    }));
    expect(parsed.model).toBeUndefined();
    expect(parsed.diagnostics.some((d) => d.severity === "error" && d.message.includes("composite"))).toBe(true);
  });
});
