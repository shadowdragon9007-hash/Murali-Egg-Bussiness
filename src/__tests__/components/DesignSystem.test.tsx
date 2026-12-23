import React from 'react';
import { fireEvent, render, screen } from '@testing-library/react-native';
import { SafeAreaProvider } from 'react-native-safe-area-context';
import { I18nProvider } from '@/i18n';
import { DesignSystemPreviewScreen } from '@/screens/DesignSystemPreviewScreen';

const testMetrics = {
  frame: { x: 0, y: 0, width: 390, height: 844 },
  insets: { top: 47, left: 0, right: 0, bottom: 34 },
};

async function renderPreview() {
  return render(
    <SafeAreaProvider initialMetrics={testMetrics}>
      <I18nProvider initialLanguage="en">
        <DesignSystemPreviewScreen />
      </I18nProvider>
    </SafeAreaProvider>,
  );
}

describe('Phase 1 Monochrome UI Kit & Bilingual Switching', () => {
  test('renders initial English calculations accurately (2 plates + 15 eggs @ ₹5.50)', async () => {
    await renderPreview();

    expect(screen.getByTestId('preview-title').props.children).toBe('Egg Business Manager');
    expect(screen.getByTestId('plate-egg-summary').props.children).toBe(
      '2 Plates 15 Eggs (75 eggs)',
    );
    expect(screen.getByTestId('preview-total-amount').props.children).toBe('₹412.50');
    expect(screen.getByTestId('preview-outstanding-amount').props.children).toBe('₹212.50');
  });

  test('recalculates egg totals and sale amounts live on user input', async () => {
    await renderPreview();

    await fireEvent.changeText(screen.getByTestId('plate-input'), '1');
    await fireEvent.changeText(screen.getByTestId('loose-egg-input'), '35');
    await fireEvent.changeText(screen.getByTestId('unit-price-input'), '6.00');
    await fireEvent.changeText(screen.getByTestId('payment-received-input'), '100');

    // 1 plate + 35 loose eggs = 65 eggs -> normalized 2 Plates 5 Eggs
    expect(screen.getByTestId('plate-egg-summary').props.children).toBe(
      '2 Plates 5 Eggs (65 eggs)',
    );
    // 65 * ₹6.00 = ₹390.00; paid ₹100.00 -> outstanding ₹290.00
    expect(screen.getByTestId('preview-total-amount').props.children).toBe('₹390.00');
    expect(screen.getByTestId('preview-outstanding-amount').props.children).toBe('₹290.00');
  });

  test('switches cleanly between English and Tamil without breaking layout state', async () => {
    await renderPreview();

    await fireEvent.press(screen.getByTestId('lang-option-ta'));
    expect(screen.getByTestId('preview-title').props.children).toBe('முட்டை வணிக மேலாளர்');
    expect(screen.getByTestId('plate-egg-summary').props.children).toBe(
      '2 தட்டுகள் 15 முட்டைகள் (75 முட்டைகள்)',
    );

    await fireEvent.press(screen.getByTestId('lang-option-en'));
    expect(screen.getByTestId('preview-title').props.children).toBe('Egg Business Manager');
  });

  test('opens and confirms via ConfirmSheet modal', async () => {
    await renderPreview();

    expect(screen.queryByTestId('confirmed-counter')).toBeNull();
    await fireEvent.press(screen.getByTestId('open-confirm-sheet-btn'));
    await fireEvent.press(screen.getByTestId('confirm-sheet-confirm'));
    expect(screen.getByTestId('confirmed-counter')).toBeTruthy();
  });
});
