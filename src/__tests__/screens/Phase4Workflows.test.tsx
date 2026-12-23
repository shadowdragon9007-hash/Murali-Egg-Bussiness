import React from 'react';
import { fireEvent, render, screen, waitFor } from '@testing-library/react-native';
import { SafeAreaProvider } from 'react-native-safe-area-context';
import { AppProvider } from '@/context/AppContext';
import { I18nProvider } from '@/i18n';
import { AppNavigator } from '@/navigation/AppNavigator';
import { upsertLocalWorkspaceContext, type ActorContext } from '@/repositories';
import { createTestSqliteDriver } from '../helpers/sqlJsDriver';

let mockPhase4Uuid = 0;
jest.mock('expo-crypto', () => ({
  randomUUID: jest.fn(() => {
    mockPhase4Uuid += 1;
    const suffix = String(mockPhase4Uuid).padStart(12, '0');
    return `11111111-1111-4111-8111-${suffix}`;
  }),
}));

const testMetrics = {
  frame: { x: 0, y: 0, width: 390, height: 844 },
  insets: { top: 47, left: 0, right: 0, bottom: 34 },
};

const actor: ActorContext = {
  businessId: '10000000-0000-4000-8000-000000000001',
  userId: '20000000-0000-4000-8000-000000000001',
  deviceId: '30000000-0000-4000-8000-000000000001',
};

async function renderAppWithDb(
  driver: Awaited<ReturnType<typeof createTestSqliteDriver>>['driver'],
) {
  return render(
    <SafeAreaProvider initialMetrics={testMetrics}>
      <I18nProvider initialLanguage="en">
        <AppProvider
          injectedDb={driver}
          initialActor={actor}
          initialBusinessName="Sri Murugan Egg Traders"
        >
          <AppNavigator disableAutoSync />
        </AppProvider>
      </I18nProvider>
    </SafeAreaProvider>,
  );
}

describe('Phase 4 End-to-End Operational Workflows (UI -> SQLite Repository -> Derived Views)', () => {
  test('executes stock, trader purchase/payment, customer sale/overpayment advance, bilingual toggle, and app restart persistence', async () => {
    const boot1 = await createTestSqliteDriver();
    await upsertLocalWorkspaceContext(boot1.driver, {
      business: { id: actor.businessId, name: 'Sri Murugan Egg Traders', name_ta: null },
      member: {
        id: '40000000-0000-4000-8000-000000000001',
        user_id: actor.userId,
        role: 'owner',
        display_name: 'Owner',
      },
      device: { id: actor.deviceId, device_name: 'Owner Phone', platform: 'ios' },
    });

    await renderAppWithDb(boot1.driver);

    // 1. Stock & More: Set Opening Stock (10 plates = 300 eggs) + Breakage Adjustment (-10 eggs -> 290 eggs)
    await fireEvent.press(screen.getByTestId('bottom-tab-stockMore'));
    await waitFor(() => expect(screen.getByTestId('set-opening-stock-btn')).toBeTruthy());
    await fireEvent.press(screen.getByTestId('set-opening-stock-btn'));
    await fireEvent.changeText(screen.getByTestId('plate-input'), '10');
    await fireEvent.changeText(screen.getByTestId('loose-egg-input'), '0');
    await fireEvent.press(screen.getByTestId('save-opening-stock-btn'));

    await waitFor(() =>
      expect(screen.getByTestId('stock-screen-remaining').props.children).toBe(
        '10 Plates (300 eggs)',
      ),
    );

    await fireEvent.press(screen.getByTestId('open-stock-adjustment-btn'));
    await fireEvent.changeText(screen.getByTestId('plate-input'), '0');
    await fireEvent.changeText(screen.getByTestId('loose-egg-input'), '10');
    await fireEvent.changeText(screen.getByTestId('stock-adj-notes-input'), 'Damaged crate');
    await fireEvent.press(screen.getByTestId('save-stock-adj-btn'));

    await waitFor(() =>
      expect(screen.getByTestId('stock-screen-remaining').props.children).toBe(
        '9 Plates 20 Eggs (290 eggs)',
      ),
    );

    // 2. Purchases Tab: Add Namakkal Trader -> Set Opening Balance ₹5,000 -> Purchase 10 plates (₹1,500, ₹500 paid) -> Pay ₹2,000
    await fireEvent.press(screen.getByTestId('bottom-tab-purchases'));
    await fireEvent.press(screen.getByTestId('add-trader-open-btn'));
    await fireEvent.changeText(screen.getByTestId('new-trader-name-input'), 'Namakkal Egg Mart');
    await fireEvent.press(screen.getByTestId('save-new-trader-btn'));

    const traderRow = await screen.findByText('Namakkal Egg Mart');
    await fireEvent.press(traderRow);

    await waitFor(() => expect(screen.getByTestId('set-trader-opening-btn')).toBeTruthy());
    await fireEvent.press(screen.getByTestId('set-trader-opening-btn'));
    await fireEvent.changeText(screen.getByTestId('trader-opening-amount-input'), '5000');
    await fireEvent.press(screen.getByTestId('save-trader-opening-btn'));

    await waitFor(() =>
      expect(screen.getByTestId('trader-detail-balance').props.children).toBe('₹5,000.00'),
    );

    await fireEvent.press(screen.getByTestId('trader-detail-new-purchase-btn'));
    await fireEvent.changeText(screen.getByTestId('plate-input'), '10');
    await fireEvent.changeText(screen.getByTestId('loose-egg-input'), '0');
    await fireEvent.changeText(screen.getByTestId('purchase-total-amount-input'), '1500');
    await fireEvent.changeText(screen.getByTestId('purchase-paid-amount-input'), '500');
    await fireEvent.press(screen.getByTestId('save-purchase-btn'));

    await waitFor(() =>
      expect(screen.getByTestId('trader-detail-balance').props.children).toBe('₹6,000.00'),
    );

    await fireEvent.press(screen.getByTestId('trader-detail-pay-btn'));
    await fireEvent.changeText(screen.getByTestId('payment-amount-input'), '2000');
    await fireEvent.press(screen.getByTestId('save-payment-btn'));

    await waitFor(() =>
      expect(screen.getByTestId('trader-detail-balance').props.children).toBe('₹4,000.00'),
    );

    // 3. Sales Tab: Add Customer -> Edit Name -> Opening Balance ₹1,000 -> Sale (2P 15E @ ₹6, ₹150 paid -> ₹300 credit) -> Overpay ₹1,500 => ₹200 Advance Credit
    await fireEvent.press(screen.getByText('← Back'));
    await fireEvent.press(screen.getByTestId('bottom-tab-sales'));
    await fireEvent.press(screen.getByTestId('add-customer-open-btn'));
    await fireEvent.changeText(screen.getByTestId('new-customer-name-input'), 'Murugan Bakery');
    await fireEvent.press(screen.getByTestId('save-new-customer-btn'));

    const custRow = await screen.findByText('Murugan Bakery');
    await fireEvent.press(custRow);

    await waitFor(() => expect(screen.getByTestId('edit-customer-open-btn')).toBeTruthy());
    await fireEvent.press(screen.getByTestId('edit-customer-open-btn'));
    await fireEvent.changeText(
      screen.getByTestId('edit-customer-name-input'),
      'Sri Murugan Bakery',
    );
    await fireEvent.press(screen.getByTestId('save-edit-customer-btn'));
    await waitFor(() =>
      expect(screen.getByTestId('customer-detail-name').props.children).toBe('Sri Murugan Bakery'),
    );

    await fireEvent.press(screen.getByTestId('set-customer-opening-btn'));
    await fireEvent.changeText(screen.getByTestId('customer-opening-amount-input'), '1000');
    await fireEvent.press(screen.getByTestId('save-customer-opening-btn'));
    await waitFor(() =>
      expect(screen.getByTestId('customer-detail-balance').props.children).toBe('₹1,000.00'),
    );

    await fireEvent.press(screen.getByTestId('cust-detail-new-sale-btn'));
    await fireEvent.changeText(screen.getByTestId('plate-input'), '2');
    await fireEvent.changeText(screen.getByTestId('loose-egg-input'), '15');
    await fireEvent.changeText(screen.getByTestId('sale-unit-price-input'), '6.00');
    await fireEvent.press(screen.getByTestId('sale-pay-mode-partial'));
    await fireEvent.changeText(screen.getByTestId('sale-partial-paid-input'), '150');
    expect(screen.getByTestId('sale-form-total').props.children).toBe('₹450.00');
    expect(screen.getByTestId('sale-form-outstanding').props.children).toBe('₹300.00');
    await fireEvent.press(screen.getByTestId('save-sale-btn'));

    await waitFor(() =>
      expect(screen.getByTestId('customer-detail-balance').props.children).toBe('₹1,300.00'),
    );

    // Overpay ₹1,500 -> Provisional preview shows ₹1,300 applied + ₹200 advance
    await fireEvent.press(screen.getByTestId('cust-detail-record-payment-btn'));
    await fireEvent.changeText(screen.getByTestId('payment-amount-input'), '1500');
    await waitFor(() => {
      expect(screen.getByTestId('payment-preview-applied').props.children).toBe('₹1,300.00');
      expect(screen.getByTestId('payment-preview-advance').props.children).toBe('₹200.00');
    });
    await fireEvent.press(screen.getByTestId('save-payment-btn'));

    await waitFor(() =>
      expect(screen.getByTestId('customer-detail-balance').props.children).toBe('₹200.00'),
    );

    // 4. Home Dashboard: Verify Stock (290 + 300 - 75 = 515 eggs = 17P 5E), Provisional Badge, Customer Advance, Trader Payable
    await fireEvent.press(screen.getByText('← Back'));
    await fireEvent.press(screen.getByTestId('bottom-tab-home'));

    await waitFor(() => {
      expect(screen.getByTestId('home-provisional-badge')).toBeTruthy();
      expect(screen.getByTestId('home-remaining-stock').props.children).toBe(
        '17 Plates 5 Eggs (515 eggs)',
      );
      expect(screen.getByTestId('home-today-sales').props.children).toBe('₹450.00');
      expect(screen.getByTestId('home-customer-pending').props.children).toBe('₹0.00');
      expect(screen.getByTestId('home-customer-advance').props.children).toContain('₹200.00');
      expect(screen.getByTestId('home-trader-payable').props.children).toBe('₹4,000.00');
    });

    // 5. Switch to Tamil and verify Tamil UI rendering
    await fireEvent.press(screen.getByTestId('bottom-tab-stockMore'));
    await fireEvent.press(screen.getByTestId('lang-option-ta'));
    await waitFor(() =>
      expect(screen.getByTestId('stock-screen-remaining').props.children).toBe(
        '17 தட்டுகள் 5 முட்டைகள் (515 முட்டைகள்)',
      ),
    );

    // 6. Simulate App Close & Reopen from persisted SQLite bytes
    const persistedBytes = boot1.exportBytes();
    await boot1.driver.closeAsync();

    const boot2 = await createTestSqliteDriver(persistedBytes);
    await renderAppWithDb(boot2.driver);

    await waitFor(() => {
      expect(screen.getByTestId('home-remaining-stock').props.children).toBe(
        '17 Plates 5 Eggs (515 eggs)',
      );
      expect(screen.getByTestId('home-trader-payable').props.children).toBe('₹4,000.00');
    });

    await boot2.driver.closeAsync();
  });
});
