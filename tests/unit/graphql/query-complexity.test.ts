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
  GetIssuesDocument,
  GetProjectsDocument,
  SearchIssuesDocument,
} from "../../../src/gql/graphql.js";

/**
 * These tests pin the *shape* of the read queries against Linear's server-side
 * complexity metering: every nested connection inside the issue/project list
 * fragments must carry an explicit `first:` cap so a bulk list page cannot
 * self-exhaust the workspace complexity budget. They execute nothing — they
 * introspect the generated GraphQL documents (the exported interface).
 */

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

const ISSUE_CONNECTION_CAPS: Record<string, number> = {
  labels: 20,
  children: 20,
  relations: 50,
  inverseRelations: 50,
};

describe("issue list fragments are complexity-bounded", () => {
  const cases: Array<{ document: DocumentNode; fragment: string }> = [
    { document: GetIssuesDocument, fragment: "CompleteIssueFields" },
    { document: SearchIssuesDocument, fragment: "CompleteIssueSearchFields" },
  ];

  for (const { document, fragment } of cases) {
    describe(fragment, () => {
      for (const [connection, cap] of Object.entries(ISSUE_CONNECTION_CAPS)) {
        it(`caps ${connection} at first: ${cap}`, () => {
          const frag = getFragment(document, fragment);
          const field = findField(frag.selectionSet, connection);
          expect(field, `${connection} field missing`).toBeDefined();
          expect(firstArg(field)).toBe(cap);
        });
      }
    });
  }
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
  // Exact fields jq'd by _bmad/lnr/tools/linear-sync.sh and the delivery engine
  // off `issues list` / `issues read` output. Bounding must not remove them.
  function subFieldNames(field: FieldNode | undefined): string[] {
    const nodes = findField(field?.selectionSet, "nodes");
    return (
      nodes?.selectionSet?.selections
        .filter((s): s is FieldNode => s.kind === Kind.FIELD)
        .map((s) => s.name.value) ?? []
    );
  }

  it("CompleteIssueFields keeps the fields linear-sync.sh depends on", () => {
    const frag = getFragment(GetIssuesDocument, "CompleteIssueFields");

    // Scalars / single objects consumers read.
    expect(findField(frag.selectionSet, "identifier")).toBeDefined();
    const state = findField(frag.selectionSet, "state");
    expect(findField(state?.selectionSet, "name")).toBeDefined();

    // labels.nodes still carries id + name.
    expect(subFieldNames(findField(frag.selectionSet, "labels"))).toEqual(
      expect.arrayContaining(["id", "name"]),
    );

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

  it("GetIssues preserves the pagination envelope", () => {
    const op = GetIssuesDocument.definitions.find(
      (d) => d.kind === Kind.OPERATION_DEFINITION,
    );
    const issues = findField(
      op && "selectionSet" in op ? op.selectionSet : undefined,
      "issues",
    );
    const pageInfo = findField(issues?.selectionSet, "pageInfo");
    const pageInfoFields = pageInfo?.selectionSet?.selections
      .filter((s): s is FieldNode => s.kind === Kind.FIELD)
      .map((s) => s.name.value);
    expect(pageInfoFields).toEqual(
      expect.arrayContaining(["hasNextPage", "endCursor"]),
    );
    expect(findField(issues?.selectionSet, "nodes")).toBeDefined();
  });
});
