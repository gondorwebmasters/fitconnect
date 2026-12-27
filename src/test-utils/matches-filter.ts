/**
 * Evalúa en memoria el subconjunto de filtros de MikroORM que usan los
 * servicios de suscripciones, para los `EntityManager` de mentira cuyos tests
 * dependen de qué filas selecciona cada consulta. Un operador que no conoce
 * falla, en vez de darse por bueno.
 */
export function matchesFilter(value: any, condition: any): boolean {
  if (condition instanceof Date) {
    return value?.getTime() === condition.getTime();
  }
  if (condition === null || typeof condition !== 'object') {
    return value === condition || value?.id === condition;
  }
  if (typeof condition.id === 'string') {
    return (value?.id ?? value) === condition.id;
  }
  return Object.entries(condition).every(([key, expected]: [string, any]) => {
    switch (key) {
      case '$or':
        return expected.some((option: any) => matchesFilter(value, option));
      case '$some':
        return value
          .getItems()
          .some((item: any) => matchesFilter(item, expected));
      case '$in':
        return expected.includes(value);
      case '$ne':
        return value !== expected;
      case '$gt':
        return !!value && value > expected;
      case '$gte':
        return !!value && value >= expected;
      case '$lte':
        return !!value && value <= expected;
      default:
        if (key.startsWith('$')) throw new Error(`Unsupported operator ${key}`);
        return matchesFilter(value?.[key], expected);
    }
  });
}
