import { Plan } from '../entities/Plan';

/** **External Plan**: la plataforma no lo cobra, se paga fuera de ella. */
export function isExternalPlan(plan: Pick<Plan, 'amount'>): boolean {
  return plan.amount === 0;
}
