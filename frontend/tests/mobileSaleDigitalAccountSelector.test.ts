/**
 * Stage 1D-2 Frontend Unit Tests — Mobile POS Digital Account Selector
 *
 * Covers all 12 required behaviors:
 *   1. CASH submission succeeds without account selection (omits accountId)
 *   2. EASYPAISA requires an EASYPAISA account
 *   3. JAZZCASH requires a JAZZCASH account
 *   4. BANK_TRANSFER requires a BANK account
 *   5. BANK requires a BANK account
 *   6. Missing digital account prevents submission
 *   7. Changing payment method invalidates an incompatible selection (never auto-selects arbitrary account)
 *   8. Split digital payment legs each submit their own independent accountId
 *   9. CASH split legs submit no accountId
 *  10. Account-loading, error, and empty-compatible-accounts states block digital submission clearly
 *  11. Preserves selected account when editing amount/reference on the same method
 *  12. Account label formatting displays name, bank (when BANK), type, and masked number
 */

import { strict as assert } from 'node:assert';
import { describe, test } from 'node:test';
import {
  applyPaymentLinePatch,
  buildMobileSalePaymentsPayload,
  filterCompatibleAccounts,
  formatSelectableAccountLabel,
  getRequiredAccountTypeForMethod,
  isDigitalMobilePaymentMethod,
  validateDigitalPaymentAccounts,
  type MobileSelectableAccountLike,
  type MobileSplitPaymentLine,
} from '../src/features/mobiles/utils/mobileSalePaymentAccounts';

const ACCT_EP = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa1';
const ACCT_JC = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbb2';
const ACCT_BANK_1 = 'cccccccc-cccc-4ccc-8ccc-ccccccccccc3';
const ACCT_BANK_2 = 'cccccccc-cccc-4ccc-8ccc-ccccccccccc4';

const MOCK_ACCOUNTS: MobileSelectableAccountLike[] = [
  {
    id: ACCT_EP,
    name: 'EasyPaisa Counter',
    account_type: 'EASYPAISA',
    account_number_masked: '•••• 1111',
    bank_name: null,
  },
  {
    id: ACCT_JC,
    name: 'JazzCash Counter',
    account_type: 'JAZZCASH',
    account_number_masked: '•••• 2222',
    bank_name: null,
  },
  {
    id: ACCT_BANK_1,
    name: 'Meezan Main',
    account_type: 'BANK',
    account_number_masked: '•••• 3333',
    bank_name: 'Meezan Bank',
  },
  {
    id: ACCT_BANK_2,
    name: 'HBL Branch',
    account_type: 'BANK',
    account_number_masked: '•••• 4444',
    bank_name: 'HBL',
  },
];

describe('Stage 1D-2 — Mobile POS Digital Account Selector Helpers', () => {
  test('1. CASH submission succeeds without account selection and omits accountId', () => {
    const lines: MobileSplitPaymentLine[] = [
      { id: 'p1', method: 'CASH', amount: 50000 },
    ];
    assert.equal(isDigitalMobilePaymentMethod('CASH'), false);
    assert.equal(getRequiredAccountTypeForMethod('CASH'), null);
    assert.equal(validateDigitalPaymentAccounts(lines, [], false, null), null);

    const payload = buildMobileSalePaymentsPayload(lines);
    assert.deepEqual(payload, [
      { method: 'CASH', amount: 50000, referenceNumber: null },
    ]);
    assert.equal('accountId' in payload[0]!, false);
  });

  test('2–5. EASYPAISA, JAZZCASH, BANK_TRANSFER, and BANK enforce exact Stage 1D-1 account-type mapping', () => {
    assert.equal(getRequiredAccountTypeForMethod('EASYPAISA'), 'EASYPAISA');
    assert.equal(getRequiredAccountTypeForMethod('JAZZCASH'), 'JAZZCASH');
    assert.equal(getRequiredAccountTypeForMethod('BANK_TRANSFER'), 'BANK');
    assert.equal(getRequiredAccountTypeForMethod('BANK'), 'BANK');

    assert.deepEqual(
      filterCompatibleAccounts(MOCK_ACCOUNTS, 'EASYPAISA').map((a) => a.id),
      [ACCT_EP]
    );
    assert.deepEqual(
      filterCompatibleAccounts(MOCK_ACCOUNTS, 'JAZZCASH').map((a) => a.id),
      [ACCT_JC]
    );
    assert.deepEqual(
      filterCompatibleAccounts(MOCK_ACCOUNTS, 'BANK_TRANSFER').map((a) => a.id),
      [ACCT_BANK_1, ACCT_BANK_2]
    );
    assert.deepEqual(
      filterCompatibleAccounts(MOCK_ACCOUNTS, 'BANK').map((a) => a.id),
      [ACCT_BANK_1, ACCT_BANK_2]
    );

    // Valid selections pass validation
    for (const [method, acctId] of [
      ['EASYPAISA', ACCT_EP],
      ['JAZZCASH', ACCT_JC],
      ['BANK_TRANSFER', ACCT_BANK_1],
      ['BANK', ACCT_BANK_2],
    ] as const) {
      const lines: MobileSplitPaymentLine[] = [
        { id: 'p1', method, amount: 25000, accountId: acctId },
      ];
      assert.equal(validateDigitalPaymentAccounts(lines, MOCK_ACCOUNTS, false, null), null);
      const payload = buildMobileSalePaymentsPayload(lines);
      assert.equal(payload[0]!.accountId, acctId);
    }

    // Mismatched account type fails validation
    const mismatchLines: MobileSplitPaymentLine[] = [
      { id: 'p1', method: 'EASYPAISA', amount: 25000, accountId: ACCT_BANK_1 },
    ];
    assert.match(
      validateDigitalPaymentAccounts(mismatchLines, MOCK_ACCOUNTS, false, null) ?? '',
      /EASYPAISA/
    );
  });

  test('6. Missing digital account prevents submission when amount > 0', () => {
    const lines: MobileSplitPaymentLine[] = [
      { id: 'p1', method: 'JAZZCASH', amount: 30000, accountId: null },
    ];
    const err = validateDigitalPaymentAccounts(lines, MOCK_ACCOUNTS, false, null);
    assert.ok(err, 'Missing digital account must block submission');
    assert.match(err, /JAZZCASH/);

    // Zero-amount digital leg does not block submission
    const zeroLines: MobileSplitPaymentLine[] = [
      { id: 'p1', method: 'JAZZCASH', amount: 0, accountId: null },
    ];
    assert.equal(validateDigitalPaymentAccounts(zeroLines, MOCK_ACCOUNTS, false, null), null);
  });

  test('7 & 11. Changing payment method invalidates incompatible selection without auto-selecting; editing amount preserves selection', () => {
    const startLine: MobileSplitPaymentLine = {
      id: 'p1',
      method: 'JAZZCASH',
      amount: 20000,
      accountId: ACCT_JC,
    };

    // Editing amount preserves selected account
    const updatedAmount = applyPaymentLinePatch(startLine, { amount: 25000 }, MOCK_ACCOUNTS);
    assert.equal(updatedAmount.accountId, ACCT_JC);

    // Switching JAZZCASH -> EASYPAISA clears accountId (never silently picks ACCT_EP)
    const switchedToEp = applyPaymentLinePatch(startLine, { method: 'EASYPAISA' }, MOCK_ACCOUNTS);
    assert.equal(switchedToEp.accountId, null);

    // Switching JAZZCASH -> CASH clears accountId
    const switchedToCash = applyPaymentLinePatch(startLine, { method: 'CASH' }, MOCK_ACCOUNTS);
    assert.equal(switchedToCash.accountId, null);

    // Switching BANK_TRANSFER -> BANK preserves compatible BANK account
    const bankTransferLine: MobileSplitPaymentLine = {
      id: 'p2',
      method: 'BANK_TRANSFER',
      amount: 40000,
      accountId: ACCT_BANK_1,
    };
    const switchedToBank = applyPaymentLinePatch(bankTransferLine, { method: 'BANK' }, MOCK_ACCOUNTS);
    assert.equal(switchedToBank.accountId, ACCT_BANK_1);
  });

  test('8 & 9. Split payments: each digital leg submits its own accountId while CASH leg submits no accountId', () => {
    const splitLines: MobileSplitPaymentLine[] = [
      { id: 'p1', method: 'CASH', amount: 10000 },
      { id: 'p2', method: 'JAZZCASH', amount: 20000, reference: 'JC-01', accountId: ACCT_JC },
      { id: 'p3', method: 'BANK_TRANSFER', amount: 30000, reference: 'BT-02', accountId: ACCT_BANK_1 },
      { id: 'p4', method: 'BANK', amount: 15000, accountId: ACCT_BANK_2 },
    ];

    assert.equal(validateDigitalPaymentAccounts(splitLines, MOCK_ACCOUNTS, false, null), null);
    const payload = buildMobileSalePaymentsPayload(splitLines);

    assert.equal(payload.length, 4);
    assert.equal('accountId' in payload[0]!, false);
    assert.equal(payload[1]!.accountId, ACCT_JC);
    assert.equal(payload[2]!.accountId, ACCT_BANK_1);
    assert.equal(payload[3]!.accountId, ACCT_BANK_2);
  });

  test('10. Loading, API error, and empty compatible accounts states block digital submission with clear messages', () => {
    const digitalLine: MobileSplitPaymentLine[] = [
      { id: 'p1', method: 'EASYPAISA', amount: 15000, accountId: ACCT_EP },
    ];

    assert.match(
      validateDigitalPaymentAccounts(digitalLine, MOCK_ACCOUNTS, true, null) ?? '',
      /still loading/i
    );
    assert.match(
      validateDigitalPaymentAccounts(digitalLine, [], false, 'Network timeout') ?? '',
      /Unable to load business accounts/i
    );
    assert.match(
      validateDigitalPaymentAccounts(
        digitalLine,
        MOCK_ACCOUNTS.filter((a) => a.account_type !== 'EASYPAISA'),
        false,
        null
      ) ?? '',
      /No active EASYPAISA business account/i
    );
  });

  test('12. Account label formatting includes name, bank (for BANK), type, and masked number', () => {
    assert.equal(
      formatSelectableAccountLabel(MOCK_ACCOUNTS[2]!),
      'Meezan Main · Meezan Bank — BANK (•••• 3333)'
    );
    assert.equal(
      formatSelectableAccountLabel(MOCK_ACCOUNTS[0]!),
      'EasyPaisa Counter — EASYPAISA (•••• 1111)'
    );
  });
});
