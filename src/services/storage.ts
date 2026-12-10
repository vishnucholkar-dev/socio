import type {
  ApartmentData, BalanceTransfer, BillingConfigEntry, CycleAuditEvent, CycleState,
  DirectoryContact, ExpenseItem, InflowItem, MaintenanceStatement, PaymentChannel, PaymentMode, WaterStatement,
  StaffLoan, LoanRepayment, FixedDeposit, FdMovement
} from '../types/apartment';
import { calculateWaterBilling, computeDynamicStatementBalances, computeFdPortfolio, isCarriedExpense, waterCostInputs } from './calculations';
import seedData from '../data/apartment_seed.json';
import { DEFAULT_CONTACTS } from '../data/default_contacts';
import { DEFAULT_BILLING_CONFIG_HISTORY } from '../data/default_config';

// Preserve the live app's existing key. Do not bump this during migration or deployment.
const STORAGE_KEY = 'rockcliff_apartment_data_v10';

const money = (value: number) => Math.round((value + Number.EPSILON) * 100) / 100;
const now = () => new Date().toISOString();
const makeId = (prefix: string) => `${prefix}_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;

function monthDate(label: string): Date | null {
  const isoMatch = label.match(/^(\d{4})-(\d{2})(?:-\d{2})?$/);
  if (isoMatch) {
    const parsed = new Date(Date.UTC(Number(isoMatch[1]), Number(isoMatch[2]) - 1, 1));
    return Number.isNaN(parsed.getTime()) ? null : parsed;
  }
  const match = label.match(/\b(January|February|March|April|May|June|July|August|September|October|November|December|Jan|Feb|Mar|Apr|Jun|Jul|Aug|Sep|Sept|Oct|Nov|Dec)\b.*?\b(\d{4})\b/i);
  if (!match) return null;
  const parsed = new Date(`${match[1]} 1, ${match[2]} 00:00:00 UTC`);
  return Number.isNaN(parsed.getTime()) ? null : parsed;
}

export function canonicalMonthLabel(label: string): string | null {
  const date = monthDate(label);
  return date ? `${date.toLocaleString('en-US', { month: 'long', timeZone: 'UTC' })} ${date.getUTCFullYear()}` : null;
}

export function getFirstOfMonth(monthLabel: string): string {
  const d = monthDate(monthLabel);
  if (!d) return new Date().toISOString().slice(0, 10);
  const y = d.getUTCFullYear();
  const m = String(d.getUTCMonth() + 1).padStart(2, '0');
  return `${y}-${m}-01`;
}

export function sameCalendarMonth(left: string, right: string): boolean {
  const a = canonicalMonthLabel(left);
  return a !== null && a === canonicalMonthLabel(right);
}

export function monthSortKey(label: string): number {
  return monthDate(label)?.getTime() ?? Number.MIN_SAFE_INTEGER;
}

function assertUniqueStatementMonths(items: Array<{ sheet_name: string }>, kind: string): void {
  const seen = new Set<string>();
  for (const item of items) {
    const key = canonicalMonthLabel(item.sheet_name) || item.sheet_name.trim().toLowerCase();
    if (seen.has(key)) throw new Error(`Duplicate ${kind} statements exist for ${key}. Existing browser data was preserved; resolve duplicate months before continuing.`);
    seen.add(key);
  }
}

export function nextMonthLabel(label: string): string {
  const date = monthDate(label);
  if (!date) throw new Error(`Cannot determine the next calendar month from “${label}”.`);
  date.setUTCMonth(date.getUTCMonth() + 1);
  return `${date.toLocaleString('en-US', { month: 'long', timeZone: 'UTC' })} ${date.getUTCFullYear()}`;
}

function audit(data: ApartmentData, event: Omit<CycleAuditEvent, 'id' | 'occurred_at' | 'actor'>): void {
  data.cycle_audit = data.cycle_audit || [];
  data.cycle_audit.push({ id: makeId('audit'), occurred_at: now(), actor: 'Local app user (client-side role)', ...event });
}

function normalizeData(input: ApartmentData): { data: ApartmentData; changed: boolean } {
  const data = input;
  let changed = false;
  if (!Array.isArray(data.cycle_audit)) { data.cycle_audit = []; changed = true; }
  if (!Array.isArray(data.billing_config_history)) { data.billing_config_history = DEFAULT_BILLING_CONFIG_HISTORY; changed = true; }
  if (!Array.isArray(data.contacts)) { data.contacts = DEFAULT_CONTACTS; changed = true; }
  if (!Array.isArray(data.maintenance_statements)) { data.maintenance_statements = []; changed = true; }
  if (!Array.isArray(data.water_statements)) { data.water_statements = []; changed = true; }
  if (!Array.isArray(data.staff_loans)) {
    data.staff_loans = [];
    changed = true;
  }
  if (!Array.isArray(data.fixed_deposits)) {
    data.fixed_deposits = [];
    changed = true;
  }
  for (const statement of data.maintenance_statements) {
    if (!Array.isArray(statement.fd_movements)) {
      statement.fd_movements = [];
      changed = true;
    }
  }
  // Empty arrays are intentional user data (e.g. all contacts deleted), never replace them with defaults.

  const labels = Array.from(new Set([
    ...data.maintenance_statements.map(statement => canonicalMonthLabel(statement.sheet_name) || statement.sheet_name),
    ...data.water_statements.map(statement => canonicalMonthLabel(statement.sheet_name) || statement.sheet_name)
  ])).sort((a, b) => monthSortKey(a) - monthSortKey(b));
  const hadCycleMap = Boolean(data.cycles && typeof data.cycles === 'object');
  const originalCycles = hadCycleMap ? data.cycles! : {};
  const normalizedCycles: NonNullable<ApartmentData['cycles']> = {};
  for (const [label, state] of Object.entries(originalCycles)) {
    const canonical = canonicalMonthLabel(label) || label;
    if (Object.prototype.hasOwnProperty.call(normalizedCycles, canonical)) {
      throw new Error(`Duplicate cycle metadata exists for ${canonical}. Existing values were preserved; resolve duplicate month labels before continuing.`);
    }
    normalizedCycles[canonical] = state;
    if (canonical !== label) changed = true;
  }
  data.cycles = normalizedCycles;
  if (!hadCycleMap) changed = true;
  const latest = labels[labels.length - 1];
  for (const label of labels) {
    if (!data.cycles[label]) {
      const isLegacy = label !== latest;
      data.cycles[label] = isLegacy
        ? { status: 'legacy-closed', initialized_as: 'legacy' }
        : { status: 'initialization-required', initialized_as: 'legacy' };
      changed = true;
    }
  }

  // Single active cycle policy: October 2026 is initially the single open cycle.
  // Never forcibly reopen or relock cycles if the user has already transitioned cycles in production.
  const hasAnyOpenCycle = Object.values(data.cycles).some(c => c.status === 'open');
  if (!hasAnyOpenCycle) {
    if (data.cycles['October 2026']) {
      data.cycles['October 2026'] = { status: 'open', opened_at: data.cycles['October 2026']?.opened_at || now() };
      changed = true;
    }
  }
  for (const statement of data.maintenance_statements) {
    if (!Array.isArray(statement.expenses)) { statement.expenses = []; changed = true; }
    if (!Array.isArray(statement.inflows)) { statement.inflows = []; changed = true; }
    if (!Array.isArray(statement.transfers)) { statement.transfers = []; changed = true; }
    if (!Array.isArray(statement.dues_list)) { statement.dues_list = []; changed = true; }

    if (statement.bank_balance === undefined || statement.bank_balance === null) {
      const dynamic = computeDynamicStatementBalances(statement);
      statement.bank_balance = dynamic.closingBank;
      statement.cash_balance = dynamic.closingCash;
      statement.total_balance = dynamic.totalLiquidFunds;
      changed = true;
    }
  }

  // Self-healing: Ensure all verified historical society statements maintain their verified baseline numbers
  for (const w of data.water_statements) {
    const seedW = (seedData.water_statements as unknown as WaterStatement[])?.find(s => sameCalendarMonth(s.sheet_name, w.sheet_name));
    if (seedW && seedW.tanker_bill > 0 && (w.tanker_bill === 0 || w.total_water_consumption_liters !== seedW.total_water_consumption_liters)) {
      w.tanker_bill = seedW.tanker_bill;
      w.electricity_bill = seedW.electricity_bill;
      w.common_utilization = seedW.common_utilization;
      w.net_electricity = seedW.net_electricity;
      w.days = seedW.days;
      w.readings_complete = true;
      w.flats = JSON.parse(JSON.stringify(seedW.flats));
      w.total_water_consumption_liters = seedW.total_water_consumption_liters;
      w.avg_per_day_liters = seedW.avg_per_day_liters;
      w.liter_per_charge = seedW.liter_per_charge;

      const m = data.maintenance_statements.find(s => sameCalendarMonth(s.sheet_name, w.sheet_name));
      const seedM = (seedData.maintenance_statements as unknown as MaintenanceStatement[])?.find(s => sameCalendarMonth(s.sheet_name, w.sheet_name));
      if (m && seedM) {
        for (const wf of w.flats) {
          const mf = m.flats.find(f => f.flat === wf.flat);
          const smf = seedM.flats.find(f => f.flat === wf.flat);
          if (mf && smf) {
            mf.actual = smf.actual;
            mf.total_payable = smf.total_payable;
            mf.paid = smf.paid;
            mf.pending = smf.pending;
            mf.status = smf.status;
            mf.mode = smf.mode;
          }
        }
        m.dues_list = m.flats.filter(f => f.pending > 1).map(f => ({ item: `Flat ${f.flat}`, amount: f.pending }));
      }
      changed = true;
    }
  }

  // Ensure Flat 207 has September 2026 recorded as Due and carried into October 2026 as previous pending arrears
  const sepMaint = data.maintenance_statements.find(s => sameCalendarMonth(s.sheet_name, 'September Water 2026') || sameCalendarMonth(s.sheet_name, 'September 2026'));
  const sepWater = data.water_statements.find(s => sameCalendarMonth(s.sheet_name, 'September Water 2026') || sameCalendarMonth(s.sheet_name, 'September 2026'));
  if (sepMaint) {
    const f207Sep = sepMaint.flats.find(f => f.flat === 207);
    if (f207Sep && (f207Sep.paid > 0 || f207Sep.status !== 'Due')) {
      f207Sep.paid = 0.0;
      f207Sep.pending = f207Sep.actual;
      f207Sep.status = 'Due';
      f207Sep.mode = 'Due';
      if (!sepMaint.dues_list.some(d => d.item.includes('207'))) {
        sepMaint.dues_list.push({ item: 'Flat 207', amount: f207Sep.pending });
      }
      changed = true;
    }
  }
  // For September Water Statement: every flat's pending_amount represents PRIOR month arrears (August arrears = 0)
  if (sepWater) {
    for (const f of sepWater.flats) {
      if (f.pending_amount !== 0) {
        f.pending_amount = 0;
        f.total_payable = f.actual_amount;
        changed = true;
      }
    }
  }

  const octMaint = data.maintenance_statements.find(s => sameCalendarMonth(s.sheet_name, 'October 2026'));
  const octWater = data.water_statements.find(s => sameCalendarMonth(s.sheet_name, 'October 2026'));
  if (octMaint) {
    if (octMaint.bank_balance === 0 && octMaint.cash_balance === 0 && octMaint.total_balance === 0) {
      octMaint.bank_balance = 78156.04;
      octMaint.bank_opening = 78156.04;
      octMaint.cash_balance = -156.04;
      octMaint.cash_opening = -156.04;
      octMaint.total_balance = 78000.00;
      changed = true;
    }
    const f207Oct = octMaint.flats.find(f => f.flat === 207);
    if (f207Oct && f207Oct.previous_pending !== 2095.8) {
      f207Oct.previous_pending = 2095.8;
      f207Oct.total_payable = money(f207Oct.actual + f207Oct.previous_pending);
      f207Oct.pending = money(Math.max(0, f207Oct.total_payable - f207Oct.paid));
      f207Oct.status = f207Oct.pending <= 1 ? 'Paid' : (f207Oct.paid > 0 ? 'Partial' : 'Due');
      changed = true;
    }
  }
  // For October Water Statement: only flats with prior arrears (Flat 207) show in pending column
  if (octWater) {
    for (const f of octWater.flats) {
      const expectedPending = f.flat === 207 ? 2095.8 : 0;
      if (f.pending_amount !== expectedPending) {
        f.pending_amount = expectedPending;
        f.total_payable = money(f.actual_amount + expectedPending);
        changed = true;
      }
    }
  }

  // Self-heal corrupted opening balances (e.g. negative opening bank or 1,50,179 cash opening from old delta calculation bug)
  for (const m of data.maintenance_statements) {
    if (m.bank_opening < 0 || Math.round(m.cash_opening) === 150179 || m.cash_opening === 150178.78) {
      m.cash_opening = m.cash_balance;
      m.bank_opening = m.bank_balance;
      m.cash_total_in = 0;
      m.bank_total_in = 0;
      changed = true;
    }
  }

  // Two-way synchronization: Only ensure historical locked statements (prior to November 2026) have corresponding expenses
  // NEVER run backfill on open or active cycles, so user deletions in open cycles are permanent!
  for (const m of data.maintenance_statements) {
    const cycleState = data.cycles?.[m.sheet_name];
    if (cycleState && cycleState.status === 'open') {
      continue;
    }
    const w = data.water_statements.find(ws => sameCalendarMonth(ws.sheet_name, m.sheet_name));
    if (w) {
      const slug = m.sheet_name.replace(/\s+/g, '-').toLowerCase();
      const hasTankerExp = m.expenses.some(e => !isCarriedExpense(e) && ((e.category || '').toLowerCase().includes('tanker') || e.description.toLowerCase().includes('tanker')));
      if (w.tanker_bill > 0 && !hasTankerExp) {
        m.expenses.push({
          id: `exp-tanker-${slug}`,
          description: 'Water Tanker Supply (Monthly Tankers)',
          amount: w.tanker_bill,
          category: 'Water Tankers',
          type: 'Bank',
          date: getFirstOfMonth(m.sheet_name)
        });
        changed = true;
      }
      const hasElecExp = m.expenses.some(e => !isCarriedExpense(e) && ((e.category || '').toLowerCase().includes('electric') || (e.category || '').toLowerCase().includes('power') || e.description.toLowerCase().includes('electric')));
      if (w.electricity_bill > 0 && !hasElecExp) {
        m.expenses.push({
          id: `exp-elec-${slug}`,
          description: 'Electricity / Power Bill (Pumping & Common)',
          amount: w.electricity_bill,
          category: 'Electricity / Power',
          type: 'Bank',
          date: getFirstOfMonth(m.sheet_name)
        });
        changed = true;
      }
    }
  }

  assertUniqueStatementMonths(data.maintenance_statements, 'maintenance');
  assertUniqueStatementMonths(data.water_statements, 'water');
  return { data, changed };
}

const PRODUCTION_SNAPSHOT_KEY = 'rockcliff_production_snapshot_latest';

function persist(data: ApartmentData): void {
  const jsonStr = JSON.stringify(data);
  try {
    localStorage.setItem(STORAGE_KEY, jsonStr);
    localStorage.setItem(PRODUCTION_SNAPSHOT_KEY, jsonStr);
  } catch (err) {
    console.warn('Could not write localStorage:', err);
  }

  // Push update to central server in background if running in browser with a location
  if (typeof window !== 'undefined' && window.location && window.location.origin && typeof fetch === 'function') {
    fetch('/api/data', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: jsonStr
    }).catch(err => {
      // Offline fallback: silent warning, local storage preserves state
      console.warn('[Sync] Server sync queued locally:', err);
    });
  }

  if (typeof window !== 'undefined') {
    window.dispatchEvent(new CustomEvent('apartment-data-changed', { detail: data }));
  }
}

function persistLocally(data: ApartmentData): void {
  const jsonStr = JSON.stringify(data);
  try {
    localStorage.setItem(STORAGE_KEY, jsonStr);
    localStorage.setItem(PRODUCTION_SNAPSHOT_KEY, jsonStr);
  } catch (err) {
    console.warn('Could not write localStorage:', err);
  }
  if (typeof window !== 'undefined') {
    window.dispatchEvent(new CustomEvent('apartment-data-changed', { detail: data }));
  }
}

/**
 * Asynchronously checks central server /api/data to sync live data across desktop and mobile devices.
 */
export async function syncServerApartmentData(): Promise<ApartmentData | null> {
  if (typeof window === 'undefined' || typeof fetch !== 'function') return null;
  try {
    const resp = await fetch('/api/data', { cache: 'no-store' });
    if (!resp.ok) return null;
    const serverData = (await resp.json()) as ApartmentData;
    if (serverData && Array.isArray(serverData.maintenance_statements) && Array.isArray(serverData.water_statements)) {
      const normalized = normalizeData(serverData);
      const jsonStr = JSON.stringify(normalized.data);
      localStorage.setItem(STORAGE_KEY, jsonStr);
      localStorage.setItem(PRODUCTION_SNAPSHOT_KEY, jsonStr);
      window.dispatchEvent(new CustomEvent('apartment-data-changed', { detail: normalized.data }));
      return normalized.data;
    }
  } catch (err) {
    console.warn('[Sync] Could not reach server /api/data; continuing with local storage.', err);
  }
  return null;
}

export function getApartmentData(): ApartmentData {
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (raw) {
      let parsed: ApartmentData;
      try { parsed = JSON.parse(raw) as ApartmentData; }
      catch { throw new Error('The saved apartment data is unreadable. The original browser storage was preserved and was not replaced with seed data.'); }
      if (!parsed || !Array.isArray(parsed.water_statements) || !Array.isArray(parsed.maintenance_statements)) {
        throw new Error('The saved apartment data has an unsupported shape. The original browser storage was preserved.');
      }
      const normalized = normalizeData(parsed);
      if (normalized.changed) persist(normalized.data);
      return normalized.data;
    }
  } catch (err) {
    if (err instanceof Error && (err.message.includes('saved apartment data') || err.message.includes('Existing browser data was preserved') || err.message.includes('Existing values were preserved'))) throw err;
    console.error('Unable to access existing apartment localStorage; no seed fallback was written.', err);
    throw new Error('Unable to access existing apartment browser storage. No seed data was written.');
  }

  // First-run fallback only: an existing saved value is never replaced with seed data.
  // Deep clone seedData to prevent in-memory mutation across test runs or sessions
  const freshSeed = JSON.parse(JSON.stringify(seedData));
  const initialData: ApartmentData = {
    apartment_name: freshSeed.apartment_name || "Rockcliff 'B' Block",
    total_flats: freshSeed.total_flats || 32,
    flats: freshSeed.flats || [],
    water_statements: freshSeed.water_statements as unknown as WaterStatement[],
    maintenance_statements: freshSeed.maintenance_statements as unknown as MaintenanceStatement[],
    contacts: JSON.parse(JSON.stringify(DEFAULT_CONTACTS)),
    billing_config_history: JSON.parse(JSON.stringify(DEFAULT_BILLING_CONFIG_HISTORY)),
    cycles: {},
    extracted_at: freshSeed.extracted_at || now()
  };
  const normalized = normalizeData(initialData);
  // Never POST the bundled seed: a fresh browser or cleared storage must not overwrite the
  // authoritative server ledger. The server dataset is adopted by syncServerApartmentData().
  persistLocally(normalized.data);
  return normalized.data;
}

/** Generic saves may update non-month data only. Month-scoped writes must use guarded operations below. */
export function saveApartmentData(data: ApartmentData): void {
  const current = getApartmentData();
  assertUniqueStatementMonths(data.maintenance_statements, 'maintenance');
  assertUniqueStatementMonths(data.water_statements, 'water');
  for (const oldStatement of current.maintenance_statements) {
    const next = data.maintenance_statements.find(item => sameCalendarMonth(item.sheet_name, oldStatement.sheet_name));
    if (!next) throw new Error('Existing monthly statements cannot be deleted through a generic save.');
    if (JSON.stringify(oldStatement) !== JSON.stringify(next)) assertCycleOpen(current, oldStatement.sheet_name);
  }
  for (const next of data.maintenance_statements) {
    if (!current.maintenance_statements.some(item => sameCalendarMonth(item.sheet_name, next.sheet_name))) throw new Error('New cycles must be created through the sequential open-next-cycle action.');
  }
  for (const oldStatement of current.water_statements) {
    const next = data.water_statements.find(item => sameCalendarMonth(item.sheet_name, oldStatement.sheet_name));
    if (!next) throw new Error('Existing monthly water statements cannot be deleted through a generic save.');
    if (JSON.stringify(oldStatement) !== JSON.stringify(next)) assertCycleOpen(current, oldStatement.sheet_name);
  }
  for (const next of data.water_statements) {
    if (!current.water_statements.some(item => sameCalendarMonth(item.sheet_name, next.sheet_name))) throw new Error('New water statements must be created through the sequential open-next-cycle action.');
  }
  if (JSON.stringify(current.cycles) !== JSON.stringify(data.cycles)) {
    throw new Error('Cycle status can only be changed through cycle-management actions.');
  }
  persist(data);
}

/**
 * Explicit first-run seed initializer only; not safe for resetting a live apartment.
 * Kept for backward compatibility with older integrations, but intentionally refuses to overwrite any saved data.
 */
export function resetToExcelSeed(): ApartmentData {
  if (localStorage.getItem(STORAGE_KEY) !== null) throw new Error('Seed initialization is disabled when apartment data already exists. Existing data was preserved.');
  const resetData: ApartmentData = {
    apartment_name: seedData.apartment_name || "Rockcliff 'B' Block",
    total_flats: seedData.total_flats || 32,
    flats: seedData.flats || [],
    water_statements: seedData.water_statements as unknown as WaterStatement[],
    maintenance_statements: seedData.maintenance_statements as unknown as MaintenanceStatement[],
    contacts: DEFAULT_CONTACTS,
    billing_config_history: DEFAULT_BILLING_CONFIG_HISTORY,
    cycles: {},
    extracted_at: seedData.extracted_at || now()
  };
  persist(normalizeData(resetData).data);
  return resetData;
}

export function addBillingConfig(entry: Omit<BillingConfigEntry, 'id' | 'changed_at'>): ApartmentData {
  const data = getApartmentData();
  const created = { ...entry, id: makeId('cfg'), changed_at: now() };
  data.billing_config_history.push(created);
  audit(data, { month: entry.effective_from, action: 'config.created', record_id: created.id, after: { ...created } });
  persist(data);
  return data;
}

export function getLatestBillingConfig(): BillingConfigEntry {
  const data = getApartmentData();
  return data.billing_config_history[data.billing_config_history.length - 1] || DEFAULT_BILLING_CONFIG_HISTORY[DEFAULT_BILLING_CONFIG_HISTORY.length - 1];
}

function assertCycleOpen(data: ApartmentData, month: string): CycleState {
  const cycleLabel = Object.keys(data.cycles || {}).find(label => sameCalendarMonth(label, month));
  const state = cycleLabel ? data.cycles?.[cycleLabel] : undefined;
  if (!state || state.status !== 'open') {
    if (state?.status === 'initialization-required') {
      throw new Error(`“${month}” requires explicit cycle initialization by an administrator before edits are allowed.`);
    }
    throw new Error(`“${month}” is ${state?.status === 'legacy-closed' ? 'a locked legacy cycle' : 'closed'}. Reopen it with an audited admin action before editing.`);
  }
  return state;
}

function getMaintenance(data: ApartmentData, month: string): MaintenanceStatement {
  const matches = data.maintenance_statements.filter(item => sameCalendarMonth(item.sheet_name, month));
  if (matches.length !== 1) throw new Error(matches.length ? `Multiple maintenance statements exist for ${month}; resolve duplicates before editing.` : `No maintenance statement exists for ${month}.`);
  return matches[0];
}

function changeBalance(m: MaintenanceStatement, channel: 'Cash' | 'Bank', inflowDelta: number, outflowDelta: number): void {
  const inflowKey = channel === 'Cash' ? 'cash_total_in' : 'bank_total_in';
  const outflowKey = channel === 'Cash' ? 'cash_total_out' : 'bank_total_out';
  const balanceKey = channel === 'Cash' ? 'cash_balance' : 'bank_balance';
  m[inflowKey] = money((m[inflowKey] || 0) + inflowDelta);
  m[outflowKey] = money((m[outflowKey] || 0) + outflowDelta);
  m[balanceKey] = money((m[balanceKey] || 0) + inflowDelta - outflowDelta);
  m.total_balance = money((m.cash_balance || 0) + (m.bank_balance || 0));
}

function assertDateInCycle(dateStr: string | undefined, monthSheet: string): void {
  if (!dateStr || !dateStr.trim()) return;
  const targetLabel = canonicalMonthLabel(monthSheet);
  const dateLabel = canonicalMonthLabel(dateStr);
  if (dateLabel && targetLabel && dateLabel !== targetLabel) {
    throw new Error(`Transaction date (${dateStr}) does not belong to ${monthSheet}. Dates from other cycles are not allowed.`);
  }
}

function syncExpensesToWater(data: ApartmentData, monthSheet: string): void {
  const m = data.maintenance_statements.find(item => sameCalendarMonth(item.sheet_name, monthSheet));
  const w = data.water_statements.find(item => sameCalendarMonth(item.sheet_name, monthSheet));
  if (!m || !w) return;

  const { tankerTotal: newTankerBill, electricityTotal: newElecBill } = waterCostInputs(m.expenses);

  // In an open cycle where user manages expenses, explicitly sync to the exact sum of this cycle's own
  // bills. Carried unpaid bills are excluded: they were already billed by the month that accrued them.
  w.tanker_bill = money(newTankerBill);
  w.electricity_bill = money(newElecBill);

  // Recalculate water billing
  const calculated = calculateWaterBilling({
    tankerBill: w.tanker_bill,
    electricityBill: w.electricity_bill,
    commonUtilization: w.common_utilization,
    mandatoryMaintenance: w.mandatory_maintenance,
    days: w.days || 30,
    flatReadings: w.flats.map(f => ({
      flat: f.flat,
      closingReading: f.closing_reading,
      openingReading: f.opening_reading,
      pendingAmount: f.pending_amount
    }))
  });

  w.net_electricity = calculated.netElectricity;
  w.total_water_consumption_liters = calculated.totalConsumptionLiters;
  w.avg_per_day_liters = calculated.avgPerDayLiters;
  w.liter_per_charge = calculated.literPerCharge;
  w.flats = calculated.flats;

  // Sync actual amounts to maintenance statement
  for (const waterFlat of w.flats) {
    const flat = m.flats.find(item => item.flat === waterFlat.flat);
    if (!flat) continue;
    flat.actual = money(waterFlat.actual_amount);
    flat.total_payable = money(flat.actual + (flat.previous_pending || 0));
    // Keep overpayments as a signed advance credit instead of clamping to zero; clamping broke closing reconciliation.
    flat.pending = money(flat.total_payable - flat.paid);
    flat.status = flat.pending < -1 ? 'Advance' : (flat.pending <= 1 ? 'Paid' : (flat.paid > 0 ? 'Partial' : 'Due'));
  }
  m.dues_list = m.flats.filter(flat => flat.pending > 1).map(flat => ({ item: `Flat ${flat.flat}`, amount: flat.pending }));
}

function cascadeFlatArrears(data: ApartmentData, flatNumber: number, fromMonth: string): void {
  const orderedLabels = Object.keys(data.cycles || {}).sort((a, b) => monthSortKey(a) - monthSortKey(b));
  const fromIndex = orderedLabels.findIndex(l => sameCalendarMonth(l, fromMonth));
  if (fromIndex < 0) return;

  for (let i = fromIndex; i < orderedLabels.length - 1; i++) {
    const currentLabel = orderedLabels[i];
    const nextLabel = orderedLabels[i + 1];

    const currentM = data.maintenance_statements.find(m => sameCalendarMonth(m.sheet_name, currentLabel));
    const nextM = data.maintenance_statements.find(m => sameCalendarMonth(m.sheet_name, nextLabel));
    const nextW = data.water_statements.find(w => sameCalendarMonth(w.sheet_name, nextLabel));

    if (!currentM || !nextM) continue;

    const currentFlat = currentM.flats.find(f => f.flat === flatNumber);
    const nextFlat = nextM.flats.find(f => f.flat === flatNumber);

    if (!currentFlat || !nextFlat) continue;

    const newArrears = currentFlat.pending;
    nextFlat.previous_pending = newArrears;
    nextFlat.total_payable = money(nextFlat.actual + newArrears);
    nextFlat.pending = money(nextFlat.total_payable - nextFlat.paid);
    nextFlat.status = nextFlat.pending < -1 ? 'Advance' : (nextFlat.pending <= 1 ? 'Paid' : (nextFlat.paid > 0 ? 'Partial' : 'Due'));

    if (nextW) {
      const waterFlat = nextW.flats.find(f => f.flat === flatNumber);
      if (waterFlat) {
        waterFlat.pending_amount = newArrears;
        waterFlat.total_payable = money(waterFlat.actual_amount + newArrears);
      }
    }

    nextM.dues_list = nextM.flats.filter(flat => flat.pending > 1).map(flat => ({ item: `Flat ${flat.flat}`, amount: flat.pending }));
  }
}

export function resetFlatPaymentToDue(monthSheet: string, flatNumber: number, reason?: string): ApartmentData {
  const data = getApartmentData();
  assertCycleOpen(data, monthSheet);
  const m = getMaintenance(data, monthSheet);
  const flat = m.flats.find(item => item.flat === flatNumber);
  if (!flat) throw new Error(`Flat ${flatNumber} is not present in ${monthSheet}.`);
  if ((flat.paid || 0) <= 0) return data;

  const before = { ...flat };
  // Reverse payments from Cash or Bank
  if (flat.receipts && flat.receipts.length > 0) {
    for (const r of flat.receipts) {
      const channel: 'Cash' | 'Bank' = r.mode === 'Cash' ? 'Cash' : 'Bank';
      changeBalance(m, channel, -r.amount, 0);
    }
  } else {
    const channel: 'Cash' | 'Bank' = flat.mode === 'Cash' ? 'Cash' : 'Bank';
    changeBalance(m, channel, -flat.paid, 0);
  }

  const payable = flat.total_payable ?? (flat.actual + (flat.previous_pending || 0));
  flat.paid = 0;
  flat.receipts = [];
  flat.pending = payable;
  flat.mode = 'Due';
  flat.status = flat.pending < -1 ? 'Advance' : (flat.pending <= 1 ? 'Paid' : 'Due');
  delete flat.payment_date;

  cascadeFlatArrears(data, flatNumber, monthSheet);

  audit(data, {
    month: monthSheet,
    action: 'payment.updated',
    record_id: String(flatNumber),
    reason: reason || 'Reverted payment back to Due by Admin',
    before,
    after: { ...flat }
  });
  persist(data);
  return data;
}

export function recordFlatPayment(monthSheet: string, flatNumber: number, paidAmount: number, mode: PaymentChannel, notes?: string, date?: string): ApartmentData {
  const data = getApartmentData();
  assertCycleOpen(data, monthSheet);
  assertDateInCycle(date, monthSheet);
  if (typeof mode !== 'string' || (mode !== 'Cash' && mode !== 'Online' && mode !== 'Bank')) throw new Error('Choose Cash, Online, or Bank for the payment channel.');
  if (typeof flatNumber !== 'number' || !Number.isFinite(flatNumber) || !Number.isFinite(paidAmount) || paidAmount < 0) throw new Error('Flat number and payment must be valid; payment must be non-negative.');
  const m = getMaintenance(data, monthSheet);
  const flat = m.flats.find(item => item.flat === flatNumber);
  if (!flat) throw new Error(`Flat ${flatNumber} is not present in ${monthSheet}.`);
  const payable = flat.total_payable ?? (flat.actual + (flat.previous_pending || 0));
  const currentPaid = money(flat.paid || 0);
  const before = { ...flat };
  const receipts = flat.receipts ? [...flat.receipts] : currentPaid > 0
    ? [{ id: makeId('legacy-receipt'), amount: currentPaid, mode: (flat.mode === 'Cash' ? 'Cash' : flat.mode === 'Bank' ? 'Bank' : 'Online') as PaymentChannel }]
    : [];
  const newChannel: 'Cash' | 'Bank' | null = paidAmount === 0 ? null : mode === 'Cash' ? 'Cash' : 'Bank';
  if (newChannel) changeBalance(m, newChannel, paidAmount, 0);
  const effectiveDate = date && date.trim() ? date.trim() : new Date().toISOString().split('T')[0];
  if (paidAmount > 0) receipts.push({ id: makeId('receipt'), amount: money(paidAmount), mode, date: effectiveDate, ...(notes !== undefined ? { notes } : {}) });
  flat.receipts = receipts;
  flat.paid = money(currentPaid + paidAmount);
  flat.pending = money(payable - flat.paid);
  flat.mode = flat.paid === 0 ? 'Due' : mode;
  flat.status = flat.pending < -1 ? 'Advance' : (flat.pending <= 1 ? 'Paid' : (flat.paid > 0 ? 'Partial' : 'Due'));
  if (paidAmount > 0) flat.payment_date = effectiveDate;
  if (notes !== undefined) flat.notes = notes;

  // Cascade arrears to next open months
  cascadeFlatArrears(data, flatNumber, monthSheet);

  audit(data, { month: monthSheet, action: 'payment.updated', record_id: String(flatNumber), before, after: { ...flat } });
  persist(data);
  return data;
}

function expenseCashOutflow(expense: ExpenseItem): number {
  return money(Math.max(0, expense.amount - (expense.salary_loan_deduction || 0)));
}

function payrollRepaymentsForExpense(data: ApartmentData, expenseId: string) {
  return (data.staff_loans || []).flatMap(loan => (loan.repayments || [])
    .filter(repayment => repayment.salary_expense_id === expenseId)
    .map(repayment => ({ loan, repayment })));
}

function assertPayrollLinksConsistent(expense: ExpenseItem, linked: ReturnType<typeof payrollRepaymentsForExpense>): void {
  const rawExpected = expense.salary_loan_deduction ?? 0;
  if (!Number.isFinite(rawExpected) || rawExpected < 0) throw new Error('Salary deduction amount is invalid. Reconcile the salary and loan records before editing.');
  const expected = money(rawExpected);
  const actual = money(linked.reduce((sum, item) => sum + item.repayment.amount, 0));
  if (Math.abs(expected - actual) > 0.01 || linked.some(item => item.repayment.method !== 'salary_deduction')) {
    throw new Error('Salary deduction and linked loan repayments do not match. Reconcile the salary and loan records before editing.');
  }
}

function attachSalaryDeductionAllocations(
  data: ApartmentData,
  allocations: Array<{ loan: StaffLoan; amount: number }>,
  expense: ExpenseItem,
  month: string
): void {
  for (const allocation of allocations) {
    const repayment: LoanRepayment = {
      id: makeId('repay'),
      amount: allocation.amount,
      date: expense.date || now().split('T')[0],
      channel: expense.type || 'Cash',
      method: 'salary_deduction',
      monthSheet: month,
      notes: `Salary deduction — ${expense.description}`,
      salary_expense_id: expense.id
    };
    allocation.loan.repayments = allocation.loan.repayments || [];
    allocation.loan.repayments.push(repayment);
    allocation.loan.status = loanRemaining(allocation.loan) <= 0.001 ? 'Settled' : 'Active';
    audit(data, {
      month,
      action: 'loan.repayment',
      record_id: repayment.id,
      after: { ...repayment, borrower_name: allocation.loan.borrower_name, loan_id: allocation.loan.id, totalRepaid: allocation.loan.repayments.reduce((sum, item) => sum + item.amount, 0), loanBalance: loanRemaining(allocation.loan) }
    });
  }
}

function validateSalaryDeduction(data: ApartmentData, expense: ExpenseItem, month: string) {
  const rawDeduction = expense.salary_loan_deduction ?? 0;
  if (!Number.isFinite(rawDeduction) || rawDeduction < 0) throw new Error('Salary loan deduction must be zero or a positive amount.');
  const deduction = money(rawDeduction);
  if (deduction <= 0) return { deduction: 0, allocations: [] as Array<{ loan: StaffLoan; amount: number }>, borrower: '' };
  if (!(expense.category || '').toLowerCase().includes('salary')) throw new Error('A staff-loan deduction can only be recorded on a salary expense.');
  if ((expense.status || 'Paid') === 'Billed') throw new Error('Record the salary deduction only when the net salary is paid.');
  if (deduction > money(expense.amount)) throw new Error('The loan deduction cannot be greater than the gross salary.');
  const borrower = expense.salary_loan_borrower?.trim() || '';
  const allocations = allocateLoanRepayment(data, borrower, deduction);
  return { deduction, allocations, borrower: allocations[0].loan.borrower_name };
}

export function addExpense(monthSheet: string, expense: ExpenseItem): ApartmentData {
  const data = getApartmentData();
  assertCycleOpen(data, monthSheet);
  if (!expense.description.trim() || !Number.isFinite(expense.amount) || expense.amount <= 0) throw new Error('Expense description and a positive amount are required.');
  if (expense.type !== undefined && expense.type !== 'Cash' && expense.type !== 'Bank') throw new Error('Expense channel must be Cash or Bank.');
  assertDateInCycle(expense.date, monthSheet);
  const salaryRecovery = validateSalaryDeduction(data, expense, monthSheet);
  const m = getMaintenance(data, monthSheet);
  const channel: 'Cash' | 'Bank' = expense.type || 'Cash';
  const created: ExpenseItem = {
    ...expense,
    type: channel,
    status: expense.status || 'Paid',
    id: expense.id || makeId('exp'),
    amount: money(expense.amount),
    date: expense.date || now().split('T')[0],
    salary_loan_deduction: salaryRecovery.deduction || undefined,
    salary_loan_borrower: salaryRecovery.deduction ? salaryRecovery.borrower : undefined
  };
  m.expenses.push(created);

  // Salary expense remains gross; only the net salary actually paid leaves Cash/Bank.
  if (created.status !== 'Billed') {
    changeBalance(m, created.type || 'Cash', 0, expenseCashOutflow(created));
  }
  if (salaryRecovery.deduction) attachSalaryDeductionAllocations(data, salaryRecovery.allocations, created, monthSheet);

  syncExpensesToWater(data, monthSheet);
  audit(data, { month: monthSheet, action: 'expense.created', record_id: created.id, after: { ...created } });
  persist(data);
  return data;
}

function locateExpense(m: MaintenanceStatement, id: string): number {
  return m.expenses.findIndex((item, index) => item.id === id || (!item.id && `legacy-exp-${index}` === id));
}

export function updateExpense(month: string, id: string, next: ExpenseItem): ApartmentData {
  const data = getApartmentData();
  assertCycleOpen(data, month);
  if (!next.description.trim() || !Number.isFinite(next.amount) || next.amount <= 0) throw new Error('Expense description and a positive amount are required.');
  if (next.type !== undefined && next.type !== 'Cash' && next.type !== 'Bank') throw new Error('Expense channel must be Cash or Bank.');
  assertDateInCycle(next.date, month);
  const m = getMaintenance(data, month);
  const index = locateExpense(m, id);
  if (index < 0) throw new Error('Expense was not found; reload the statement and try again.');
  const before = { ...m.expenses[index] };
  const linkedPayroll = payrollRepaymentsForExpense(data, before.id || id);
  if (linkedPayroll.some(item => item.repayment.monthSheet !== month)) {
    throw new Error('This salary deduction is linked to a different month. Reconcile the salary and loan records before editing it.');
  }
  assertPayrollLinksConsistent(before, linkedPayroll);

  // Remove prior payroll allocations first so edits can safely recalculate them.
  for (const item of linkedPayroll) {
    item.loan.repayments = (item.loan.repayments || []).filter(repayment => repayment.id !== item.repayment.id);
    item.loan.status = loanRemaining(item.loan) <= 0.001 ? 'Settled' : 'Active';
    audit(data, { month, action: 'loan.repayment.deleted', record_id: item.repayment.id, before: { ...item.repayment, loan_id: item.loan.id }, reason: 'Salary expense edited' });
  }
  if (before.status !== 'Billed') {
    changeBalance(m, before.type || 'Cash', 0, -expenseCashOutflow(before));
  }

  const salaryRecovery = validateSalaryDeduction(data, next, month);
  const updated: ExpenseItem = {
    ...next,
    id: before.id || makeId('exp'),
    status: next.status || 'Paid',
    amount: money(next.amount),
    date: next.date || before.date || now().split('T')[0],
    salary_loan_deduction: salaryRecovery.deduction || undefined,
    salary_loan_borrower: salaryRecovery.deduction ? salaryRecovery.borrower : undefined
  };
  m.expenses[index] = updated;

  if (updated.status !== 'Billed') {
    changeBalance(m, updated.type || 'Cash', 0, expenseCashOutflow(updated));
  }
  if (salaryRecovery.deduction) attachSalaryDeductionAllocations(data, salaryRecovery.allocations, updated, month);

  syncExpensesToWater(data, month);
  audit(data, { month, action: 'expense.updated', record_id: updated.id, before, after: { ...updated } });
  persist(data);
  return data;
}

export function deleteExpense(month: string, id: string): ApartmentData {
  const data = getApartmentData();
  assertCycleOpen(data, month);
  const m = getMaintenance(data, month);
  const index = locateExpense(m, id);
  if (index < 0) throw new Error('Expense was not found; reload the statement and try again.');
  const before = { ...m.expenses[index] };
  const linkedPayroll = payrollRepaymentsForExpense(data, before.id || id);
  if (linkedPayroll.some(item => item.repayment.monthSheet !== month)) {
    throw new Error('This salary deduction is linked to a different month. Reconcile the salary and loan records before deleting it.');
  }
  assertPayrollLinksConsistent(before, linkedPayroll);
  const linkedLoanIndex = (data.staff_loans || []).findIndex(loan => loan.expense_id === before.id);
  const linkedLoan = linkedLoanIndex >= 0 ? data.staff_loans![linkedLoanIndex] : undefined;
  if (linkedLoan) {
    if (linkedLoan.disbursed_month_sheet !== month) {
      throw new Error('This expense is linked to a loan from a different month. Reconcile the loan link before deleting it.');
    }
    if ((linkedLoan.repayments || []).length > 0) {
      throw new Error('This loan has repayment history. Revert each linked repayment first, then delete the disbursement expense.');
    }
  }

  for (const item of linkedPayroll) {
    item.loan.repayments = (item.loan.repayments || []).filter(repayment => repayment.id !== item.repayment.id);
    item.loan.status = loanRemaining(item.loan) <= 0.001 ? 'Settled' : 'Active';
    audit(data, { month, action: 'loan.repayment.deleted', record_id: item.repayment.id, before: { ...item.repayment, loan_id: item.loan.id }, reason: 'Salary expense deleted' });
  }

  // Restore only the net amount that left Cash/Bank when this salary was paid.
  if (before.status !== 'Billed') {
    changeBalance(m, before.type || 'Cash', 0, -expenseCashOutflow(before));
  }
  m.expenses.splice(index, 1);

  if (linkedLoan && linkedLoanIndex >= 0) {
    data.staff_loans!.splice(linkedLoanIndex, 1);
    audit(data, {
      month,
      action: 'loan.deleted',
      record_id: linkedLoan.id,
      reason: 'Loan disbursement expense deleted',
      before: { ...linkedLoan },
      after: null
    });
  }

  // Auto-sync tanker / electricity expenses to water billing
  syncExpensesToWater(data, month);

  audit(data, { month, action: 'expense.deleted', record_id: before.id, before, after: null });
  persist(data);
  return data;
}

function normalizeBorrowerName(name: string): string {
  return name.trim().replace(/\s+/g, ' ').toLocaleLowerCase();
}

function loanRemaining(loan: StaffLoan): number {
  const repaid = (loan.repayments || []).reduce((sum, repayment) => sum + repayment.amount, 0);
  return money(Math.max(0, loan.principal_amount - repaid));
}

function allocateLoanRepayment(data: ApartmentData, borrowerName: string, amount: number): Array<{ loan: StaffLoan; amount: number }> {
  const borrowerKey = normalizeBorrowerName(borrowerName);
  if (!borrowerKey) throw new Error('Select a borrower for the staff loan repayment.');
  const loans = (data.staff_loans || [])
    .filter(loan => normalizeBorrowerName(loan.borrower_name) === borrowerKey && loanRemaining(loan) > 0)
    .sort((a, b) => a.disbursed_date.localeCompare(b.disbursed_date) || a.id.localeCompare(b.id));
  if (!loans.length) throw new Error('This borrower has no outstanding loans.');
  const totalOutstanding = money(loans.reduce((sum, loan) => sum + loanRemaining(loan), 0));
  const received = money(amount);
  if (!Number.isFinite(received) || received <= 0) throw new Error('A positive repayment amount is required.');
  if (received > totalOutstanding + 0.001) {
    throw new Error(`Repayment exceeds ${borrowerName.trim()}'s total outstanding loan balance (${totalOutstanding.toFixed(2)}).`);
  }

  let unallocated = received;
  const allocations: Array<{ loan: StaffLoan; amount: number }> = [];
  for (const loan of loans) {
    if (unallocated <= 0.001) break;
    const allocated = money(Math.min(loanRemaining(loan), unallocated));
    if (allocated > 0) allocations.push({ loan, amount: allocated });
    unallocated = money(unallocated - allocated);
  }
  return allocations;
}

function attachRepaymentAllocations(
  data: ApartmentData,
  allocations: Array<{ loan: StaffLoan; amount: number }>,
  inflow: InflowItem,
  month: string
): LoanRepayment[] {
  const linked: LoanRepayment[] = [];
  for (const allocation of allocations) {
    const repayment: LoanRepayment = {
      id: makeId('repay'),
      amount: allocation.amount,
      date: inflow.date || now().split('T')[0],
      channel: inflow.type || 'Cash',
      method: (inflow.type || 'Cash') === 'Bank' ? 'bank' : 'cash',
      monthSheet: month,
      notes: inflow.description,
      inflow_id: inflow.id
    };
    allocation.loan.repayments = allocation.loan.repayments || [];
    allocation.loan.repayments.push(repayment);
    allocation.loan.status = loanRemaining(allocation.loan) <= 0.001 ? 'Settled' : 'Active';
    linked.push(repayment);
    audit(data, {
      month,
      action: 'loan.repayment',
      record_id: repayment.id,
      after: { ...repayment, borrower_name: allocation.loan.borrower_name, loan_id: allocation.loan.id, totalRepaid: allocation.loan.repayments.reduce((sum, item) => sum + item.amount, 0), loanBalance: loanRemaining(allocation.loan) }
    });
  }
  return linked;
}

export function addInflow(month: string, inflow: InflowItem): ApartmentData {
  const data = getApartmentData();
  assertCycleOpen(data, month);
  if (!inflow.description.trim() || !Number.isFinite(inflow.amount) || inflow.amount <= 0) throw new Error('Inflow description and a positive amount are required.');
  if (inflow.type !== undefined && inflow.type !== 'Cash' && inflow.type !== 'Bank') throw new Error('Inflow channel must be Cash or Bank.');
  assertDateInCycle(inflow.date, month);
  if (inflow.category === 'Staff Loan Repayment') {
    throw new Error('Record this as a loan repayment and select the borrower so the loan balance is updated.');
  }
  const m = getMaintenance(data, month);
  const created = {
    ...inflow,
    id: inflow.id || makeId('in'),
    amount: money(inflow.amount),
    type: inflow.type || 'Cash',
    category: inflow.category || 'Miscellaneous Society Inflow',
    date: inflow.date || now().split('T')[0]
  };
  m.inflows.push(created);
  changeBalance(m, created.type, created.amount, 0);
  audit(data, { month, action: 'inflow.created', record_id: created.id, after: { ...created } });
  persist(data);
  return data;
}

export function addLoanRepaymentInflow(month: string, inflow: InflowItem, borrowerName: string): ApartmentData {
  const data = getApartmentData();
  assertCycleOpen(data, month);
  if (!inflow.description.trim() || !Number.isFinite(inflow.amount) || inflow.amount <= 0) throw new Error('Inflow description and a positive repayment amount are required.');
  if (inflow.type !== undefined && inflow.type !== 'Cash' && inflow.type !== 'Bank') throw new Error('Inflow channel must be Cash or Bank.');
  assertDateInCycle(inflow.date, month);
  const allocations = allocateLoanRepayment(data, borrowerName, inflow.amount);
  const borrower = allocations[0].loan.borrower_name;
  const m = getMaintenance(data, month);
  const created: InflowItem = {
    ...inflow,
    id: makeId('in_repay'),
    amount: money(inflow.amount),
    type: inflow.type || 'Cash',
    category: 'Staff Loan Repayment',
    date: inflow.date || now().split('T')[0],
    loan_borrower: borrower
  };
  m.inflows.push(created);
  changeBalance(m, created.type || 'Cash', created.amount, 0);
  const records = attachRepaymentAllocations(data, allocations, created, month);
  records.forEach(record => {
    if (inflow.description && inflow.description !== created.description) record.notes = inflow.description.trim();
  });
  audit(data, { month, action: 'inflow.created', record_id: created.id, after: { ...created } });
  persist(data);
  return data;
}

export function linkStaffLoanRepaymentInflow(month: string, inflowId: string, borrowerName: string): ApartmentData {
  const data = getApartmentData();
  assertCycleOpen(data, month);
  const m = getMaintenance(data, month);
  const inflowIndex = m.inflows.findIndex((item, index) => item.id === inflowId || (!item.id && `legacy-in-${index}` === inflowId));
  if (inflowIndex < 0) throw new Error('Inflow was not found; reload the statement and try again.');
  const inflow = m.inflows[inflowIndex];
  if (inflow.category !== 'Staff Loan Repayment') throw new Error('Only Staff Loan Repayment inflows can be linked to a loan.');
  if ((data.staff_loans || []).some(loan => (loan.repayments || []).some(repayment => repayment.inflow_id === inflow.id && inflow.id))) {
    throw new Error('This inflow is already linked to a loan.');
  }
  const allocations = allocateLoanRepayment(data, borrowerName, inflow.amount);
  const borrower = allocations[0].loan.borrower_name;
  const before = { ...inflow };
  inflow.id = inflow.id || makeId('in_legacy_linked');
  inflow.loan_borrower = borrower;
  const records = attachRepaymentAllocations(data, allocations, inflow, month);
  records.forEach(record => { record.notes = inflow.description; });
  audit(data, { month, action: 'inflow.updated', record_id: inflow.id, before, after: { ...inflow } });
  persist(data);
  return data;
}

export function updateInflow(month: string, id: string, next: InflowItem): ApartmentData {
  const data = getApartmentData();
  assertCycleOpen(data, month);
  if (!next.description.trim() || !Number.isFinite(next.amount) || next.amount <= 0) throw new Error('Inflow description and a positive amount are required.');
  if (next.type !== undefined && next.type !== 'Cash' && next.type !== 'Bank') throw new Error('Inflow channel must be Cash or Bank.');
  assertDateInCycle(next.date, month);
  const m = getMaintenance(data, month);
  const index = m.inflows.findIndex((item, i) => item.id === id || (!item.id && `legacy-in-${i}` === id));
  if (index < 0) throw new Error('Inflow was not found; reload the statement and try again.');
  const before = { ...m.inflows[index] };
  const linkedRepayments = before.id ? (data.staff_loans || []).flatMap(loan => loan.repayments || []).filter(repayment => repayment.inflow_id === before.id) : [];
  if (linkedRepayments.length) throw new Error('This receipt is linked to staff loan repayments. Revert it from the loan record, then enter it again to correct the receipt.');
  if (next.category === 'Staff Loan Repayment' || before.category === 'Staff Loan Repayment') throw new Error('Use the loan repayment form or link this existing receipt so the borrower and loan balance are recorded.');
  changeBalance(m, before.type || 'Cash', -before.amount, 0);
  const updated = {
    ...next,
    id: before.id || makeId('in'),
    amount: money(next.amount),
    type: next.type || 'Cash',
    category: next.category || before.category || 'Miscellaneous Society Inflow',
    date: next.date || before.date || now().split('T')[0]
  };
  m.inflows[index] = updated;
  changeBalance(m, updated.type, updated.amount, 0);
  audit(data, { month, action: 'inflow.updated', record_id: updated.id, before, after: { ...updated } });
  persist(data);
  return data;
}

export function deleteInflow(month: string, id: string): ApartmentData {
  const data = getApartmentData();
  assertCycleOpen(data, month);
  const m = getMaintenance(data, month);
  const index = m.inflows.findIndex((item, i) => item.id === id || (!item.id && `legacy-in-${i}` === id));
  if (index < 0) throw new Error('Inflow was not found; reload the statement and try again.');
  const before = { ...m.inflows[index] };
  const receiptId = before.id;
  const linkedLoans = (data.staff_loans || []).filter(loan => (loan.repayments || []).some(repayment => repayment.inflow_id === receiptId));
  if (linkedLoans.length) throw new Error('This receipt is linked to staff loan repayments. Revert it from the loan history so the account balance and loan records stay in sync.');
  changeBalance(m, before.type || 'Cash', -before.amount, 0);
  m.inflows.splice(index, 1);
  audit(data, { month, action: 'inflow.deleted', record_id: before.id, before, after: null });
  persist(data);
  return data;
}

export function addBalanceTransfer(month: string, transfer: Omit<BalanceTransfer, 'id'>): ApartmentData {
  const data = getApartmentData();
  assertCycleOpen(data, month);
  if (!transfer.description.trim() || !Number.isFinite(transfer.amount) || transfer.amount <= 0 || (transfer.from !== 'Cash' && transfer.from !== 'Bank') || (transfer.to !== 'Cash' && transfer.to !== 'Bank') || transfer.from === transfer.to) {
    throw new Error('Transfer needs a description, a positive amount, and two different valid accounts.');
  }
  const m = getMaintenance(data, month);
  const created: BalanceTransfer = { ...transfer, id: makeId('transfer'), amount: money(transfer.amount) };
  m.transfers = m.transfers || [];
  const sourceBalance = created.from === 'Cash' ? m.cash_balance : m.bank_balance;
  if (created.amount > sourceBalance + 0.01) throw new Error(`Transfer exceeds the available ${created.from} balance (${money(sourceBalance).toFixed(2)}).`);
  m.transfers.push(created);
  changeBalance(m, created.from, 0, created.amount);
  changeBalance(m, created.to, created.amount, 0);
  audit(data, { month, action: 'transfer.created', record_id: created.id, after: { ...created } });
  persist(data);
  return data;
}

function locateTransfer(m: MaintenanceStatement, id: string): number {
  return (m.transfers || []).findIndex((item, index) => item.id === id || (!item.id && `legacy-transfer-${index}` === id));
}

export function updateBalanceTransfer(month: string, id: string, next: Omit<BalanceTransfer, 'id'>): ApartmentData {
  const data = getApartmentData();
  assertCycleOpen(data, month);
  if (!next.description.trim() || !Number.isFinite(next.amount) || next.amount <= 0 || (next.from !== 'Cash' && next.from !== 'Bank') || (next.to !== 'Cash' && next.to !== 'Bank') || next.from === next.to) {
    throw new Error('Transfer needs a description, a positive amount, and two different valid accounts.');
  }
  const m = getMaintenance(data, month);
  const index = locateTransfer(m, id);
  if (index < 0) throw new Error('Transfer was not found; reload the statement and try again.');
  const before = { ...m.transfers![index] };

  // Calculate hypothetical balances if the previous transfer is reversed, without mutating in-memory statement
  const reversedCash = money(m.cash_balance + (before.from === 'Cash' ? before.amount : -before.amount));
  const reversedBank = money(m.bank_balance + (before.from === 'Bank' ? before.amount : -before.amount));
  const availableInSource = next.from === 'Cash' ? reversedCash : reversedBank;

  if (next.amount > availableInSource + 0.01) {
    throw new Error(`Transfer exceeds the available ${next.from} balance (${money(availableInSource).toFixed(2)}).`);
  }

  // Safe to apply mutations now
  changeBalance(m, before.from, 0, -before.amount);
  changeBalance(m, before.to, -before.amount, 0);

  const updated: BalanceTransfer = { ...next, id: before.id || makeId('transfer'), amount: money(next.amount) };
  m.transfers![index] = updated;

  changeBalance(m, updated.from, 0, updated.amount);
  changeBalance(m, updated.to, updated.amount, 0);

  audit(data, { month, action: 'transfer.updated', record_id: updated.id, before, after: { ...updated } });
  persist(data);
  return data;
}

export function deleteBalanceTransfer(month: string, id: string): ApartmentData {
  const data = getApartmentData();
  assertCycleOpen(data, month);
  const m = getMaintenance(data, month);
  const index = locateTransfer(m, id);
  if (index < 0) throw new Error('Transfer was not found; reload the statement and try again.');
  const before = { ...m.transfers![index] };

  changeBalance(m, before.from, 0, -before.amount);
  changeBalance(m, before.to, -before.amount, 0);
  m.transfers!.splice(index, 1);

  audit(data, { month, action: 'transfer.deleted', record_id: before.id, before, after: null });
  persist(data);
  return data;
}

export function adjustAccountBalance(
  month: string,
  channel: 'Cash' | 'Bank',
  adjustment: {
    type: 'delta' | 'exact';
    amount: number;
    reason?: string;
  }
): ApartmentData {
  const data = getApartmentData();
  assertCycleOpen(data, month);

  if (!Number.isFinite(adjustment.amount)) {
    throw new Error('Adjustment amount must be a finite number.');
  }

  const m = getMaintenance(data, month);
  const dynamic = computeDynamicStatementBalances(m);
  const currentBalance = channel === 'Cash' ? dynamic.closingCash : dynamic.closingBank;
  const delta = adjustment.type === 'exact'
    ? money(adjustment.amount - currentBalance)
    : money(adjustment.amount);
  const targetBalance = money(currentBalance + delta);

  const before = {
    channel,
    cash_balance: m.cash_balance,
    bank_balance: m.bank_balance,
    total_balance: m.total_balance,
    cash_opening: m.cash_opening,
    bank_opening: m.bank_opening
  };

  if (channel === 'Cash') {
    // Apply the calibration to the opening baseline so recorded transactions remain intact and the derived closing balance hits the target.
    m.cash_opening = money((m.cash_opening || 0) + delta);
    m.cash_balance = targetBalance;
  } else {
    m.bank_opening = money((m.bank_opening || 0) + delta);
    m.bank_balance = targetBalance;
  }
  m.total_balance = money((m.cash_balance || 0) + (m.bank_balance || 0));

  audit(data, {
    month,
    action: 'balance.adjusted',
    reason: adjustment.reason?.trim() || `Manual ${channel} balance adjustment (${delta >= 0 ? '+' : ''}${delta.toFixed(2)})`,
    before: before as unknown as Record<string, unknown>,
    after: {
      channel,
      delta,
      new_balance: targetBalance,
      total_balance: m.total_balance,
      cash_balance: m.cash_balance,
      bank_balance: m.bank_balance
    }
  });

  persist(data);
  return data;
}

/**
 * Sets a flat's carried-forward arrears for the open cycle. A positive amount is money owed;
 * a negative amount is an advance credit. Cash/Bank, receipts and paid amounts are never touched.
 */
export function setFlatArrears(month: string, flatNumber: number, arrearsAmount: number, reason?: string): ApartmentData {
  const data = getApartmentData();
  assertCycleOpen(data, month);
  if (typeof flatNumber !== 'number' || !Number.isFinite(flatNumber)) throw new Error('A valid flat number is required.');
  if (!Number.isFinite(arrearsAmount)) throw new Error('Arrears amount must be a finite number.');

  const m = getMaintenance(data, month);
  const flat = m.flats.find(item => item.flat === flatNumber);
  if (!flat) throw new Error(`Flat ${flatNumber} is not present in ${month}.`);

  const previousArrears = money(flat.previous_pending || 0);
  const nextArrears = money(arrearsAmount);
  const before = {
    flat: flat.flat,
    previous_pending: previousArrears,
    total_payable: flat.total_payable,
    pending: flat.pending,
    status: flat.status
  };

  flat.previous_pending = nextArrears;
  flat.total_payable = money((flat.actual || 0) + nextArrears);
  flat.pending = money(flat.total_payable - (flat.paid || 0));
  flat.status = flat.pending < -1 ? 'Advance' : (flat.pending <= 1 ? 'Paid' : ((flat.paid || 0) > 0 ? 'Partial' : 'Due'));

  const water = data.water_statements.find(item => sameCalendarMonth(item.sheet_name, month));
  const waterFlat = water?.flats.find(item => item.flat === flatNumber);
  if (waterFlat) {
    waterFlat.pending_amount = nextArrears;
    waterFlat.total_payable = money((waterFlat.actual_amount || 0) + nextArrears);
  }

  m.dues_list = m.flats.filter(item => item.pending > 1).map(item => ({ item: `Flat ${item.flat}`, amount: item.pending }));

  audit(data, {
    month,
    action: 'arrears.updated',
    record_id: String(flatNumber),
    reason: reason?.trim() || `Manual arrears for Flat ${flatNumber}`,
    before: before as unknown as Record<string, unknown>,
    after: {
      flat: flat.flat,
      previous_pending: flat.previous_pending,
      total_payable: flat.total_payable,
      pending: flat.pending,
      status: flat.status
    }
  });

  persist(data);
  return data;
}

/** Cash locked in a single FD = deposits minus redemptions. */
function fdHeldFor(data: ApartmentData, fdId: string): number {
  return computeFdPortfolio(data).byFd[fdId]?.held || 0;
}

function findFixedDeposit(data: ApartmentData, fdId: string): FixedDeposit {
  const fd = (data.fixed_deposits || []).find(item => item.id === fdId);
  if (!fd) throw new Error('Fixed deposit was not found; reload and try again.');
  return fd;
}

function assertPositiveAmount(amount: number, label: string): number {
  if (!Number.isFinite(amount) || amount <= 0) throw new Error(`${label} must be a positive amount.`);
  return money(amount);
}

function assertValidDates(startDate: string, maturityDate: string): void {
  if (!startDate || !maturityDate) throw new Error('Both the FD start and maturity dates are required.');
  const start = new Date(`${startDate}T00:00:00Z`);
  const maturity = new Date(`${maturityDate}T00:00:00Z`);
  if (isNaN(start.getTime()) || isNaN(maturity.getTime())) throw new Error('FD dates must be valid calendar dates.');
  if (maturity < start) throw new Error('The FD maturity date cannot be before its start date.');
}

export function addFixedDeposit(
  month: string,
  input: {
    institution: string;
    fd_number?: string;
    principal_amount: number;
    interest_rate?: number;
    start_date: string;
    maturity_date: string;
    payout_mode?: 'Cumulative' | 'Payout';
    notes?: string;
  }
): ApartmentData {
  const data = getApartmentData();
  assertCycleOpen(data, month);
  if (!input.institution?.trim()) throw new Error('The bank or institution name is required.');
  const amount = assertPositiveAmount(input.principal_amount, 'FD principal');
  const rate = input.interest_rate ?? 0;
  if (!Number.isFinite(rate) || rate < 0) throw new Error('The FD interest rate must be zero or a positive number.');
  assertValidDates(input.start_date, input.maturity_date);
  assertDateInCycle(input.start_date, month);

  const m = getMaintenance(data, month);
  const available = computeDynamicStatementBalances(m).closingBank;
  if (amount > available + 0.001) {
    throw new Error(`The FD principal (${amount.toFixed(2)}) exceeds the available bank balance (${available.toFixed(2)}).`);
  }

  const fd: FixedDeposit = {
    id: makeId('fd'),
    institution: input.institution.trim(),
    fd_number: input.fd_number?.trim() || undefined,
    principal_amount: amount,
    interest_rate: money(rate),
    start_date: input.start_date,
    maturity_date: input.maturity_date,
    payout_mode: input.payout_mode,
    notes: input.notes?.trim() || undefined,
    status: 'Active',
    created_month_sheet: month
  };
  data.fixed_deposits = data.fixed_deposits || [];
  data.fixed_deposits.push(fd);

  const movement: FdMovement = {
    id: makeId('fdmv'),
    fd_id: fd.id,
    type: 'deposit',
    amount,
    date: input.start_date
  };
  m.fd_movements = m.fd_movements || [];
  m.fd_movements.push(movement);
  changeBalance(m, 'Bank', 0, amount);

  audit(data, { month, action: 'fd.created', record_id: fd.id, after: { ...fd, movement: { ...movement } } });
  persist(data);
  return data;
}

export function recordFdInterest(month: string, fdId: string, amount: number, date: string, notes?: string): ApartmentData {
  const data = getApartmentData();
  assertCycleOpen(data, month);
  const fd = findFixedDeposit(data, fdId);
  if (fd.status !== 'Active') throw new Error('Interest can only be recorded on an active FD.');
  const value = assertPositiveAmount(amount, 'FD interest');
  assertDateInCycle(date, month);

  const m = getMaintenance(data, month);
  const movement: FdMovement = { id: makeId('fdmv'), fd_id: fd.id, type: 'interest', amount: value, date, notes: notes?.trim() || undefined };
  m.fd_movements = m.fd_movements || [];
  m.fd_movements.push(movement);
  changeBalance(m, 'Bank', value, 0);

  audit(data, { month, action: 'fd.interest', record_id: fd.id, after: { ...movement } });
  persist(data);
  return data;
}

export function redeemFixedDeposit(
  month: string,
  fdId: string,
  amount: number,
  date: string,
  kind: 'maturity' | 'premature' = 'maturity',
  notes?: string
): ApartmentData {
  const data = getApartmentData();
  assertCycleOpen(data, month);
  const fd = findFixedDeposit(data, fdId);
  if (fd.status !== 'Active') throw new Error('This FD is already closed.');
  const value = assertPositiveAmount(amount, 'FD redemption');
  assertDateInCycle(date, month);

  const held = fdHeldFor(data, fdId);
  if (value > held + 0.001) throw new Error(`The redemption (${value.toFixed(2)}) exceeds the amount held in this FD (${held.toFixed(2)}).`);

  const m = getMaintenance(data, month);
  const movement: FdMovement = { id: makeId('fdmv'), fd_id: fd.id, type: kind === 'maturity' ? 'redemption' : 'premature', amount: value, date, notes: notes?.trim() || undefined };
  m.fd_movements = m.fd_movements || [];
  m.fd_movements.push(movement);
  changeBalance(m, 'Bank', value, 0);
  if (value >= held - 0.001) fd.status = 'Closed';

  audit(data, { month, action: 'fd.redeemed', record_id: fd.id, after: { ...movement, amount_held: fdHeldFor(data, fdId), status: fd.status } });
  persist(data);
  return data;
}

export function updateFixedDeposit(
  fdId: string,
  patch: Partial<Pick<FixedDeposit, 'institution' | 'fd_number' | 'principal_amount' | 'interest_rate' | 'start_date' | 'maturity_date' | 'payout_mode' | 'notes'>>
): ApartmentData {
  const data = getApartmentData();
  const fd = findFixedDeposit(data, fdId);
  const before = { ...fd };
  if (patch.institution !== undefined) {
    if (!patch.institution.trim()) throw new Error('The bank or institution name is required.');
    fd.institution = patch.institution.trim();
  }
  if (patch.fd_number !== undefined) fd.fd_number = patch.fd_number.trim() || undefined;
  if (patch.interest_rate !== undefined) {
    if (!Number.isFinite(patch.interest_rate) || patch.interest_rate < 0) throw new Error('The FD interest rate must be zero or a positive number.');
    fd.interest_rate = money(patch.interest_rate);
  }
  if (patch.start_date !== undefined) fd.start_date = patch.start_date;
  if (patch.maturity_date !== undefined) fd.maturity_date = patch.maturity_date;
  assertValidDates(fd.start_date, fd.maturity_date);
  if (patch.principal_amount !== undefined) {
    const next = assertPositiveAmount(patch.principal_amount, 'FD principal');
    if (Math.abs(next - fd.principal_amount) > 0.001) {
      throw new Error('The principal cannot be changed after the FD is created. Delete the deposit entry and re-record it instead.');
    }
  }
  if (patch.payout_mode !== undefined) fd.payout_mode = patch.payout_mode;
  if (patch.notes !== undefined) fd.notes = patch.notes.trim() || undefined;

  audit(data, { month: fd.created_month_sheet, action: 'fd.updated', record_id: fd.id, before: before as unknown as Record<string, unknown>, after: { ...fd } });
  persist(data);
  return data;
}

export function deleteFdMovement(month: string, movementId: string): ApartmentData {
  const data = getApartmentData();
  assertCycleOpen(data, month);
  const m = getMaintenance(data, month);
  const index = (m.fd_movements || []).findIndex(item => item.id === movementId);
  if (index < 0) throw new Error('The fixed deposit movement was not found; reload and try again.');
  const movement = m.fd_movements![index];
  const fd = findFixedDeposit(data, movement.fd_id);
  const before = { ...movement };

  if (movement.type === 'deposit') changeBalance(m, 'Bank', movement.amount, 0);
  else changeBalance(m, 'Bank', -movement.amount, 0);
  m.fd_movements!.splice(index, 1);
  if (fd.status === 'Closed' && fdHeldFor(data, fd.id) > 0.001) fd.status = 'Active';

  audit(data, { month, action: 'fd.deleted', record_id: fd.id, before: before as unknown as Record<string, unknown>, after: { ...fd } });
  persist(data);
  return data;
}

export function deleteFixedDeposit(fdId: string): ApartmentData {
  const data = getApartmentData();
  const fd = findFixedDeposit(data, fdId);
  const hasMovements = (data.maintenance_statements || []).some(statement => (statement.fd_movements || []).some(item => item.fd_id === fdId));
  if (hasMovements) throw new Error('Delete the FD deposit and redemption entries before removing the FD record.');
  data.fixed_deposits = (data.fixed_deposits || []).filter(item => item.id !== fdId);
  audit(data, { month: fd.created_month_sheet, action: 'fd.deleted', record_id: fdId, before: fd as unknown as Record<string, unknown> });
  persist(data);
  return data;
}

export function saveSingleFlatWaterReading(
  monthSheet: string,
  flatNumber: number,
  closingReading: number
): ApartmentData {
  const data = getApartmentData();
  assertCycleOpen(data, monthSheet);

  if (!Number.isFinite(closingReading) || closingReading < 0) {
    throw new Error('Closing reading must be a valid non-negative number.');
  }

  const w = data.water_statements.find(item => sameCalendarMonth(item.sheet_name, monthSheet));
  if (!w) throw new Error(`Water statement for ${monthSheet} was not found.`);

  const waterFlat = w.flats.find(f => f.flat === flatNumber);
  if (!waterFlat) throw new Error(`Flat ${flatNumber} not found in ${monthSheet}.`);

  if (closingReading < waterFlat.opening_reading) {
    throw new Error(`Closing reading (${closingReading.toLocaleString()}) cannot be less than opening reading (${waterFlat.opening_reading.toLocaleString()}).`);
  }

  const before = { ...waterFlat };
  waterFlat.closing_reading = closingReading;
  waterFlat.liters = Math.max(0, closingReading - waterFlat.opening_reading);

  // Recalculate water billing across all flats for this cycle
  const calculated = calculateWaterBilling({
    tankerBill: w.tanker_bill,
    electricityBill: w.electricity_bill,
    commonUtilization: w.common_utilization,
    mandatoryMaintenance: w.mandatory_maintenance,
    days: w.days || 30,
    flatReadings: w.flats.map(f => ({
      flat: f.flat,
      closingReading: f.closing_reading,
      openingReading: f.opening_reading,
      pendingAmount: f.pending_amount
    }))
  });

  w.net_electricity = calculated.netElectricity;
  w.total_water_consumption_liters = calculated.totalConsumptionLiters;
  w.avg_per_day_liters = calculated.avgPerDayLiters;
  w.liter_per_charge = calculated.literPerCharge;
  w.flats = calculated.flats;

  // Sync to maintenance statement
  const m = data.maintenance_statements.find(item => sameCalendarMonth(item.sheet_name, monthSheet));
  if (m) {
    for (const wf of w.flats) {
      const mf = m.flats.find(item => item.flat === wf.flat);
      if (!mf) continue;
      mf.actual = money(wf.actual_amount);
      mf.total_payable = money(mf.actual + (mf.previous_pending || 0));
      mf.pending = money(mf.total_payable - mf.paid);
      mf.status = mf.pending < -1 ? 'Advance' : (mf.pending <= 1 ? 'Paid' : (mf.paid > 0 ? 'Partial' : 'Due'));
    }
    m.dues_list = m.flats.filter(f => f.pending > 1).map(f => ({ item: `Flat ${f.flat}`, amount: f.pending }));
  }

  audit(data, {
    month: monthSheet,
    action: 'water.updated',
    record_id: `Flat ${flatNumber}`,
    before: before as unknown as Record<string, unknown>,
    after: { ...waterFlat } as unknown as Record<string, unknown>
  });

  persist(data);
  return data;
}

export function saveWaterStatement(statement: WaterStatement): ApartmentData {
  const data = getApartmentData();
  assertCycleOpen(data, statement.sheet_name);
  if (data.flats.some(flat => !statement.flats.some(item => item.flat === flat))) {
    throw new Error('Cannot save water readings until every apartment has an explicit meter reading.');
  }
  const seenFlats = new Set<number>();
  if (statement.flats.some(item => {
    if (seenFlats.has(item.flat)) return true;
    seenFlats.add(item.flat);
    return !data.flats.includes(item.flat) || !Number.isFinite(item.opening_reading) || !Number.isFinite(item.closing_reading) || item.opening_reading < 0 || item.closing_reading < item.opening_reading;
  }) || data.flats.some(flat => !seenFlats.has(flat))) {
    throw new Error('Each apartment must have exactly one valid, non-negative opening and closing meter reading before saving.');
  }
  const maintenanceMatches = data.maintenance_statements.filter(item => sameCalendarMonth(item.sheet_name, statement.sheet_name));
  if (maintenanceMatches.length > 1) throw new Error('Multiple maintenance statements exist for this calendar month; water billing was not saved.');
  const matchingWaterIndices = data.water_statements.map((item, position) => sameCalendarMonth(item.sheet_name, statement.sheet_name) ? position : -1).filter(position => position >= 0);
  if (matchingWaterIndices.length > 1) throw new Error('Multiple water statements exist for this calendar month; resolve duplicates before saving.');
  const index = matchingWaterIndices[0] ?? -1;
  const before = index >= 0 ? data.water_statements[index] : null;
  const updated: WaterStatement = { ...statement, readings_complete: true };
  const maintenance = maintenanceMatches[0];
  if (index >= 0) data.water_statements[index] = updated;
  else data.water_statements.push(updated);
  if (maintenance) {
    for (const waterFlat of updated.flats) {
      const flat = maintenance.flats.find(item => item.flat === waterFlat.flat);
      if (!flat) continue;
      flat.actual = money(waterFlat.actual_amount);
      flat.total_payable = money(flat.actual + (flat.previous_pending || 0));
      flat.pending = money(flat.total_payable - flat.paid);
      flat.status = flat.pending < -1 ? 'Advance' : (flat.pending <= 1 ? 'Paid' : (flat.paid > 0 ? 'Partial' : 'Due'));
    }
    maintenance.dues_list = maintenance.flats.filter(flat => flat.pending > 1).map(flat => ({ item: `Flat ${flat.flat}`, amount: flat.pending }));
  }
  audit(data, { month: statement.sheet_name, action: 'water.updated', record_id: statement.sheet_name, before: before as unknown as Record<string, unknown> | null, after: updated as unknown as Record<string, unknown> });
  persist(data);
  return data;
}

function validateWaterForClose(data: ApartmentData, month: string): string[] {
  const matches = data.water_statements.filter(item => sameCalendarMonth(item.sheet_name, month));
  if (matches.length !== 1) return [matches.length ? 'More than one water statement exists for this calendar month.' : 'Water statement is missing.'];
  const water = matches[0];
  const problems: string[] = [];
  if (water.readings_complete !== true) problems.push(`A complete set of water readings has not been explicitly confirmed for ${month}. Open Water Meter and use “Save All” to confirm the readings.`);
  const byFlat = new Map<number, typeof water.flats[number]>();
  for (const reading of water.flats) {
    if (byFlat.has(reading.flat)) problems.push(`Flat ${reading.flat} has duplicate meter readings.`);
    byFlat.set(reading.flat, reading);
  }
  for (const flat of data.flats) {
    const reading = byFlat.get(flat);
    if (!reading) problems.push(`Flat ${flat} has no meter reading.`);
    else if (!Number.isFinite(reading.opening_reading) || !Number.isFinite(reading.closing_reading) || reading.opening_reading < 0 || reading.closing_reading < reading.opening_reading) {
      problems.push(`Flat ${flat} has an invalid meter reading.`);
    }
  }
  return problems;
}

function validateLedgerForClose(data: ApartmentData, month: string, m: MaintenanceStatement): string[] {
  const problems: string[] = [];
  const finite = (value: unknown) => typeof value === 'number' && Number.isFinite(value);
  for (const [label, value] of [['opening cash', m.cash_opening], ['opening bank', m.bank_opening], ['recorded cash balance', m.cash_balance], ['recorded bank balance', m.bank_balance]] as const) {
    if (!finite(value)) problems.push(`${label} is missing or non-finite.`);
  }
  const seen = new Set<number>();
  for (const flat of m.flats) {
    if (seen.has(flat.flat)) problems.push(`Flat ${flat.flat} has duplicate maintenance rows.`);
    seen.add(flat.flat);
    if (!data.flats.includes(flat.flat)) problems.push(`Flat ${flat.flat} is not in the configured apartment list.`);
    if (!finite(flat.actual) || flat.actual < 0) problems.push(`Flat ${flat.flat} has an invalid billed amount.`);
    if (!finite(flat.paid) || flat.paid < 0) problems.push(`Flat ${flat.flat} has an invalid paid amount.`);
    if (!finite(flat.pending)) problems.push(`Flat ${flat.flat} has an invalid pending amount.`);

    const payable = flat.total_payable ?? (flat.actual + (flat.previous_pending || 0));
    if (!finite(payable)) problems.push(`Flat ${flat.flat} has an invalid total payable amount.`);
    else if (finite(flat.paid) && finite(flat.pending) && Math.abs(flat.pending - money(payable - flat.paid)) > 0.01) {
      problems.push(`Flat ${flat.flat} pending dues do not reconcile to total payable less payments.`);
    }
    if ((flat.paid || 0) > 0 && !['Cash', 'Online', 'Bank'].includes(flat.mode)) problems.push(`Flat ${flat.flat} has an unsupported payment channel.`);
  }
  for (const flat of data.flats) if (!seen.has(flat)) problems.push(`Flat ${flat} is missing from the maintenance statement.`);
  for (const flat of m.flats) {
    const receipts = flat.receipts;
    if (receipts !== undefined) {
      if (!Array.isArray(receipts)) problems.push(`Flat ${flat.flat} has malformed payment receipt history.`);
      else {
        let receiptTotal = 0;
        for (const receipt of receipts) {
          if (!finite(receipt.amount) || receipt.amount <= 0 || !['Cash', 'Online', 'Bank'].includes(receipt.mode)) {
            problems.push(`Flat ${flat.flat} has an invalid payment receipt.`);
          } else receiptTotal += receipt.amount;
        }
        if (Math.abs(receiptTotal - (flat.paid || 0)) > 0.01) problems.push(`Flat ${flat.flat} receipt history does not reconcile to cumulative payments.`);
      }
    }
  }
  for (const [label, rows] of [['inflow', m.inflows], ['expense', m.expenses]] as const) {
    for (const row of rows) {
      if (!finite(row.amount) || row.amount < 0) problems.push(`A ${label} has a missing or invalid amount.`);
      if (row.type !== undefined && row.type !== 'Cash' && row.type !== 'Bank') problems.push(`A ${label} has an unsupported account channel.`);
    }
  }
  for (const transfer of m.transfers || []) {
    if (!finite(transfer.amount) || transfer.amount <= 0 || (transfer.from !== 'Cash' && transfer.from !== 'Bank') || (transfer.to !== 'Cash' && transfer.to !== 'Bank') || transfer.from === transfer.to) problems.push('A transfer has invalid amount or account channels.');
  }
  for (const movement of m.fd_movements || []) {
    if (!finite(movement.amount) || movement.amount <= 0) problems.push('A fixed deposit movement has a missing or invalid amount.');
    if (!['deposit', 'interest', 'redemption', 'premature'].includes(movement.type)) problems.push('A fixed deposit movement has an unsupported type.');
    if (!movement.fd_id || !(data.fixed_deposits || []).some(fd => fd.id === movement.fd_id)) problems.push('A fixed deposit movement references an unknown FD.');
    if (movement.date && canonicalMonthLabel(movement.date) !== canonicalMonthLabel(m.sheet_name)) {
      problems.push(`A fixed deposit movement dated ${movement.date} does not belong to ${m.sheet_name}.`);
    }
  }
  return problems;
}

function roundedLedgerBalance(m: MaintenanceStatement, channel: 'Cash' | 'Bank'): number {
  const opening = channel === 'Cash' ? m.cash_opening : m.bank_opening;
  const receipts = m.flats.reduce((sum, flat) => {
    if (flat.receipts) return sum + flat.receipts.reduce((receiptSum, receipt) => {
      const receiptChannel = receipt.mode === 'Cash' ? 'Cash' : 'Bank';
      return receiptChannel === channel ? receiptSum + receipt.amount : receiptSum;
    }, 0);
    const paymentChannel = flat.mode === 'Cash' ? 'Cash' : flat.mode === 'Online' || flat.mode === 'Bank' ? 'Bank' : null;
    return paymentChannel === channel ? sum + flat.paid : sum;
  }, 0);
  const inflows = m.inflows.reduce((sum, item) => sum + ((item.type || 'Cash') === channel ? item.amount : 0), 0);
  // Only settled expenses move money. Billed rows stay as accrued liabilities until marked paid, and a
  // payroll loan deduction is counted as a matching recovery inflow so gross salary remains visible.
  const expenses = m.expenses.reduce((sum, item) => {
    if ((item.status || 'Paid') === 'Billed') return sum;
    return (item.type || 'Cash') === channel ? sum + item.amount : sum;
  }, 0);
  const salaryRecoveries = m.expenses.reduce((sum, item) => {
    if ((item.status || 'Paid') === 'Billed') return sum;
    return (item.type || 'Cash') === channel ? sum + (item.salary_loan_deduction || 0) : sum;
  }, 0);
  const transfers = (m.transfers || []).reduce((sum, item) => sum + (item.to === channel ? item.amount : 0) - (item.from === channel ? item.amount : 0), 0);
  // Fixed deposits only move money through the bank account.
  const fdMovements = channel === 'Bank'
    ? (m.fd_movements || []).reduce((sum, item) => sum + (item.type === 'deposit' ? -item.amount : item.amount), 0)
    : 0;
  return money(opening + receipts + inflows + salaryRecoveries - expenses + transfers + fdMovements);
}

export function closeCycle(month: string, discrepancyReason = ''): ApartmentData {
  const data = getApartmentData();
  const cycle = assertCycleOpen(data, month);
  const maintenance = getMaintenance(data, month);
  const problems = [...validateLedgerForClose(data, month, maintenance), ...validateWaterForClose(data, month)];
  if (problems.length) throw new Error(`Cannot close this cycle yet:\n• ${problems.slice(0, 8).join('\n• ')}${problems.length > 8 ? `\n• and ${problems.length - 8} more issue(s)` : ''}`);
  const expectedCash = roundedLedgerBalance(maintenance, 'Cash');
  const expectedBank = roundedLedgerBalance(maintenance, 'Bank');
  const cashMismatch = Math.abs(expectedCash - maintenance.cash_balance) > 0.01;
  const bankMismatch = Math.abs(expectedBank - maintenance.bank_balance) > 0.01;
  if ((cashMismatch || bankMismatch) && !discrepancyReason.trim()) {
    throw new Error(`Balance reconciliation needs review. Ledger: Cash ₹${expectedCash.toFixed(2)}, Bank ₹${expectedBank.toFixed(2)}. Recorded: Cash ₹${maintenance.cash_balance.toFixed(2)}, Bank ₹${maintenance.bank_balance.toFixed(2)}. Enter a close note explaining the discrepancy to continue.`);
  }
  // The transaction ledger is authoritative: reconcile the recorded mirror and roll the real balance
  // into the next cycle instead of carrying a stale stored figure forward.
  const recordedCashBefore = maintenance.cash_balance;
  const recordedBankBefore = maintenance.bank_balance;
  maintenance.cash_balance = expectedCash;
  maintenance.bank_balance = expectedBank;
  maintenance.total_balance = money(expectedCash + expectedBank);
  const before = { ...cycle };
  cycle.status = 'closed';
  cycle.closed_at = now();
  cycle.closed_by = 'Local app admin (client-side role)';
  cycle.close_reason = discrepancyReason.trim() || 'Closed after cycle checklist review.';
  cycle.closed_cash_balance = expectedCash;
  cycle.closed_bank_balance = expectedBank;
  audit(data, {
    month,
    action: 'closed',
    reason: cycle.close_reason,
    before: before as unknown as Record<string, unknown>,
    after: {
      ...cycle,
      recorded_cash_before_close: recordedCashBefore,
      recorded_bank_before_close: recordedBankBefore,
      reconciled_cash_balance: expectedCash,
      reconciled_bank_balance: expectedBank
    }
  });

  // Automatically roll forward and open next month
  try {
    const nextMonth = nextMonthLabel(month);
    performRollover(data, month, nextMonth);
  } catch (err) {
    console.warn('Auto-rollover warning:', err);
  }

  persist(data);
  return data;
}

/**
 * Unpaid (Billed) bills follow the money: they move into the newly opened cycle as accrued
 * liabilities so they can still be settled there, while the cycle that accrued them keeps its record.
 */
function carryForwardBilledExpenses(data: ApartmentData, previous: MaintenanceStatement, nextMonth: string): void {
  const next = data.maintenance_statements.find(item => sameCalendarMonth(item.sheet_name, nextMonth));
  if (!next) return;
  next.expenses = next.expenses || [];
  const known = new Set(next.expenses.map(item => item.carried_origin_id).filter(Boolean) as string[]);
  const carried: ExpenseItem[] = [];
  for (const expense of previous.expenses || []) {
    if ((expense.status || 'Paid') !== 'Billed') continue;
    const originId = expense.carried_origin_id || expense.id;
    if (!originId || known.has(originId)) continue;
    known.add(originId);
    carried.push({
      ...expense,
      id: makeId('exp'),
      status: 'Billed',
      carried_origin_id: originId,
      carried_from: previous.sheet_name
    });
  }
  if (carried.length) next.expenses.push(...carried);
}

function performRollover(data: ApartmentData, previousMonth: string, nextMonth: string): void {
  const previousCycle = data.cycles?.[previousMonth];
  if (!previousCycle || previousCycle.status !== 'closed') return;

  const previousMaintenance = data.maintenance_statements.find(item => sameCalendarMonth(item.sheet_name, previousMonth));
  const previousWater = data.water_statements.find(item => sameCalendarMonth(item.sheet_name, previousMonth));
  if (!previousMaintenance || !previousWater) return;

  const previousCash = previousCycle.closed_cash_balance ?? previousMaintenance.cash_balance;
  const previousBank = previousCycle.closed_bank_balance ?? previousMaintenance.bank_balance;

  const dues = Object.fromEntries(data.flats.map(flat => {
    const row = previousMaintenance.flats.find(f => f.flat === flat);
    return [flat, row ? row.pending : 0];
  }));

  const previousReadings = new Map(previousWater.flats.map(f => [f.flat, f.closing_reading]));

  const nextMaint = data.maintenance_statements.find(item => sameCalendarMonth(item.sheet_name, nextMonth));
  const nextWater = data.water_statements.find(item => sameCalendarMonth(item.sheet_name, nextMonth));

  if (nextMaint && nextWater) {
    nextMaint.cash_opening = previousCash;
    nextMaint.bank_opening = previousBank;
    nextMaint.opening_dues = dues;
    for (const flat of nextMaint.flats) {
      const arrears = dues[flat.flat] || 0;
      flat.previous_pending = arrears;
      flat.total_payable = money(flat.actual + arrears);
      flat.pending = money(flat.total_payable - flat.paid);
      flat.status = flat.pending < -1 ? 'Advance' : (flat.pending <= 1 ? 'Paid' : (flat.paid > 0 ? 'Partial' : 'Due'));
    }
    nextMaint.dues_list = nextMaint.flats.filter(f => f.pending > 1).map(f => ({ item: `Flat ${f.flat}`, amount: f.pending }));

    for (const flat of nextWater.flats) {
      const reading = previousReadings.get(flat.flat);
      if (reading !== undefined && Number.isFinite(reading)) {
        flat.opening_reading = reading;
      }
      flat.pending_amount = dues[flat.flat] || 0;
      flat.total_payable = money(flat.actual_amount + flat.pending_amount);
    }
    nextWater.readings_complete = false;
    data.cycles![nextMonth] = { status: 'open', opened_at: now() };
  } else {
    const config = data.billing_config_history[data.billing_config_history.length - 1];
    const nextFlats = data.flats.map(flatNumber => {
      const arrears = dues[flatNumber] || 0;
      return {
        flat: flatNumber,
        actual: 0,
        previous_pending: arrears,
        total_payable: arrears,
        paid: 0,
        pending: arrears,
        mode: (arrears <= 1 ? 'Paid' : 'Due') as any,
        status: (arrears < -1 ? 'Advance' : (arrears > 1 ? 'Due' : 'Paid')) as any
      };
    });
    const newMaintenance: MaintenanceStatement = {
      sheet_name: nextMonth,
      title: `Rockcliff 'B' Block Maintenance for ${nextMonth}`,
      flats: nextFlats,
      inflows: [], expenses: [], transfers: [], opening_dues: dues,
      cash_opening: previousCash, bank_opening: previousBank,
      cash_total_in: 0, bank_total_in: 0,
      cash_total_out: 0, bank_total_out: 0,
      cash_balance: previousCash, bank_balance: previousBank, total_balance: money(previousCash + previousBank),
      dues_list: nextFlats.filter(flat => flat.pending > 1).map(flat => ({ item: `Flat ${flat.flat}`, amount: flat.pending })),
      legacy_previous_dues: true
    };
    const newWater: WaterStatement = {
      ...previousWater,
      sheet_name: nextMonth,
      title: `Rockcliff 'B' Block Water Billing for ${nextMonth}`,
      reading_date: null,
      days: 30,
      tanker_bill: 0, electricity_bill: 0,
      common_utilization: config?.common_utilization ?? previousWater.common_utilization,
      net_electricity: 0,
      mandatory_maintenance: config?.mandatory_maintenance ?? previousWater.mandatory_maintenance,
      total_water_consumption_liters: 0, avg_per_day_liters: 0, liter_per_charge: 0,
      readings_complete: false,
      flats: data.flats.map(flat => {
        const reading = previousReadings.get(flat) ?? 0;
        return {
          flat, opening_reading: reading, closing_reading: reading, liters: 0, avg_per_day: 0, water_charge: 0,
          mandatory_maintenance: config?.mandatory_maintenance ?? previousWater.mandatory_maintenance,
          actual_amount: 0, pending_amount: dues[flat] || 0, total_payable: dues[flat] || 0
        };
      })
    };
    data.maintenance_statements.unshift(newMaintenance);
    data.water_statements.unshift(newWater);
    data.cycles![nextMonth] = { status: 'open', opened_at: now() };
  }

  carryForwardBilledExpenses(data, previousMaintenance, nextMonth);

  audit(data, {
    month: nextMonth,
    action: 'opened',
    reason: `Automatically opened ${nextMonth} following the closure of ${previousMonth}.`,
    after: { previous_month: previousMonth, cash_opening: previousCash, bank_opening: previousBank, opening_dues: dues }
  });
}

export function openNextCycle(previousMonth: string): ApartmentData {
  const data = getApartmentData();
  const nextMonth = nextMonthLabel(previousMonth);
  performRollover(data, previousMonth, nextMonth);
  persist(data);
  return data;
}

export function initializeCycle(month: string, targetStatus: 'open' | 'closed' | 'legacy-closed', reason = ''): ApartmentData {
  const data = getApartmentData();
  const cycleLabel = Object.keys(data.cycles || {}).find(label => sameCalendarMonth(label, month));
  const cycle = cycleLabel ? data.cycles?.[cycleLabel] : undefined;
  if (!cycleLabel || !cycle || cycle.status !== 'initialization-required') {
    throw new Error('Only a cycle awaiting explicit initialization can be initialized.');
  }

  const orderedCycles = Object.keys(data.cycles || {}).sort((a, b) => monthSortKey(a) - monthSortKey(b));
  const latestCycle = orderedCycles[orderedCycles.length - 1];

  if (targetStatus === 'open') {
    if (cycleLabel !== latestCycle) {
      throw new Error('Only the latest cycle can be initialized as open.');
    }
    const hasAnotherOpen = Object.entries(data.cycles || {}).some(([label, state]) => !sameCalendarMonth(label, cycleLabel) && state.status === 'open');
    if (hasAnotherOpen) {
      throw new Error('Another cycle is already open. Close that cycle before opening this month.');
    }
    cycle.status = 'open';
    cycle.opened_at = now();
  } else if (targetStatus === 'closed') {
    cycle.status = 'closed';
    cycle.closed_at = now();
    cycle.closed_by = 'Local app admin (client-side role)';
    cycle.close_reason = reason.trim() || 'Explicitly initialized as closed by administrator.';
    const m = data.maintenance_statements.find(item => sameCalendarMonth(item.sheet_name, cycleLabel));
    if (m) {
      cycle.closed_cash_balance = m.cash_balance;
      cycle.closed_bank_balance = m.bank_balance;
    }
  } else {
    cycle.status = 'legacy-closed';
    cycle.close_reason = reason.trim() || 'Locked as legacy historical period.';
  }

  audit(data, {
    month: cycleLabel,
    action: 'legacy.initialized',
    reason: reason.trim() || `Initialized as ${targetStatus}`,
    after: { ...cycle } as unknown as Record<string, unknown>
  });
  persist(data);
  return data;
}

export function openCycle(month: string, reason = ''): ApartmentData {
  const data = getApartmentData();
  const cycleLabel = Object.keys(data.cycles || {}).find(label => sameCalendarMonth(label, month));
  const cycle = cycleLabel ? data.cycles?.[cycleLabel] : undefined;
  if (!cycleLabel || !cycle) throw new Error(`Cycle “${month}” was not found.`);
  if (cycle.status === 'open') return data;

  // Single open cycle constraint
  const alreadyOpen = Object.entries(data.cycles || {}).find(([l, s]) => !sameCalendarMonth(l, month) && s.status === 'open');
  if (alreadyOpen) {
    throw new Error(`Only one cycle can be open at a time. Close “${alreadyOpen[0]}” before opening “${month}”.`);
  }

  const before = { ...cycle };
  cycle.status = 'open';
  cycle.opened_at = now();
  delete cycle.closed_at;
  delete cycle.closed_by;
  delete cycle.close_reason;
  delete cycle.closed_cash_balance;
  delete cycle.closed_bank_balance;
  audit(data, {
    month: cycleLabel,
    action: 'opened',
    reason: reason.trim() || `Opened ${cycleLabel}`,
    before: before as unknown as Record<string, unknown>,
    after: { ...cycle } as unknown as Record<string, unknown>
  });
  persist(data);
  return data;
}

export function reopenCycle(month: string, reason: string): ApartmentData {
  const data = getApartmentData();
  const cycleLabel = Object.keys(data.cycles || {}).find(label => sameCalendarMonth(label, month));
  const cycle = cycleLabel ? data.cycles?.[cycleLabel] : undefined;
  if (!cycleLabel || !cycle || cycle.status !== 'closed') throw new Error('Only a genuinely closed cycle can be reopened; legacy-closed periods cannot be reopened as if reconciled.');
  const orderedCycles = Object.keys(data.cycles || {}).sort((a, b) => monthSortKey(a) - monthSortKey(b));
  const latestCycle = orderedCycles[orderedCycles.length - 1];
  if (cycleLabel !== latestCycle) throw new Error('Only the latest closed cycle can be reopened. Reopening an older month would leave successor balances and arrears inconsistent.');
  if (!reason.trim()) throw new Error('An audit reason is required to reopen a cycle.');
  if (Object.entries(data.cycles || {}).some(([label, state]) => !sameCalendarMonth(label, month) && state.status === 'open')) {
    throw new Error('Another month is already open. Close that cycle before reopening this month.');
  }
  const before = { ...cycle };
  cycle.status = 'open';
  delete cycle.closed_at;
  delete cycle.closed_by;
  delete cycle.close_reason;
  delete cycle.closed_cash_balance;
  delete cycle.closed_bank_balance;
  cycle.opened_at = now();
  audit(data, { month: cycleLabel, action: 'reopened', reason: reason.trim(), before: before as unknown as Record<string, unknown>, after: { ...cycle } as unknown as Record<string, unknown> });
  persist(data);
  return data;
}

export function saveContact(contact: DirectoryContact): ApartmentData {
  const data = getApartmentData();
  const idx = data.contacts.findIndex(item => item.id === contact.id);
  const before = idx !== -1 ? { ...data.contacts[idx] } : null;
  if (idx !== -1) data.contacts[idx] = contact;
  else data.contacts.push({ ...contact, id: makeId('c') });
  audit(data, { month: 'directory', action: 'contact.saved', record_id: contact.id, before, after: { ...(idx !== -1 ? contact : data.contacts[data.contacts.length - 1]) } });
  persist(data);
  return data;
}

export function deleteContact(id: string): ApartmentData {
  const data = getApartmentData();
  const before = data.contacts.find(item => item.id === id);
  data.contacts = data.contacts.filter(item => item.id !== id);
  audit(data, { month: 'directory', action: 'contact.deleted', record_id: id, before: before ? { ...before } : null, after: null });
  persist(data);
  return data;
}

export function recordCycleAudit(data: ApartmentData, event: Omit<CycleAuditEvent, 'id' | 'occurred_at' | 'actor'>): void {
  audit(data, event);
}

export function exportApartmentDataBackup(): string {
  const data = getApartmentData();
  return JSON.stringify(data, null, 2);
}

export function importApartmentDataBackup(jsonString: string): ApartmentData {
  let parsed: ApartmentData;
  try {
    parsed = JSON.parse(jsonString) as ApartmentData;
  } catch {
    throw new Error('Invalid JSON backup file. The backup could not be parsed.');
  }

  if (!parsed || !Array.isArray(parsed.water_statements) || !Array.isArray(parsed.maintenance_statements)) {
    throw new Error('The backup file has an invalid shape and does not contain valid apartment statements.');
  }

  const normalized = normalizeData(parsed);
  persist(normalized.data);
  return normalized.data;
}

// ============================================================================
// STAFF LOAN / ADVANCE MANAGEMENT
// ============================================================================

export function addStaffLoan(loan: Omit<StaffLoan, 'id' | 'repayments' | 'status'>): ApartmentData {
  const data = getApartmentData();
  if (!loan.borrower_name || !loan.borrower_name.trim()) {
    throw new Error('Borrower name is required.');
  }
  if (!Number.isFinite(loan.principal_amount) || loan.principal_amount <= 0) {
    throw new Error('A positive loan principal amount is required.');
  }
  if (loan.disbursed_channel !== 'Cash' && loan.disbursed_channel !== 'Bank') {
    throw new Error('Disbursal channel must be Cash or Bank.');
  }
  assertDateInCycle(loan.disbursed_date, loan.disbursed_month_sheet);

  const loanId = makeId('loan');
  let expenseId: string | undefined = undefined;

  // If the disbursal month cycle is open, record an immediate expense and deduct Cash/Bank
  if (data.cycles[loan.disbursed_month_sheet]?.status === 'open') {
    const m = getMaintenance(data, loan.disbursed_month_sheet);
    expenseId = makeId('exp_loan');
    const createdExpense: ExpenseItem = {
      id: expenseId,
      description: `Staff Loan Disbursed - ${loan.borrower_name.trim()}`,
      category: 'Staff Loan / Advance',
      amount: money(loan.principal_amount),
      type: loan.disbursed_channel,
      status: 'Paid',
      date: loan.disbursed_date || now().split('T')[0],
      paid_date: loan.disbursed_date || now().split('T')[0]
    };
    m.expenses.push(createdExpense);
    changeBalance(m, loan.disbursed_channel, 0, createdExpense.amount);
    audit(data, {
      month: loan.disbursed_month_sheet,
      action: 'expense.created',
      record_id: expenseId,
      after: { ...createdExpense }
    });
  }

  const newLoan: StaffLoan = {
    id: loanId,
    borrower_name: loan.borrower_name.trim(),
    designation: loan.designation?.trim() || 'Building Staff',
    principal_amount: money(loan.principal_amount),
    disbursed_date: loan.disbursed_date || now().split('T')[0],
    disbursed_channel: loan.disbursed_channel,
    disbursed_month_sheet: loan.disbursed_month_sheet,
    notes: loan.notes?.trim() || '',
    expense_id: expenseId,
    status: 'Active',
    repayments: []
  };

  if (!Array.isArray(data.staff_loans)) {
    data.staff_loans = [];
  }
  data.staff_loans.push(newLoan);

  audit(data, {
    month: loan.disbursed_month_sheet,
    action: 'loan.created',
    record_id: loanId,
    after: { ...newLoan }
  });

  persist(data);
  return data;
}

export function addLoanRepayment(loanId: string, repayment: Omit<LoanRepayment, 'id'>): ApartmentData {
  const data = getApartmentData();
  const loan = (data.staff_loans || []).find(item => item.id === loanId);
  if (!loan) throw new Error('Loan record not found.');
  const createdDate = repayment.date || now().split('T')[0];
  return addLoanRepaymentInflow(repayment.monthSheet, {
    description: `Staff Loan Repayment - ${loan.borrower_name}${repayment.notes?.trim() ? ` — ${repayment.notes.trim()}` : ''}`,
    amount: repayment.amount,
    type: repayment.channel,
    category: 'Staff Loan Repayment',
    date: createdDate
  }, loan.borrower_name);
}

export function deleteLoanRepayment(loanId: string, repaymentId: string): ApartmentData {
  const data = getApartmentData();
  const loan = (data.staff_loans || []).find(l => l.id === loanId);
  if (!loan) throw new Error('Loan record not found.');

  const rIndex = loan.repayments.findIndex(r => r.id === repaymentId);
  if (rIndex < 0) throw new Error('Repayment record not found.');

  const repayment = loan.repayments[rIndex];
  assertCycleOpen(data, repayment.monthSheet);

  if (repayment.method === 'salary_deduction' || repayment.salary_expense_id) {
    if (!repayment.salary_expense_id) throw new Error('This salary deduction has no linked salary expense. Reconcile it before reverting.');
    const linked = payrollRepaymentsForExpense(data, repayment.salary_expense_id);
    if (!linked.length || linked.some(item => item.repayment.monthSheet !== repayment.monthSheet)) {
      throw new Error('Linked salary-deduction records do not match the salary cycle. Reconcile them before reverting.');
    }
    const m = getMaintenance(data, repayment.monthSheet);
    const expenseIndex = locateExpense(m, repayment.salary_expense_id);
    if (expenseIndex < 0) throw new Error('The linked salary expense is missing. Reconcile it before reverting this deduction.');
    const salaryExpense = m.expenses[expenseIndex];
    const linkedAmount = money(linked.reduce((sum, item) => sum + item.repayment.amount, 0));
    assertPayrollLinksConsistent(salaryExpense, linked);
    if (salaryExpense.status === 'Billed') throw new Error('A billed salary cannot have a settled loan deduction. Reconcile the salary first.');

    // Reverting the setoff removes the deduction and records the gross salary as paid.
    salaryExpense.salary_loan_deduction = undefined;
    salaryExpense.salary_loan_borrower = undefined;
    changeBalance(m, salaryExpense.type || 'Cash', 0, linkedAmount);
    for (const item of linked) {
      item.loan.repayments = (item.loan.repayments || []).filter(existing => existing.id !== item.repayment.id);
      item.loan.status = loanRemaining(item.loan) <= 0.001 ? 'Settled' : 'Active';
      audit(data, { month: item.repayment.monthSheet, action: 'loan.repayment.deleted', record_id: item.repayment.id, before: { ...item.repayment, loan_id: item.loan.id }, reason: 'Salary deduction reverted' });
    }
    audit(data, { month: repayment.monthSheet, action: 'expense.updated', record_id: salaryExpense.id, before: { ...salaryExpense, salary_loan_deduction: linkedAmount }, after: { ...salaryExpense } });
    persist(data);
    return data;
  }

  if (!repayment.inflow_id) {
    throw new Error('This repayment has no linked receipt, so it cannot be safely reverted automatically. Reconcile the receipt link first.');
  }
  const linked = (data.staff_loans || []).flatMap(owner => (owner.repayments || [])
    .filter(item => item.inflow_id === repayment.inflow_id)
    .map(item => ({ loan: owner, repayment: item })));
  if (!linked.length || linked.some(item => item.repayment.monthSheet !== repayment.monthSheet)) {
    throw new Error('Linked loan records do not match the receipt month. Reconcile the loan history before reverting it.');
  }
  linked.forEach(item => assertCycleOpen(data, item.repayment.monthSheet));

  // A receipt may be allocated across loans; removing any allocation reverts the full receipt and all shares.
  const m = getMaintenance(data, repayment.monthSheet);
  const inflowIndex = m.inflows.findIndex(item => item.id === repayment.inflow_id);
  if (inflowIndex < 0) throw new Error('The linked receipt is missing from the statement. Reconcile it before reverting this repayment.');
  const linkedAmount = money(linked.reduce((sum, item) => sum + item.repayment.amount, 0));
  if (Math.abs(linkedAmount - m.inflows[inflowIndex].amount) > 0.01) {
    throw new Error('The linked allocations do not match the receipt amount. Reconcile the loan history before reverting it.');
  }
  const removedInflow = m.inflows[inflowIndex];
  m.inflows.splice(inflowIndex, 1);
  changeBalance(m, removedInflow.type || 'Cash', -removedInflow.amount, 0);

  for (const item of linked) {
    item.loan.repayments = (item.loan.repayments || []).filter(existing => existing.id !== item.repayment.id);
    item.loan.status = loanRemaining(item.loan) <= 0.001 ? 'Settled' : 'Active';
    audit(data, {
      month: item.repayment.monthSheet,
      action: 'loan.repayment.deleted',
      record_id: item.repayment.id,
      before: { ...item.repayment, loan_id: item.loan.id }
    });
  }

  persist(data);
  return data;
}

export function deleteStaffLoan(loanId: string): ApartmentData {
  const data = getApartmentData();
  const loanIndex = (data.staff_loans || []).findIndex(l => l.id === loanId);
  if (loanIndex < 0) throw new Error('Loan record not found.');

  const loan = data.staff_loans![loanIndex];
  if ((loan.repayments || []).length > 0) {
    throw new Error('This loan has repayment history. Revert each linked repayment first, then delete the loan.');
  }

  // If loan disbursal expense was in an open cycle, clean it up
  if (loan.expense_id && data.cycles[loan.disbursed_month_sheet]?.status === 'open') {
    try {
      const m = getMaintenance(data, loan.disbursed_month_sheet);
      const expIdx = m.expenses.findIndex(e => e.id === loan.expense_id);
      if (expIdx >= 0) {
        const removedExp = m.expenses[expIdx];
        m.expenses.splice(expIdx, 1);
        if (removedExp.status !== 'Billed') {
          changeBalance(m, removedExp.type || 'Cash', 0, -removedExp.amount);
        }
      }
    } catch {
      // Ignored if cycle was closed
    }
  }

  // Remove linked inflows in open cycles
  for (const r of loan.repayments) {
    if (r.inflow_id && data.cycles[r.monthSheet]?.status === 'open') {
      try {
        const m = getMaintenance(data, r.monthSheet);
        const inIdx = m.inflows.findIndex(i => i.id === r.inflow_id);
        if (inIdx >= 0) {
          const removedIn = m.inflows[inIdx];
          m.inflows.splice(inIdx, 1);
          changeBalance(m, removedIn.type || 'Cash', -removedIn.amount, 0);
        }
      } catch {
        // Ignored
      }
    }
  }

  data.staff_loans!.splice(loanIndex, 1);

  audit(data, {
    month: loan.disbursed_month_sheet,
    action: 'loan.deleted',
    record_id: loanId,
    before: { ...loan }
  });

  persist(data);
  return data;
}
