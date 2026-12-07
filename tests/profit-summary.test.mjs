import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import ts from 'typescript';

const source = await readFile(new URL('../src/lib/reports/profitSummary.ts', import.meta.url), 'utf8');
const { outputText } = ts.transpileModule(source, {
  compilerOptions: { module: ts.ModuleKind.ES2022, target: ts.ScriptTarget.ES2022 },
});
const profitSummary = await import(`data:text/javascript;base64,${Buffer.from(outputText).toString('base64')}`);

test('Profit periods use Nairobi calendar boundaries and keep months separate', () => {
  assert.deepEqual(profitSummary.getProfitPeriodRange('week', '2026-12-09'), {
    startDate: '2026-12-07',
    endDate: '2026-12-13',
  });
  assert.deepEqual(profitSummary.getProfitPeriodRange('month', '2024-02-20'), {
    startDate: '2024-02-01',
    endDate: '2024-02-29',
  });
  assert.deepEqual(profitSummary.getProfitPeriodRange('month', '2026-12-20'), {
    startDate: '2026-12-01',
    endDate: '2026-12-31',
  });
});

test('Daily profit subtracts VAT, stored cost snapshots, and expenses', () => {
  const rows = profitSummary.buildProfitDailyRows(
    [{
      id: 'sale-1',
      status: 'completed',
      completed_at: '2026-02-28T22:00:00.000Z',
      created_at: '2026-02-28T22:00:00.000Z',
      total_kes: 1160,
      tax_kes: 160,
      items: [{
        product_id: 'product-1',
        quantity: 10,
        unit_cost_kes: 50,
      }],
    }],
    [{ expense_date: '2026-03-01', amount_kes: 50 }],
    [],
    [],
    [],
    'day',
    '2026-03-01'
  );

  assert.equal(rows.length, 1);
  assert.equal(rows[0].salesCount, 1);
  assert.equal(rows[0].grossSalesKes, 1160);
  assert.equal(rows[0].costOfGoodsKes, 500);
  assert.equal(rows[0].grossProfitKes, 500);
  assert.equal(rows[0].expensesKes, 50);
  assert.equal(rows[0].netProfitKes, 450);
  assert.equal(rows[0].estimatedCostSales, 0);
});

test('Legacy sales fall back to catalogue cost and identify estimates', () => {
  const [row] = profitSummary.buildProfitDailyRows(
    [{
      id: 'sale-legacy',
      status: 'completed',
      created_at: '2026-12-07T08:00:00.000+03:00',
      total_kes: 100,
      tax_kes: 13.79,
      items: [{ product_id: 'product-1', quantity: 2 }],
    }],
    [],
    [],
    [],
    [{ id: 'product-1', buying_price_kes: 20 }],
    'day',
    '2026-12-07'
  );

  assert.equal(row.costOfGoodsKes, 40);
  assert.equal(row.estimatedCostSales, 1);
});

test('Returns reduce net sales and restore cost only for restocked items', () => {
  const [row] = profitSummary.buildProfitDailyRows(
    [{
      id: 'sale-1',
      status: 'completed',
      created_at: '2026-03-01T08:00:00.000+03:00',
      total_kes: 116,
      tax_kes: 16,
      items: [{ product_id: 'product-1', quantity: 1, unit_cost_kes: 50 }],
    }],
    [],
    [{
      sale_id: 'sale-1',
      return_date: '2026-03-01',
      total_refund_kes: 58,
      items: [{ product_id: 'product-1', quantity: 0.5, restock_inventory: true }],
    }],
    [],
    [],
    'day',
    '2026-03-01'
  );

  assert.equal(row.returnsKes, 58);
  assert.equal(row.vatKes, 8);
  assert.equal(row.costOfGoodsKes, 25);
  assert.equal(row.grossProfitKes, 25);
  assert.equal(row.netProfitKes, 25);
});

test('A later return uses the original sale cost snapshot in its reporting period', () => {
  const [row] = profitSummary.buildProfitDailyRows(
    [{
      id: 'sale-previous-month',
      status: 'completed',
      created_at: '2026-02-28T08:00:00.000+03:00',
      total_kes: 116,
      tax_kes: 16,
      items: [{ product_id: 'product-1', quantity: 1, unit_cost_kes: 50 }],
    }],
    [],
    [{
      sale_id: 'sale-previous-month',
      return_date: '2026-03-01',
      total_refund_kes: 58,
      items: [{ product_id: 'product-1', quantity: 0.5, restock_inventory: true }],
    }],
    [],
    [],
    'day',
    '2026-03-01'
  );

  assert.equal(row.salesCount, 0);
  assert.equal(row.costOfGoodsKes, -25);
  assert.equal(row.grossProfitKes, -25);
});
