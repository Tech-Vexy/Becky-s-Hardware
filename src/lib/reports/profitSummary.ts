import type { Expense, Product, Return, Sale, StockMovement } from '@/lib/types/database';

export type ProfitPeriod = 'day' | 'week' | 'month';

export interface ProfitDailyRow {
  dateKey: string;
  salesCount: number;
  grossSalesKes: number;
  returnsKes: number;
  vatKes: number;
  costOfGoodsKes: number;
  grossProfitKes: number;
  expensesKes: number;
  netProfitKes: number;
  estimatedCostSales: number;
}

export function getStoreDateKey(date: Date = new Date()): string {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Africa/Nairobi',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).formatToParts(date);
  const values = Object.fromEntries(parts.map(({ type, value }) => [type, value]));
  return `${values.year}-${values.month}-${values.day}`;
}

function addCalendarDays(dateKey: string, days: number): string {
  const [year, month, day] = dateKey.split('-').map(Number);
  const date = new Date(Date.UTC(year, month - 1, day + days));
  return `${date.getUTCFullYear()}-${String(date.getUTCMonth() + 1).padStart(2, '0')}-${String(
    date.getUTCDate()
  ).padStart(2, '0')}`;
}

export function getProfitPeriodRange(period: ProfitPeriod, selectedDate: string): {
  startDate: string;
  endDate: string;
} {
  if (period === 'day') return { startDate: selectedDate, endDate: selectedDate };

  const [year, month] = selectedDate.split('-').map(Number);
  if (period === 'month') {
    const startDate = `${year}-${String(month).padStart(2, '0')}-01`;
    const endDate = addCalendarDays(`${year}-${String(month + 1).padStart(2, '0')}-01`, -1);
    return { startDate, endDate };
  }

  const day = Number(selectedDate.slice(8, 10));
  const weekday = new Date(Date.UTC(year, month - 1, day)).getUTCDay();
  const mondayOffset = (weekday + 6) % 7;
  const startDate = addCalendarDays(selectedDate, -mondayOffset);
  return { startDate, endDate: addCalendarDays(startDate, 6) };
}

function toStoreDateKey(value: string | null | undefined): string | null {
  if (!value) return null;
  if (/^\d{4}-\d{2}-\d{2}$/.test(value)) return value;
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? null : getStoreDateKey(date);
}

function roundMoney(value: number): number {
  return Math.round((value + Number.EPSILON) * 100) / 100;
}

export function buildProfitDailyRows(
  sales: Sale[],
  expenses: Expense[],
  returns: Return[],
  movements: StockMovement[],
  products: Product[],
  period: ProfitPeriod,
  selectedDate: string
): ProfitDailyRow[] {
  const { startDate, endDate } = getProfitPeriodRange(period, selectedDate);
  const productCosts = new Map(products.map((product) => [product.id, Number(product.buying_price_kes) || 0]));
  const saleMovementCosts = new Map<string, number>();

  for (const movement of movements) {
    if (movement.movement_type !== 'sale' || !movement.reference_id || movement.reference_type !== 'sale') continue;
    const movementCost = Math.abs(Number(movement.quantity_delta) || 0) * (Number(movement.unit_cost_kes) || 0);
    saleMovementCosts.set(
      `${movement.reference_id}:${movement.product_id}`,
      (saleMovementCosts.get(`${movement.reference_id}:${movement.product_id}`) || 0) + movementCost
    );
  }

  const dailyRows = new Map<string, ProfitDailyRow>();
  const date = startDate;
  for (let cursor = date; cursor <= endDate; cursor = addCalendarDays(cursor, 1)) {
    dailyRows.set(cursor, {
      dateKey: cursor,
      salesCount: 0,
      grossSalesKes: 0,
      returnsKes: 0,
      vatKes: 0,
      costOfGoodsKes: 0,
      grossProfitKes: 0,
      expensesKes: 0,
      netProfitKes: 0,
      estimatedCostSales: 0,
    });
  }

  const saleUnitCosts = new Map<string, number>();
  for (const sale of sales) {
    const dateKey = toStoreDateKey(sale.completed_at || sale.created_at);
    const row = dateKey ? dailyRows.get(dateKey) : undefined;
    if (sale.status !== 'completed') continue;

    if (row) {
      row.salesCount += 1;
      row.grossSalesKes += Number(sale.total_kes) || 0;
      row.vatKes += Number(sale.tax_kes) || 0;
    }

    let hasEstimatedCost = false;
    for (const item of sale.items || []) {
      let unitCost: number;
      if (item.unit_cost_kes != null) {
        unitCost = Number(item.unit_cost_kes) || 0;
      } else {
        const movementCost = saleMovementCosts.get(`${sale.id}:${item.product_id}`);
        if (movementCost != null) {
          unitCost = item.quantity > 0 ? movementCost / item.quantity : 0;
        } else {
          unitCost = productCosts.get(item.product_id) || 0;
          if (row) hasEstimatedCost = true;
        }
      }
      saleUnitCosts.set(`${sale.id}:${item.product_id}`, unitCost);
      if (row) row.costOfGoodsKes += unitCost * (Number(item.quantity) || 0);
    }
    if (row && hasEstimatedCost) row.estimatedCostSales += 1;
  }

  for (const saleReturn of returns) {
    const dateKey = toStoreDateKey(saleReturn.return_date || saleReturn.created_at);
    const row = dateKey ? dailyRows.get(dateKey) : undefined;
    if (!row) continue;

    const refund = Number(saleReturn.total_refund_kes) || 0;
    row.returnsKes += refund;
    row.vatKes -= refund * (16 / 116);
    for (const item of saleReturn.items || []) {
      if (!item.restock_inventory) continue;
      const unitCost =
        saleReturn.sale_id && saleUnitCosts.get(`${saleReturn.sale_id}:${item.product_id}`) != null
          ? saleUnitCosts.get(`${saleReturn.sale_id}:${item.product_id}`)!
          : productCosts.get(item.product_id) || 0;
      row.costOfGoodsKes -= unitCost * (Number(item.quantity) || 0);
    }
  }

  for (const expense of expenses) {
    const dateKey = toStoreDateKey(expense.expense_date || expense.created_at);
    const row = dateKey ? dailyRows.get(dateKey) : undefined;
    if (row) row.expensesKes += Number(expense.amount_kes) || 0;
  }

  return [...dailyRows.values()].map((row) => {
    const grossSalesKes = roundMoney(row.grossSalesKes);
    const returnsKes = roundMoney(row.returnsKes);
    const vatKes = roundMoney(row.vatKes);
    const costOfGoodsKes = roundMoney(row.costOfGoodsKes);
    const expensesKes = roundMoney(row.expensesKes);
    const grossProfitKes = roundMoney(grossSalesKes - vatKes - returnsKes - costOfGoodsKes);
    return {
      ...row,
      grossSalesKes,
      returnsKes,
      vatKes,
      costOfGoodsKes,
      expensesKes,
      grossProfitKes,
      netProfitKes: roundMoney(grossProfitKes - expensesKes),
    };
  });
}
