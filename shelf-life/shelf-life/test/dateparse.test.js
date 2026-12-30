const test = require('node:test');
const assert = require('node:assert/strict');
const { parse, guessName } = require('../public/js/dateparse.js');

const now = new Date(2026, 11, 19);
const best = (t, o) => (parse(t, Object.assign({ now }, o)).best || {}).iso;

test('month/year with keyword -> last day of month', () => {
  assert.equal(best('EXP: 03/2027'), '2027-03-31');
  assert.equal(best('Exp 03-27'), '2027-03-31');
  assert.equal(best('EXP.03/27'), '2027-03-31');
});

test('picks expiry over manufacture date', () => {
  const r = parse('MFG 04/2025  EXP 03/2027', { now });
  assert.equal(r.best.iso, '2027-03-31');
  assert.equal(r.mfg[0].iso, '2025-04-01');
  assert.equal(best('MFD: 11/2025\nEXP: 10/2028'), '2028-10-31');
});

test('full dates, several separators', () => {
  assert.equal(best('EXP DATE: 15-08-2027'), '2027-08-15');
  assert.equal(best('Use by 15.08.27'), '2027-08-15');
  assert.equal(best('Exp. 2027/09/30'), '2027-09-30');
  assert.equal(best('BEST BEFORE 2027-09-30'), '2027-09-30');
});

test('month names', () => {
  assert.equal(best('BEST BEFORE 12 MAR 2027'), '2027-03-12');
  assert.equal(best('Use by 12MAR27'), '2027-03-12');
  assert.equal(best('EXP MARCH-27'), '2027-03-31');
  assert.equal(best('EXP: SEPT 2027'), '2027-09-30');
  assert.equal(best('BB: MAR 12, 2027'), '2027-03-12');
  assert.equal(best('12-OCT-2027'), '2027-10-12');
});

test('day > 12 disambiguates dd/mm vs mm/dd; ambiguous is flagged', () => {
  assert.equal(best('EXP 25/12/2027'), '2027-12-25');
  assert.equal(best('EXP 12/25/2027'), '2027-12-25');
  const r = parse('EXP 03/04/2027', { now });
  assert.equal(r.best.iso, '2027-04-03');
  assert.equal(r.best.ambiguous, true);
  assert.equal(best('EXP 03/04/2027', { order: 'MDY' }), '2027-03-04');
});

test('OCR letter/digit confusion', () => {
  assert.equal(best('EXP: O3/2O27'), '2027-03-31');
  assert.equal(best('EXP 1S/O8/2O27'.replace('S', '5')), '2027-08-15');
  assert.equal(best('EXP 12 JUI 2027'.replace('JUI', 'JUL')), '2027-07-12'); // exact
  assert.equal(best('EXP 12 AUC 2027'), '2027-08-12'); // fuzzy month
});

test('space-separated only with a keyword', () => {
  assert.equal(best('EXP 03 2027'), '2027-03-31');
  assert.equal(best('EXP 15 08 2027'), '2027-08-15');
  assert.equal(best('LOT 03 2027 XYZ'), undefined);
});

test('expiry on the line after the keyword', () => {
  assert.equal(best('EXP\n03/2027'), '2027-03-31');
});

test('relative shelf life from manufacture date', () => {
  const r = parse('MFD: 01/2025\nBest before 24 months from date of manufacture', { now });
  assert.equal(r.best.iso, '2027-01-31');
  assert.equal(r.best.derived, true);
  assert.equal(best('MFG 10 JAN 2026  USE BEFORE 6 MONTHS FROM MFG'), '2026-07-10');
});

test('unlabelled: later date is expiry, earlier is mfg', () => {
  const r = parse('04/2025   03/2027', { now });
  assert.equal(r.best.iso, '2027-03-31');
});

test('noise is ignored', () => {
  assert.equal(best('BATCH NO 12345 MRP Rs 120.00 NET WT 250 g'), undefined);
  assert.equal(best('Tablets 10/25 mg  Price 7.25'), undefined);
  assert.equal(best(''), undefined);
});

test('guessName prefers big, confident, non-boilerplate lines', () => {
  const g = guessName([
    { text: 'MRP Rs 120.00', conf: 90, height: 20 },
    { text: 'PARACETAMOL TABLETS', conf: 88, height: 60 },
    { text: 'Batch No: A12345', conf: 80, height: 22 },
    { text: 'Store below 25 C', conf: 70, height: 18 },
    { text: '#$%^', conf: 40, height: 30 },
  ]);
  assert.equal(g.name, 'Paracetamol Tablets');
});

test('guessName keeps apostrophes sensible', () => {
  const g = guessName([{ text: "HERSHEY'S", conf: 90, height: 60 }]);
  assert.equal(g.name, "Hershey's");
});
