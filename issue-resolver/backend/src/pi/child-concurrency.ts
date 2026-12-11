export const SATURATED_STREAMS = 4;

export function childConcurrencyFor(executors: number): number {
  const count = Number.isInteger(executors) && executors > 0 ? executors : 1;
  return Math.max(1, Math.floor(SATURATED_STREAMS / count));
}
