import {
  GraphQLError,
  Kind,
  type ASTVisitor,
  type FieldNode,
  type FragmentDefinitionNode,
  type SelectionSetNode,
  type ValidationContext,
  type ValidationRule,
} from 'graphql';

/**
 * Per-field complexity weights used to calculate query cost (#375).
 * List fields also scale by their requested `limit` argument (bounded to avoid
 * unbounded fan-out).
 */
export const FIELD_COMPLEXITY_WEIGHTS: Record<string, number> = {
  tip: 1,
  tips: 1,
  creator: 2,
  creators: 2,
  user: 2,
  me: 2,
  payout: 2,
  payouts: 2,
  wallet: 1,
  wallets: 1,
};

const LIST_FIELDS = new Set(['creators', 'tips', 'payouts', 'wallets']);
const DEFAULT_LIST_MULTIPLIER = 20;
const MAX_LIST_MULTIPLIER = 100;

function extractListMultiplier(
  field: FieldNode,
  variables?: Record<string, unknown>
): number {
  if (!LIST_FIELDS.has(field.name.value)) return 1;
  const limitArg = field.arguments?.find((arg) => arg.name.value === 'limit');
  if (!limitArg) return DEFAULT_LIST_MULTIPLIER;

  let rawValue: number | undefined;
  if (limitArg.value.kind === Kind.INT) {
    rawValue = Number.parseInt(limitArg.value.value, 10);
  } else if (limitArg.value.kind === Kind.VARIABLE && variables) {
    const val = variables[limitArg.value.name.value];
    if (typeof val === 'number' && Number.isFinite(val)) {
      rawValue = Math.trunc(val);
    }
  }

  if (rawValue === undefined || Number.isNaN(rawValue) || rawValue < 1) {
    return DEFAULT_LIST_MULTIPLIER;
  }
  return Math.min(rawValue, MAX_LIST_MULTIPLIER);
}

function computeSelectionSetComplexity(
  selectionSet: SelectionSetNode | undefined,
  fragments: Record<string, FragmentDefinitionNode>,
  variables?: Record<string, unknown>,
  visitedFragments: Set<string> = new Set()
): number {
  if (!selectionSet) return 0;

  let total = 0;
  for (const selection of selectionSet.selections) {
    if (selection.kind === Kind.FIELD) {
      const name = selection.name.value;
      if (name.startsWith('__')) continue;

      const baseWeight = FIELD_COMPLEXITY_WEIGHTS[name] ?? 1;
      const multiplier = extractListMultiplier(selection, variables);
      const childComplexity = computeSelectionSetComplexity(
        selection.selectionSet,
        fragments,
        variables,
        visitedFragments
      );
      total += baseWeight + multiplier * (childComplexity > 0 ? childComplexity : 1) - 1;
    } else if (selection.kind === Kind.INLINE_FRAGMENT) {
      total += computeSelectionSetComplexity(
        selection.selectionSet,
        fragments,
        variables,
        visitedFragments
      );
    } else if (selection.kind === Kind.FRAGMENT_SPREAD) {
      const fragmentName = selection.name.value;
      if (visitedFragments.has(fragmentName)) continue;
      const fragment = fragments[fragmentName];
      if (!fragment) continue;
      const nextVisited = new Set(visitedFragments);
      nextVisited.add(fragmentName);
      total += computeSelectionSetComplexity(
        fragment.selectionSet,
        fragments,
        variables,
        nextVisited
      );
    }
  }

  return total;
}

/**
 * GraphQL validation rule enforcing `GRAPHQL_MAX_COMPLEXITY`.
 */
export function createComplexityRule(
  maxComplexity: number,
  variables?: Record<string, unknown>
): ValidationRule {
  return (context: ValidationContext): ASTVisitor => {
    const fragments: Record<string, FragmentDefinitionNode> = {};
    for (const def of context.getDocument().definitions) {
      if (def.kind === Kind.FRAGMENT_DEFINITION) {
        fragments[def.name.value] = def;
      }
    }

    return {
      OperationDefinition(node) {
        const complexity = computeSelectionSetComplexity(
          node.selectionSet,
          fragments,
          variables
        );
        if (complexity > maxComplexity) {
          context.reportError(
            new GraphQLError(
              `Query complexity of ${complexity} exceeds maximum allowed complexity of ${maxComplexity}`,
              {
                nodes: node,
                extensions: {
                  code: 'GRAPHQL_COMPLEXITY_EXCEEDED',
                  complexity,
                  maxComplexity,
                },
              }
            )
          );
        }
      },
    };
  };
}
