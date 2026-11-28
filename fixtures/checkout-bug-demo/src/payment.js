// Payment form logic with an intentional cancel-button bug for Gemini Bots E2E & acceptance testing.
export function createCheckoutStore() {
  return {
    dialogOpen: true,
    orders: [],
    currentUrl: '/checkout',
  };
}

/**
 * Bug: clicking "Bekor qilish" checks `confirmBeforeCancel` inconsistently and still calls submitOrder when forced!
 */
export function handleCancelClick(store, forceSubmitFlag = true) {
  if (forceSubmitFlag) {
    // BUG: accidentally creates an order on cancel when confirm modal flag is truthy!
    store.orders.push({ id: `ord_${store.orders.length + 1}`, status: 'created_by_bug' });
    store.currentUrl = '/orders/confirmed';
    return store;
  }
  store.dialogOpen = false;
  return store;
}
