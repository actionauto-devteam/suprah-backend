/**
 * Deal summary PDF — one printable page (two if there are many lenders or
 * flags) that shows the whole computation: how the amount financed is
 * built, the lender's rate (base rate + each sheet adjustment), the payment
 * formula with the real numbers in it, and LTV / DTI / PTI with their
 * formulas. Every number comes from the same rules engine the desk uses.
 *
 * Requires: npm i pdfkit @types/pdfkit
 */
// pdfkit is loaded only when a PDF is actually built (see loadPdfKit). Importing it
// at the top would pull it (and its ESM-only fontkit dependency) into every
// module that imports the server — which breaks Jest test suites.
type PdfKitCtor = typeof import('pdfkit');
let pdfKit: PdfKitCtor | null = null;
function loadPdfKit(): PdfKitCtor {
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  if (!pdfKit) pdfKit = require('pdfkit') as PdfKitCtor;
  return pdfKit;
}
import { computeStructure, monthlyPayment, round1, round2, totalMonthlyIncome } from './calc';
import { multiTradeEnabled, purchaseContractEnabled } from './flags';
import { vehicleLabel, customerName, stageLabelOf } from './serialize';
import { tradeTotals } from './trades';

export interface SummaryPdfInput {
  deal: any;
  dealerName: string;
  generatedBy: string;
  defaults?: { taxRate?: number; docFee?: number };
  now?: Date;
}

/* Core PDF fonts are WinAnsi — swap the few symbols they can't draw. */
const clean = (s: unknown) =>
  String(s ?? '')
    .replace(/\u2212/g, '-')
    .replace(/≈/g, '~')
    .replace(/≤/g, '<=')
    .replace(/≥/g, '>=')
    .replace(/→/g, '->')
    .replace(/←/g, '<-')
    .replace(/⚠️?|✅|🤝|🔁|👋|📝|🚀|↩|↪|⏱|🖊|💰|🛑|📥|📨/g, '')
    .replace(/[^\x09\x0A\x0D\x20-\x7E -ÿ–—‘’“”•…€]/g, '');

const money = (v: unknown, cents = true) => {
  const n = Number(v);
  if (!Number.isFinite(n)) return '—';
  const s = Math.abs(n).toLocaleString('en-US', { minimumFractionDigits: cents ? 2 : 0, maximumFractionDigits: cents ? 2 : 0 });
  return `${n < 0 ? '−' : ''}$${s}`.replace('−', '-');
};
const pct = (v: unknown, d = 2) => (Number.isFinite(Number(v)) ? `${Number(v).toFixed(d)}%` : '—');
const has = (v: unknown) => v !== undefined && v !== null && v !== '' && Number.isFinite(Number(v));
const dateStr = (d: unknown) => {
  if (!d) return '—';
  const x = new Date(d as any);
  return Number.isNaN(x.getTime()) ? '—' : x.toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric' });
};
const yesNo = (v: unknown) => (v === true ? 'Yes' : v === false ? 'No' : '—');

type TextOpts = {
  size?: number;
  color?: string;
  bold?: boolean;
  width?: number;
  align?: 'left' | 'center' | 'right' | 'justify';
  lineBreak?: boolean;
  continued?: boolean;
  ellipsis?: boolean;
};

const C = {
  ink: '#0F172A',
  sub: '#475569',
  mute: '#94A3B8',
  line: '#E2E8F0',
  band: '#0B1B3A',
  accent: '#2563EB',
  soft: '#F1F5F9',
  good: '#15803D',
  warn: '#B45309',
  bad: '#B91C1C',
};

export function buildSummaryPdf(input: SummaryPdfInput): Promise<Buffer> {
  const { deal: d, dealerName, generatedBy } = input;
  const now = input.now || new Date();
  const v = d.vehicle || {};
  const t = d.tradeIn || {};
  const fs = d.fourSquare || {};
  const ca = d.creditApp || {};
  const co = d.coBuyer || {};
  const cu = d.customer || {};
  const ws = d.worksheet || {};
  const a = d.analysis || {};

  /* ── recompute the structure line by line (same engine as the desk) ── */
  const salePrice = has(fs.salePrice) ? Number(fs.salePrice) : Number(v.price) || 0;
  const docFee = has(fs.docFee) ? Number(fs.docFee) : Number(input.defaults?.docFee) || 0;
  const taxRate = has(fs.taxRate) ? Number(fs.taxRate) : Number(input.defaults?.taxRate) || 0;
  const otherFees = Number(fs.otherFees) || 0;
  const backend = Number(fs.backendProducts) || 0;
  const down = Number(fs.downPayment) || 0;
  const multi = multiTradeEnabled();
  const totals = multi ? tradeTotals(d) : null;
  const allowance = totals ? totals.allowance : t.present ? Number(t.allowance) || 0 : 0;
  const payoff = totals ? totals.payoff : t.present ? Number(t.payoff) || 0 : 0;
  const showTrade = totals ? totals.count > 0 : !!t.present;
  const tradeRows = totals ? totals.trades : t.present ? [t] : [];
  const primary = tradeRows[0] || t;
  const st = computeStructure({ salePrice, docFee, otherFees, taxRate, downPayment: down, backendProducts: backend, tradeAllowance: allowance, tradePayoff: payoff });
  const amount = st.amountFinanced;
  const book = Number(v.bookValue) || 0;

  const matches: any[] = d.lenderMatches || [];
  const chosen = d.selectedLender || matches.find((m) => m.fit !== 'fail');
  const isSelected = !!d.selectedLender;
  const rate = chosen?.rate ?? a.estRate;
  const term = chosen?.term ?? a.estTerm ?? fs.desiredTerm ?? 72;
  const cash = fs.purchaseType === 'cash';
  const purchaseContract = purchaseContractEnabled() && fs.purchaseType === 'purchase_contract';
  const payment = purchaseContract
    ? (has(fs.monthlyPayment) ? Number(fs.monthlyPayment) : undefined)
    : !cash && has(rate) ? monthlyPayment(amount, Number(rate), Number(term)) : undefined;

  const income = totalMonthlyIncome({
    grossMonthlyIncome: ca.grossMonthlyIncome,
    otherMonthlyIncome: ca.otherMonthlyIncome,
    coBuyerIncome: co.present ? co.grossMonthlyIncome : 0,
  });
  const debts = (Number(ca.monthlyDebt) || 0) + (Number(ca.housingPayment) || 0);
  const ltvV = book > 0 ? round1((amount / book) * 100) : undefined;
  const dtiV = income > 0 && payment != null ? round1(((debts + payment) / income) * 100) : undefined;
  const ptiV = income > 0 && payment != null ? round1((payment / income) * 100) : undefined;

  return new Promise((resolve, reject) => {
    const PDFDocument = loadPdfKit();
    const doc = new PDFDocument({ size: 'LETTER', margins: { top: 40, bottom: 48, left: 40, right: 40 }, bufferPages: true, info: { Title: `Deal ${d.dealNumber} summary`, Author: dealerName } });
    const chunks: Buffer[] = [];
    doc.on('data', (c: Buffer) => chunks.push(c));
    doc.on('end', () => resolve(Buffer.concat(chunks)));
    doc.on('error', reject);

    const L = doc.page.margins.left;
    const W = doc.page.width - L - doc.page.margins.right;
    const bottom = () => doc.page.height - doc.page.margins.bottom;
    const ensure = (h: number) => {
      if (doc.y + h > bottom()) {
        doc.addPage();
        doc.y = doc.page.margins.top;
      }
    };
    const text = (s: unknown, x: number, y: number, o: TextOpts = {}) => {
      doc.font(o.bold ? 'Helvetica-Bold' : 'Helvetica').fontSize(o.size || 9).fillColor(o.color || C.ink);
      let str = clean(s);
      // single-line cells: cut to fit instead of wrapping into the next row
      if (o.lineBreak === false && o.width) {
        if (doc.widthOfString(str) > o.width) {
          while (str.length > 1 && doc.widthOfString(str + '…') > o.width) str = str.slice(0, -1);
          str = str.trimEnd() + '…';
        }
        doc.text(str, x, y, { lineBreak: false, width: o.width + 2, align: o.align, height: (o.size || 9) * 1.3 });
        return;
      }
      doc.text(str, x, y, { lineBreak: o.lineBreak, width: o.width, align: o.align, continued: o.continued });
    };
    const section = (title: string, sub?: string) => {
      ensure(40);
      doc.moveDown(0.6);
      const y = doc.y;
      text(title.toUpperCase(), L, y, { size: 8.5, bold: true, color: C.accent });
      if (sub) text(sub, L, y, { size: 8, color: C.mute, width: W, align: 'right' });
      doc.moveTo(L, y + 13).lineTo(L + W, y + 13).lineWidth(0.6).strokeColor(C.line).stroke();
      doc.y = y + 19;
    };
    /** label / value grid, n columns */
    const fields = (rows: [string, unknown][], cols = 3) => {
      const cw = W / cols;
      for (let i = 0; i < rows.length; i += cols) {
        ensure(26);
        const y = doc.y;
        rows.slice(i, i + cols).forEach(([k, val], j) => {
          text(k, L + j * cw, y, { size: 7, color: C.mute, width: cw - 8 });
          text(val === undefined || val === null || val === '' ? '—' : val, L + j * cw, y + 9, { size: 9.5, width: cw - 8, ellipsis: true, lineBreak: false });
        });
        doc.y = y + 23;
      }
    };

    /* ── header band ── */
    doc.rect(0, 0, doc.page.width, 78).fill(C.band);
    text(dealerName, L, 20, { size: 15, bold: true, color: '#FFFFFF' });
    text('Deal summary & finance computation', L, 41, { size: 9.5, color: '#C7D2FE' });
    text(`Deal #${d.dealNumber}`, L, 20, { size: 15, bold: true, color: '#FFFFFF', width: W, align: 'right' });
    text(`${stageLabelOf(d.stage, d.closedAs)} · ${dateStr(ws.dealDate || now)}`, L, 41, { size: 9.5, color: '#C7D2FE', width: W, align: 'right' });
    doc.y = 92;

    /* ── deal sheet ── */
    section('Deal sheet');
    fields([
      ['Customer', customerName(cu)],
      ['Phone', cu.phone],
      ['Email', cu.email],
      ['Address', [cu.address?.street, cu.address?.city, cu.address?.state, cu.address?.zip].filter(Boolean).join(', ')],
      ['Co-signer', co.present ? [co.firstName, co.lastName].filter(Boolean).join(' ') : 'None'],
      ['Sales rep', ws.salesRepName || d.salesperson?.name],
      ['Lead source', ws.leadSource],
      ['Appointment set / walk-around video', `${yesNo(ws.appointmentSet)} / ${yesNo(ws.walkaroundVideoSent)}`],
      ['Delivery today if terms agreeable', yesNo(ws.deliveryToday)],
    ]);

    section('Vehicle & trade-in');
    fields([
      ['Vehicle', [vehicleLabel(v), v.color].filter(Boolean).join(' · ')],
      ['VIN / stock', [v.vin, v.stockNumber].filter(Boolean).join(' · ')],
      ['Miles / condition', `${has(v.mileage) ? Number(v.mileage).toLocaleString() : '—'} · ${v.condition || '—'}`],
      ['Trade-in', showTrade ? [vehicleLabel(primary), primary.color].filter(Boolean).join(' · ') || (tradeRows.length > 1 ? `${tradeRows.length} trades` : 'Trade') : 'No trade'],
      ['Trade miles / lienholder', showTrade ? `${has(primary.mileage) ? Number(primary.mileage).toLocaleString() : '—'} · ${primary.lienholder || '—'}` : '—'],
      ['10-day payoff / per diem', showTrade ? `${money(tradeRows.length > 1 ? payoff : primary.payoff)} · ${tradeRows.length > 1 ? `${tradeRows.length} trades combined` : has(primary.payoffPerDiem) ? money(primary.payoffPerDiem) + '/day' : '—'}` : '—'],
    ]);
    if (tradeRows.length > 1) {
      fields(
        tradeRows.map((row, i) => [
          `Trade ${i + 1}`,
          [vehicleLabel(row) || row.vin || 'Trade', has(row.mileage) ? `${Number(row.mileage).toLocaleString()} mi` : '', `ACV ${money(row.acv, false)}`, `value ${money(row.allowance ?? row.acv, false)}`, `payoff ${money(row.payoff, false)}`].filter(Boolean).join(' · '),
        ]),
        1,
      );
    }

    /* ── four square ── */
    section('Four square');
    {
      ensure(98);
      const y = doc.y;
      const bw = (W - 10) / 2;
      const bh = 44;
      const box = (x: number, yy: number, title: string, big: string, small: string) => {
        doc.roundedRect(x, yy, bw, bh, 5).fillAndStroke(C.soft, C.line);
        text(title, x + 10, yy + 7, { size: 7.5, color: C.sub, bold: true });
        text(big, x + 10, yy + 18, { size: 13, bold: true });
        text(small, x + bw / 2 - 10, yy + 9, { size: 7.5, color: C.sub, width: bw / 2, align: 'right' });
      };
      const method = { cash: 'Cash', personal_check: 'Personal check', cashiers_check: "Cashier's check", card: 'Card (4% fee)' } as Record<string, string>;
      const typeLabel = fs.purchaseType === 'purchase_contract' ? 'PURCHASE CONTRACT' : String(fs.purchaseType).toUpperCase();
      box(L, y, 'PRICE', money(salePrice, false), [fs.firstTimeBuyer ? '1st-time buyer' : '', fs.preApproval?.has ? `Pre-approved: ${fs.preApproval.where || 'yes'}` : '', fs.priceComments || ''].filter(Boolean).join('\n') || ' ');
      box(L + bw + 10, y, 'TRADE-IN', showTrade ? money(allowance, false) : 'No trade', showTrade ? (tradeRows.length > 1 ? `${tradeRows.length} trades\nPayoff ${money(payoff, false)}` : `Desired ${money(primary.desiredValue, false)}\nPayoff ${money(payoff, false)}`) : ' ');
      box(L, y + bh + 8, `DOWN PAYMENT${fs.purchaseType ? ` · ${typeLabel}` : ''}`, money(down, false), [fs.downPaymentMethod ? method[fs.downPaymentMethod] : '', fs.downPaymentWhen ? `When: ${fs.downPaymentWhen}` : ''].filter(Boolean).join('\n') || ' ');
      if (cash) box(L + bw + 10, y + bh + 8, 'CASH DEAL · BALANCE DUE', money(amount), 'No financing');
      else if (purchaseContract) box(L + bw + 10, y + bh + 8, 'MONTHLY PAYMENT', payment != null ? `${money(payment)}/mo` : '—', `In-house${has(fs.rate) ? ` · ${pct(fs.rate)}` : ''}\n${has(fs.term) ? `${fs.term} months` : 'Term not set'}`);
      else box(L + bw + 10, y + bh + 8, 'MONTHLY PAYMENT', payment != null ? `${money(payment)}/mo` : '—', `Customer wants ${has(fs.desiredPayment) ? money(fs.desiredPayment, false) : '—'}\n${term} months`);
      doc.y = y + bh * 2 + 16;
    }

    /* ── amount financed ── */
    section(cash ? 'How the balance due is calculated' : 'How the amount financed is calculated');
    {
      const rows: [string, string, string, boolean?][] = [
        ['Sale price', '', money(salePrice)],
        ['+ Doc fee', '', money(docFee)],
        ...(otherFees ? ([['+ Other fees (title, registration…)', '', money(otherFees)]] as [string, string, string][]) : []),
        ...(allowance ? ([['− Trade-in allowance (tax credit)', 'reduces taxable amount only', money(-allowance)]] as [string, string, string][]) : []),
        ['= Taxable amount', '', money(st.taxableAmount), true],
        ['+ Sales tax', `${money(st.taxableAmount)} × ${pct(taxRate, 3)}`, money(st.taxAmount)],
        ...(backend ? ([['+ Back-end products (warranty, GAP…)', '', money(backend)]] as [string, string, string][]) : []),
        ['− Cash down', '', money(-down)],
        ...(showTrade
          ? ([
              st.netTrade < 0
                ? ['+ Negative equity rolled in', `${money(payoff)} payoff − ${money(allowance)} allowance`, money(-st.netTrade)]
                : ['− Trade equity', `${money(allowance)} allowance − ${money(payoff)} payoff`, money(-st.netTrade)],
            ] as [string, string, string][])
          : []),
      ];
      for (const [k, how, val, bold] of rows) {
        ensure(16);
        const y = doc.y;
        text(k, L, y, { size: 9, bold });
        if (how) text(how, L + 210, y, { size: 8, color: C.sub, width: 200 });
        text(val, L, y, { size: 9, bold, width: W, align: 'right' });
        doc.y = y + 14;
      }
      ensure(26);
      const y = doc.y + 2;
      doc.rect(L, y, W, 22).fill('#EFF6FF');
      text(cash ? '= Balance due at signing' : '= Amount financed', L + 8, y + 6.5, { size: 10.5, bold: true });
      text('sale + doc + fees + tax + products − down − net trade', L + 210, y + 7.5, { size: 7.5, color: C.sub, width: 230 });
      text(money(amount), L, y + 6.5, { size: 10.5, bold: true, width: W - 8, align: 'right' });
      doc.y = y + 28;
      if (st.netTrade < 0) text(`Includes ${money(-st.netTrade)} negative equity from the trade-in.`, L, doc.y, { size: 8, color: C.warn });
    }

    if (!cash && purchaseContract) {
      section('Purchase contract');
      fields([
        ['Rate', has(fs.rate) ? pct(fs.rate) : '—'],
        ['Term', has(fs.term) ? `${fs.term} months` : '—'],
        ['Monthly payment', payment != null ? `${money(payment)}/mo` : '—'],
        ['Down payment', money(down)],
        ['Amount financed', money(amount)],
      ]);
    } else if (!cash) {
    /* ── lender & payment ── */
    section(isSelected ? 'Lender chosen by the desk' : 'Best matching lender', chosen?.tierLabel ? clean(`${chosen.tierLabel}${chosen.estimateOnly ? ' · "as low as" estimate' : ''}`) : undefined);
    if (!chosen || !has(rate)) {
      text('No lender priced yet — add the credit score and run the Deal Builder.', L, doc.y, { size: 9, color: C.sub });
      doc.moveDown(1);
    } else {
      ensure(80);
      const y0 = doc.y;
      text(chosen.name, L, y0, { size: 12, bold: true });
      const meta = [chosen.processingFee ? `Processing fee ${money(chosen.processingFee, false)}` : '', has(chosen.maxLtv) ? `Max LTV ${chosen.maxLtv}%` : '', has(chosen.flat) ? `Est. dealer flat ${money(chosen.flat)}${chosen.flatPct ? ` (${chosen.flatPct}%)` : ''}` : ''].filter(Boolean).join('  ·  ');
      text(meta, L, y0 + 16, { size: 8.5, color: C.sub, width: W });
      doc.y = y0 + 32;

      // rate build-up
      const steps: { label: string; value: number }[] = chosen.rateSteps?.length ? chosen.rateSteps : [{ label: 'Rate', value: Number(rate) }];
      steps.forEach((s, i) => {
        ensure(14);
        const y = doc.y;
        text(i === 0 ? s.label : `${s.value >= 0 ? '+' : ''} ${s.label}`, L + 8, y, { size: 8.5, color: i === 0 ? C.ink : C.sub, width: W - 110 });
        text(i === 0 ? pct(s.value) : `${s.value >= 0 ? '+' : ''}${Number(s.value).toFixed(2)}%`, L, y, { size: 8.5, width: W, align: 'right' });
        doc.y = y + 13;
      });
      ensure(18);
      const yr = doc.y;
      doc.moveTo(L + 8, yr).lineTo(L + W, yr).lineWidth(0.5).strokeColor(C.line).stroke();
      text('= Buy rate (APR)', L + 8, yr + 4, { size: 9.5, bold: true });
      text(pct(rate), L, yr + 4, { size: 9.5, bold: true, width: W, align: 'right' });
      doc.y = yr + 20;

      // payment formula
      if (payment != null) {
        ensure(62);
        const y = doc.y;
        const r = Number(rate) / 1200;
        doc.roundedRect(L, y, W, 56, 5).fillAndStroke('#F8FAFC', C.line);
        text('Monthly payment formula', L + 10, y + 8, { size: 8, bold: true, color: C.sub });
        text('Payment = P × r ÷ (1 − (1 + r)^−n)     where P = amount financed, r = APR ÷ 12, n = months', L + 10, y + 20, { size: 8.5, color: C.sub });
        text(`= ${money(amount)} × ${r.toFixed(6)} ÷ (1 − (1 + ${r.toFixed(6)})^−${term})  =  ${money(payment)} per month for ${term} months`, L + 10, y + 35, { size: 9.5, bold: true, width: W - 20 });
        doc.y = y + 64;
        const totalPaid = round2(payment * Number(term));
        text(`Total of payments ${money(totalPaid)} · finance charge ${money(totalPaid - amount)}${has(chosen.rateMax) ? ` · dealer may quote up to ${pct(chosen.rateMax)}` : ''}`, L, doc.y, { size: 8, color: C.sub });
        doc.moveDown(0.4);
      }
      if (chosen.eligibility?.status === 'ineligible' && chosen.eligibility.reasons?.length)
        text(`Doesn't qualify: ${chosen.eligibility.reasons.join(' · ')}`, L, doc.y, { size: 8, color: C.bad, width: W });
      else if (chosen.eligibility?.status === 'unknown' && chosen.eligibility.reasons?.length)
        text(`Confirm before submitting: ${chosen.eligibility.reasons.join(' · ')}`, L, doc.y, { size: 8, color: C.warn, width: W });
      if (chosen.eligibility?.info?.length) text(chosen.eligibility.info.join(' · '), L, doc.y, { size: 8, color: C.sub, width: W });
      if (chosen.fmNotes?.length) text(`FM note: ${chosen.fmNotes[0].text}`, L, doc.y, { size: 8, color: C.sub, width: W });
      if (chosen.reasons?.length) text(`Notes: ${chosen.reasons.join(' · ')}`, L, doc.y, { size: 8, color: C.sub, width: W });
      if (chosen.notes?.length) {
        ensure(22);
        text(`Lender rules: ${chosen.notes.slice(0, 3).join(' · ')}`, L, doc.y + 2, { size: 7.5, color: C.mute, width: W });
      }
    }
    }

    if (!cash) {
    /* ── ratios ── */
    section('Ratios lenders check');
    {
      const row = (name: string, formula: string, val: number | undefined, limit?: number) => {
        ensure(16);
        const y = doc.y;
        text(name, L, y, { size: 9, bold: true });
        text(formula, L + 70, y, { size: 8.5, color: C.sub, width: W - 170 });
        const color = val == null ? C.mute : limit != null && val > limit ? C.bad : C.good;
        text(val == null ? 'n/a' : `${val}%${limit != null ? `  (max ${limit}%)` : ''}`, L, y, { size: 9, bold: true, color, width: W, align: 'right' });
        doc.y = y + 15;
      };
      row('LTV', book > 0 ? `${money(amount)} amount financed ÷ ${money(book)} book value (${v.bookSource || 'book'})` : 'Amount financed ÷ book value — book value not entered', ltvV, chosen?.maxLtv);
      row('DTI', income > 0 && payment != null ? `(${money(debts)} debts & housing + ${money(payment)} payment) ÷ ${money(income)} monthly income` : 'Monthly debts + payment ÷ monthly income — income not entered', dtiV);
      row('PTI', income > 0 && payment != null ? `${money(payment)} payment ÷ ${money(income)} monthly income` : 'Payment ÷ monthly income', ptiV);
      ensure(14);
      text(`Credit score ${has(ca.creditScore) ? ca.creditScore : '—'} (${ca.creditScoreSource === 'bureau' ? 'bureau pull' : ca.creditScoreSource === 'lender' ? 'lender' : 'self-reported'}) · income ${money(income, false)}/mo · ${ca.employer ? `${ca.employer}, ` : ''}${has(ca.employmentMonths) ? `${ca.employmentMonths} mo on job` : ''}`, L, doc.y + 2, { size: 8, color: C.sub, width: W });
      doc.moveDown(0.5);
    }

    /* ── lender comparison ── */
    const fits = purchaseContract ? [] : matches.filter((m) => m.fit !== 'fail').slice(0, 8);
    if (fits.length) {
      section('Lender comparison', `${fits.length} of ${matches.length} lenders fit`);
      const cols = [
        { k: 'Lender', w: 0.31 },
        { k: 'Tier', w: 0.19 },
        { k: 'Rate', w: 0.09, r: true },
        { k: 'Term', w: 0.08, r: true },
        { k: 'Payment', w: 0.12, r: true },
        { k: 'Max LTV', w: 0.09, r: true },
        { k: 'Flat', w: 0.12, r: true },
      ];
      const head = () => {
        const y = doc.y;
        doc.rect(L, y, W, 15).fill(C.soft);
        let x = L + 4;
        for (const c of cols) {
          text(c.k, x, y + 4, { size: 7.5, bold: true, color: C.sub, width: c.w * W - 8, align: c.r ? 'right' : 'left' });
          x += c.w * W;
        }
        doc.y = y + 17;
      };
      head();
      for (const m of fits) {
        if (doc.y + 15 > bottom()) {
          doc.addPage();
          doc.y = doc.page.margins.top;
          head();
        }
        const y = doc.y;
        const isChosen = chosen && (String(m.lenderId) === String(chosen.lenderId) || m.name === chosen.name);
        if (isChosen) doc.rect(L, y - 2, W, 14).fill('#EFF6FF');
        const vals = [m.name + (m.estimateOnly ? ' *' : ''), m.tierLabel || '', pct(m.rate), `${m.term ?? '—'}`, money(m.payment), has(m.maxLtv) ? `${m.maxLtv}%` : '—', has(m.flat) ? money(m.flat, false) : '—'];
        let x = L + 4;
        cols.forEach((c, i) => {
          text(vals[i], x, y, { size: 8, bold: !!isChosen && i === 0, width: c.w * W - 8, align: c.r ? 'right' : 'left', ellipsis: true, lineBreak: false });
          x += c.w * W;
        });
        doc.y = y + 14;
      }
      if (fits.some((m) => m.estimateOnly)) text('* "As low as" program rate — the lender sets the final rate at approval.', L, doc.y + 2, { size: 7.5, color: C.mute });
      doc.moveDown(0.4);
    }
    const blocked: any[] = Array.isArray(d.doesntQualify) ? d.doesntQualify : [];
    if (blocked.length) {
      section("Doesn't qualify", `${blocked.length} excluded by lender rules`);
      for (const m of blocked.slice(0, 12)) {
        ensure(28);
        const y = doc.y;
        text(m.name, L, y, { size: 9, bold: true, width: W });
        text((m.eligibility?.reasons || ['Does not meet this lender’s program rules']).join(' '), L, y + 12, { size: 8, color: C.bad, width: W });
        doc.y = y + 26;
      }
    }

    }

    /* ── flags ── */
    const flags: any[] = a.flags || [];
    if (flags.length) {
      section('Items to resolve');
      for (const f of flags.slice(0, 14)) {
        ensure(13);
        const y = doc.y;
        const color = f.level === 'block' ? C.bad : f.level === 'warn' ? C.warn : C.sub;
        doc.circle(L + 3, y + 4, 2.2).fill(color);
        text(f.message, L + 11, y, { size: 8.5, color: f.level === 'info' ? C.sub : C.ink, width: W - 11 });
        doc.y = Math.max(doc.y, y + 12);
      }
    }

    /* ── signatures ── */
    ensure(56);
    doc.moveDown(1.4);
    const ys = doc.y;
    for (const [i, lbl] of ['Customer', 'Co-signer', 'Sales manager'].entries()) {
      const x = L + i * (W / 3);
      doc.moveTo(x, ys + 22).lineTo(x + W / 3 - 18, ys + 22).lineWidth(0.6).strokeColor(C.mute).stroke();
      text(lbl, x, ys + 26, { size: 7.5, color: C.mute });
    }
    doc.y = ys + 40;

    /* ── footer on every page ── */
    const range = doc.bufferedPageRange();
    for (let i = range.start; i < range.start + range.count; i++) {
      doc.switchToPage(i);
      const fy = doc.page.height - 34;
      doc.page.margins.bottom = 0;
      text(
        purchaseContract
          ? `In-house purchase contract. Rate, term, and payment are the dealership's contract. Generated ${now.toLocaleString('en-US')} by ${generatedBy}.`
          : `Estimate only — final rate, term and approval are set by the lender. Rates from lender rate sheets on file (see effective dates in Deal Desk). Generated ${now.toLocaleString('en-US')} by ${generatedBy}.`,
        L,
        fy,
        { size: 6.5, color: C.mute, width: W - 60 },
      );
      text(`Page ${i - range.start + 1} of ${range.count}`, L, fy, { size: 6.5, color: C.mute, width: W, align: 'right' });
    }
    doc.end();
  });
}
