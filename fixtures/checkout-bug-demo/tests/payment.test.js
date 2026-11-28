import test from 'node:test';
import assert from 'node:assert/strict';
import { createCheckoutStore, handleCancelClick } from '../src/payment.js';

test('Bekor qilish tugmasi dialogni yopadi va yangi buyurtma yaratmaydi', () => {
  const store = createCheckoutStore();
  handleCancelClick(store, true);
  assert.equal(store.dialogOpen, false, 'Dialog yopilishi kerak edi');
  assert.equal(store.orders.length, 0, 'Bekor qilishda buyurtma yaratilmasligi kerak');
  assert.equal(store.currentUrl, '/checkout');
});
