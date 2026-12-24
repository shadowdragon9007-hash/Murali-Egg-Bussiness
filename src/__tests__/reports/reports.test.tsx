import React from 'react';
import { fireEvent, render, screen, waitFor } from '@testing-library/react-native';
import * as Print from 'expo-print';
import * as Sharing from 'expo-sharing';
import { SafeAreaProvider } from 'react-native-safe-area-context';
import { AppProvider } from '@/context/AppContext';
import { getTodayIstDate, shiftIstDate } from '@/domain';
import { I18nProvider } from '@/i18n';
import {
  buildCustomerPendingReportHtml,
  buildDailySalesReportHtml,
  buildTraderPendingReportHtml,
} from '@/reports';
import {
  createCustomer,
  createCustomerPayment,
  createPurchase,
  createSale,
  createTrader,
  createTraderPayment,
  getCustomerPendingReportData,
  getDailySalesReportData,
  getTraderPendingReportData,
  setCustomerOpeningBalance,
  setStockOpening,
  setTraderOpeningBalance,
  upsertLocalWorkspaceContext,
  voidFinancialRecord,
  type ActorContext,
} from '@/repositories';
import { ReportsScreen } from '@/screens/ReportsScreen';
import { SyncProvider } from '@/sync';
import { createTestSqliteDriver } from '../helpers/sqlJsDriver';

let mockPhase5Uuid = 0;
jest.mock('expo-crypto', () => ({
  randomUUID: jest.fn(() => {
    mockPhase5Uuid += 1;
    const suffix = String(mockPhase5Uuid).padStart(12, '0');
    return `22222222-2222-4222-8222-${suffix}`;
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

async function seedWorkspace(driver: Awaited<ReturnType<typeof createTestSqliteDriver>>['driver']) {
  await upsertLocalWorkspaceContext(driver, {
    business: { id: actor.businessId, name: 'Namakkal Eggs Co', name_ta: 'நாமக்கல் முட்டை நிறுவனம்' },
    member: {
      id: '40000000-0000-4000-8000-000000000001',
      user_id: actor.userId,
      role: 'owner',
      display_name: 'Owner',
    },
    device: { id: actor.deviceId, device_name: 'Owner Phone', platform: 'ios' },
  });
}

describe('Phase 5 Daily Sales PDF & Pending Balance Reports', () => {
  beforeEach(() => {
    jest.clearAllMocks();
  });

  test('computes daily sales, later collections, void exclusion, and date selection accurately', async () => {
    const db = await createTestSqliteDriver();
    await seedWorkspace(db.driver);

    await setStockOpening(db.driver, actor, {
      plates: 20,
      looseEggs: 0,
      openingDate: '2026-12-01',
    });
    const c1 = await createCustomer(db.driver, actor, { name: 'Sri Murugan <Bakery>' });
    const c2 = await createCustomer(db.driver, actor, { name: 'Hotel Annapoorna' });
    await setCustomerOpeningBalance(db.driver, actor, {
      customerId: c1.id,
      openingDate: '2026-12-01',
      amountPaise: 100000, // ₹1,000 opening (must NEVER appear in daily sales)
    });

    // Two active sales on 2026-12-23 + one voided sale + one later payment
    await createSale(db.driver, actor, {
      customerId: c1.id,
      plates: 2,
      looseEggs: 0, // 60 eggs
      unitPricePaise: 600, // ₹360
      paymentReceivedPaise: 16000, // ₹160 paid, ₹200 credit
      paymentMethod: 'cash',
      saleDate: '2026-12-23',
    });
    const voidedSale = await createSale(db.driver, actor, {
      customerId: c2.id,
      plates: 1,
      looseEggs: 0,
      unitPricePaise: 600,
      paymentReceivedPaise: 0,
      saleDate: '2026-12-23',
    });
    await voidFinancialRecord(db.driver, actor, {
      entityType: 'sale',
      entityId: voidedSale.id,
      voidReason: 'Mistyped customer',
    });
    await createCustomerPayment(db.driver, actor, {
      customerId: c1.id,
      amountPaise: 50000, // ₹500 collected later on 2026-12-23
      paymentMethod: 'upi',
      paymentDate: '2026-12-23',
    });

    const daily = await getDailySalesReportData(db.driver, actor.businessId, '2026-12-23');
    expect(daily.salesCount).toBe(1);
    expect(daily.voidedSalesCount).toBe(1);
    expect(daily.totalEggsSold).toBe(60);
    expect(daily.totalSalesPaise).toBe(36000);
    expect(daily.collectedAtSalePaise).toBe(16000);
    expect(daily.collectedLaterPaise).toBe(50000);
    expect(daily.totalOutstandingFromSalesPaise).toBe(20000);
    expect(daily.isProvisional).toBe(true);

    // Date with no sales returns empty state
    const emptyDay = await getDailySalesReportData(
      db.driver,
      actor.businessId,
      shiftIstDate('2026-12-23', -1),
    );
    expect(emptyDay.salesCount).toBe(0);
    expect(emptyDay.totalSalesPaise).toBe(0);

    // Tamil HTML embeds NotoSansTamil @font-face, Tamil text, and escapes `<Bakery>`
    const tamilHtml = buildDailySalesReportHtml(daily, {
      businessName: 'Namakkal Eggs Co',
      businessNameTa: 'நாமக்கல் முட்டை நிறுவனம்',
      language: 'ta',
      fontBase64: 'BASE64_FONT_DATA',
    });
    expect(tamilHtml).toContain("src: url('data:font/ttf;base64,BASE64_FONT_DATA')");
    expect(tamilHtml).toContain('நாமக்கல் முட்டை நிறுவனம்');
    expect(tamilHtml).toContain('தினசரி விற்பனை PDF');
    expect(tamilHtml).toContain('2 தட்டுகள் (60 முட்டைகள்)');
    expect(tamilHtml).toContain('Sri Murugan &lt;Bakery&gt;');
    expect(tamilHtml).toContain('ஆஃப்லைன் தற்காலிக தகவல்');

    const emptyHtml = buildDailySalesReportHtml(emptyDay, {
      businessName: 'Namakkal Eggs Co',
      language: 'en',
    });
    expect(emptyHtml).toContain('No active sales recorded for this date.');

    await db.driver.closeAsync();
  });

  test('computes customer & trader pending and advances separately without netting', async () => {
    const db = await createTestSqliteDriver();
    await seedWorkspace(db.driver);

    const custPending = await createCustomer(db.driver, actor, {
      name: 'Very Long Customer Name For Wrapping Verification Across Multiple Columns In Generated PDF Tables',
    });
    const custAdvance = await createCustomer(db.driver, actor, { name: 'Advance Customer' });
    await setCustomerOpeningBalance(db.driver, actor, {
      customerId: custPending.id,
      amountPaise: 120000, // ₹1,200 pending
    });
    await setCustomerOpeningBalance(db.driver, actor, {
      customerId: custAdvance.id,
      amountPaise: -30000, // ₹300 advance credit
    });

    const traderPayable = await createTrader(db.driver, actor, { name: 'Namakkal Trader 1' });
    const traderAdvance = await createTrader(db.driver, actor, { name: 'Namakkal Trader 2' });
    await setTraderOpeningBalance(db.driver, actor, {
      traderId: traderPayable.id,
      amountPaise: 500000, // ₹5,000 payable
    });
    await createPurchase(db.driver, actor, {
      traderId: traderAdvance.id,
      plates: 5,
      looseEggs: 0,
      totalAmountPaise: 75000,
      paymentMadePaise: 75000,
      paymentMethod: 'upi',
    });
    await createTraderPayment(db.driver, actor, {
      traderId: traderAdvance.id,
      amountPaise: 100000, // ₹1,000 advance paid
      paymentMethod: 'bank_transfer',
    });

    const custReport = await getCustomerPendingReportData(db.driver, actor.businessId);
    expect(custReport.rows).toHaveLength(2);
    expect(custReport.totalPendingPaise).toBe(120000);
    expect(custReport.totalAdvancesPaise).toBe(30000);

    const traderReport = await getTraderPendingReportData(db.driver, actor.businessId);
    expect(traderReport.rows).toHaveLength(2);
    expect(traderReport.totalPayablePaise).toBe(500000);
    expect(traderReport.totalAdvancesPaise).toBe(100000);

    const custHtml = buildCustomerPendingReportHtml(custReport, {
      businessName: 'Namakkal Eggs Co',
      language: 'en',
    });
    expect(custHtml).toContain('overflow-wrap: anywhere');
    expect(custHtml).toContain('₹1,200.00');
    expect(custHtml).toContain('₹300.00');

    const traderHtml = buildTraderPendingReportHtml(traderReport, {
      businessName: 'Namakkal Eggs Co',
      language: 'ta',
    });
    expect(traderHtml).toContain('வியாபாரி நிலுவை அறிக்கை');
    expect(traderHtml).toContain('₹5,000.00');
    expect(traderHtml).toContain('₹1,000.00');

    await db.driver.closeAsync();
  });

  test('renders ReportsScreen, switches dates, and exports PDFs via expo-print & expo-sharing', async () => {
    const db = await createTestSqliteDriver();
    await seedWorkspace(db.driver);

    const c = await createCustomer(db.driver, actor, { name: 'Kaveri Shop' });
    await createSale(db.driver, actor, {
      customerId: c.id,
      plates: 1,
      looseEggs: 0,
      unitPricePaise: 600,
      paymentReceivedPaise: 18000,
      paymentMethod: 'cash',
      saleDate: getTodayIstDate(),
    });

    render(
      <SafeAreaProvider initialMetrics={testMetrics}>
        <I18nProvider initialLanguage="en">
          <AppProvider
            injectedDb={db.driver}
            initialActor={actor}
            initialBusinessName="Namakkal Eggs Co"
          >
            <SyncProvider
              businessId={actor.businessId}
              deviceId={actor.deviceId}
              injectedDb={db.driver}
              disableAutoSync
            >
              <ReportsScreen />
            </SyncProvider>
          </AppProvider>
        </I18nProvider>
      </SafeAreaProvider>,
    );

    await waitFor(() =>
      expect(screen.getByTestId('reports-daily-total').props.children).toBe('₹180.00'),
    );
    expect(screen.getByTestId('reports-sync-status-pill')).toBeTruthy();

    await fireEvent.press(screen.getByTestId('export-daily-pdf-btn'));
    await waitFor(() => {
      expect(Print.printToFileAsync).toHaveBeenCalledTimes(1);
      expect(Sharing.shareAsync).toHaveBeenCalledTimes(1);
    });

    await fireEvent.press(screen.getByTestId('reports-date-prev'));
    await waitFor(() =>
      expect(screen.getByTestId('reports-daily-total').props.children).toBe('₹0.00'),
    );

    await fireEvent.press(screen.getByTestId('export-customer-pdf-btn'));
    await fireEvent.press(screen.getByTestId('export-trader-pdf-btn'));
    await waitFor(() => {
      expect(Print.printToFileAsync).toHaveBeenCalledTimes(3);
    });

    await db.driver.closeAsync();
  });
});
