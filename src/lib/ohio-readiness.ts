/**
 * Ohio DCY (OAC Chapter 5180:2-12) & Step Up To Quality (SUTQ) Inspection Readiness Evaluator.
 * Backwards-compatible wrapper delegating to the multistate `computeComplianceReadiness` engine
 * with `OHIO_DCY_PACK`.
 */

import {
  computeComplianceReadiness,
  OHIO_DCY_PACK,
  type ComplianceReadinessInput,
  type ComplianceReadinessItem,
  type ReadinessStatus,
} from './compliance';

export type { ReadinessStatus };
export type OhioReadinessItem = ComplianceReadinessItem;
export type OhioReadinessInput = ComplianceReadinessInput;

export interface OhioReadinessResult {
  score: number;
  items: OhioReadinessItem[];
  fireDoneThisMonth: boolean;
  tornadoDoneThisMonth: boolean;
  tornadoRequiredNow: boolean;
  lockdownDoneThisQuarter: boolean;
  onSiteCprCovered: boolean;
}

export function computeOhioReadiness(input: OhioReadinessInput): OhioReadinessResult {
  const result = computeComplianceReadiness(input, OHIO_DCY_PACK);

  return {
    score: result.score,
    items: result.items.map((item) =>
      item.key === 'quality_screenings' ? { ...item, key: 'sutq_screenings' } : item
    ),
    fireDoneThisMonth: result.fireDoneThisMonth,
    tornadoDoneThisMonth: result.tornadoDoneThisMonth,
    tornadoRequiredNow: result.tornadoRequiredNow,
    lockdownDoneThisQuarter: result.lockdownDoneThisQuarter,
    onSiteCprCovered: result.onSiteCprCovered,
  };
}
