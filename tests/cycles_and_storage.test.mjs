import assert from 'node:assert';

// Set up clean in-memory localStorage and DOM mocks
const store = new Map();
globalThis.localStorage = {
  getItem: (k) => store.get(k) ?? null,
  setItem: (k, v) => store.set(k, String(v)),
  removeItem: (k) => store.delete(k),
  clear: () => store.clear()
};
globalThis.window = { dispatchEvent: () => {} };
globalThis.CustomEvent = class {
  constructor(type, detail) {
    this.type = type;
    this.detail = detail;
  }
};

const storage = await import('../src/services/storage.ts');
const { computeDynamicStatementBalances, computeFdPortfolio, computeFdActiveAsOf, fdRowsForStatement, waterCostInputs, isCarriedExpense, formatINRCeil, entryDateForCycle, todayISODate, cycleDateBounds } = await import('../src/services/calculations.ts');

let passedCount = 0;
let failedCount = 0;

function runTest(name, fn) {
  try {
    store.clear();
    fn();
    console.log(`  ✓ ${name}`);
    passedCount++;
  } catch (err) {
    console.error(`  ✗ ${name}`);
    console.error(`    ${err.stack || err.message}`);
    failedCount++;
  }
}

console.log('\n--- Running Rockcliff Storage & Cycle Management Tests ---\n');

// 1. MIGRATION & ACTIVE CYCLE INVARIANTS
runTest('Single active cycle policy: October 2026 is open, November is not open, earlier months are legacy-closed', () => {
  const data = storage.getApartmentData();
  const months = Object.keys(data.cycles);
  assert(months.length > 1, 'Should have multiple months in seed data');

  assert.strictEqual(data.cycles['October 2026'].status, 'open', 'October 2026 must be active open cycle');
  assert.strictEqual(data.cycles['November 2026'].status, 'initialization-required', 'November 2026 must not be open yet');

  for (const m of months) {
    if (m !== 'October 2026' && m !== 'November 2026') {
      assert.strictEqual(data.cycles[m].status, 'legacy-closed');
    }
  }
});

runTest('Edits are permitted in October 2026 (open) and blocked in November 2026 and legacy-closed cycles', () => {
  const data = storage.getApartmentData();

  // Permitted in October
  const withExpense = storage.addExpense('October 2026', {
    description: 'Diwali Lighting repair',
    amount: 1200,
    category: 'Electrical',
    type: 'Cash',
    date: '2026-10-15'
  });
  const octM = withExpense.maintenance_statements.find(s => s.sheet_name === 'October 2026');
  assert(octM.expenses.some(e => e.description === 'Diwali Lighting repair'));

  // Blocked in November (not open)
  assert.throws(() => {
    storage.addExpense('November 2026', { description: 'Capacitor', amount: 500, category: 'Electrical', type: 'Cash', date: '2026-11-01' });
  }, /requires explicit cycle initialization/);

  // Blocked in September (legacy closed)
  assert.throws(() => {
    storage.addExpense('September Water 2026', { description: 'Old repair', amount: 500, category: 'Electrical', type: 'Cash', date: '2026-09-01' });
  }, /locked legacy cycle/);
});

runTest('Single open cycle invariant: Opening another cycle while October is open is blocked', () => {
  assert.throws(() => {
    storage.openCycle('November 2026', 'Open early');
  }, /Only one cycle can be open at a time/);
});

// 2. REOPEN & CLOSE SAFEGUARDS
runTest('Legacy-closed cycles cannot be reopened', () => {
  assert.throws(() => {
    storage.reopenCycle('September Water 2026', 'Want to edit legacy period');
  }, /legacy-closed periods cannot be reopened/);
});

// 3. BALANCE TRANSFERS & ATOMICITY
runTest('Balance transfer moves money between Cash and Bank correctly in October 2026', () => {
  // Add petty cash inflow first
  storage.addInflow('October 2026', {
    description: 'Petty Cash Replenishment',
    amount: 5000,
    type: 'Cash',
    date: '2026-10-01'
  });

  const maintBefore = storage.getApartmentData().maintenance_statements.find(s => s.sheet_name === 'October 2026');
  const initialCash = maintBefore.cash_balance;
  const initialBank = maintBefore.bank_balance;

  // Add transfer from Cash to Bank (deposit gate cash into society bank)
  const updated = storage.addBalanceTransfer('October 2026', {
    description: 'Bank Deposit of Petty Cash',
    amount: 1000,
    from: 'Cash',
    to: 'Bank',
    date: '2026-10-02'
  });

  const maintAfter = updated.maintenance_statements.find(s => s.sheet_name === 'October 2026');
  assert.strictEqual(maintAfter.cash_balance, Math.round((initialCash - 1000) * 100) / 100);
  assert.strictEqual(maintAfter.bank_balance, Math.round((initialBank + 1000) * 100) / 100);
  assert.strictEqual(maintAfter.transfers.length, 1);
});

runTest('Transfer update validates atomically and does not mutate balances on failure', () => {
  // Add cash inflow first
  storage.addInflow('October 2026', {
    description: 'Petty Cash Replenishment',
    amount: 5000,
    type: 'Cash',
    date: '2026-10-01'
  });

  storage.addBalanceTransfer('October 2026', {
    description: 'Deposit into Bank',
    amount: 500,
    from: 'Cash',
    to: 'Bank',
    date: '2026-10-02'
  });

  const dataBefore = storage.getApartmentData();
  const maintBefore = dataBefore.maintenance_statements.find(s => s.sheet_name === 'October 2026');
  const transferId = maintBefore.transfers[0].id;
  const cashBefore = maintBefore.cash_balance;
  const bankBefore = maintBefore.bank_balance;

  // Attempt update with amount exceeding available balance
  assert.throws(() => {
    storage.updateBalanceTransfer('October 2026', transferId, {
      description: 'Massive transfer',
      amount: 999999999,
      from: 'Cash',
      to: 'Bank',
      date: '2026-10-02'
    });
  }, /exceeds the available/);

  // Verify in-memory state was NOT mutated
  const dataAfter = storage.getApartmentData();
  const maintAfter = dataAfter.maintenance_statements.find(s => s.sheet_name === 'October 2026');
  assert.strictEqual(maintAfter.cash_balance, cashBefore, 'Cash balance should remain unchanged after failed update');
  assert.strictEqual(maintAfter.bank_balance, bankBefore, 'Bank balance should remain unchanged after failed update');
  assert.strictEqual(maintAfter.transfers[0].amount, 500, 'Transfer amount should remain 500');

  // Delete transfer reverses properly
  storage.deleteBalanceTransfer('October 2026', transferId);
  const dataDeleted = storage.getApartmentData();
  const maintDeleted = dataDeleted.maintenance_statements.find(s => s.sheet_name === 'October 2026');
  assert.strictEqual(maintDeleted.transfers.length, 0);
  assert.strictEqual(maintDeleted.cash_balance, Math.round((cashBefore + 500) * 100) / 100);
  assert.strictEqual(maintDeleted.bank_balance, Math.round((bankBefore - 500) * 100) / 100);
});

// 4. INCREMENTAL FLAT PAYMENTS & LEDGER RECONCILIATION
runTest('Incremental flat payments record individual receipts and reconcile channels in October', () => {
  // Flat 101 pays partial 1000 in Cash
  storage.recordFlatPayment('October 2026', 101, 1000, 'Cash', 'Advance receipt 1', '2026-10-05');

  let maint = storage.getApartmentData().maintenance_statements.find(s => s.sheet_name === 'October 2026');
  let flat101 = maint.flats.find(f => f.flat === 101);
  assert.strictEqual(flat101.paid, 1000);
  assert.strictEqual(flat101.receipts.length, 1);
  assert.strictEqual(flat101.receipts[0].mode, 'Cash');
  assert.strictEqual(flat101.receipts[0].amount, 1000);

  // Flat 101 pays another 500 via Online (Bank)
  storage.recordFlatPayment('October 2026', 101, 500, 'Online', 'UPI payment 2', '2026-10-10');

  maint = storage.getApartmentData().maintenance_statements.find(s => s.sheet_name === 'October 2026');
  flat101 = maint.flats.find(f => f.flat === 101);
  assert.strictEqual(flat101.paid, 1500);
  assert.strictEqual(flat101.receipts.length, 2);
  assert.strictEqual(flat101.receipts[1].mode, 'Online');
  assert.strictEqual(flat101.receipts[1].amount, 500);

  // Overpayment: paying more than the bill records an advance credit and updates status to Advance
  const payable = flat101.total_payable || flat101.actual;
  storage.recordFlatPayment('October 2026', 101, 2000, 'Online', 'Advance payment', '2026-10-15');
  maint = storage.getApartmentData().maintenance_statements.find(s => s.sheet_name === 'October 2026');
  flat101 = maint.flats.find(f => f.flat === 101);
  assert.strictEqual(flat101.paid, 3500);
  assert.strictEqual(flat101.pending, Math.round((payable - 3500) * 100) / 100);
  assert(flat101.pending < 0, 'Pending should be negative representing advance credit');
  assert.strictEqual(flat101.status, 'Advance');
});

// 5. SINGLE FLAT WATER READING SAVE & RECALCULATION
runTest('saveSingleFlatWaterReading updates single flat and dynamically recalculates all 32 flats', () => {
  const dataBefore = storage.getApartmentData();
  const octWaterBefore = dataBefore.water_statements.find(s => s.sheet_name === 'October 2026');
  const f101Before = octWaterBefore.flats.find(f => f.flat === 101);

  // Flat 101 opening reading is 102,833. Save new closing reading 120,000
  const updated = storage.saveSingleFlatWaterReading('October 2026', 101, 120000);
  const octWaterAfter = updated.water_statements.find(s => s.sheet_name === 'October 2026');
  const f101After = octWaterAfter.flats.find(f => f.flat === 101);

  assert.strictEqual(f101After.closing_reading, 120000);
  assert.strictEqual(f101After.liters, 120000 - 102833);
  assert(Number.isFinite(f101After.water_charge) && f101After.water_charge > 0);

  // Reject closing reading less than opening reading
  assert.throws(() => {
    storage.saveSingleFlatWaterReading('October 2026', 101, 100000);
  }, /cannot be less than opening reading/);
});

// 6. CLOSING OCTOBER AUTOMATICALLY ROLLS OVER TO NOVEMBER
runTest('Closing October 2026 automatically rolls over and opens November 2026', () => {
  const dataBefore = storage.getApartmentData();
  assert.strictEqual(dataBefore.cycles['October 2026'].status, 'open');
  assert.strictEqual(dataBefore.cycles['November 2026'].status, 'initialization-required');

  // Explicitly complete water statement before closing
  const octWater = dataBefore.water_statements.find(s => s.sheet_name === 'October 2026');
  storage.saveWaterStatement(octWater);

  // Close October 2026 with explanatory discrepancy note if needed
  const closedData = storage.closeCycle('October 2026', 'Closed after October general body meeting review');

  // October is now closed
  assert.strictEqual(closedData.cycles['October 2026'].status, 'closed');
  assert.strictEqual(closedData.cycles['October 2026'].close_reason, 'Closed after October general body meeting review');

  // November 2026 is automatically opened!
  assert.strictEqual(closedData.cycles['November 2026'].status, 'open', 'November must auto-open upon October close');
});

// 7. CORRUPT STORAGE RESILIENCE
runTest('Corrupt localStorage throws error without overwriting storage with seed data', () => {
  store.set('rockcliff_apartment_data_v10', '{ invalid json syntax !!!');

  assert.throws(() => {
    storage.getApartmentData();
  }, /unreadable.*original browser storage was preserved/);

  assert.strictEqual(store.get('rockcliff_apartment_data_v10'), '{ invalid json syntax !!!');
});

runTest('Invalid JSON backup import preserves current apartment data', () => {
  const before = storage.exportApartmentDataBackup();
  assert.throws(() => storage.importApartmentDataBackup('{"maintenance_statements":[]}'), /invalid shape/i);
  assert.strictEqual(storage.exportApartmentDataBackup(), before, 'A rejected import must not replace the current dataset');
});

// 8. DUPLICATE STATEMENT REJECTION
runTest('Duplicate statement months throw error without corrupting existing data', () => {
  const initial = storage.getApartmentData();
  const dupMaint = JSON.parse(JSON.stringify(initial));
  dupMaint.maintenance_statements.push({ ...dupMaint.maintenance_statements[0] });
  store.set('rockcliff_apartment_data_v10', JSON.stringify(dupMaint));

  assert.throws(() => {
    storage.getApartmentData();
  }, /Duplicate maintenance statements exist/);
});

// 9. DIRECTORY CONTACTS CRUD WITH AUDIT
runTest('Directory contacts can be added, updated, and deleted with audit logging', () => {
  const initial = storage.getApartmentData();
  const initialContactCount = initial.contacts.length;

  const added = storage.saveContact({
    category: 'Plumber',
    name: 'Ramesh Plumber',
    phone: '+91 99999 88888',
    notes: 'Available for emergency pipeline leaks'
  });

  assert.strictEqual(added.contacts.length, initialContactCount + 1);
  const created = added.contacts.find(c => c.name === 'Ramesh Plumber');
  assert(created && created.id);

  // Update contact
  const updated = storage.saveContact({
    ...created,
    phone: '+91 99999 77777'
  });
  const modified = updated.contacts.find(c => c.id === created.id);
  assert.strictEqual(modified.phone, '+91 99999 77777');

  // Delete contact
  const deleted = storage.deleteContact(created.id);
  assert.strictEqual(deleted.contacts.length, initialContactCount);

  // Verify directory audit events
  const contactAudits = deleted.cycle_audit.filter(a => a.month === 'directory');
  assert(contactAudits.some(a => a.action === 'contact.saved'));
  assert(contactAudits.some(a => a.action === 'contact.deleted'));
});

// 10. BILLING CONFIG HISTORY WITH AUDIT
runTest('Billing config history tracks changes and audits them', () => {
  const initial = storage.getApartmentData();
  const initialLen = initial.billing_config_history.length;

  const updated = storage.addBillingConfig({
    effective_from: '2026-12',
    mandatory_maintenance: 1600,
    common_utilization: 6500,
    changed_by: 'AGM Committee 2026',
    notes: 'Approved rate hike for security guards salary revision'
  });

  assert.strictEqual(updated.billing_config_history.length, initialLen + 1);
  const latestConfig = storage.getLatestBillingConfig();
  assert.strictEqual(latestConfig.mandatory_maintenance, 1600);
  assert.strictEqual(latestConfig.common_utilization, 6500);

  const configAudit = updated.cycle_audit.filter(a => a.action === 'config.created');
  assert(configAudit.length > 0);
  assert.strictEqual(configAudit[configAudit.length - 1].month, '2026-12');
});

// 11. WATER CALCULATIONS LOGIC
runTest('Water billing calculation formula correctly distributes costs and adds mandatory rate', async () => {
  const calc = await import('../src/services/calculations.ts');
  const result = calc.calculateWaterBilling({
    tankerBill: 20000,
    electricityBill: 10000,
    commonUtilization: 6000,
    mandatoryMaintenance: 1400,
    days: 30,
    flatReadings: [
      { flat: 101, openingReading: 1000, closingReading: 3000, pendingAmount: 500 },
      { flat: 102, openingReading: 2000, closingReading: 4000, pendingAmount: 0 }
    ]
  });

  assert.strictEqual(result.netElectricity, 4000); // 10000 - 6000
  assert.strictEqual(result.totalPumpingCost, 24000); // 20000 + 4000
  assert.strictEqual(result.totalConsumptionLiters, 4000); // 2000 + 2000
  assert.strictEqual(result.literPerCharge, 6); // 24000 / 4000 = 6 per liter

  const f101 = result.flats.find(f => f.flat === 101);
  assert.strictEqual(f101.water_charge, 12000); // 2000 * 6
  assert.strictEqual(f101.actual_amount, 13400); // 12000 + 1400
  assert.strictEqual(f101.total_payable, 13900); // 13400 + 500 pending
});

// 12. OCTOBER 2026 VERIFIED BENCHMARK & FLAT 405 RECONCILIATION
runTest('October 2026 maintains verified society benchmark numbers (Flat 405: 1400 base + 1376 water = 2776)', () => {
  const data = storage.getApartmentData();
  const octMaint = data.maintenance_statements.find(s => s.sheet_name.includes('October 2026'));
  const octWater = data.water_statements.find(s => s.sheet_name.includes('October 2026'));

  assert(octWater, 'October 2026 water statement exists');
  assert(octMaint, 'October 2026 maintenance statement exists');

  assert.strictEqual(octWater.tanker_bill, 32400.0, 'October tanker bill must be 32,400');
  assert.strictEqual(octWater.electricity_bill, 18214.0, 'October electricity bill must be 18,214');
  assert.strictEqual(octWater.net_electricity, 12214.0, 'Net power must be 18,214 - 6,000 = 12,214');
  assert.strictEqual(octWater.total_water_consumption_liters, 534641.0, 'Total water consumption must be 534,641 L');

  const f405Water = octWater.flats.find(f => f.flat === 405);
  const f405Maint = octMaint.flats.find(f => f.flat === 405);

  assert(f405Water && f405Maint, 'Flat 405 exists in October statements');
  assert.strictEqual(f405Water.opening_reading, 443052.0, 'Flat 405 opening reading baseline');
  assert.strictEqual(f405Water.closing_reading, 459540.0, 'Flat 405 closing reading');
  assert.strictEqual(f405Water.liters, 16488.0, 'Flat 405 consumed liters');
  assert.strictEqual(f405Water.mandatory_maintenance, 1400.0, 'Flat 405 base maintenance is 1400');
  assert.strictEqual(f405Water.water_charge, 1375.87, 'Flat 405 water charge is 1375.87 (~1376)');
  assert.strictEqual(f405Water.actual_amount, 2775.87, 'Flat 405 total assessment is 2775.87 (~2776)');
  assert.strictEqual(f405Maint.actual, 2775.87, 'Flat 405 maintenance actual bill must match water actual amount');

  const totalBilled = octMaint.flats.reduce((sum, f) => sum + f.actual, 0);
  assert.strictEqual(totalBilled, 89414.0, 'October 2026 total society billed maintenance must be 89,414');
});

// 13. MARCH 2026 BENCHMARK & FLAT 405 RECONCILIATION
runTest('March 2026 maintains verified society benchmark numbers (Flat 405: 1400 base + 720 water = 2120)', () => {
  const data = storage.getApartmentData();
  const marMaint = data.maintenance_statements.find(s => s.sheet_name.includes('March') && s.sheet_name.includes('2026'));
  const marWater = data.water_statements.find(s => s.sheet_name.includes('March') && s.sheet_name.includes('2026'));

  assert(marWater, 'March 2026 water statement exists');
  assert(marMaint, 'March 2026 maintenance statement exists');

  assert.strictEqual(marWater.tanker_bill, 12600.0, 'March tanker bill must be 12,600');
  assert.strictEqual(marWater.electricity_bill, 16124.0, 'March electricity bill must be 16,124');
  assert.strictEqual(marWater.net_electricity, 10124.0, 'Net power must be 16,124 - 6,000 = 10,124');
  assert.strictEqual(marWater.total_water_consumption_liters, 453676.0, 'Total water consumption must be 453,676 L');

  const f405Water = marWater.flats.find(f => f.flat === 405);
  const f405Maint = marMaint.flats.find(f => f.flat === 405);

  assert(f405Water && f405Maint, 'Flat 405 exists in March statements');
  assert.strictEqual(f405Water.opening_reading, 326455.0, 'Flat 405 opening reading baseline');
  assert.strictEqual(f405Water.closing_reading, 340831.0, 'Flat 405 closing reading');
  assert.strictEqual(f405Water.liters, 14376.0, 'Flat 405 consumed liters');
  assert.strictEqual(f405Water.mandatory_maintenance, 1400.0, 'Flat 405 base maintenance is 1400');
  assert.strictEqual(f405Water.water_charge, 720.07, 'Flat 405 water charge is 720.07 (~720)');
  assert.strictEqual(f405Water.actual_amount, 2120.07, 'Flat 405 total assessment is 2120.07 (~2120)');
  assert.strictEqual(f405Maint.actual, 2120.07, 'Flat 405 maintenance actual bill must match water actual amount');
  assert.strictEqual(f405Maint.paid, 2120.07, 'Flat 405 paid in full (2120.07)');
  assert.strictEqual(f405Maint.pending, 0.0, 'Flat 405 pending is 0');
});

// 14. FLAT 207 SEPTEMBER DUE AND OCTOBER ARREARS CASCADE
runTest('Flat 207 has September 2026 recorded as Due and carries into October 2026 as pending arrears', () => {
  const data = storage.getApartmentData();
  const sepMaint = data.maintenance_statements.find(s => s.sheet_name.includes('September') && s.sheet_name.includes('2026'));
  const octMaint = data.maintenance_statements.find(s => s.sheet_name.includes('October') && s.sheet_name.includes('2026'));
  const octWater = data.water_statements.find(s => s.sheet_name.includes('October') && s.sheet_name.includes('2026'));

  assert(sepMaint && octMaint && octWater, 'September and October statements exist');

  const f207Sep = sepMaint.flats.find(f => f.flat === 207);
  assert(f207Sep, 'Flat 207 exists in September');
  assert.strictEqual(f207Sep.actual, 2095.8, 'September actual bill is 2095.8 (~2096)');
  assert.strictEqual(f207Sep.paid, 0.0, 'September paid is 0');
  assert.strictEqual(f207Sep.pending, 2095.8, 'September pending is 2095.8 (~2096)');
  assert.strictEqual(f207Sep.status, 'Due', 'September status is Due');

  const sepWater = data.water_statements.find(s => s.sheet_name.includes('September') && s.sheet_name.includes('2026'));
  const f207SepW = sepWater.flats.find(f => f.flat === 207);
  assert.strictEqual(f207SepW.pending_amount, 0.0, 'September water pending_amount is 0 for all flats');
  assert.strictEqual(f207SepW.total_payable, 2095.8, 'September water total_payable is 2095.8');

  const f207Oct = octMaint.flats.find(f => f.flat === 207);
  assert(f207Oct, 'Flat 207 exists in October');
  assert.strictEqual(f207Oct.actual, 2235.22, 'October month assessment is 2235.22 (~2235)');
  assert.strictEqual(f207Oct.previous_pending, 2095.8, 'October carries previous pending arrears 2095.8 (~2096)');
  assert.strictEqual(f207Oct.total_payable, 4331.02, 'Total payable is 2235.22 + 2095.8 = 4331.02 (~4331)');
  assert.strictEqual(f207Oct.pending, 4331.02, 'Total pending in October is 4331.02');

  const f207OctW = octWater.flats.find(f => f.flat === 207);
  assert(f207OctW, 'Flat 207 exists in October Water');
  assert.strictEqual(f207OctW.pending_amount, 2095.8, 'October water pending_amount carries 2095.8 for Flat 207');
  assert.strictEqual(f207OctW.total_payable, 4331.02, 'October water total_payable is 4331.02');

  // Verify other 31 flats have pending_amount === 0 in October Water Statement
  const otherFlatsWithPending = octWater.flats.filter(f => f.flat !== 207 && f.pending_amount > 0);
  assert.strictEqual(otherFlatsWithPending.length, 0, 'No other flat should have pending in October water statement');
});

// 15. OCTOBER 2026 CALIBRATED BANK BALANCE AND LIQUID FUNDS
runTest('October 2026 initializes with Bank Balance = 78,156.04 and Total Liquid Funds = 78,000.00', () => {
  const data = storage.getApartmentData();
  const octMaint = data.maintenance_statements.find(s => s.sheet_name.includes('October') && s.sheet_name.includes('2026'));

  assert(octMaint, 'October maintenance statement exists');
  assert.strictEqual(octMaint.bank_balance, 78156.04, 'October bank balance must be 78,156.04');
  assert.strictEqual(octMaint.total_balance, 78000.00, 'October total liquid funds must be 78,000.00');
  assert.strictEqual(octMaint.cash_balance, -156.04, 'October cash in hand balance must be -156.04');
});

// 16. POSITIVE AND NEGATIVE BALANCE ADJUSTMENTS IN OPEN CYCLE
runTest('Admin can directly adjust Bank and Cash balances with positive and negative amounts in open cycles', () => {
  const dataBefore = storage.getApartmentData();
  const octMaintBefore = dataBefore.maintenance_statements.find(s => s.sheet_name === 'October 2026');
  const initialDynamic = computeDynamicStatementBalances(octMaintBefore);
  const initialBank = initialDynamic.closingBank;
  const initialCash = initialDynamic.closingCash;

  // 1. Add delta to Bank Balance (+500)
  storage.adjustAccountBalance('October 2026', 'Bank', {
    type: 'delta',
    amount: 500,
    reason: 'Bank interest added'
  });

  let octMaint = storage.getApartmentData().maintenance_statements.find(s => s.sheet_name === 'October 2026');
  assert.strictEqual(octMaint.bank_balance, Math.round((initialBank + 500) * 100) / 100);
  assert.strictEqual(computeDynamicStatementBalances(octMaint).closingBank, Math.round((initialBank + 500) * 100) / 100);
  assert.strictEqual(octMaint.total_balance, Math.round((octMaint.cash_balance + octMaint.bank_balance) * 100) / 100);

  // 2. Subtract delta from Cash in Hand (-1000)
  storage.adjustAccountBalance('October 2026', 'Cash', {
    type: 'delta',
    amount: -1000,
    reason: 'Petty cash adjustment'
  });

  octMaint = storage.getApartmentData().maintenance_statements.find(s => s.sheet_name === 'October 2026');
  assert.strictEqual(octMaint.cash_balance, Math.round((initialCash - 1000) * 100) / 100);
  assert.strictEqual(computeDynamicStatementBalances(octMaint).closingCash, Math.round((initialCash - 1000) * 100) / 100);
  assert.strictEqual(octMaint.total_balance, Math.round((octMaint.cash_balance + octMaint.bank_balance) * 100) / 100);

  // 3. Set exact balance (e.g. set Bank to 80,000 and Cash to 2,000)
  storage.adjustAccountBalance('October 2026', 'Bank', {
    type: 'exact',
    amount: 80000,
    reason: 'Exact bank calibration'
  });
  storage.adjustAccountBalance('October 2026', 'Cash', {
    type: 'exact',
    amount: 2000,
    reason: 'Exact cash calibration'
  });

  octMaint = storage.getApartmentData().maintenance_statements.find(s => s.sheet_name === 'October 2026');
  assert.strictEqual(octMaint.bank_balance, 80000);
  assert.strictEqual(octMaint.cash_balance, 2000);
  assert.strictEqual(computeDynamicStatementBalances(octMaint).closingBank, 80000, 'Exact Bank calibration must match the displayed ledger balance');
  assert.strictEqual(computeDynamicStatementBalances(octMaint).closingCash, 2000, 'Exact Cash calibration must match the displayed ledger balance');
  assert.strictEqual(octMaint.total_balance, 82000);

  // 4. Closed cycles block adjustments
  assert.throws(() => {
    storage.adjustAccountBalance('September Water 2026', 'Bank', {
      type: 'exact',
      amount: 50000
    });
  }, /locked legacy cycle/);
});

runTest('Cash and Bank inflows and expenses update only the selected account and reverse cleanly', () => {
  const currency = value => Math.round((value + Number.EPSILON) * 100) / 100;
  let data = storage.getApartmentData();
  const initial = data.maintenance_statements.find(s => s.sheet_name === 'October 2026');
  const initialDynamic = computeDynamicStatementBalances(initial);
  const initialCash = initialDynamic.closingCash;
  const initialBank = initialDynamic.closingBank;

  data = storage.addInflow('October 2026', {
    description: 'Balance test inflow', amount: 123.45, category: 'Other', type: 'Cash', date: '2026-10-15'
  });
  let statement = data.maintenance_statements.find(s => s.sheet_name === 'October 2026');
  let inflow = statement.inflows.find(item => item.description === 'Balance test inflow');
  assert.strictEqual(currency(computeDynamicStatementBalances(statement).closingCash), currency(initialCash + 123.45));
  assert.strictEqual(currency(computeDynamicStatementBalances(statement).closingBank), currency(initialBank));

  data = storage.updateInflow('October 2026', inflow.id, { ...inflow, amount: 200, type: 'Bank' });
  statement = data.maintenance_statements.find(s => s.sheet_name === 'October 2026');
  assert.strictEqual(currency(computeDynamicStatementBalances(statement).closingCash), currency(initialCash));
  assert.strictEqual(currency(computeDynamicStatementBalances(statement).closingBank), currency(initialBank + 200));

  data = storage.deleteInflow('October 2026', inflow.id);
  statement = data.maintenance_statements.find(s => s.sheet_name === 'October 2026');
  assert.strictEqual(currency(computeDynamicStatementBalances(statement).closingCash), currency(initialCash));
  assert.strictEqual(currency(computeDynamicStatementBalances(statement).closingBank), currency(initialBank));

  data = storage.addExpense('October 2026', {
    description: 'Balance test expense', amount: 100, category: 'Miscellaneous', type: 'Cash', status: 'Paid', date: '2026-10-15'
  });
  statement = data.maintenance_statements.find(s => s.sheet_name === 'October 2026');
  const expense = statement.expenses.find(item => item.description === 'Balance test expense');
  assert.strictEqual(currency(computeDynamicStatementBalances(statement).closingCash), currency(initialCash - 100));
  assert.strictEqual(currency(computeDynamicStatementBalances(statement).closingBank), currency(initialBank));

  data = storage.updateExpense('October 2026', expense.id, { ...expense, amount: 150, type: 'Bank' });
  statement = data.maintenance_statements.find(s => s.sheet_name === 'October 2026');
  assert.strictEqual(currency(computeDynamicStatementBalances(statement).closingCash), currency(initialCash));
  assert.strictEqual(currency(computeDynamicStatementBalances(statement).closingBank), currency(initialBank - 150));

  data = storage.deleteExpense('October 2026', expense.id);
  statement = data.maintenance_statements.find(s => s.sheet_name === 'October 2026');
  assert.strictEqual(currency(computeDynamicStatementBalances(statement).closingCash), currency(initialCash));
  assert.strictEqual(currency(computeDynamicStatementBalances(statement).closingBank), currency(initialBank));
});

runTest('Exact balance calibration preserves transaction history and targets the displayed ledger balance', () => {
  const currency = value => Math.round((value + Number.EPSILON) * 100) / 100;
  const data = storage.getApartmentData();
  const original = data.maintenance_statements.find(s => s.sheet_name === 'October 2026');
  const originalDynamic = computeDynamicStatementBalances(original);
  const originalCashOpening = original.cash_opening;
  const originalBankOpening = original.bank_opening;
  const ledgerBefore = JSON.stringify({ flats: original.flats, inflows: original.inflows, expenses: original.expenses, transfers: original.transfers });

  // Simulate a stale stored balance like the mismatch found in the supplied backup.
  const storedData = JSON.parse(store.get('rockcliff_apartment_data_v10'));
  const storedStatement = storedData.maintenance_statements.find(s => s.sheet_name === 'October 2026');
  storedStatement.bank_balance = originalDynamic.closingBank - 1790.78;
  store.set('rockcliff_apartment_data_v10', JSON.stringify(storedData));

  const bankTarget = originalDynamic.closingBank + 250;
  let adjusted = storage.adjustAccountBalance('October 2026', 'Bank', { type: 'exact', amount: bankTarget, reason: 'Bank statement calibration' });
  let statement = adjusted.maintenance_statements.find(s => s.sheet_name === 'October 2026');
  assert.strictEqual(currency(statement.bank_balance), currency(bankTarget), 'Stored Bank balance must match the exact target');
  assert.strictEqual(currency(computeDynamicStatementBalances(statement).closingBank), currency(bankTarget), 'Derived Bank balance must match the exact target');
  assert.strictEqual(currency(statement.bank_opening), currency(originalBankOpening + 250), 'Calibration must apply only the target delta to opening Bank');

  const cashTarget = originalDynamic.closingCash + 500;
  adjusted = storage.adjustAccountBalance('October 2026', 'Cash', { type: 'exact', amount: cashTarget, reason: 'Cash count calibration' });
  statement = adjusted.maintenance_statements.find(s => s.sheet_name === 'October 2026');
  assert.strictEqual(currency(statement.cash_balance), currency(cashTarget), 'Stored Cash balance must match the exact target');
  assert.strictEqual(currency(computeDynamicStatementBalances(statement).closingCash), currency(cashTarget), 'Derived Cash balance must match the exact target');
  assert.strictEqual(currency(statement.cash_opening), currency(originalCashOpening + 500), 'Calibration must apply only the target delta to opening Cash');
  assert.strictEqual(JSON.stringify({ flats: statement.flats, inflows: statement.inflows, expenses: statement.expenses, transfers: statement.transfers }), ledgerBefore, 'Calibration must preserve transaction history');
});

// 17. BILLED VS PAID EXPENSE ACCOUNTING
runTest('Billed expenses do not deduct Cash/Bank balances until marked as Paid', () => {
  const dataBefore = storage.getApartmentData();
  const octMaintBefore = dataBefore.maintenance_statements.find(s => s.sheet_name === 'October 2026');
  const initialCash = octMaintBefore.cash_balance;
  const initialBank = octMaintBefore.bank_balance;

  // 1. Add an expense in 'Billed' mode
  const withBilled = storage.addExpense('October 2026', {
    description: 'Lift AMC Invoice (Payable)',
    amount: 7500,
    category: 'Lift AMC',
    type: 'Bank',
    status: 'Billed',
    date: '2026-10-15'
  });

  let octMaint = withBilled.maintenance_statements.find(s => s.sheet_name === 'October 2026');
  const billedExp = octMaint.expenses.find(e => e.description === 'Lift AMC Invoice (Payable)');
  assert(billedExp, 'Billed expense must exist in statement expenses');
  assert.strictEqual(billedExp.status, 'Billed');

  // Verify Bank and Cash balance DID NOT decrease!
  assert.strictEqual(octMaint.bank_balance, initialBank, 'Bank balance must not be deducted for Billed expense');
  assert.strictEqual(octMaint.cash_balance, initialCash, 'Cash balance must not be deducted for Billed expense');

  // 2. Mark expense as 'Paid'
  const withPaid = storage.updateExpense('October 2026', billedExp.id, {
    ...billedExp,
    status: 'Paid',
    paid_date: '2026-10-25'
  });

  octMaint = withPaid.maintenance_statements.find(s => s.sheet_name === 'October 2026');
  const paidExp = octMaint.expenses.find(e => e.id === billedExp.id);
  assert.strictEqual(paidExp.status, 'Paid');

  // Verify Bank balance is NOW deducted by exactly 7500
  assert.strictEqual(octMaint.bank_balance, Math.round((initialBank - 7500) * 100) / 100);

  // 3. Delete expense restores the balance
  const withDeleted = storage.deleteExpense('October 2026', billedExp.id);
  octMaint = withDeleted.maintenance_statements.find(s => s.sheet_name === 'October 2026');
  assert.strictEqual(octMaint.bank_balance, initialBank, 'Bank balance restored upon deleting paid expense');
});

// 18. AUTH CREDENTIALS & SELF-SERVICE PASSWORDS
runTest('Flat owners can change password and admin can reset flat PIN to default', async () => {
  const auth = await import('../src/services/auth.ts');

  // Initial default PIN verification
  assert.strictEqual(auth.verifyFlatPin(101, '101'), true, 'Default PIN is flat number');
  assert.strictEqual(auth.verifyFlatPin(101, '1234'), true, 'Default fallback is 1234');

  // Flat 101 self-service password change
  auth.changeFlatPassword(101, 'mySecurePass99');
  assert.strictEqual(auth.verifyFlatPin(101, 'mySecurePass99'), true, 'Custom PIN verified');
  assert.strictEqual(auth.verifyFlatPin(101, 'wrongPass'), false, 'Wrong PIN rejected');

  // Admin resets Flat 101 PIN back to default
  auth.resetFlatPin(101);
  assert.strictEqual(auth.verifyFlatPin(101, '101'), true, 'PIN successfully reset to flat number');

  // Admin password change
  auth.changeAdminPassword('adminSuperSecret2026');
  assert.strictEqual(auth.verifyAdminPassword('adminSuperSecret2026'), true, 'Admin custom password verified');
  auth.changeAdminPassword('admin'); // restore default
});

runTest('Deleting a loan disbursement expense also removes its linked loan and restores the account balance', () => {
  const before = storage.getApartmentData();
  const initialCash = before.maintenance_statements.find(s => s.sheet_name === 'October 2026').cash_balance;
  const withLoan = storage.addStaffLoan({
    borrower_name: 'Expense Delete Test', designation: 'Staff', principal_amount: 2500,
    disbursed_channel: 'Cash', disbursed_date: '2026-10-14', disbursed_month_sheet: 'October 2026', notes: 'Test disbursement'
  });
  const loan = withLoan.staff_loans.find(item => item.borrower_name === 'Expense Delete Test');
  assert(loan?.expense_id, 'Loan should reference its generated disbursement expense');

  const deleted = storage.deleteExpense('October 2026', loan.expense_id);
  const statement = deleted.maintenance_statements.find(s => s.sheet_name === 'October 2026');
  assert.strictEqual(deleted.staff_loans.some(item => item.id === loan.id), false, 'Linked loan record should be removed');
  assert.strictEqual(statement.expenses.some(item => item.id === loan.expense_id), false, 'Disbursement expense should be removed');
  assert.strictEqual(statement.cash_balance, initialCash, 'Deleting the paid disbursement should restore Cash exactly once');
  assert(deleted.cycle_audit.some(event => event.action === 'loan.deleted' && event.record_id === loan.id), 'Loan deletion should be audited');
});

runTest('Deleting a loan disbursement expense is blocked while repayment history exists', () => {
  const before = storage.getApartmentData();
  const initialCash = before.maintenance_statements.find(s => s.sheet_name === 'October 2026').cash_balance;
  const withLoan = storage.addStaffLoan({
    borrower_name: 'Repayment Guard Test', designation: 'Staff', principal_amount: 1800,
    disbursed_channel: 'Cash', disbursed_date: '2026-10-14', disbursed_month_sheet: 'October 2026', notes: 'Test disbursement'
  });
  const loan = withLoan.staff_loans.find(item => item.borrower_name === 'Repayment Guard Test');
  const withRepayment = storage.addLoanRepayment(loan.id, {
    amount: 300, channel: 'Cash', date: '2026-10-20', monthSheet: 'October 2026', notes: 'Test repayment'
  });
  const balanceBeforeDelete = withRepayment.maintenance_statements.find(s => s.sheet_name === 'October 2026').cash_balance;

  assert.throws(() => storage.deleteExpense('October 2026', loan.expense_id), /repayment history.*revert each linked repayment/i);
  const after = storage.getApartmentData();
  const statement = after.maintenance_statements.find(s => s.sheet_name === 'October 2026');
  assert(after.staff_loans.some(item => item.id === loan.id), 'Loan must remain when deletion is blocked');
  assert(statement.expenses.some(item => item.id === loan.expense_id), 'Disbursement expense must remain when deletion is blocked');
  assert.strictEqual(statement.cash_balance, balanceBeforeDelete, 'Blocked deletion must not change account balance');
  assert.strictEqual(after.staff_loans.find(item => item.id === loan.id).repayments.length, 1, 'Repayment history must remain intact');
  assert.strictEqual(statement.cash_balance, initialCash - 1800 + 300);
});

// 19. STAFF LOANS & ADVANCES WITH CASH/BANK REPAYMENTS
runTest('Staff loan disbursal and ad-hoc cash/bank repayments correctly update loan and account balances', () => {
  const data = storage.getApartmentData();
  const octMaint = data.maintenance_statements.find(s => s.sheet_name === 'October 2026');
  const initialCash = octMaint.cash_balance;
  const initialBank = octMaint.bank_balance;

  // 1. Disburse a new staff loan to Watchman Laxman of ₹5,000 from Cash
  const withLoan = storage.addStaffLoan({
    borrower_name: 'Laxman (Building Watchman)',
    designation: 'Watchman',
    principal_amount: 5000,
    disbursed_channel: 'Cash',
    disbursed_date: '2026-10-10',
    disbursed_month_sheet: 'October 2026',
    notes: 'Festival emergency advance'
  });

  const createdLoan = withLoan.staff_loans.find(l => l.borrower_name.includes('Laxman (Building Watchman)'));
  assert(createdLoan, 'Staff loan record should exist');
  assert.strictEqual(createdLoan.principal_amount, 5000, 'Principal amount must be 5000');
  assert.strictEqual(createdLoan.status, 'Active', 'Loan should be active');

  const afterLoanMaint = withLoan.maintenance_statements.find(s => s.sheet_name === 'October 2026');
  assert.strictEqual(afterLoanMaint.cash_balance, initialCash - 5000, 'Cash balance should decrease by 5000 disbursal');

  // 2. Watchman repays ₹1,500 in Cash
  const withCashRepay = storage.addLoanRepayment(createdLoan.id, {
    amount: 1500,
    channel: 'Cash',
    date: '2026-10-20',
    monthSheet: 'October 2026',
    notes: 'First cash installment'
  });

  const updatedLoan1 = withCashRepay.staff_loans.find(l => l.id === createdLoan.id);
  const totalRepaid1 = updatedLoan1.repayments.reduce((sum, r) => sum + r.amount, 0);
  assert.strictEqual(totalRepaid1, 1500, 'Repaid should be 1500');
  assert.strictEqual(updatedLoan1.principal_amount - totalRepaid1, 3500, 'Remaining balance should be 3500');

  const afterCashRepayMaint = withCashRepay.maintenance_statements.find(s => s.sheet_name === 'October 2026');
  assert.strictEqual(afterCashRepayMaint.cash_balance, initialCash - 5000 + 1500, 'Cash balance should increase by 1500');

  // 3. Watchman repays ₹3,500 via Bank transfer (settling in full)
  const withBankRepay = storage.addLoanRepayment(createdLoan.id, {
    amount: 3500,
    channel: 'Bank',
    date: '2026-10-28',
    monthSheet: 'October 2026',
    notes: 'Final bank transfer'
  });

  const updatedLoan2 = withBankRepay.staff_loans.find(l => l.id === createdLoan.id);
  const totalRepaid2 = updatedLoan2.repayments.reduce((sum, r) => sum + r.amount, 0);
  assert.strictEqual(totalRepaid2, 5000, 'Total repaid should equal 5000 principal');
  assert.strictEqual(updatedLoan2.status, 'Settled', 'Loan status should automatically update to Settled');

  const afterBankRepayMaint = withBankRepay.maintenance_statements.find(s => s.sheet_name === 'October 2026');
  assert.strictEqual(afterBankRepayMaint.bank_balance, initialBank + 3500, 'Bank balance should increase by 3500 repayment');

  // 4. Reverting the ₹3,500 repayment restores balance and reopens loan status to Active
  const lastRepay = updatedLoan2.repayments.find(r => r.amount === 3500);
  const withReverted = storage.deleteLoanRepayment(createdLoan.id, lastRepay.id);
  const updatedLoan3 = withReverted.staff_loans.find(l => l.id === createdLoan.id);
  assert.strictEqual(updatedLoan3.status, 'Active', 'Loan status should revert to Active');
  assert.strictEqual(updatedLoan3.repayments.length, 1, 'Only 1 repayment should remain');

  const afterRevertedMaint = withReverted.maintenance_statements.find(s => s.sheet_name === 'October 2026');
  assert.strictEqual(afterRevertedMaint.bank_balance, initialBank, 'Bank balance restored upon reverting repayment');
});

// 20. OLDEST-FIRST STAFF LOAN INFLOW ALLOCATION AND SAFE REVERSAL
runTest('Generic staff loan receipts allocate oldest-first, link existing receipts without double-counting, and revert atomically', () => {
  let data = storage.getApartmentData();
  const beforeCash = data.maintenance_statements.find(s => s.sheet_name === 'October 2026').cash_balance;
  const first = storage.addStaffLoan({
    borrower_name: '  Test   Borrower ', designation: 'Staff', principal_amount: 2000,
    disbursed_channel: 'Cash', disbursed_date: '2026-10-03', disbursed_month_sheet: 'October 2026', notes: ''
  }).staff_loans.find(loan => loan.borrower_name.toLowerCase().includes('test'));
  const second = storage.addStaffLoan({
    borrower_name: 'test borrower', designation: 'Staff', principal_amount: 3000,
    disbursed_channel: 'Cash', disbursed_date: '2026-10-08', disbursed_month_sheet: 'October 2026', notes: ''
  }).staff_loans.filter(loan => loan.borrower_name.toLowerCase().includes('test')).sort((a, b) => a.disbursed_date.localeCompare(b.disbursed_date))[1];
  assert(first && second, 'Both same-borrower loan records should exist');
  const afterDisbursalCash = storage.getApartmentData().maintenance_statements.find(s => s.sheet_name === 'October 2026').cash_balance;

  assert.throws(() => storage.addInflow('October 2026', {
    description: 'Unlinked loan repayment', amount: 100, type: 'Cash', category: 'Staff Loan Repayment', date: '2026-10-11'
  }), /select the borrower/);

  const linked = storage.addLoanRepaymentInflow('October 2026', {
    description: 'Cash repayment', amount: 2500, type: 'Cash', category: 'Staff Loan Repayment', date: '2026-10-11'
  }, 'TEST borrower');
  const linkedFirst = linked.staff_loans.find(loan => loan.id === first.id);
  const linkedSecond = linked.staff_loans.find(loan => loan.id === second.id);
  const allocations = [linkedFirst, linkedSecond].map(loan => loan.repayments.at(-1).amount);
  assert.deepStrictEqual(allocations, [2000, 500], 'Receipt should pay the oldest loan first and spill the remainder to the next loan');
  const receipt = linked.maintenance_statements.find(s => s.sheet_name === 'October 2026').inflows.find(i => i.category === 'Staff Loan Repayment' && i.amount === 2500);
  assert(receipt, 'Receipt should be present in the inflow statement');
  assert.strictEqual(linkedFirst.status, 'Settled');
  assert.strictEqual(linkedSecond.status, 'Active');
  assert.strictEqual(linked.maintenance_statements.find(s => s.sheet_name === 'October 2026').cash_balance, afterDisbursalCash + 2500, 'Cash should increase only by the receipt amount');
  assert.throws(() => storage.deleteInflow('October 2026', receipt.id), /linked to staff loan repayments/);

  const pendingReceipt = storage.addInflow('October 2026', {
    description: 'Old receipt awaiting matching', amount: 200, type: 'Bank', category: 'Miscellaneous Society Inflow', date: '2026-10-12'
  });
  const legacyStore = JSON.parse(store.get('rockcliff_apartment_data_v10'));
  const legacyStatement = legacyStore.maintenance_statements.find(s => s.sheet_name === 'October 2026');
  const legacyReceipt = legacyStatement.inflows.at(-1);
  legacyReceipt.category = 'Staff Loan Repayment';
  delete legacyReceipt.id;
  store.set('rockcliff_apartment_data_v10', JSON.stringify(legacyStore));
  const syntheticReceiptId = `legacy-in-${legacyStatement.inflows.length - 1}`;
  const beforeLink = { ...legacyStatement, inflows: [...legacyStatement.inflows] };
  const beforeBankBalance = legacyStatement.bank_balance;
  const linkedExisting = storage.linkStaffLoanRepaymentInflow('October 2026', syntheticReceiptId, 'test borrower');
  const afterLink = linkedExisting.maintenance_statements.find(s => s.sheet_name === 'October 2026');
  const linkedLegacyReceipt = afterLink.inflows.find(item => item.loan_borrower?.toLowerCase() === 'test borrower' && item.description === 'Old receipt awaiting matching');
  assert.strictEqual(afterLink.bank_balance, beforeBankBalance, 'Linking an existing receipt must not alter account balances');
  assert(linkedLegacyReceipt?.id, 'Linking a legacy receipt should assign it a real ID');
  const oldShares = linkedExisting.staff_loans.flatMap(loan => loan.repayments).filter(r => r.inflow_id === linkedLegacyReceipt.id);
  assert.strictEqual(oldShares.reduce((sum, item) => sum + item.amount, 0), 200, 'Existing receipt should have linked allocations summing to its original amount');
  assert.throws(() => storage.addLoanRepaymentInflow('October 2026', {
    description: 'Too much', amount: 999999, type: 'Cash', category: 'Staff Loan Repayment', date: '2026-10-13'
  }, 'test borrower'), /exceeds .* outstanding loan balance/);

  const splitAllocation = linkedExisting.staff_loans.flatMap(loan => loan.repayments).find(r => r.inflow_id === receipt.id);
  const reverted = storage.deleteLoanRepayment(first.id, linkedFirst.repayments.at(-1).id);
  assert.strictEqual(reverted.staff_loans.find(loan => loan.id === first.id).status, 'Active', 'Reversal should reopen a settled loan');
  assert.strictEqual(reverted.staff_loans.find(loan => loan.id === second.id).repayments.some(r => r.inflow_id === receipt.id), false, 'Reversing one allocation must remove all shares of that receipt');
  const afterRevert = reverted.maintenance_statements.find(s => s.sheet_name === 'October 2026');
  assert.strictEqual(afterRevert.inflows.some(i => i.id === receipt.id), false, 'Full split receipt should be removed on group reversal');
  assert.strictEqual(afterRevert.cash_balance, afterDisbursalCash, 'The split receipt balance should be reversed exactly once');
  assert(splitAllocation, 'The linked existing receipt should retain its split-allocation provenance before reversal');
  assert.strictEqual(afterRevert.cash_balance - beforeCash, -5000, 'Ordinary loan disbursals remain reflected in account balances');
});

// 21. PAYROLL SALARY DEDUCTIONS AS NON-CASH STAFF LOAN RECOVERIES
runTest('Gross salary with a payroll loan deduction reduces only the net Cash/Bank payout and loan balance', () => {
  const initial = storage.getApartmentData();
  const initialCash = computeDynamicStatementBalances(initial.maintenance_statements.find(s => s.sheet_name === 'October 2026')).closingCash;
  const withLoan = storage.addStaffLoan({
    borrower_name: 'Payroll Test Staff', designation: 'Staff', principal_amount: 5000,
    disbursed_channel: 'Cash', disbursed_date: '2026-10-05', disbursed_month_sheet: 'October 2026', notes: ''
  });
  const loan = withLoan.staff_loans.find(item => item.borrower_name === 'Payroll Test Staff');
  const afterLoan = withLoan.maintenance_statements.find(s => s.sheet_name === 'October 2026');
  const beforeSalary = computeDynamicStatementBalances(afterLoan);
  const withSalary = storage.addExpense('October 2026', {
    description: 'October salary - Payroll Test Staff', amount: 15000,
    category: 'Staff Salary', type: 'Bank', status: 'Paid', date: '2026-10-25',
    salary_loan_deduction: 2000, salary_loan_borrower: 'Payroll Test Staff'
  });
  const statement = withSalary.maintenance_statements.find(s => s.sheet_name === 'October 2026');
  const afterSalary = computeDynamicStatementBalances(statement);
  const savedExpense = statement.expenses.find(item => item.description === 'October salary - Payroll Test Staff');
  const savedLoan = withSalary.staff_loans.find(item => item.id === loan.id);
  const payrollRepayment = savedLoan.repayments.find(item => item.salary_expense_id === savedExpense.id);

  assert.strictEqual(savedExpense.amount, 15000, 'Expense report must retain gross salary');
  assert.strictEqual(savedExpense.salary_loan_deduction, 2000, 'Salary expense must itemize the loan deduction');
  assert.strictEqual(afterSalary.closingCash, initialCash - 5000, 'Payroll deduction must not change the Cash balance');
  assert.strictEqual(afterSalary.closingBank, beforeSalary.closingBank - 13000, 'Bank nets to gross salary less the recovered loan amount');
  assert.strictEqual(afterSalary.totalPaidExpenses - beforeSalary.totalPaidExpenses, 15000, 'Expenses report the gross salary');
  assert.strictEqual(Math.round(afterSalary.totalBankInflows - beforeSalary.totalBankInflows), 2000, 'Payroll recovery shows as a matching bank inflow');
  assert.strictEqual(afterSalary.salaryRecoveryRows.length, 1, 'One payroll recovery row is derived for the UI');
  assert.strictEqual(afterSalary.salaryRecoveryRows[0].channel, 'Bank');
  assert.strictEqual(savedLoan.principal_amount - savedLoan.repayments.reduce((sum, item) => sum + item.amount, 0), 3000, 'Loan balance should fall by the salary deduction');
  assert.strictEqual(payrollRepayment.method, 'salary_deduction');
  assert.strictEqual(payrollRepayment.inflow_id, undefined, 'Salary deduction must not create a Cash/Bank receipt');
  assert.strictEqual(statement.inflows.some(item => item.category === 'Staff Loan Repayment'), false, 'No cash inflow should be added for the set-off');
});

runTest('Salary loan deductions also reduce Cash correctly when net salary is paid in Cash', () => {
  const withLoan = storage.addStaffLoan({
    borrower_name: 'Payroll Cash Test', designation: 'Staff', principal_amount: 2000,
    disbursed_channel: 'Bank', disbursed_date: '2026-10-07', disbursed_month_sheet: 'October 2026', notes: ''
  });
  const loan = withLoan.staff_loans.find(item => item.borrower_name === 'Payroll Cash Test');
  const beforeSalary = computeDynamicStatementBalances(withLoan.maintenance_statements.find(s => s.sheet_name === 'October 2026'));
  const data = storage.addExpense('October 2026', {
    description: 'Salary - Payroll Cash Test', amount: 8000, category: 'Staff Salary', type: 'Cash',
    status: 'Paid', date: '2026-10-22', salary_loan_deduction: 1000, salary_loan_borrower: loan.borrower_name
  });
  const statement = data.maintenance_statements.find(s => s.sheet_name === 'October 2026');
  const afterSalary = computeDynamicStatementBalances(statement);
  assert.strictEqual(afterSalary.closingCash, beforeSalary.closingCash - 7000, 'Cash nets to gross salary less the recovered loan amount');
  assert.strictEqual(afterSalary.closingBank, beforeSalary.closingBank, 'Bank should remain unchanged');
  assert.strictEqual(Math.round(afterSalary.totalCashReceived - beforeSalary.totalCashReceived), 1000, 'Payroll recovery appears in Cash receipts');
  assert.strictEqual(afterSalary.totalPaidExpenses - beforeSalary.totalPaidExpenses, 8000, 'Expenses stay at gross salary');
  assert.strictEqual(afterSalary.salaryRecoveryRows[0].amount, 1000);
  assert.strictEqual(statement.inflows.length, 0, 'The recovery is derived, not stored as an inflow record');
  assert.strictEqual(data.staff_loans.find(item => item.id === loan.id).principal_amount - data.staff_loans.find(item => item.id === loan.id).repayments.reduce((sum, item) => sum + item.amount, 0), 1000);
});

runTest('Payroll deductions allocate oldest-first and edit/reversal/deletion restore loan and account balances atomically', () => {
  let data = storage.getApartmentData();
  const first = storage.addStaffLoan({
    borrower_name: 'Payroll Split Test', designation: 'Staff', principal_amount: 2000,
    disbursed_channel: 'Cash', disbursed_date: '2026-10-03', disbursed_month_sheet: 'October 2026', notes: ''
  }).staff_loans.find(item => item.borrower_name === 'Payroll Split Test');
  const withSecond = storage.addStaffLoan({
    borrower_name: 'Payroll Split Test', designation: 'Staff', principal_amount: 3000,
    disbursed_channel: 'Cash', disbursed_date: '2026-10-08', disbursed_month_sheet: 'October 2026', notes: ''
  });
  const second = withSecond.staff_loans.filter(item => item.borrower_name === 'Payroll Split Test').find(item => item.id !== first.id);
  const bankAfterLoans = computeDynamicStatementBalances(withSecond.maintenance_statements.find(s => s.sheet_name === 'October 2026')).closingBank;
  data = storage.addExpense('October 2026', {
    description: 'Salary - Payroll Split Test', amount: 20000, category: 'Staff Salary', type: 'Bank',
    status: 'Paid', date: '2026-10-26', salary_loan_deduction: 2500, salary_loan_borrower: 'Payroll Split Test'
  });
  let savedFirst = data.staff_loans.find(item => item.id === first.id);
  let savedSecond = data.staff_loans.find(item => item.id === second.id);
  assert.strictEqual(savedFirst.repayments.at(-1).amount, 2000, 'Oldest loan should be repaid first');
  assert.strictEqual(savedSecond.repayments.at(-1).amount, 500, 'Remainder should be allocated to the next loan');
  const salary = data.maintenance_statements.find(s => s.sheet_name === 'October 2026').expenses.find(item => item.description === 'Salary - Payroll Split Test');
  const bankAfterPayroll = computeDynamicStatementBalances(data.maintenance_statements.find(s => s.sheet_name === 'October 2026')).closingBank;
  assert.strictEqual(bankAfterPayroll, bankAfterLoans - 17500, 'Net salary should be paid once');
  assert.throws(() => storage.updateExpense('October 2026', salary.id, {
    ...salary, amount: 1000, salary_loan_deduction: 2500, salary_loan_borrower: 'Payroll Split Test'
  }), /greater than the gross salary/i);
  const afterFailedEdit = storage.getApartmentData();
  assert.strictEqual(afterFailedEdit.maintenance_statements.find(s => s.sheet_name === 'October 2026').expenses.find(item => item.id === salary.id).salary_loan_deduction, 2500, 'Failed edit must preserve the original salary recovery');
  assert.strictEqual(computeDynamicStatementBalances(afterFailedEdit.maintenance_statements.find(s => s.sheet_name === 'October 2026')).closingBank, bankAfterPayroll, 'Failed edit must preserve the account balance');

  data = storage.updateExpense('October 2026', salary.id, {
    ...salary, amount: 21000, salary_loan_deduction: 1000, salary_loan_borrower: 'Payroll Split Test'
  });
  savedFirst = data.staff_loans.find(item => item.id === first.id);
  savedSecond = data.staff_loans.find(item => item.id === second.id);
  assert.strictEqual(savedFirst.repayments.reduce((sum, item) => sum + item.amount, 0), 1000, 'Editing should replace, not duplicate, old allocation');
  assert.strictEqual(savedSecond.repayments.length, 0, 'Old split share should be removed');
  const editedStatement = data.maintenance_statements.find(s => s.sheet_name === 'October 2026');
  assert(Math.abs(computeDynamicStatementBalances(editedStatement).closingBank - (bankAfterLoans - 20000)) < 0.01, 'Edited salary should use updated net payout');

  const payrollShare = savedFirst.repayments.find(item => item.salary_expense_id === salary.id);
  data = storage.deleteLoanRepayment(first.id, payrollShare.id);
  const afterRevert = data.maintenance_statements.find(s => s.sheet_name === 'October 2026');
  assert.strictEqual(afterRevert.expenses.find(item => item.id === salary.id).salary_loan_deduction, undefined, 'Reverting via loan history should clear the deduction');
  assert(Math.abs(computeDynamicStatementBalances(afterRevert).closingBank - (bankAfterLoans - 21000)) < 0.01, 'Reverting set-off should account for gross salary payout');
  assert.strictEqual(data.staff_loans.find(item => item.id === first.id).repayments.length, 0, 'Loan history should be restored');

  data = storage.deleteExpense('October 2026', salary.id);
  const afterDelete = data.maintenance_statements.find(s => s.sheet_name === 'October 2026');
  assert.strictEqual(computeDynamicStatementBalances(afterDelete).closingBank, bankAfterLoans, 'Deleting salary should restore its full recorded payout');
});

runTest('Payroll salary deductions reject invalid gross, outstanding, category, status, and closed-cycle inputs without persisting', () => {
  const withLoan = storage.addStaffLoan({
    borrower_name: 'Payroll Validation Test', designation: 'Staff', principal_amount: 500,
    disbursed_channel: 'Cash', disbursed_date: '2026-10-06', disbursed_month_sheet: 'October 2026', notes: ''
  });
  const loan = withLoan.staff_loans.find(item => item.borrower_name === 'Payroll Validation Test');
  const before = computeDynamicStatementBalances(withLoan.maintenance_statements.find(s => s.sheet_name === 'October 2026'));
  const base = { description: 'Salary - Payroll Validation Test', category: 'Staff Salary', type: 'Cash', status: 'Paid', date: '2026-10-20', salary_loan_borrower: loan.borrower_name };
  assert.throws(() => storage.addExpense('October 2026', { ...base, amount: 1000, salary_loan_deduction: 1200 }), /greater than the gross salary/i);
  assert.throws(() => storage.addExpense('October 2026', { ...base, amount: 2000, salary_loan_deduction: 600 }), /exceeds .* outstanding loan balance/i);
  assert.throws(() => storage.addExpense('October 2026', { ...base, amount: 1000, category: 'Maintenance & Repairs', salary_loan_deduction: 100 }), /only .*salary expense/i);
  assert.throws(() => storage.addExpense('October 2026', { ...base, amount: 1000, status: 'Billed', salary_loan_deduction: 100 }), /only when the net salary is paid/i);
  assert.throws(() => storage.addExpense('November 2026', { ...base, amount: 1000, salary_loan_deduction: 100 }), /requires explicit cycle initialization|not open|open cycle/i);
  const after = storage.getApartmentData();
  const afterStatement = after.maintenance_statements.find(s => s.sheet_name === 'October 2026');
  assert.strictEqual(afterStatement.expenses.some(item => item.description === base.description), false, 'Rejected salary records must not persist');
  assert.strictEqual(computeDynamicStatementBalances(afterStatement).closingCash, before.closingCash, 'Rejected salary records must not alter Cash');
  assert.strictEqual(after.staff_loans.find(item => item.id === loan.id).repayments.length, 0, 'Rejected salary records must not alter loan history');
});

// 24. FLAT OVERPAYMENT & SIGNED ADVANCE (+/-) ROLLOVER DEDUCTION
runTest('Flat overpayment records signed advance credit and automatically reduces subsequent month total payable', () => {
  const data = storage.getApartmentData();
  const octMaint = data.maintenance_statements.find(s => s.sheet_name === 'October 2026');
  const f102 = octMaint.flats.find(f => f.flat === 102);
  const octBill = f102.actual; // e.g. 3161
  const payAmount = Math.round((octBill + 1000) * 100) / 100;

  // 1. Flat 102 overpays by exactly 1,000 extra via Online (e.g. paying bill + 1000)
  storage.recordFlatPayment('October 2026', 102, payAmount, 'Online', 'Paid bill plus 1000 advance', '2026-10-12');

  const afterPay = storage.getApartmentData();
  const octMaintAfter = afterPay.maintenance_statements.find(s => s.sheet_name === 'October 2026');
  const f102After = octMaintAfter.flats.find(f => f.flat === 102);

  assert.strictEqual(f102After.paid, payAmount);
  assert.strictEqual(f102After.pending, -1000, 'Pending must be signed negative (-1000) representing advance credit');
  assert.strictEqual(f102After.status, 'Advance', 'Status must be Advance');

  // 2. Cascade / Rollover into subsequent month (e.g. November 2026)
  // Ensure water statement is explicitly saved before closing
  const octWater = afterPay.water_statements.find(s => s.sheet_name === 'October 2026');
  storage.saveWaterStatement(octWater);

  // Close October with note and roll over into November
  const withClosed = storage.closeCycle('October 2026', 'Closed to verify advance rollover');
  const novMaint = withClosed.maintenance_statements.find(s => s.sheet_name === 'November 2026');
  const novWater = withClosed.water_statements.find(s => s.sheet_name === 'November 2026');

  assert(novMaint, 'November maintenance statement must exist');
  assert(novWater, 'November water statement must exist');

  const f102Nov = novMaint.flats.find(f => f.flat === 102);
  const f102NovWater = novWater.flats.find(f => f.flat === 102);

  assert.strictEqual(f102Nov.previous_pending, -1000, 'November carried-forward arrears must be -1000');
  assert.strictEqual(f102NovWater.pending_amount, -1000, 'November water statement pending_amount must be -1000');
  assert.strictEqual(f102Nov.total_payable, Math.round((f102Nov.actual + (-1000)) * 100) / 100, 'November total payable must be reduced by 1000 advance');
});

// 25. OVERPAYMENT ADVANCE MUST SURVIVE WATER-EXPENSE RE-SYNCHRONISATION
runTest('Overpaid flats keep a signed advance credit (never clamped to zero) when water bills are recalculated', () => {
  const data = storage.getApartmentData();
  const oct = data.maintenance_statements.find(s => s.sheet_name === 'October 2026');
  const flat = oct.flats.find(f => f.flat === 103);
  const overpay = Math.round((flat.actual + 5000) * 100) / 100;
  storage.recordFlatPayment('October 2026', 103, overpay, 'Online', 'Big advance payment', '2026-10-10');

  // Editing a tanker/electricity expense recalculates every flat's water bill and re-syncs pending dues.
  storage.updateExpense('October 2026', oct.expenses.find(e => /electric/i.test(e.category || e.description)).id, {
    ...oct.expenses.find(e => /electric/i.test(e.category || e.description)),
    amount: oct.expenses.find(e => /electric/i.test(e.category || e.description)).amount + 100
  });

  const after = storage.getApartmentData();
  const afterOct = after.maintenance_statements.find(s => s.sheet_name === 'October 2026');
  const afterFlat = afterOct.flats.find(f => f.flat === 103);
  const payable = afterFlat.total_payable;

  assert.strictEqual(afterFlat.pending, Math.round((payable - afterFlat.paid) * 100) / 100, 'Pending must equal total payable less payments');
  assert(afterFlat.pending < -1, 'An overpaid flat must keep a negative (advance) pending');
  assert.strictEqual(afterFlat.status, 'Advance', 'Status must be Advance');
  assert(afterFlat.paid > payable, 'The overpayment itself must be preserved');
});

// 26. CLOSING RECONCILES A STALE RECORDED BALANCE FROM THE LEDGER AND ROLLS IT FORWARD
runTest('Closing a cycle reconciles the stored balance mirror to the ledger and opens the next month on the real balance', () => {
  const data = storage.getApartmentData();
  const oct = data.maintenance_statements.find(s => s.sheet_name === 'October 2026');
  const expected = computeDynamicStatementBalances(oct);

  // Simulate a drifted stored mirror (legacy writes left it behind the transaction ledger).
  oct.cash_balance = 1;
  oct.bank_balance = 2;
  oct.cash_total_in = 3;
  oct.bank_total_out = -4;
  store.set('rockcliff_apartment_data_v10', JSON.stringify(data));

  const water = data.water_statements.find(s => s.sheet_name === 'October 2026');
  storage.saveWaterStatement(water);

  assert.throws(() => storage.closeCycle('October 2026', ''), /reconciliation needs review/i, 'A stale mirror must still require an explanatory close note');

  const closed = storage.closeCycle('October 2026', 'Reconciled stored mirror to the transaction ledger');
  const octMaint = closed.maintenance_statements.find(s => s.sheet_name === 'October 2026');
  const novMaint = closed.maintenance_statements.find(s => s.sheet_name === 'November 2026');
  const cycle = closed.cycles['October 2026'];

  assert.strictEqual(octMaint.cash_balance, expected.closingCash, 'Stored cash mirror must be reconciled to the ledger at close');
  assert.strictEqual(octMaint.bank_balance, expected.closingBank, 'Stored bank mirror must be reconciled to the ledger at close');
  assert.strictEqual(cycle.closed_cash_balance, expected.closingCash);
  assert.strictEqual(cycle.closed_bank_balance, expected.closingBank);
  assert.strictEqual(novMaint.cash_opening, expected.closingCash, 'Next cycle must open on the ledger cash balance');
  assert.strictEqual(novMaint.bank_opening, expected.closingBank, 'Next cycle must open on the ledger bank balance');
});

// 27. FIRST-RUN SEED MUST NEVER OVERWRITE THE SERVER LEDGER
runTest('A first run on empty browser storage never pushes the bundled seed to /api/data', () => {
  const originalWindow = globalThis.window;
  const originalFetch = globalThis.fetch;
  let posted = false;
  globalThis.window = { dispatchEvent: () => {}, location: { origin: 'http://127.0.0.1:8080' } };
  globalThis.fetch = () => { posted = true; return Promise.resolve({ ok: true, json: async () => ({}) }); };
  try {
    const fresh = storage.getApartmentData();
    assert(Array.isArray(fresh.maintenance_statements) && fresh.maintenance_statements.length > 0, 'Seed must still render offline');
  } finally {
    globalThis.window = originalWindow;
    globalThis.fetch = originalFetch;
  }
  assert.strictEqual(posted, false, 'The bundled seed must never be POSTed to /api/data');
});

// 28. MANUAL ARREARS ENTRY
runTest('Manual arrears update payable, pending, status, water pending and dues list without touching Cash/Bank', () => {
  const before = storage.getApartmentData();
  const beforeOct = before.maintenance_statements.find(s => s.sheet_name === 'October 2026');
  const beforeDyn = computeDynamicStatementBalances(beforeOct);
  const target = beforeOct.flats.find(f => f.flat === 101);

  const data = storage.setFlatArrears('October 2026', 101, 500, 'Old register dues carried forward');
  const oct = data.maintenance_statements.find(s => s.sheet_name === 'October 2026');
  const flat = oct.flats.find(f => f.flat === 101);
  const water = data.water_statements.find(s => s.sheet_name === 'October 2026').flats.find(f => f.flat === 101);
  const dyn = computeDynamicStatementBalances(oct);

  assert.strictEqual(flat.previous_pending, 500, 'Arrears must be stored');
  assert.strictEqual(flat.total_payable, Math.round((target.actual + 500) * 100) / 100, 'Total payable must include arrears');
  assert.strictEqual(flat.pending, Math.round((flat.total_payable - flat.paid) * 100) / 100, 'Pending must reconcile');
  assert.strictEqual(water.pending_amount, 500, 'Water statement pending amount must follow');
  assert.strictEqual(dyn.closingCash, beforeDyn.closingCash, 'Arrears must not move Cash');
  assert.strictEqual(dyn.closingBank, beforeDyn.closingBank, 'Arrears must not move Bank');
  if (flat.pending > 1) {
    assert(oct.dues_list.some(item => item.item === 'Flat 101'), 'Dues list must include the flat');
  }
  const audit = data.cycle_audit.filter(event => event.action === 'arrears.updated');
  assert.strictEqual(audit.length, 1, 'Arrears change must be audited');
  assert.strictEqual(audit[0].record_id, '101');
});

runTest('Negative manual arrears record an advance credit and zero clears the balance', () => {
  const seedOct = storage.getApartmentData().maintenance_statements.find(s => s.sheet_name === 'October 2026');
  const target = seedOct.flats.find(f => f.flat === 102);
  storage.recordFlatPayment('October 2026', 102, target.actual, 'Online', 'Paid in full before advance entry', '2026-10-10');

  let data = storage.setFlatArrears('October 2026', 102, -300, 'Advance brought in from old books');
  const oct = () => data.maintenance_statements.find(s => s.sheet_name === 'October 2026');
  let flat = oct().flats.find(f => f.flat === 102);
  assert.strictEqual(flat.previous_pending, -300);
  assert(flat.pending < -1, 'A negative previous pending must produce an advance');
  assert.strictEqual(flat.status, 'Advance');

  data = storage.setFlatArrears('October 2026', 102, 0, 'Cleared');
  flat = oct().flats.find(f => f.flat === 102);
  assert.strictEqual(flat.previous_pending, 0);
  assert.strictEqual(flat.pending, Math.round((flat.total_payable - flat.paid) * 100) / 100);
  assert.strictEqual(flat.status, 'Paid');
});

runTest('Manual arrears are rejected outside the open cycle and for unknown flats', () => {
  assert.throws(() => storage.setFlatArrears('November 2026', 101, 100, 'x'), /requires explicit cycle initialization|not open|closed/i);
  assert.throws(() => storage.setFlatArrears('October 2026', 999, 100, 'x'), /not present/i);
  assert.throws(() => storage.setFlatArrears('October 2026', 101, Number.NaN, 'x'), /finite number/i);
});

runTest('Manual arrears carry into the next month through rollover', () => {
  const withArrears = storage.setFlatArrears('October 2026', 103, 750, 'Migrated arrears');
  const octWater = withArrears.water_statements.find(s => s.sheet_name === 'October 2026');
  storage.saveWaterStatement(octWater);
  const octFlat = storage.getApartmentData().maintenance_statements.find(s => s.sheet_name === 'October 2026').flats.find(f => f.flat === 103);
  const closed = storage.closeCycle('October 2026', 'Closed after adding migrated arrears');
  const novFlat = closed.maintenance_statements.find(s => s.sheet_name === 'November 2026').flats.find(f => f.flat === 103);
  const novWaterFlat = closed.water_statements.find(s => s.sheet_name === 'November 2026').flats.find(f => f.flat === 103);
  assert.strictEqual(octFlat.previous_pending, 750);
  assert.strictEqual(novFlat.previous_pending, octFlat.pending, 'Rollover must carry the outstanding balance');
  assert.strictEqual(novWaterFlat.pending_amount, octFlat.pending, 'Water statement must carry the same arrears');
});

// 29. COLLECTIONS ROUND-UP AND ENTRY DATE DEFAULTS
runTest('formatINRCeil rounds whole rupees upward and keeps negatives and zero sane', () => {
  assert.strictEqual(formatINRCeil(91131.23), '₹91,132');
  assert.strictEqual(formatINRCeil(2685.91), '₹2,686');
  assert.strictEqual(formatINRCeil(2686), '₹2,686');
  assert.strictEqual(formatINRCeil(0), '₹0');
  assert.strictEqual(formatINRCeil(-0.4), '₹0');
  assert.strictEqual(formatINRCeil(-100.2), '₹-100');
  assert.strictEqual(formatINRCeil(undefined), '₹0');
  assert.strictEqual(formatINRCeil(Number.NaN), '₹0');
});

runTest('Entry dates default to today inside the open cycle and clamp to its edges otherwise', () => {
  const now = new Date();
  const monthNames = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];
  const currentLabel = `${monthNames[now.getMonth()]} ${now.getFullYear()}`;

  const inside = entryDateForCycle(currentLabel);
  assert.strictEqual(inside.date, todayISODate(), 'Inside the current month the date must be today');
  assert.strictEqual(inside.clamped, false);

  const past = entryDateForCycle('March 2024');
  assert.strictEqual(past.date, '2024-03-31', 'A past cycle clamps to its last day');
  assert.strictEqual(past.clamped, true);

  const future = entryDateForCycle('January 2030');
  assert.strictEqual(future.date, '2030-01-01', 'A future cycle clamps to its first day');
  assert.strictEqual(future.clamped, true);

  const bounds = cycleDateBounds('February 2026');
  assert.strictEqual(bounds.first, '2026-02-01');
  assert.strictEqual(bounds.last, '2026-02-28', 'February must end on the 28th');
});

// 30. FIXED DEPOSITS
runTest('Creating an FD moves money out of Bank without recording an expense', () => {
  const before = storage.getApartmentData();
  const octBefore = before.maintenance_statements.find(s => s.sheet_name === 'October 2026');
  const dynBefore = computeDynamicStatementBalances(octBefore);
  const expenseCount = octBefore.expenses.length;

  const data = storage.addFixedDeposit('October 2026', {
    institution: 'ICICI Bank', fd_number: 'FD-001', principal_amount: 25000,
    interest_rate: 7.1, start_date: '2026-10-05', maturity_date: '2027-10-05', payout_mode: 'Cumulative'
  });
  const oct = data.maintenance_statements.find(s => s.sheet_name === 'October 2026');
  const dyn = computeDynamicStatementBalances(oct);
  const portfolio = computeFdPortfolio(data);

  assert.strictEqual(data.fixed_deposits.length, 1, 'FD register must hold the deposit');
  assert.strictEqual(oct.expenses.length, expenseCount, 'FD must not create an expense');
  assert(Math.abs(dyn.closingBank - (dynBefore.closingBank - 25000)) < 0.01, 'Bank must fall by the principal');
  assert.strictEqual(dyn.closingCash, dynBefore.closingCash, 'Cash must be untouched');
  assert.strictEqual(dyn.totalBankInflows, dynBefore.totalBankInflows, 'FD deposit is not an inflow');
  assert.strictEqual(dyn.totalPaidExpenses, dynBefore.totalPaidExpenses, 'FD deposit is not an expense');
  assert.strictEqual(portfolio.fdHeld, 25000, 'Portfolio must show the principal held');
  assert.strictEqual(data.cycle_audit.filter(e => e.action === 'fd.created').length, 1, 'Creation must be audited');
});

runTest('FD interest credits the bank and full redemption closes the deposit', () => {
  let data = storage.addFixedDeposit('October 2026', {
    institution: 'HDFC Bank', principal_amount: 10000, interest_rate: 7,
    start_date: '2026-10-02', maturity_date: '2027-10-02'
  });
  const fd = data.fixed_deposits[0];
  const bankAfterDeposit = computeDynamicStatementBalances(data.maintenance_statements.find(s => s.sheet_name === 'October 2026')).closingBank;

  data = storage.recordFdInterest('October 2026', fd.id, 175, '2026-10-20', 'Quarterly credit');
  let oct = data.maintenance_statements.find(s => s.sheet_name === 'October 2026');
  let dyn = computeDynamicStatementBalances(oct);
  assert.strictEqual(dyn.closingBank, bankAfterDeposit + 175, 'Interest must credit the bank');
  assert.strictEqual(dyn.fdInterestCredited, 175);
  assert.strictEqual(dyn.totalBankInflows, computeDynamicStatementBalances(oct).bankFlatCollections, 'Interest must not be counted as collections');
  assert.strictEqual(computeFdPortfolio(data).interestEarned, 175);

  data = storage.redeemFixedDeposit('October 2026', fd.id, 10000, '2026-10-25', 'maturity', 'Principal back');
  oct = data.maintenance_statements.find(s => s.sheet_name === 'October 2026');
  dyn = computeDynamicStatementBalances(oct);
  assert.strictEqual(dyn.closingBank, bankAfterDeposit + 175 + 10000, 'Redemption must credit the bank');
  assert.strictEqual(data.fixed_deposits[0].status, 'Closed', 'Fully redeemed FD must close');
  assert.strictEqual(computeFdPortfolio(data).fdHeld, 0, 'Nothing remains held');
});

runTest('Partial FD redemption keeps the deposit active and over-redemption is rejected', () => {
  let data = storage.addFixedDeposit('October 2026', {
    institution: 'SBI', principal_amount: 20000, interest_rate: 6.8,
    start_date: '2026-10-03', maturity_date: '2027-10-03'
  });
  const fd = data.fixed_deposits[0];
  assert.throws(() => storage.redeemFixedDeposit('October 2026', fd.id, 20001, '2026-10-10'), /exceeds the amount held/i);
  data = storage.redeemFixedDeposit('October 2026', fd.id, 5000, '2026-10-10', 'premature');
  assert.strictEqual(data.fixed_deposits[0].status, 'Active');
  assert.strictEqual(computeFdPortfolio(data).fdHeld, 15000);
});

runTest('FDs are rejected outside the open cycle, above the bank balance, and on closed deposits', () => {
  assert.throws(() => storage.addFixedDeposit('November 2026', {
    institution: 'ICICI', principal_amount: 1000, start_date: '2026-11-02', maturity_date: '2027-11-02'
  }), /requires explicit cycle initialization|not open|closed/i);
  assert.throws(() => storage.addFixedDeposit('October 2026', {
    institution: 'ICICI', principal_amount: 99999999, start_date: '2026-10-02', maturity_date: '2027-10-02'
  }), /exceeds the available bank balance/i);
  assert.throws(() => storage.addFixedDeposit('October 2026', {
    institution: 'ICICI', principal_amount: 1000, start_date: '2026-10-02', maturity_date: '2026-09-02'
  }), /maturity date cannot be before/i);

  let data = storage.addFixedDeposit('October 2026', {
    institution: 'Axis', principal_amount: 1000, interest_rate: 7,
    start_date: '2026-10-04', maturity_date: '2027-10-04'
  });
  const fd = data.fixed_deposits[0];
  data = storage.redeemFixedDeposit('October 2026', fd.id, 1000, '2026-10-09');
  assert.strictEqual(data.fixed_deposits[0].status, 'Closed');
  assert.throws(() => storage.recordFdInterest('October 2026', fd.id, 50, '2026-10-10'), /active FD/i);
});

runTest('Closing a cycle reconciles the bank balance with FD movements and rolls it forward', () => {
  const data = storage.addFixedDeposit('October 2026', {
    institution: 'ICICI', principal_amount: 12000, interest_rate: 7,
    start_date: '2026-10-06', maturity_date: '2027-10-06'
  });
  const oct = data.maintenance_statements.find(s => s.sheet_name === 'October 2026');
  const expected = computeDynamicStatementBalances(oct);
  storage.saveWaterStatement(data.water_statements.find(s => s.sheet_name === 'October 2026'));

  const closed = storage.closeCycle('October 2026', 'Closed with an FD recorded');
  const nov = closed.maintenance_statements.find(s => s.sheet_name === 'November 2026');
  assert.strictEqual(closed.cycles['October 2026'].closed_bank_balance, expected.closingBank, 'Cycle must close on the FD-adjusted bank balance');
  assert.strictEqual(nov.bank_opening, expected.closingBank, 'Next month must open on the FD-adjusted bank balance');
  assert.strictEqual(computeFdPortfolio(closed).fdHeld, 12000, 'FD must survive the rollover');
});

// 31. FD REPORTING AS OF A MONTH
runTest('Active FDs are reported as of each month and survive until redemption', () => {
  const fd = {
    id: 'fd-1', institution: 'ICICI Bank', fd_number: 'FD-1', principal_amount: 10000, interest_rate: 7,
    start_date: '2026-10-05', maturity_date: '2027-10-05', status: 'Closed', created_month_sheet: 'October 2026'
  };
  const laterFd = {
    id: 'fd-2', institution: 'HDFC Bank', principal_amount: 5000, interest_rate: 6.5,
    start_date: '2026-11-10', maturity_date: '2027-11-10', status: 'Active', created_month_sheet: 'November 2026'
  };
  const statements = [
    { sheet_name: 'October 2026', fd_movements: [{ id: 'm1', fd_id: 'fd-1', type: 'deposit', amount: 10000, date: '2026-10-05' }] },
    { sheet_name: 'November 2026', fd_movements: [
      { id: 'm2', fd_id: 'fd-1', type: 'interest', amount: 100, date: '2026-11-05' },
      { id: 'm3', fd_id: 'fd-2', type: 'deposit', amount: 5000, date: '2026-11-10' }
    ] },
    { sheet_name: 'December 2026', fd_movements: [{ id: 'm4', fd_id: 'fd-1', type: 'redemption', amount: 4000, date: '2026-12-05' }] },
    { sheet_name: 'January 2027', fd_movements: [{ id: 'm5', fd_id: 'fd-1', type: 'redemption', amount: 6000, date: '2027-01-05' }] }
  ];
  const data = { maintenance_statements: statements, fixed_deposits: [fd, laterFd] };

  const september = computeFdActiveAsOf(data, 'September 2026');
  assert.strictEqual(september.entries.length, 0, 'Nothing is held before the FD exists');

  const october = computeFdActiveAsOf(data, 'October 2026');
  assert.strictEqual(october.entries.length, 1);
  assert.strictEqual(october.entries[0].fd.id, 'fd-1');
  assert.strictEqual(october.totalHeld, 10000);

  const november = computeFdActiveAsOf(data, 'November 2026');
  assert.strictEqual(november.entries.length, 2, 'Both FDs are live in November');
  assert.strictEqual(november.totalHeld, 15000, 'Interest does not change held principal');

  const december = computeFdActiveAsOf(data, 'December 2026');
  const fdOne = december.entries.find(entry => entry.fd.id === 'fd-1');
  assert.strictEqual(fdOne.held, 6000, 'Partial redemption reduces December holdings only');
  assert.strictEqual(computeFdActiveAsOf(data, 'October 2026').entries[0].held, 10000, 'October stays at the original principal');

  const january = computeFdActiveAsOf(data, 'January 2027');
  assert.strictEqual(january.entries.some(entry => entry.fd.id === 'fd-1'), false, 'Fully redeemed FD drops out');
  assert.strictEqual(january.totalHeld, 5000, 'Only the other FD remains');
});

runTest('Closing a cycle rejects FD movements dated outside that cycle', () => {
  const seeded = storage.addFixedDeposit('October 2026', {
    institution: 'ICICI', principal_amount: 1000, interest_rate: 7,
    start_date: '2026-10-05', maturity_date: '2027-10-05'
  });
  const oct = seeded.maintenance_statements.find(s => s.sheet_name === 'October 2026');
  oct.fd_movements[0].date = '2026-11-05';
  store.set('rockcliff_apartment_data_v10', JSON.stringify(seeded));
  const water = seeded.water_statements.find(s => s.sheet_name === 'October 2026');
  storage.saveWaterStatement(water);
  assert.throws(() => storage.closeCycle('October 2026', 'Should fail on FD dating'), /does not belong to/i);
});

runTest('FD rows split into bank outflows and inflows without polluting collections or expenses', () => {
  const statement = {
    sheet_name: 'December 2026',
    fd_movements: [
      { id: 'm1', fd_id: 'fd-1', type: 'deposit', amount: 50000, date: '2026-12-10' },
      { id: 'm2', fd_id: 'fd-1', type: 'interest', amount: 10, date: '2026-12-12' },
      { id: 'm3', fd_id: 'fd-2', type: 'redemption', amount: 2000, date: '2026-12-15' },
      { id: 'm4', fd_id: 'fd-2', type: 'premature', amount: 500, date: '2026-12-16' }
    ]
  };
  const register = [
    { id: 'fd-1', institution: 'ICICI Bank', fd_number: 'FD 1234', principal_amount: 50000, interest_rate: 6.6, start_date: '2026-12-10', maturity_date: '2027-12-10', status: 'Active' },
    { id: 'fd-2', institution: 'Axis Bank', principal_amount: 2500, interest_rate: 7, start_date: '2026-11-01', maturity_date: '2027-11-01', status: 'Active' }
  ];

  const rows = fdRowsForStatement(statement, register);
  assert.strictEqual(rows.outflows.length, 1, 'Only the deposit is an outflow');
  assert.strictEqual(rows.outflows[0].amount, 50000);
  assert(rows.outflows[0].label.includes('ICICI Bank'), 'Outflow label names the institution');
  assert.strictEqual(rows.inflows.length, 3, 'Interest plus both redemption kinds are inflows');
  assert.strictEqual(rows.inflows.filter(row => row.kind === 'interest').length, 1);
  assert.strictEqual(rows.inflows.filter(row => row.kind === 'redemption').length, 2);
  assert.strictEqual(fdRowsForStatement({ sheet_name: 'November 2026' }, register).inflows.length, 0, 'No movements means no rows');
});

runTest('FD movements stay out of the operating expense and collection totals', () => {
  const statement = {
    sheet_name: 'December 2026',
    cash_opening: 1000,
    bank_opening: 100000,
    flats: [],
    expenses: [{ id: 'e1', description: 'Security', category: 'Security', amount: 1000, type: 'Bank', status: 'Paid' }],
    inflows: [{ id: 'i1', description: 'Donation', category: 'Donation', amount: 500, type: 'Bank', date: '2026-12-05' }],
    transfers: [],
    fd_movements: [
      { id: 'm1', fd_id: 'fd-1', type: 'deposit', amount: 50000, date: '2026-12-10' },
      { id: 'm2', fd_id: 'fd-1', type: 'interest', amount: 10, date: '2026-12-12' }
    ]
  };
  const dynamic = computeDynamicStatementBalances(statement);
  const rows = fdRowsForStatement(statement, []);

  assert.strictEqual(dynamic.totalPaidExpenses, 1000, 'FD deposit is not an operating expense');
  assert.strictEqual(dynamic.totalBankInflows, 500, 'FD interest is not a maintenance collection or inflow');
  assert.strictEqual(dynamic.fdDeposits, 50000);
  assert.strictEqual(dynamic.fdCredits, 10);
  assert.strictEqual(dynamic.closingBank, 100000 + 500 - 1000 - 50000 + 10, 'Bank math still applies the FD movement');
  assert.strictEqual(rows.inflows[0].institution, 'Fixed Deposit', 'Missing register entries fall back to a neutral label');
});

runTest('Close reconciliation matches the statement when a bill is unpaid and salary carries a deduction', () => {
  let data = storage.getApartmentData();
  storage.addExpense('October 2026', {
    description: 'Electricity (unpaid)', amount: 17189, category: 'Electricity / Power',
    type: 'Cash', status: 'Billed', date: '2026-10-01'
  });
  data = storage.addStaffLoan({
    borrower_name: 'Close Test Staff', designation: 'Staff', principal_amount: 8500,
    disbursed_channel: 'Bank', disbursed_date: '2026-10-02', disbursed_month_sheet: 'October 2026', notes: ''
  });
  data = storage.addExpense('October 2026', {
    description: 'Salary - Close Test Staff', amount: 8500, category: 'Staff Salary', type: 'Cash',
    status: 'Paid', date: '2026-10-25', salary_loan_deduction: 8500, salary_loan_borrower: 'Close Test Staff'
  });
  const october = data.maintenance_statements.find(s => s.sheet_name === 'October 2026');
  const expected = computeDynamicStatementBalances(october);
  storage.saveWaterStatement(data.water_statements.find(s => s.sheet_name === 'October 2026'));
  const closed = storage.closeCycle('October 2026', 'Seed bank mirror variance — cash reconciles exactly');
  const cycle = closed.cycles['October 2026'];
  assert(Math.abs(cycle.closed_cash_balance - expected.closingCash) < 0.01, 'Close must store the statement cash figure');
  assert(Math.abs(cycle.closed_bank_balance - expected.closingBank) < 0.01, 'Close must store the statement bank figure');

  const november = closed.maintenance_statements.find(s => s.sheet_name === 'November 2026');
  const carried = (november.expenses || []).filter(expense => expense.carried_from === 'October 2026');
  assert.strictEqual(carried.length, 1, 'The unpaid bill must be carried into the next cycle');
  assert.strictEqual(carried[0].status, 'Billed', 'A carried bill stays unpaid');
  assert.strictEqual(carried[0].amount, 17189);
  assert(Math.abs(november.cash_opening - expected.closingCash) < 0.01, 'Carrying a bill must not move cash');
  assert.strictEqual(computeDynamicStatementBalances(november).paidCashExpenses, 0, 'A carried bill is not deducted from the new cycle');

  const rolledAgain = storage.openNextCycle('October 2026');
  const novemberAgain = rolledAgain.maintenance_statements.find(s => s.sheet_name === 'November 2026');
  assert.strictEqual((novemberAgain.expenses || []).filter(expense => expense.carried_from === 'October 2026').length, 1, 'Carry-forward is idempotent');
});

runTest('waterCostInputs ignores carried bills but counts the current month\u2019s own bill', () => {
  const expenses = [
    { description: 'Electricity November', amount: 20000, category: 'Electricity / Power', status: 'Billed' },
    { description: 'Electricity (unpaid)', amount: 17189, category: 'Electricity / Power', status: 'Billed', carried_from: 'October 2026', carried_origin_id: 'exp-1' },
    { description: 'Water Tanker', amount: 45000, category: 'Water Tankers', status: 'Paid' },
    { description: 'Tanker carried', amount: 5000, category: 'Water Tankers', status: 'Billed', carried_origin_id: 'exp-2' }
  ];
  const totals = waterCostInputs(expenses);
  assert.strictEqual(totals.electricityTotal, 20000, 'Carried electricity must be excluded');
  assert.strictEqual(totals.tankerTotal, 45000, 'Carried tanker must be excluded');
  assert.strictEqual(isCarriedExpense(expenses[1]), true);
  assert.strictEqual(isCarriedExpense(expenses[0]), false);
});

runTest('A carried unpaid bill never enters the next cycle\u2019s water costing', () => {
  const seedWater = storage.getApartmentData().water_statements.find(s => s.sheet_name === 'October 2026');
  const octoberBillBefore = seedWater.electricity_bill;
  storage.addExpense('October 2026', {
    description: 'Electricity (unpaid)', amount: 17189, category: 'Electricity / Power',
    type: 'Bank', status: 'Billed', date: '2026-10-01'
  });
  let data = storage.getApartmentData();
  const octoberWater = data.water_statements.find(s => s.sheet_name === 'October 2026');
  assert.strictEqual(octoberWater.electricity_bill, octoberBillBefore + 17189, 'The accruing month still bills its own unpaid electricity');

  storage.saveWaterStatement(octoberWater);
  const closed = storage.closeCycle('October 2026', 'Seed bank mirror variance — cash reconciles exactly');
  const novemberWater = closed.water_statements.find(s => s.sheet_name === 'November 2026');
  assert.strictEqual(novemberWater.electricity_bill, 0, 'The carried bill must not be charged again in November');

  const withNewBill = storage.addExpense('November 2026', {
    description: 'Electricity November', amount: 20000, category: 'Electricity / Power',
    type: 'Bank', status: 'Billed', date: '2026-11-05'
  });
  let water = withNewBill.water_statements.find(s => s.sheet_name === 'November 2026');
  assert.strictEqual(water.electricity_bill, 20000, 'Only the new month\u2019s bill counts');

  const november = withNewBill.maintenance_statements.find(s => s.sheet_name === 'November 2026');
  const carried = november.expenses.find(expense => expense.carried_from === 'October 2026');
  assert(carried, 'The carried bill is present so it can be settled');

  const paid = storage.updateExpense('November 2026', carried.id, {
    ...carried, status: 'Paid', paid_date: '2026-11-10', date: '2026-11-10'
  });
  water = paid.water_statements.find(s => s.sheet_name === 'November 2026');
  assert.strictEqual(water.electricity_bill, 20000, 'Paying a carried bill must not re-enter water costing');
});

console.log(`\n--- Test Results: ${passedCount} passed, ${failedCount} failed ---\n`);
if (failedCount > 0) {
  process.exit(1);
}
