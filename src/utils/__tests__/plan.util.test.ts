import { isExternalPlan, isGlobalPlan } from '../plan.util';

describe('plan.util', () => {
  it('a plan without a company is global', () => {
    expect(isGlobalPlan({ company: undefined })).toBe(true);
    expect(isGlobalPlan({ company: null as any })).toBe(true);
    expect(isGlobalPlan({ company: { id: 'comp-1' } as any })).toBe(false);
  });

  it('a plan the platform does not charge for is external', () => {
    expect(isExternalPlan({ amount: 0 })).toBe(true);
    expect(isExternalPlan({ amount: 5000 })).toBe(false);
  });
});
