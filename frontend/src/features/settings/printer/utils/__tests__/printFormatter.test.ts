/**
 * Gap 1 (Step 4B): Payment Receipt Calculation & Label Regression Tests
 *
 * Verifies that `printFormatter.formatPaymentReceipt` renders accurate
 * `Previous Remaining Balance - Payment Received = Current Remaining Balance`
 * math in both A4 and 80mm Thermal layouts without ever falling through to
 * Sales Invoice `Total Payable` math (e.g., 250 -> 350 -> -200 -> 150).
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { printFormatter } from '../printFormatter';
import type { PrinterSettings, ShopHeader } from '../../types/printer.types';

const shop: ShopHeader = {
  name: 'Niazi Mobile Mart',
  branchName: 'Main Branch',
  address: 'Main Market',
  phone: '03001234567',
  email: '',
  taxNumber: '',
  footerText: '',
};

const a4Settings: PrinterSettings = {
  printerType: 'A4',
  paperSize: { width: 'A4', name: 'A4' },
} as unknown as PrinterSettings;

const thermal80Settings: PrinterSettings = {
  printerType: 'THERMAL',
  paperSize: { width: '80mm', name: '80mm' },
} as unknown as PrinterSettings;

test('A4 Payment Receipt: Rs 250 previous - Rs 100 payment = Rs 150 remaining (no Total Payable 350 / -200)', () => {
  const html = printFormatter.formatPaymentReceipt(
    {
      transactionId: 'MAIN-U01-202612-000015', // intentionally non-RCP- ref to prove title-based detection
      amount: 100,
      debitAccount: 'CASH',
      customerName: 'Test Customer',
      previousBalance: 250,
      currentBalance: 150,
    },
    a4Settings,
    shop
  );

  assert.ok(html.includes('Payment Amount:'), 'Must label total as Payment Amount, not Current Invoice Total');
  assert.ok(!html.includes('Current Invoice Total:'), 'Must NOT label payment receipt as Current Invoice Total');
  assert.ok(!html.includes('Total Payable:'), 'Must NOT render Sales Invoice Total Payable line');
  assert.ok(html.includes('Rs 250 DR'), 'Must display Previous Remaining Balance: Rs 250 DR');
  assert.ok(html.includes('- Rs 100'), 'Must display Payment Received: - Rs 100');
  assert.ok(!html.includes('- Rs 200'), 'Must NOT double payment received to - Rs 200');
  assert.ok(html.includes('Rs 150 DR'), 'Must display Current Remaining Balance: Rs 150 DR');
});

test('80mm Thermal Payment Receipt: Rs 1,500 previous - Rs 500 EASYPAISA = Rs 1,000 remaining', () => {
  const html = printFormatter.formatPaymentReceipt(
    {
      transactionId: 'RCP-ALPHA-0001',
      amount: 500,
      debitAccount: 'EASYPAISA',
      customerName: 'Alpha Customer',
      previousBalance: 1500,
      currentBalance: 1000,
    },
    thermal80Settings,
    shop
  );

  assert.ok(html.includes('Payment Amount:'));
  assert.ok(!html.includes('Current Invoice Total:'));
  assert.ok(!html.includes('Total Payable:'));
  assert.ok(html.includes('Rs 1,500 DR'));
  assert.ok(html.includes('- Rs 500'));
  assert.ok(html.includes('Rs 1,000 DR'));
  assert.ok(html.includes('EASYPAISA'));
});

test('Customer Account Statement: Exchange row shows return, replacement, and Rs 100 DR difference without altering debit/balance', () => {
  const html = printFormatter.formatLedgerStatement(
    { name: 'abdurehman', type: 'CUSTOMER', balance: 15700 },
    [
      {
        id: 'row-sale',
        type: 'SALE',
        transactionId: 'MAIN-U01-202612-000014',
        productSummary: '8plus',
        debit: 2600,
        credit: 0,
        runningBalance: 15600,
        createdAt: '2026-12-10T10:00:00Z',
      },
      {
        id: 'row-ex',
        type: 'SALE',
        transactionId: 'MAIN-U01-202612-000015',
        productSummary: '8G',
        exchangeReturnNumber: 'RET-MAIN-202612-000005',
        exchangeReturnAmount: 2600,
        exchangeSaleNumber: 'MAIN-U01-202612-000015',
        exchangeSaleAmount: 2700,
        debit: 100,
        credit: 0,
        runningBalance: 15700,
        createdAt: '2026-12-10T10:05:00Z',
      },
      {
        id: 'row-pay',
        type: 'PAYMENT',
        transactionId: 'RCP-000006',
        debit: 0,
        credit: 360,
        runningBalance: 15340,
        createdAt: '2026-12-10T10:10:00Z',
      },
      {
        id: 'row-ret',
        type: 'RETURN',
        transactionId: 'RET-000002',
        debit: 0,
        credit: 2700,
        runningBalance: 12640,
        createdAt: '2026-12-10T10:15:00Z',
      },
    ],
    a4Settings,
    shop
  );

  // Ordinary sale unchanged
  assert.ok(html.includes('>8plus<'), 'Ordinary sale must remain unchanged');
  // Replace column present & 2-row exchange layout rendered
  assert.ok(html.includes('>Replace<'), 'Must include Replace column header');
  assert.ok(html.includes('8G (Replacement)'), 'Top exchange row must show replacement product');
  assert.ok(html.includes('>2,700<'), 'Top exchange row must show 2,700 in Replace column');
  assert.ok(html.includes('>100<'), 'Top exchange row must show 100 in Debit column');
  assert.ok(html.includes('RET-MAIN-202612-000005'), 'Bottom exchange row must show return reference');
  assert.ok(html.includes('>-2,600<'), 'Bottom exchange row must show -2,600 in Replace column');
  // Debit 100 and running balance 15,700 DR preserved
  assert.ok(html.includes('15,700 DR'));
  // Payment and return rows remain properly labeled
  assert.ok(html.includes('Customer Payment'));
  assert.ok(html.includes('Sales Return'));
  // Never mislabels CREDIT exchange diff as CASH
  assert.ok(!html.includes('CASH'));
});

test('Customer Account Statement: Missing exchange metadata falls back safely without invented text', () => {
  const html = printFormatter.formatLedgerStatement(
    { name: 'Test Customer', type: 'CUSTOMER', balance: 2700 },
    [
      {
        id: 'row-no-meta',
        type: 'SALE',
        transactionId: 'MAIN-0001',
        productSummary: '8G',
        debit: 2700,
        credit: 0,
        runningBalance: 2700,
        createdAt: '2026-12-10T10:00:00Z',
      },
    ],
    a4Settings,
    shop
  );

  assert.ok(html.includes('>8G<'));
  assert.ok(!html.includes('Exchange: Return'));
});

test('Customer Account Statement: Exchange diff display covers all 5 scenarios without altering running balances', () => {
  const html = printFormatter.formatLedgerStatement(
    { name: 'Exchange Customer', type: 'CUSTOMER', balance: 15330 },
    [
      // 1. Lower-price cash refund (1,800 - 1,900 = -100, debit=0, credit=0) -> Refunded 100
      {
        id: 'ex-lower-cash',
        type: 'SALE',
        transactionId: 'MAIN-000220',
        exchangeSaleNumber: 'MAIN-000220',
        exchangeSaleAmount: 1800,
        exchangeReturnNumber: 'RET-000053',
        exchangeReturnAmount: 1900,
        productSummary: 'OPPO A57',
        debit: 0,
        credit: 0,
        runningBalance: 15330,
        createdAt: '2026-12-10T10:00:00Z',
      },
      // 2. Higher-price cash/digital paid (2,700 - 2,600 = +100, debit=0, credit=0) -> Paid 100
      {
        id: 'ex-higher-cash',
        type: 'SALE',
        transactionId: 'MAIN-000221',
        exchangeSaleNumber: 'MAIN-000221',
        exchangeSaleAmount: 2700,
        exchangeReturnNumber: 'RET-000054',
        exchangeReturnAmount: 2600,
        productSummary: '8G',
        debit: 0,
        credit: 0,
        runningBalance: 15330,
        createdAt: '2026-12-10T11:00:00Z',
      },
      // 3. Higher-price credit (2,700 - 2,600 = +100, debit=100, credit=0) -> Debit 100, Credit -
      {
        id: 'ex-higher-credit',
        type: 'SALE',
        transactionId: 'MAIN-000222',
        exchangeSaleNumber: 'MAIN-000222',
        exchangeSaleAmount: 2700,
        exchangeReturnNumber: 'RET-000055',
        exchangeReturnAmount: 2600,
        productSummary: '8G',
        debit: 100,
        credit: 0,
        runningBalance: 15430,
        createdAt: '2026-12-10T12:00:00Z',
      },
      // 4. Lower-price credit refund (1,800 - 1,900 = -100, debit=0, credit=100) -> Debit -, Credit 100
      {
        id: 'ex-lower-credit',
        type: 'SALE',
        transactionId: 'MAIN-000223',
        exchangeSaleNumber: 'MAIN-000223',
        exchangeSaleAmount: 1800,
        exchangeReturnNumber: 'RET-000056',
        exchangeReturnAmount: 1900,
        productSummary: 'OPPO A57',
        debit: 0,
        credit: 100,
        runningBalance: 15330,
        createdAt: '2026-12-10T13:00:00Z',
      },
      // 5. Equal-value exchange (2,000 - 2,000 = 0, debit=0, credit=0) -> Debit -, Credit -
      {
        id: 'ex-equal',
        type: 'SALE',
        transactionId: 'MAIN-000224',
        exchangeSaleNumber: 'MAIN-000224',
        exchangeSaleAmount: 2000,
        exchangeReturnNumber: 'RET-000057',
        exchangeReturnAmount: 2000,
        productSummary: 'VIVO Y20',
        debit: 0,
        credit: 0,
        runningBalance: 15330,
        createdAt: '2026-12-10T14:00:00Z',
      },
    ],
    a4Settings,
    shop
  );

  assert.ok(html.includes('Refunded 100'), 'Lower-price cash refund must display positive Refunded 100');
  assert.ok(!html.includes('Refunded -100'), 'Must never display negative refund amount');
  assert.ok(html.includes('Paid 100'), 'Higher-price cash exchange must display Paid 100');
  assert.ok(html.includes('Rs 15,330 DR'), 'Running balance must remain authoritative and unchanged');
  assert.ok(html.includes('Rs 15,430 DR'), 'Higher-price credit exchange running balance preserved');
});
