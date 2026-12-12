import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { resolveDefaultExchangeSettlementMethod } from '../ExchangeSettlementModal';

describe('resolveDefaultExchangeSettlementMethod (Payment-Method Inheritance)', () => {
  it('defaults to CREDIT for higher-value POS replacement of a CREDIT sale with customer account', () => {
    const res = resolveDefaultExchangeSettlementMethod({
      originalPaymentMethod: 'CREDIT',
      originalPaymentStatus: 'UNPAID',
      hasCustomerAccount: true,
      isVoucher: false,
      isRefund: false,
    });
    assert.equal(res.suggestedMethod, 'CREDIT');
    assert.equal(res.isAmbiguous, false);
  });

  it('defaults to CUSTOMER_CREDIT for lower-value voucher replacement refund of a CREDIT voucher', () => {
    const res = resolveDefaultExchangeSettlementMethod({
      originalPaymentMethod: 'CREDIT',
      originalPaymentStatus: 'UNPAID',
      hasCustomerAccount: true,
      isVoucher: true,
      isRefund: true,
    });
    assert.equal(res.suggestedMethod, 'CUSTOMER_CREDIT');
    assert.equal(res.isAmbiguous, false);
  });

  it('defaults to CASH for replacement of a CASH sale (both pay and refund)', () => {
    const payRes = resolveDefaultExchangeSettlementMethod({
      originalPaymentMethod: 'CASH',
      originalPaymentStatus: 'PAID',
      hasCustomerAccount: true,
      isVoucher: false,
      isRefund: false,
    });
    assert.equal(payRes.suggestedMethod, 'CASH');
    assert.equal(payRes.isAmbiguous, false);

    const refRes = resolveDefaultExchangeSettlementMethod({
      originalPaymentMethod: 'CASH',
      originalPaymentStatus: 'PAID',
      hasCustomerAccount: false,
      isVoucher: false,
      isRefund: true,
    });
    assert.equal(refRes.suggestedMethod, 'CASH');
    assert.equal(refRes.isAmbiguous, false);
  });

  it('requires explicit operator selection for MIXED / PARTIALLY_PAID original sales', () => {
    const mixed = resolveDefaultExchangeSettlementMethod({
      originalPaymentMethod: 'MIXED',
      originalPaymentStatus: 'PAID',
      hasCustomerAccount: true,
      isVoucher: false,
      isRefund: false,
    });
    assert.equal(mixed.suggestedMethod, null);
    assert.equal(mixed.isAmbiguous, true);

    const partial = resolveDefaultExchangeSettlementMethod({
      originalPaymentMethod: 'CASH',
      originalPaymentStatus: 'PARTIALLY_PAID',
      hasCustomerAccount: true,
      isVoucher: false,
      isRefund: false,
    });
    assert.equal(partial.suggestedMethod, null);
    assert.equal(partial.isAmbiguous, true);
  });

  it('requires explicit operator selection when original payment method is missing/unknown', () => {
    const missing = resolveDefaultExchangeSettlementMethod({
      originalPaymentMethod: null,
      originalPaymentStatus: null,
      hasCustomerAccount: true,
      isVoucher: false,
      isRefund: false,
    });
    assert.equal(missing.suggestedMethod, null);
    assert.equal(missing.isAmbiguous, true);
  });

  it('disallows CREDIT default when customer has no account (walk-in)', () => {
    const res = resolveDefaultExchangeSettlementMethod({
      originalPaymentMethod: 'CREDIT',
      originalPaymentStatus: 'UNPAID',
      hasCustomerAccount: false,
      isVoucher: false,
      isRefund: false,
    });
    assert.equal(res.suggestedMethod, null);
    assert.equal(res.isAmbiguous, true);
  });

  it('defaults to BANK / EASYPAISA / JAZZCASH for higher-value replacements of digital sales', () => {
    for (const m of ['BANK', 'EASYPAISA', 'JAZZCASH'] as const) {
      const res = resolveDefaultExchangeSettlementMethod({
        originalPaymentMethod: m,
        originalPaymentStatus: 'PAID',
        hasCustomerAccount: true,
        isVoucher: false,
        isRefund: false,
      });
      assert.equal(res.suggestedMethod, m);
      assert.equal(res.isAmbiguous, false);
    }
  });
});
