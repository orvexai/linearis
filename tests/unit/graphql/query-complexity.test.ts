import {
  type ArgumentNode,
  type DocumentNode,
  type FieldNode,
  type FragmentDefinitionNode,
  Kind,
  type SelectionSetNode,
} from "graphql";
import { describe, expect, it } from "vitest";
import {
  GetIssueByIdWithCommentsDocument,
  GetIssuesDocument,
  GetProjectsDocument,
  SearchIssuesDocument,
} from "../../../src/gql/graphql.js";

/**
 * These tests pin the *shape* of the read queries against Linear's server-side
 * complexity metering (a ~10,000-point per-query cap). They execute nothing —
 * they introspect the generated GraphQL documents (the exported interface).
 *
 * The load-bearing contract, split into two fragment families:
 *
 *  - LIST / EMBED fragments (`IssueListFields`, `CompleteIssueSearchFields`,
 *    `ProjectListFields`) fan out ×limit, so they must be *cheap*: every nested
 *    connection bounded AND the heavy per-row connections dropped, so that a
 *    `--limit 100` page stays under the per-query cap (regression for ENG-1240).
 *
 *  - The SINGLE-READ fragment (`CompleteIssueFields`, ×1) must carry
 *    `relations`/`inverseRelations` at a cap high enough that a gate's blocked-by
 *    set can never silently truncate — the real max is ENG-1572 at 45 blockedBy
 *    on an unordered mixed-type connection, so the cap must clear it with margin.
 */

const COMPLEXITY_CAP = 10_000;
const CONSUMER_PAGE_SIZE = 100; // linear-sync.sh runs `issues list --limit 100`
// Truncation-safety floor for the single-read blocked-by/blocks graph: must
// exceed the observed max (ENG-1572 = 45 blockedBy) plus non-blocks noise with
// comfortable margin, since the cap applies to the RAW mixed-type connection
// before the type=="blocks" filter.
const RELATION_TRUNCATION_FLOOR = 200;

function getFragment(
  document: DocumentNode,
  name: string,
): FragmentDefinitionNode {
  const fragment = document.definitions.find(
    (definition): definition is FragmentDefinitionNode =>
      definition.kind === Kind.FRAGMENT_DEFINITION &&
      definition.name.value === name,
  );
  if (!fragment) {
    throw new Error(`Fragment ${name} not found`);
  }
  return fragment;
}

/** Finds a top-level field by name within a selection set. */
function findField(
  selectionSet: SelectionSetNode | undefined,
  name: string,
): FieldNode | undefined {
  return selectionSet?.selections.find(
    (selection): selection is FieldNode =>
      selection.kind === Kind.FIELD && selection.name.value === name,
  );
}

/** Reads the integer value of a field's `first:` literal argument, if any. */
function firstArg(field: FieldNode | undefined): number | undefined {
  const arg = field?.arguments?.find(
    (a: ArgumentNode) => a.name.value === "first",
  );
  if (!arg || arg.value.kind !== Kind.INT) {
    return undefined;
  }
  return Number.parseInt(arg.value.value, 10);
}

/** Direct FIELD selections of a selection set. */
function fieldSelections(
  selectionSet: SelectionSetNode | undefined,
): FieldNode[] {
  return (
    selectionSet?.selections.filter(
      (s): s is FieldNode => s.kind === Kind.FIELD,
    ) ?? []
  );
}

function subFieldNames(field: FieldNode | undefined): string[] {
  const nodes = findField(field?.selectionSet, "nodes");
  return fieldSelections(nodes?.selectionSet).map((s) => s.name.value);
}

/**
 * Estimates the Linear complexity charged for ONE instance of a fragment under
 * the multiplicative connection model: a connection costs `first` × (fields per
 * node); a single object costs its leaf count; a scalar costs 1. A list page of
 * N issues costs N × this per-issue estimate.
 */
function perIssueComplexity(fragment: FragmentDefinitionNode): number {
  let cost = 0;
  for (const field of fieldSelections(fragment.selectionSet)) {
    const cap = firstArg(field);
    if (cap !== undefined) {
      // Connection: first × per-node field count.
      cost += cap * Math.max(subFieldNames(field).length, 1);
    } else if (field.selectionSet) {
      // Single object: count its (shallow) leaf fields.
      cost += Math.max(fieldSelections(field.selectionSet).length, 1);
    } else {
      cost += 1; // scalar
    }
  }
  return cost;
}

describe("list/embed issue fragments stay under the per-query complexity cap", () => {
  // Fragment lives inside a document that fans it out ×limit at the top level.
  const listCases: Array<{ document: DocumentNode; fragment: string }> = [
    { document: GetIssuesDocument, fragment: "IssueListFields" },
    { document: SearchIssuesDocument, fragment: "CompleteIssueSearchFields" },
  ];

  for (const { document, fragment } of listCases) {
    describe(fragment, () => {
      it("drops the heavy per-row connections (relations/inverseRelations/children)", () => {
        const frag = getFragment(document, fragment);
        expect(findField(frag.selectionSet, "relations")).toBeUndefined();
        expect(
          findField(frag.selectionSet, "inverseRelations"),
        ).toBeUndefined();
        expect(findField(frag.selectionSet, "children")).toBeUndefined();
      });

      it("still bounds every remaining nested connection", () => {
        const frag = getFragment(document, fragment);
        // labels is the only surviving connection; it must be capped.
        expect(firstArg(findField(frag.selectionSet, "labels"))).toBe(20);
      });

      it(`costs < ${COMPLEXITY_CAP} at --limit ${CONSUMER_PAGE_SIZE}`, () => {
        const frag = getFragment(document, fragment);
        const perPage = perIssueComplexity(frag) * CONSUMER_PAGE_SIZE;
        expect(perPage).toBeLessThan(COMPLEXITY_CAP);
      });
    });
  }
});

describe("single-read CompleteIssueFields is truncation-safe (not silently capped low)", () => {
  const frag = getFragment(
    GetIssueByIdWithCommentsDocument,
    "CompleteIssueFields",
  );

  it("carries relations/inverseRelations at or above the truncation floor", () => {
    // >= 200 clears ENG-1572's 45 blockedBy plus non-blocks noise with margin so
    // the blocked-by/blocks gate graph cannot silently drop a `blocks` edge.
    expect(
      firstArg(findField(frag.selectionSet, "relations")),
    ).toBeGreaterThanOrEqual(RELATION_TRUNCATION_FLOOR);
    expect(
      firstArg(findField(frag.selectionSet, "inverseRelations")),
    ).toBeGreaterThanOrEqual(RELATION_TRUNCATION_FLOOR);
  });

  it("keeps the blocked-by/blocks consumer fields linear-sync.sh depends on", () => {
    // relations.nodes: type + relatedIssue.identifier (the `blocks` graph).
    const relations = findField(frag.selectionSet, "relations");
    expect(subFieldNames(relations)).toEqual(
      expect.arrayContaining(["type", "relatedIssue"]),
    );
    const relatedIssue = findField(
      findField(relations?.selectionSet, "nodes")?.selectionSet,
      "relatedIssue",
    );
    expect(findField(relatedIssue?.selectionSet, "identifier")).toBeDefined();

    // inverseRelations.nodes: type + issue.identifier (the `blockedBy` graph).
    const inverse = findField(frag.selectionSet, "inverseRelations");
    expect(subFieldNames(inverse)).toEqual(
      expect.arrayContaining(["type", "issue"]),
    );
    const inverseIssue = findField(
      findField(inverse?.selectionSet, "nodes")?.selectionSet,
      "issue",
    );
    expect(findField(inverseIssue?.selectionSet, "identifier")).toBeDefined();
  });

  it("still bounds every nested connection (no unbounded fan-out even at ×1)", () => {
    expect(firstArg(findField(frag.selectionSet, "labels"))).toBe(20);
    expect(firstArg(findField(frag.selectionSet, "children"))).toBe(20);
    expect(perIssueComplexity(frag)).toBeLessThan(COMPLEXITY_CAP);
  });
});

describe("project list fragment is complexity-bounded", () => {
  const caps: Record<string, number> = { teams: 25, labels: 25 };

  for (const [connection, cap] of Object.entries(caps)) {
    it(`ProjectListFields caps ${connection} at first: ${cap}`, () => {
      const frag = getFragment(GetProjectsDocument, "ProjectListFields");
      const field = findField(frag.selectionSet, connection);
      expect(field, `${connection} field missing`).toBeDefined();
      expect(firstArg(field)).toBe(cap);
    });
  }
});

describe("consumer-parsed fields survive the bounding (output-shape regression)", () => {
  it("IssueListFields keeps the list fields linear-sync.sh depends on", () => {
    const frag = getFragment(GetIssuesDocument, "IssueListFields");

    // Scalars / single objects the list consumer reads.
    expect(findField(frag.selectionSet, "identifier")).toBeDefined();
    expect(findField(frag.selectionSet, "title")).toBeDefined();
    expect(findField(frag.selectionSet, "description")).toBeDefined();
    const state = findField(frag.selectionSet, "state");
    expect(findField(state?.selectionSet, "name")).toBeDefined();
    const milestone = findField(frag.selectionSet, "projectMilestone");
    expect(findField(milestone?.selectionSet, "id")).toBeDefined();
    const cycle = findField(frag.selectionSet, "cycle");
    expect(findField(cycle?.selectionSet, "number")).toBeDefined();

    // labels.nodes still carries id + name.
    expect(subFieldNames(findField(frag.selectionSet, "labels"))).toEqual(
      expect.arrayContaining(["id", "name"]),
    );
  });

  it("GetIssues preserves the pagination envelope", () => {
    const op = GetIssuesDocument.definitions.find(
      (d) => d.kind === Kind.OPERATION_DEFINITION,
    );
    const issues = findField(
      op && "selectionSet" in op ? op.selectionSet : undefined,
      "issues",
    );
    const pageInfo = findField(issues?.selectionSet, "pageInfo");
    const pageInfoFields = fieldSelections(pageInfo?.selectionSet).map(
      (s) => s.name.value,
    );
    expect(pageInfoFields).toEqual(
      expect.arrayContaining(["hasNextPage", "endCursor"]),
    );
    expect(findField(issues?.selectionSet, "nodes")).toBeDefined();
  });
});
