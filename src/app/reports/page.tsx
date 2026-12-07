'use client';

import React, { useState, useEffect, useMemo, useCallback } from 'react';
import { localDb } from '@/lib/dexie/db';
import { formatKES } from '@/lib/utils/formatters';
import { Button } from '@/components/ui/Button';
import { Card } from '@/components/ui/Card';
import { Badge } from '@/components/ui/Badge';
import {
  BarChart3,
  Printer,
  DollarSign,
  TrendingUp,
  Receipt,
  Users,
  Coins,
  Building,
  CheckCircle2,
  AlertTriangle,
  Smartphone,
  CreditCard,
  Calendar,
} from 'lucide-react';
import type { Sale, Expense, CustomerRepayment, Product, StockMovement, Return } from '@/lib/types/database';
import { useNotifications } from '@/lib/notifications/NotificationContext';
import { useAutoRefresh } from '@/lib/sync/useAutoRefresh';
import {
  buildDailySummary,
  dailySummaryTitle,
  dailySummaryMessage,
} from '@/lib/notifications/dailySummary';
import {
  buildProfitDailyRows,
  getProfitPeriodRange,
  getStoreDateKey,
  type ProfitPeriod,
} from '@/lib/reports/profitSummary';

export default function ReportsPage() {
  const { showToast, addNotification } = useNotifications();
  const [sales, setSales] = useState<Sale[]>([]);
  const [expenses, setExpenses] = useState<Expense[]>([]);
  const [repayments, setRepayments] = useState<CustomerRepayment[]>([]);
  const [products, setProducts] = useState<Product[]>([]);
  const [stockMovements, setStockMovements] = useState<StockMovement[]>([]);
  const [returns, setReturns] = useState<Return[]>([]);
  const [isGeneratingReport, setIsGeneratingReport] = useState(false);
  const [profitPeriod, setProfitPeriod] = useState<ProfitPeriod>('day');
  const [profitDate, setProfitDate] = useState(getStoreDateKey);

  const loadReports = useCallback(async () => {
    try {
      // Concurrently load sales, expenses, customer repayments, and active products
      const [s, e, r, p, movements, saleReturns] = await Promise.all([
        localDb.sales.where('status').equals('completed').toArray(),
        localDb.expenses.toArray(),
        localDb.customerRepayments.toArray(),
        localDb.products.filter((x) => x.active === true).toArray(),
        localDb.stockMovements.toArray(),
        localDb.returns.toArray(),
      ]);

      setSales(s);
      setExpenses(e);
      setRepayments(r);
      setProducts(p);
      setStockMovements(movements);
      setReturns(saleReturns);
    } catch (err) {
      console.error('Failed to load report data:', err);
    }
  }, []);

  useEffect(() => {
    void loadReports();
  }, [loadReports]);
  useAutoRefresh(loadReports, ['sales', 'products', 'all']);

  const profitRows = useMemo(
    () => buildProfitDailyRows(sales, expenses, returns, stockMovements, products, profitPeriod, profitDate),
    [sales, expenses, returns, stockMovements, products, profitPeriod, profitDate]
  );
  const profitTotals = useMemo(
    () =>
      profitRows.reduce(
        (totals, row) => ({
          salesCount: totals.salesCount + row.salesCount,
          grossSalesKes: totals.grossSalesKes + row.grossSalesKes,
          returnsKes: totals.returnsKes + row.returnsKes,
          costOfGoodsKes: totals.costOfGoodsKes + row.costOfGoodsKes,
          expensesKes: totals.expensesKes + row.expensesKes,
          netProfitKes: totals.netProfitKes + row.netProfitKes,
          estimatedCostSales: totals.estimatedCostSales + row.estimatedCostSales,
        }),
        {
          salesCount: 0,
          grossSalesKes: 0,
          returnsKes: 0,
          costOfGoodsKes: 0,
          expensesKes: 0,
          netProfitKes: 0,
          estimatedCostSales: 0,
        }
      ),
    [profitRows]
  );
  const profitRange = getProfitPeriodRange(profitPeriod, profitDate);
  const profitRangeLabel =
    profitPeriod === 'day'
      ? new Date(`${profitRange.startDate}T12:00:00+03:00`).toLocaleDateString('en-KE', {
          day: 'numeric',
          month: 'long',
          year: 'numeric',
        })
      : `${new Date(`${profitRange.startDate}T12:00:00+03:00`).toLocaleDateString('en-KE')} – ${new Date(
          `${profitRange.endDate}T12:00:00+03:00`
        ).toLocaleDateString('en-KE')}`;

  // Memoized cash drawer and sales calculations (Z-Report)
  const { grossSales, totalTax, cashSales, cashRepayments, cashExpenses, netCashInDrawer } = useMemo(() => {
    let gross = 0;
    let tax = 0;
    let cashFromSales = 0;

    for (const s of sales) {
      gross += s.total_kes;
      tax += s.tax_kes;
      if (s.payments) {
        for (const p of s.payments) {
          if (p.method === 'cash') cashFromSales += p.amount_kes;
        }
      }
    }

    let cashRepay = 0;
    for (const r of repayments) {
      if (r.method === 'cash') cashRepay += r.amount_kes;
    }

    let cashExp = 0;
    for (const exp of expenses) {
      if (exp.payment_method === 'cash') cashExp += exp.amount_kes;
    }

    return {
      grossSales: gross,
      totalTax: tax,
      cashSales: cashFromSales,
      cashRepayments: cashRepay,
      cashExpenses: cashExp,
      netCashInDrawer: cashFromSales + cashRepay - cashExp,
    };
  }, [sales, repayments, expenses]);

  // Payment type breakdown for daily reconciliation
  const paymentBreakdown = useMemo(() => {
    const breakdown: Record<string, { count: number; amount: number }> = {
      cash: { count: 0, amount: 0 },
      mpesa: { count: 0, amount: 0 },
      card: { count: 0, amount: 0 },
      credit: { count: 0, amount: 0 },
      bank_transfer: { count: 0, amount: 0 },
      cheque: { count: 0, amount: 0 },
      other: { count: 0, amount: 0 },
    };

    for (const s of sales) {
      if (s.payments) {
        for (const p of s.payments) {
          const method = p.method || 'other';
          if (!breakdown[method]) {
            breakdown[method] = { count: 0, amount: 0 };
          }
          breakdown[method].count += 1;
          breakdown[method].amount += p.amount_kes;
        }
      }
    }

    return breakdown;
  }, [sales]);

  // Today's sales specifically
  const todaySales = useMemo(() => {
    const todayStr = new Date().toISOString().slice(0, 10);
    return sales.filter(s => s.created_at.startsWith(todayStr));
  }, [sales]);

  // Issues detection
  const issues = useMemo(() => {
    const detected: string[] = [];

    // Check for voided sales
    const voidedCount = sales.filter(s => s.status === 'voided').length;
    if (voidedCount > 0) {
      detected.push(`${voidedCount} voided sales detected`);
    }

    // Check for credit sales
    const creditAmount = paymentBreakdown.credit?.amount || 0;
    if (creditAmount > 0) {
      detected.push(`Credit sales: ${formatKES(creditAmount)} outstanding`);
    }

    // Check for large single transactions
    const largeTransactions = sales.filter(s => s.total_kes > 50000);
    if (largeTransactions.length > 0) {
      detected.push(`${largeTransactions.length} transactions over KES 50,000`);
    }

    // Check for unverified M-Pesa payments
    let unverifiedMpesa = 0;
    for (const s of sales) {
      if (s.payments) {
        for (const p of s.payments) {
          if (p.method === 'mpesa' && p.verification_status === 'unverified') {
            unverifiedMpesa++;
          }
        }
      }
    }
    if (unverifiedMpesa > 0) {
      detected.push(`${unverifiedMpesa} unverified M-Pesa payments`);
    }

    return detected;
  }, [sales, paymentBreakdown]);

  // Memoized inventory valuation by category
  const categoryValuations = useMemo(() => {
    const valuations: Record<string, { count: number; cost: number; retail: number }> = {};
    for (const p of products) {
      const cat = p.category_name || 'General';
      if (!valuations[cat]) {
        valuations[cat] = { count: 0, cost: 0, retail: 0 };
      }
      valuations[cat].count += 1;
      valuations[cat].cost += p.stock_on_hand * (p.buying_price_kes || 0);
      valuations[cat].retail += p.stock_on_hand * p.selling_price_kes;
    }
    return valuations;
  }, [products]);

  const handlePrintZReport = () => {
    window.print();
  };

  const handleGenerateDailySummary = async () => {
    setIsGeneratingReport(true);
    try {
      const summary = await buildDailySummary();
      addNotification({
        type: 'system',
        title: dailySummaryTitle(summary),
        message: dailySummaryMessage(summary),
        link: '/reports',
        data: summary,
      });
      showToast('system', 'Daily Summary Ready', 'Summary generated and added to local notifications.');
    } catch (err: any) {
      showToast('system', 'Error', err?.message || 'Failed to generate daily summary');
    } finally {
      setIsGeneratingReport(false);
    }
  };

  return (
    <div className="space-y-6">
      {/* Header */}
      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-4">
        <div>
          <h1 className="text-2xl font-black text-slate-900 tracking-tight">Financial & Inventory Reports</h1>
          <p className="text-xs text-slate-500 mt-0.5">
            Daily register Z-report, physical cash reconciliation, tax summaries, and inventory margins.
          </p>
        </div>

        <div className="flex items-center gap-2">
          <Button
            variant="outline"
            size="sm"
            onClick={handlePrintZReport}
            className="flex items-center gap-1.5 font-bold"
          >
            <Printer className="h-4 w-4" />
            <span>Print Z-Report</span>
          </Button>

          <Button
            variant="primary"
            size="sm"
            isLoading={isGeneratingReport}
            onClick={handleGenerateDailySummary}
            className="flex items-center gap-1.5 font-bold shadow-sm"
          >
            <span>Generate Daily Summary</span>
          </Button>
        </div>
      </div>

      {/* Daily Register Z-Report Box */}
      <div className="bg-white rounded-2xl border-2 border-slate-900 p-6 shadow-md space-y-4">
        <div className="flex flex-col sm:flex-row sm:items-center justify-between pb-4 border-b border-slate-200">
          <div>
            <div className="text-xs uppercase font-extrabold tracking-widest text-amber-700">Daily Register</div>
            <h2 className="text-lg font-black text-slate-900 mt-0.5">Physical Cash Drawer & ETR Reconciliation (Z-Report)</h2>
            <div className="text-xs text-slate-500">Date: {new Date().toLocaleDateString('en-GB')} • Store: Becky's Hardware Store</div>
          </div>
          <div className="text-right mt-2 sm:mt-0">
            <span className="font-mono text-xs bg-slate-100 px-2.5 py-1 rounded-md font-bold text-slate-800">
              KRA PIN: P051234567X
            </span>
          </div>
        </div>

        <div className="grid grid-cols-1 md:grid-cols-4 gap-4">
          <div className="bg-slate-50 p-4 rounded-xl border border-slate-200">
            <div className="text-xs font-semibold text-slate-500 uppercase">Cash from Sales</div>
            <div className="text-xl font-black text-slate-900 mt-1">{formatKES(cashSales)}</div>
            <div className="text-[11px] text-slate-400 mt-0.5">Completed cash checkouts</div>
          </div>

          <div className="bg-slate-50 p-4 rounded-xl border border-slate-200">
            <div className="text-xs font-semibold text-slate-500 uppercase">Cash Repayments</div>
            <div className="text-xl font-black text-emerald-700 mt-1">+{formatKES(cashRepayments)}</div>
            <div className="text-[11px] text-slate-400 mt-0.5">Paid by credit customers</div>
          </div>

          <div className="bg-slate-50 p-4 rounded-xl border border-slate-200">
            <div className="text-xs font-semibold text-slate-500 uppercase">Petty Cash Expenses</div>
            <div className="text-xl font-black text-red-600 mt-1">-{formatKES(cashExpenses)}</div>
            <div className="text-[11px] text-slate-400 mt-0.5">Casual labor & fuel disbursements</div>
          </div>

          <div className="bg-amber-500 text-slate-950 p-4 rounded-xl shadow-sm">
            <div className="text-xs font-bold uppercase tracking-wider">Expected Cash In Drawer</div>
            <div className="text-2xl font-black mt-1">{formatKES(netCashInDrawer)}</div>
            <div className="text-[11px] font-semibold mt-0.5">Actual drawer balance to tally</div>
          </div>
        </div>

        <div className="grid grid-cols-1 sm:grid-cols-3 gap-3 pt-2 text-xs border-t border-slate-100">
          <div className="flex justify-between py-1">
            <span className="text-slate-500">Gross Hardware Sales:</span>
            <span className="font-bold text-slate-900">{formatKES(grossSales)}</span>
          </div>
          <div className="flex justify-between py-1">
            <span className="text-slate-500">16% VAT Collected:</span>
            <span className="font-bold text-slate-900">{formatKES(totalTax)}</span>
          </div>
          <div className="flex justify-between py-1">
            <span className="text-slate-500">Total Customer Invoices:</span>
            <span className="font-bold text-slate-900">{sales.length} transactions</span>
          </div>
        </div>
      </div>

      {/* Daily Summary with Payment Reconciliation */}
      <div className="bg-white rounded-2xl border border-slate-200 shadow-sm p-6 space-y-4">
        <div className="flex items-center justify-between">
          <div>
            <h3 className="text-base font-bold text-slate-900">Daily Payment Reconciliation</h3>
            <p className="text-xs text-slate-500">
              Breakdown of today's sales by payment method for end-of-day verification.
            </p>
          </div>
          <Badge variant="default">{todaySales.length} Transactions Today</Badge>
        </div>

        {/* Daily, weekly and monthly profit ledger */}
        <div className="bg-white rounded-2xl border border-slate-200 shadow-sm p-6 space-y-4">
          <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
            <div>
              <h3 className="text-base font-bold text-slate-900">Sales &amp; Profit by Period</h3>
              <p className="text-xs text-slate-500">
                Profit includes sale cost snapshots, VAT, refunds, and recorded store expenses. Historical months remain available.
              </p>
            </div>
            <div className="flex flex-wrap items-center gap-2">
              <div className="flex items-center gap-1 rounded-xl bg-slate-100 p-1">
                {(['day', 'week', 'month'] as const).map((period) => (
                  <button
                    key={period}
                    type="button"
                    onClick={() => setProfitPeriod(period)}
                    className={`rounded-lg px-3 py-1.5 text-xs font-bold capitalize ${
                      profitPeriod === period ? 'bg-white text-slate-900 shadow-sm' : 'text-slate-500'
                    }`}
                  >
                    {period === 'day' ? 'Daily' : period === 'week' ? 'Weekly' : 'Monthly'}
                  </button>
                ))}
              </div>
              <label className="flex items-center gap-2 rounded-xl border border-slate-200 px-3 py-2 text-xs font-semibold text-slate-600">
                <Calendar className="h-4 w-4" />
                <span className="sr-only">Choose a date in the reporting period</span>
                <input
                  type="date"
                  value={profitDate}
                  onChange={(event) => setProfitDate(event.target.value)}
                  className="bg-transparent outline-none"
                />
              </label>
            </div>
          </div>

          <div className="text-xs font-bold text-slate-600">{profitRangeLabel}</div>

          <div className="grid grid-cols-2 gap-3 lg:grid-cols-6">
            <div className="rounded-xl border border-emerald-200 bg-emerald-50 p-3">
              <div className="text-[10px] font-bold uppercase text-emerald-700">Gross Sales</div>
              <div className="mt-1 text-lg font-black text-emerald-900">{formatKES(profitTotals.grossSalesKes)}</div>
              <div className="text-[10px] text-emerald-700">{profitTotals.salesCount} completed sales</div>
            </div>
            <div className="rounded-xl border border-blue-200 bg-blue-50 p-3">
              <div className="text-[10px] font-bold uppercase text-blue-700">Cost of Goods</div>
              <div className="mt-1 text-lg font-black text-blue-900">{formatKES(profitTotals.costOfGoodsKes)}</div>
            </div>
            <div className="rounded-xl border border-red-200 bg-red-50 p-3">
              <div className="text-[10px] font-bold uppercase text-red-700">Returns</div>
              <div className="mt-1 text-lg font-black text-red-900">{formatKES(profitTotals.returnsKes)}</div>
            </div>
            <div className="rounded-xl border border-amber-200 bg-amber-50 p-3">
              <div className="text-[10px] font-bold uppercase text-amber-700">Store Expenses</div>
              <div className="mt-1 text-lg font-black text-amber-900">{formatKES(profitTotals.expensesKes)}</div>
            </div>
            <div className="rounded-xl border border-violet-200 bg-violet-50 p-3">
              <div className="text-[10px] font-bold uppercase text-violet-700">Net Profit</div>
              <div className="mt-1 text-lg font-black text-violet-900">{formatKES(profitTotals.netProfitKes)}</div>
              <div className="text-[10px] text-violet-700">After VAT and expenses</div>
            </div>
            <div className="rounded-xl border border-slate-200 bg-slate-50 p-3">
              <div className="text-[10px] font-bold uppercase text-slate-500">Reporting Period</div>
              <div className="mt-1 text-lg font-black capitalize text-slate-900">{profitPeriod}</div>
              <div className="text-[10px] text-slate-500">Stored sales are not reset or removed</div>
            </div>
          </div>

          {profitTotals.estimatedCostSales > 0 && (
            <p className="rounded-lg border border-amber-200 bg-amber-50 px-3 py-2 text-[11px] text-amber-800">
              {profitTotals.estimatedCostSales} sale(s) are missing historical cost snapshots; current catalogue costs were used for those lines.
            </p>
          )}

          <div className="overflow-x-auto rounded-xl border border-slate-200">
            <table className="w-full min-w-[720px] text-left text-xs">
              <thead className="bg-slate-50 text-[10px] font-bold uppercase tracking-wide text-slate-500">
                <tr>
                  <th className="px-3 py-2.5">Date</th>
                  <th className="px-3 py-2.5 text-right">Sales</th>
                  <th className="px-3 py-2.5 text-right">Gross Sales</th>
                  <th className="px-3 py-2.5 text-right">Returns</th>
                  <th className="px-3 py-2.5 text-right">Cost of Goods</th>
                  <th className="px-3 py-2.5 text-right">Expenses</th>
                  <th className="px-3 py-2.5 text-right">Net Profit</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100">
                {profitRows.map((row) => (
                  <tr key={row.dateKey} className="text-slate-700">
                    <td className="px-3 py-2.5 font-semibold">
                      {new Date(`${row.dateKey}T12:00:00+03:00`).toLocaleDateString('en-KE', {
                        weekday: 'short',
                        day: 'numeric',
                        month: 'short',
                      })}
                    </td>
                    <td className="px-3 py-2.5 text-right">{row.salesCount}</td>
                    <td className="px-3 py-2.5 text-right">{formatKES(row.grossSalesKes)}</td>
                    <td className="px-3 py-2.5 text-right text-red-700">{formatKES(row.returnsKes)}</td>
                    <td className="px-3 py-2.5 text-right">{formatKES(row.costOfGoodsKes)}</td>
                    <td className="px-3 py-2.5 text-right">{formatKES(row.expensesKes)}</td>
                    <td className={`px-3 py-2.5 text-right font-bold ${row.netProfitKes < 0 ? 'text-red-700' : 'text-emerald-700'}`}>
                      {formatKES(row.netProfitKes)}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>

        <div className="grid grid-cols-2 md:grid-cols-3 lg:grid-cols-6 gap-3">
          <div className="bg-emerald-50 p-3 rounded-xl border border-emerald-200">
            <div className="flex items-center gap-2 mb-1">
              <Coins className="h-4 w-4 text-emerald-700" />
              <span className="text-xs font-bold text-emerald-800">Cash</span>
            </div>
            <div className="text-lg font-black text-emerald-900">{formatKES(paymentBreakdown.cash?.amount || 0)}</div>
            <div className="text-[10px] text-emerald-600">{paymentBreakdown.cash?.count || 0} txns</div>
          </div>

          <div className="bg-green-50 p-3 rounded-xl border border-green-200">
            <div className="flex items-center gap-2 mb-1">
              <Smartphone className="h-4 w-4 text-green-700" />
              <span className="text-xs font-bold text-green-800">M-Pesa</span>
            </div>
            <div className="text-lg font-black text-green-900">{formatKES(paymentBreakdown.mpesa?.amount || 0)}</div>
            <div className="text-[10px] text-green-600">{paymentBreakdown.mpesa?.count || 0} txns</div>
          </div>

          <div className="bg-blue-50 p-3 rounded-xl border border-blue-200">
            <div className="flex items-center gap-2 mb-1">
              <CreditCard className="h-4 w-4 text-blue-700" />
              <span className="text-xs font-bold text-blue-800">Card</span>
            </div>
            <div className="text-lg font-black text-blue-900">{formatKES(paymentBreakdown.card?.amount || 0)}</div>
            <div className="text-[10px] text-blue-600">{paymentBreakdown.card?.count || 0} txns</div>
          </div>

          <div className="bg-purple-50 p-3 rounded-xl border border-purple-200">
            <div className="flex items-center gap-2 mb-1">
              <Users className="h-4 w-4 text-purple-700" />
              <span className="text-xs font-bold text-purple-800">Credit</span>
            </div>
            <div className="text-lg font-black text-purple-900">{formatKES(paymentBreakdown.credit?.amount || 0)}</div>
            <div className="text-[10px] text-purple-600">{paymentBreakdown.credit?.count || 0} txns</div>
          </div>

          <div className="bg-slate-50 p-3 rounded-xl border border-slate-200">
            <div className="flex items-center gap-2 mb-1">
              <Building className="h-4 w-4 text-slate-700" />
              <span className="text-xs font-bold text-slate-800">Bank</span>
            </div>
            <div className="text-lg font-black text-slate-900">{formatKES(paymentBreakdown.bank_transfer?.amount || 0)}</div>
            <div className="text-[10px] text-slate-600">{paymentBreakdown.bank_transfer?.count || 0} txns</div>
          </div>

          <div className="bg-slate-50 p-3 rounded-xl border border-slate-200">
            <div className="flex items-center gap-2 mb-1">
              <Receipt className="h-4 w-4 text-slate-700" />
              <span className="text-xs font-bold text-slate-800">Other</span>
            </div>
            <div className="text-lg font-black text-slate-900">{formatKES(paymentBreakdown.other?.amount || 0)}</div>
            <div className="text-[10px] text-slate-600">{paymentBreakdown.other?.count || 0} txns</div>
          </div>
        </div>

        {issues.length > 0 && (
          <div className="bg-amber-50 border border-amber-200 rounded-xl p-4">
            <div className="flex items-center gap-2 mb-2">
              <AlertTriangle className="h-4 w-4 text-amber-700" />
              <span className="text-sm font-bold text-amber-900">Issues Requiring Attention</span>
            </div>
            <ul className="space-y-1">
              {issues.map((issue, idx) => (
                <li key={idx} className="text-xs text-amber-800 flex items-start gap-2">
                  <span className="text-amber-500">•</span>
                  {issue}
                </li>
              ))}
            </ul>
          </div>
        )}
      </div>

      {/* Inventory Stock Valuation by Category */}
      <div className="bg-white rounded-2xl border border-slate-200 shadow-sm p-6 space-y-4">
        <div className="flex items-center justify-between">
          <div>
            <h3 className="text-base font-bold text-slate-900">Catalogue Valuation & Margin by Category</h3>
            <p className="text-xs text-slate-500">
              Breakdown of stock valuation at landed cost and retail selling price.
            </p>
          </div>
          <Badge variant="default">{Object.keys(categoryValuations).length} Categories</Badge>
        </div>

        <div className="overflow-x-auto">
          <table className="w-full text-left text-xs border-collapse">
            <thead>
              <tr className="bg-slate-50 border-b border-slate-200 text-slate-500 font-bold uppercase tracking-wider text-[11px]">
                <th className="py-2.5 px-4">Category</th>
                <th className="py-2.5 px-4 text-center">SKU Count</th>
                <th className="py-2.5 px-4 text-right">Wholesale Cost (KES)</th>
                <th className="py-2.5 px-4 text-right">Retail Potential (KES)</th>
                <th className="py-2.5 px-4 text-right">Projected Profit</th>
                <th className="py-2.5 px-4 text-center">Est. Margin</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-100 text-slate-700">
              {Object.entries(categoryValuations).map(([cat, val]) => {
                const profit = val.retail - val.cost;
                const margin = val.retail > 0 ? Math.round((profit / val.retail) * 100) : 0;

                return (
                  <tr key={cat} className="hover:bg-slate-50/80">
                    <td className="py-2.5 px-4 font-bold text-slate-900">{cat}</td>
                    <td className="py-2.5 px-4 text-center text-slate-500">{val.count}</td>
                    <td className="py-2.5 px-4 text-right font-mono text-slate-600">{formatKES(val.cost)}</td>
                    <td className="py-2.5 px-4 text-right font-mono font-bold text-slate-900">
                      {formatKES(val.retail)}
                    </td>
                    <td className="py-2.5 px-4 text-right font-mono font-extrabold text-emerald-700">
                      {formatKES(profit)}
                    </td>
                    <td className="py-2.5 px-4 text-center">
                      <span className="font-bold text-[11px] bg-emerald-50 text-emerald-800 px-2 py-0.5 rounded-full">
                        {margin}%
                      </span>
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      </div>
    </div>
  );
}
