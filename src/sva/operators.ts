import type {
  SvaOperator,
  SvaOperatorFamily,
} from "./types";

export interface SvaOperatorSupport {
  readonly operator: SvaOperator;
  readonly family: SvaOperatorFamily;
  readonly supported: boolean;
  readonly requiresExplicitBounds: boolean;
  readonly description: string;
}

/**
 * The mapping is deliberately a policy table. WaveDrom shapes describe a
 * diagram; they do not by themselves define a protocol law.
 */
export const SVA_OPERATOR_SUPPORT: readonly SvaOperatorSupport[] = [
  {
    operator: "->",
    family: "exact",
    supported: true,
    requiresExplicitBounds: false,
    description: "Overlapped implication with the exact visual sampling delay.",
  },
  {
    operator: "|->",
    family: "exact",
    supported: true,
    requiresExplicitBounds: false,
    description: "Overlapped implication with the exact visual sampling delay.",
  },
  {
    operator: "|=>",
    family: "exact",
    supported: true,
    requiresExplicitBounds: false,
    description: "Non-overlapped implication; its first consequent sample is cycle 1.",
  },
  {
    operator: "-|>",
    family: "exact",
    supported: true,
    requiresExplicitBounds: false,
    description: "Non-overlapped implication; its first consequent sample is cycle 1.",
  },
  {
    operator: "-|->",
    family: "exact",
    supported: true,
    requiresExplicitBounds: false,
    description: "Non-overlapped implication; its first consequent sample is cycle 1.",
  },
  {
    operator: "-|-",
    family: "exact",
    supported: true,
    requiresExplicitBounds: false,
    description: "Non-overlapped implication; its first consequent sample is cycle 1.",
  },
  {
    operator: "-|",
    family: "exact",
    supported: true,
    requiresExplicitBounds: false,
    description: "Non-overlapped implication; its first consequent sample is cycle 1.",
  },
  {
    operator: "-",
    family: "exact",
    supported: true,
    requiresExplicitBounds: false,
    description: "Overlapped implication with the exact visual sampling delay.",
  },
  {
    operator: "+",
    family: "immediate",
    supported: true,
    requiresExplicitBounds: false,
    description: "Same-cycle boolean conjunction; nodes must share one sample.",
  },
  {
    operator: "~>",
    family: "flexible",
    supported: true,
    requiresExplicitBounds: true,
    description: "Bounded overlapped response; cycle bounds are caller supplied.",
  },
  {
    operator: "<-~>",
    family: "flexible",
    supported: true,
    requiresExplicitBounds: true,
    description: "Bounded overlapped response; cycle bounds are caller supplied.",
  },
  {
    operator: "~->",
    family: "flexible",
    supported: true,
    requiresExplicitBounds: true,
    description: "Bounded overlapped response; cycle bounds are caller supplied.",
  },
  {
    operator: "-~>",
    family: "flexible",
    supported: true,
    requiresExplicitBounds: true,
    description: "Bounded overlapped response; cycle bounds are caller supplied.",
  },
  {
    operator: "-~",
    family: "flexible",
    supported: true,
    requiresExplicitBounds: true,
    description: "Bounded overlapped response; cycle bounds are caller supplied.",
  },
  {
    operator: "~-",
    family: "flexible",
    supported: true,
    requiresExplicitBounds: true,
    description: "Bounded overlapped response; cycle bounds are caller supplied.",
  },
  {
    operator: "~",
    family: "flexible",
    supported: true,
    requiresExplicitBounds: true,
    description: "Bounded overlapped response; cycle bounds are caller supplied.",
  },
  {
    operator: "<~>",
    family: "change",
    supported: true,
    requiresExplicitBounds: false,
    description: "Source change followed by target change at the exact sampling delay.",
  },
  {
    operator: "<->",
    family: "stability",
    supported: true,
    requiresExplicitBounds: false,
    description: "Source stability followed by target stability at the exact sampling delay.",
  },
  {
    operator: "<-|>",
    family: "unsupported",
    supported: false,
    requiresExplicitBounds: false,
    description: "Reversible visual shape has no defined causal SVA mapping.",
  },
  {
    operator: "<-|->",
    family: "unsupported",
    supported: false,
    requiresExplicitBounds: false,
    description: "Reversible visual shape has no defined causal SVA mapping.",
  },
];

const SUPPORT_BY_OPERATOR = new Map(
  SVA_OPERATOR_SUPPORT.map((entry) => [entry.operator, entry]),
);

export function getOperatorSupport(
  operator: string,
): SvaOperatorSupport | undefined {
  return SUPPORT_BY_OPERATOR.get(operator as SvaOperator);
}
