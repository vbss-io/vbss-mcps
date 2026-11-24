const budgetErrors = new WeakSet();

export class BudgetTimeoutError extends Error {
  constructor() {
    super("budget timeout");
    this.name = "BudgetTimeoutError";
    budgetErrors.add(this);
  }
}

export function isBudgetTimeout(error) {
  return budgetErrors.has(error);
}

export function withDeadline(work, ms, makeError = () => new BudgetTimeoutError()) {
  let timer;
  const expiry = new Promise((_, reject) => {
    timer = setTimeout(() => reject(makeError()), ms);
  });
  work.catch(() => {});
  return Promise.race([work, expiry]).finally(() => clearTimeout(timer));
}
