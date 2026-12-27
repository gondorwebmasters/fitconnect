import { Plan } from '../entities/Plan';

/** Sin empresa: el que da a un gimnasio sus permisos de administración. */
export function isGlobalPlan(plan: Pick<Plan, 'company'>): boolean {
  return !plan.company;
}

/** **External Plan**: la plataforma no lo cobra, se paga fuera de ella. */
export function isExternalPlan(plan: Pick<Plan, 'amount'>): boolean {
  return plan.amount === 0;
}
