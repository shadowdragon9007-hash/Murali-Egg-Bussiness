import {
  formatEggQuantity,
  formatIstDisplayDate,
  formatPaiseToInr,
  toIstDateString,
} from '@/domain';
import { en, ta, type Language } from '@/i18n';
import type {
  CustomerPendingReportData,
  DailySalesReportData,
  TraderPendingReportData,
} from '@/repositories';

export interface PdfRenderOptions {
  readonly businessName: string;
  readonly businessNameTa?: string | null;
  readonly language: Language;
  readonly fontBase64?: string | null;
}

function escapeHtml(raw: string): string {
  return raw
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function formatGeneratedIstTimestamp(iso: string, language: Language): string {
  const istDate = toIstDateString(iso);
  const dateObj = new Date(iso);
  // Compute IST HH:MM cleanly via UTC+05:30 offset
  const shifted = new Date(dateObj.getTime() + 330 * 60 * 1000);
  const hh = String(shifted.getUTCHours()).padStart(2, '0');
  const mm = String(shifted.getUTCMinutes()).padStart(2, '0');
  return `${formatIstDisplayDate(istDate, language)} · ${hh}:${mm} IST`;
}

function buildSharedStyles(fontBase64?: string | null): string {
  const fontFaceCss = fontBase64
    ? `@font-face {
        font-family: 'NotoSansTamil';
        font-style: normal;
        font-weight: 400;
        src: url('data:font/ttf;base64,${fontBase64}') format('truetype');
      }`
    : '';

  return `
    ${fontFaceCss}
    @page { size: A4; margin: 14mm; }
    * { box-sizing: border-box; }
    body {
      margin: 0;
      padding: 0;
      background: #ffffff;
      color: #111111;
      font-family: 'NotoSansTamil', -apple-system, BlinkMacSystemFont, 'Noto Sans Tamil', sans-serif;
      font-size: 12px;
      line-height: 1.45;
    }
    .header {
      border-bottom: 2px solid #000000;
      padding-bottom: 10px;
      margin-bottom: 12px;
    }
    .biz-name { font-size: 18px; font-weight: 700; color: #000000; margin: 0 0 2px 0; }
    .report-title { font-size: 14px; font-weight: 600; color: #111111; margin: 0 0 4px 0; }
    .meta { font-size: 10.5px; color: #555555; margin: 0; }
    .banner {
      border: 1px solid #000000;
      background: #f7f7f7;
      padding: 7px 10px;
      margin-bottom: 12px;
      font-size: 11px;
      font-weight: 600;
    }
    .summary-grid {
      display: table;
      width: 100%;
      border-collapse: collapse;
      margin-bottom: 14px;
    }
    .summary-row { display: table-row; }
    .summary-cell {
      display: table-cell;
      border: 1px solid #e5e5ea;
      background: #f7f7f7;
      padding: 8px 10px;
      width: 25%;
      vertical-align: top;
    }
    .summary-label { font-size: 10px; color: #6b7280; display: block; margin-bottom: 2px; }
    .summary-value { font-size: 13px; font-weight: 700; color: #000000; font-variant-numeric: tabular-nums; }
    table.ledger {
      width: 100%;
      border-collapse: collapse;
      table-layout: fixed;
    }
    table.ledger thead { display: table-header-group; }
    table.ledger tr { page-break-inside: avoid; break-inside: avoid; }
    table.ledger th {
      background: #000000;
      color: #ffffff;
      font-size: 10.5px;
      font-weight: 600;
      text-align: left;
      padding: 7px 6px;
      border: 1px solid #000000;
    }
    table.ledger td {
      padding: 7px 6px;
      border: 1px solid #e5e5ea;
      font-size: 11px;
      vertical-align: top;
      word-break: break-word;
      overflow-wrap: anywhere;
    }
    .num { text-align: right; font-variant-numeric: tabular-nums; white-space: nowrap; }
    .empty {
      border: 1px solid #e5e5ea;
      background: #f7f7f7;
      padding: 18px;
      text-align: center;
      color: #555555;
      font-size: 12px;
    }
    .footer-note {
      margin-top: 12px;
      font-size: 10px;
      color: #6b7280;
    }
  `;
}

function renderHeaderAndBanner(
  title: string,
  subtitle: string,
  meta: {
    readonly isProvisional: boolean;
    readonly pendingOutboxCount: number;
    readonly lastSyncedAt: string | null;
    readonly generatedAtIso: string;
  },
  options: PdfRenderOptions,
): string {
  const dict = options.language === 'ta' ? ta : en;
  const displayBiz =
    options.language === 'ta' && options.businessNameTa
      ? options.businessNameTa
      : options.businessName;

  const syncedText = meta.lastSyncedAt
    ? formatGeneratedIstTimestamp(meta.lastSyncedAt, options.language)
    : dict.reports.neverSynced;

  const bannerText = meta.isProvisional
    ? `${dict.reports.provisionalWarning} (${meta.pendingOutboxCount})`
    : `${dict.reports.syncedDataLabel} · ${dict.reports.lastSyncedLabel}: ${syncedText}`;

  return `
    <div class="header">
      <div class="biz-name">${escapeHtml(displayBiz || dict.appName)}</div>
      <div class="report-title">${escapeHtml(title)} — ${escapeHtml(subtitle)}</div>
      <p class="meta">${escapeHtml(dict.reports.generatedAt)}: ${escapeHtml(formatGeneratedIstTimestamp(meta.generatedAtIso, options.language))}</p>
    </div>
    <div class="banner">${escapeHtml(bannerText)}</div>
  `;
}

export function buildDailySalesReportHtml(
  data: DailySalesReportData,
  options: PdfRenderOptions,
): string {
  const dict = options.language === 'ta' ? ta : en;
  const totalCollected = data.collectedAtSalePaise + data.collectedLaterPaise;
  const dateDisplay = formatIstDisplayDate(data.reportDate, options.language);

  const tableSection =
    data.sales.length === 0
      ? `<div class="empty">${escapeHtml(dict.reports.emptyDailySales)}</div>`
      : `
      <table class="ledger">
        <thead>
          <tr>
            <th style="width: 24%;">${escapeHtml(dict.reports.customerCol)}</th>
            <th style="width: 20%;">${escapeHtml(dict.reports.qtyCol)}</th>
            <th style="width: 12%;" class="num">${escapeHtml(dict.reports.rateCol)}</th>
            <th style="width: 14%;" class="num">${escapeHtml(dict.reports.totalCol)}</th>
            <th style="width: 14%;" class="num">${escapeHtml(dict.reports.paidCol)}</th>
            <th style="width: 16%;" class="num">${escapeHtml(dict.reports.outstandingCol)}</th>
          </tr>
        </thead>
        <tbody>
          ${data.sales
            .map(
              (s) => `
            <tr>
              <td>${escapeHtml(s.customer_name)}</td>
              <td>${escapeHtml(formatEggQuantity(s.total_eggs, options.language, { includeTotalEggs: true }))}</td>
              <td class="num">${escapeHtml(formatPaiseToInr(s.unit_price_paise))}</td>
              <td class="num">${escapeHtml(formatPaiseToInr(s.total_amount_paise))}</td>
              <td class="num">${escapeHtml(formatPaiseToInr(s.payment_received_paise))}</td>
              <td class="num">${escapeHtml(formatPaiseToInr(s.outstanding_amount_paise))}</td>
            </tr>`,
            )
            .join('')}
        </tbody>
      </table>`;

  return `<!DOCTYPE html>
<html lang="${options.language}">
<head>
  <meta charset="utf-8" />
  <style>${buildSharedStyles(options.fontBase64)}</style>
</head>
<body>
  ${renderHeaderAndBanner(dict.reports.dailySalesTitle, dateDisplay, data, options)}
  <div class="summary-grid">
    <div class="summary-row">
      <div class="summary-cell">
        <span class="summary-label">${escapeHtml(dict.reports.salesCount)}</span>
        <span class="summary-value">${data.salesCount}</span>
      </div>
      <div class="summary-cell">
        <span class="summary-label">${escapeHtml(dict.reports.quantitySold)}</span>
        <span class="summary-value">${escapeHtml(formatEggQuantity(data.totalEggsSold, options.language, { includeTotalEggs: true }))}</span>
      </div>
      <div class="summary-cell">
        <span class="summary-label">${escapeHtml(dict.salesForm.totalAmount)}</span>
        <span class="summary-value">${escapeHtml(formatPaiseToInr(data.totalSalesPaise))}</span>
      </div>
      <div class="summary-cell">
        <span class="summary-label">${escapeHtml(dict.home.remainingStock)}</span>
        <span class="summary-value">${escapeHtml(formatEggQuantity(data.remainingStockEggs, options.language))}</span>
      </div>
    </div>
    <div class="summary-row">
      <div class="summary-cell">
        <span class="summary-label">${escapeHtml(dict.reports.collectedAtSale)}</span>
        <span class="summary-value">${escapeHtml(formatPaiseToInr(data.collectedAtSalePaise))}</span>
      </div>
      <div class="summary-cell">
        <span class="summary-label">${escapeHtml(dict.reports.collectedLater)}</span>
        <span class="summary-value">${escapeHtml(formatPaiseToInr(data.collectedLaterPaise))}</span>
      </div>
      <div class="summary-cell">
        <span class="summary-label">${escapeHtml(dict.reports.totalCollected)}</span>
        <span class="summary-value">${escapeHtml(formatPaiseToInr(totalCollected))}</span>
      </div>
      <div class="summary-cell">
        <span class="summary-label">${escapeHtml(dict.salesForm.outstandingAmount)}</span>
        <span class="summary-value">${escapeHtml(formatPaiseToInr(data.totalOutstandingFromSalesPaise))}</span>
      </div>
    </div>
  </div>
  ${tableSection}
  <p class="footer-note">${escapeHtml(dict.reports.voidedExcludedNote)}${data.voidedSalesCount > 0 ? ` (${data.voidedSalesCount})` : ''}</p>
</body>
</html>`;
}

export function buildCustomerPendingReportHtml(
  data: CustomerPendingReportData,
  options: PdfRenderOptions,
): string {
  const dict = options.language === 'ta' ? ta : en;

  const tableSection =
    data.rows.length === 0
      ? `<div class="empty">${escapeHtml(dict.reports.emptyPendingCustomers)}</div>`
      : `
      <table class="ledger">
        <thead>
          <tr>
            <th style="width: 36%;">${escapeHtml(dict.reports.customerCol)}</th>
            <th style="width: 20%;" class="num">${escapeHtml(dict.customers.openingBalance)}</th>
            <th style="width: 22%;" class="num">${escapeHtml(dict.reports.pendingCol)}</th>
            <th style="width: 22%;" class="num">${escapeHtml(dict.reports.advanceCreditCol)}</th>
          </tr>
        </thead>
        <tbody>
          ${data.rows
            .map(
              (r) => `
            <tr>
              <td>${escapeHtml(r.name)}</td>
              <td class="num">${escapeHtml(formatPaiseToInr(r.opening_balance_paise))}</td>
              <td class="num">${escapeHtml(formatPaiseToInr(r.pending_amount_paise))}</td>
              <td class="num">${escapeHtml(formatPaiseToInr(r.advance_credit_paise))}</td>
            </tr>`,
            )
            .join('')}
        </tbody>
      </table>`;

  return `<!DOCTYPE html>
<html lang="${options.language}">
<head>
  <meta charset="utf-8" />
  <style>${buildSharedStyles(options.fontBase64)}</style>
</head>
<body>
  ${renderHeaderAndBanner(dict.reports.customerPendingTitle, dict.customers.title, data, options)}
  <div class="summary-grid">
    <div class="summary-row">
      <div class="summary-cell" style="width: 50%;">
        <span class="summary-label">${escapeHtml(dict.reports.totalCustomerPending)}</span>
        <span class="summary-value">${escapeHtml(formatPaiseToInr(data.totalPendingPaise))}</span>
      </div>
      <div class="summary-cell" style="width: 50%;">
        <span class="summary-label">${escapeHtml(dict.reports.totalCustomerAdvances)}</span>
        <span class="summary-value">${escapeHtml(formatPaiseToInr(data.totalAdvancesPaise))}</span>
      </div>
    </div>
  </div>
  ${tableSection}
</body>
</html>`;
}

export function buildTraderPendingReportHtml(
  data: TraderPendingReportData,
  options: PdfRenderOptions,
): string {
  const dict = options.language === 'ta' ? ta : en;

  const tableSection =
    data.rows.length === 0
      ? `<div class="empty">${escapeHtml(dict.reports.emptyPendingTraders)}</div>`
      : `
      <table class="ledger">
        <thead>
          <tr>
            <th style="width: 36%;">${escapeHtml(dict.reports.traderCol)}</th>
            <th style="width: 20%;" class="num">${escapeHtml(dict.traders.openingBalance)}</th>
            <th style="width: 22%;" class="num">${escapeHtml(dict.reports.payableCol)}</th>
            <th style="width: 22%;" class="num">${escapeHtml(dict.reports.advancePaidCol)}</th>
          </tr>
        </thead>
        <tbody>
          ${data.rows
            .map(
              (r) => `
            <tr>
              <td>${escapeHtml(r.name)} (${escapeHtml(r.location)})</td>
              <td class="num">${escapeHtml(formatPaiseToInr(r.opening_balance_paise))}</td>
              <td class="num">${escapeHtml(formatPaiseToInr(r.pending_payable_paise))}</td>
              <td class="num">${escapeHtml(formatPaiseToInr(r.advance_paid_paise))}</td>
            </tr>`,
            )
            .join('')}
        </tbody>
      </table>`;

  return `<!DOCTYPE html>
<html lang="${options.language}">
<head>
  <meta charset="utf-8" />
  <style>${buildSharedStyles(options.fontBase64)}</style>
</head>
<body>
  ${renderHeaderAndBanner(dict.reports.traderPendingTitle, dict.traders.title, data, options)}
  <div class="summary-grid">
    <div class="summary-row">
      <div class="summary-cell" style="width: 50%;">
        <span class="summary-label">${escapeHtml(dict.reports.totalTraderPayable)}</span>
        <span class="summary-value">${escapeHtml(formatPaiseToInr(data.totalPayablePaise))}</span>
      </div>
      <div class="summary-cell" style="width: 50%;">
        <span class="summary-label">${escapeHtml(dict.reports.totalTraderAdvances)}</span>
        <span class="summary-value">${escapeHtml(formatPaiseToInr(data.totalAdvancesPaise))}</span>
      </div>
    </div>
  </div>
  ${tableSection}
</body>
</html>`;
}
