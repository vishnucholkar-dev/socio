import React, { useState } from 'react';
import { ApartmentData, MaintenanceStatement, ExpenseItem, UserRole, CycleStatus, InflowItem, BalanceTransfer, StaffLoan, LoanRepayment } from '../types/apartment';
import { sameCalendarMonth } from '../services/storage';
import { formatINR, computeDynamicStatementBalances, entryDateForCycle, todayISODate, fdRowsForStatement } from '../services/calculations';
import type { FdRow } from '../services/calculations';
import { DollarSign, Wallet, CreditCard, Plus, Search, AlertCircle, CheckCircle2, TrendingUp } from './Icons';
import { FixedDepositsPanel } from './FixedDepositsPanel';

interface ExpensesModuleProps {
  currentRole: UserRole;
  selectedMonth: string;
  data: ApartmentData;
  allMaintenanceStatements: MaintenanceStatement[];
  staffLoans?: StaffLoan[];
  onAddExpense: (monthSheet: string, expense: ExpenseItem) => boolean;
  onUpdateExpense: (month: string, id: string, expense: ExpenseItem) => boolean;
  onDeleteExpense: (month: string, id: string) => boolean;
  onAddInflow: (month: string, inflow: InflowItem) => boolean;
  onAddLoanRepaymentInflow?: (month: string, inflow: InflowItem, borrower: string) => boolean;
  onLinkLoanRepaymentInflow?: (month: string, inflowId: string, borrower: string) => boolean;
  onUpdateInflow: (month: string, id: string, inflow: InflowItem) => boolean;
  onDeleteInflow: (month: string, id: string) => boolean;
  onAddTransfer: (month: string, transfer: Omit<BalanceTransfer, 'id'>) => boolean;
  onUpdateTransfer: (month: string, id: string, transfer: Omit<BalanceTransfer, 'id'>) => boolean;
  onDeleteTransfer: (month: string, id: string) => boolean;
  onAdjustBalance?: (month: string, channel: 'Cash' | 'Bank', adjustment: { type: 'delta' | 'exact'; amount: number; reason?: string }) => boolean;
  onAddStaffLoan?: (loan: Omit<StaffLoan, 'id' | 'repayments' | 'status'>) => boolean;
  onAddLoanRepayment?: (loanId: string, repayment: Omit<LoanRepayment, 'id'>) => boolean;
  onDeleteLoanRepayment?: (loanId: string, repaymentId: string) => boolean;
  onDeleteStaffLoan?: (loanId: string) => boolean;
  onAddFixedDeposit?: (month: string, input: { institution: string; fd_number?: string; principal_amount: number; interest_rate: number; start_date: string; maturity_date: string; payout_mode?: 'Cumulative' | 'Payout'; notes?: string }) => boolean;
  onRecordFdInterest?: (month: string, fdId: string, amount: number, date: string, notes?: string) => boolean;
  onRedeemFixedDeposit?: (month: string, fdId: string, amount: number, date: string, kind: 'maturity' | 'premature', notes?: string) => boolean;
  onDeleteFdMovement?: (month: string, movementId: string) => boolean;
  onDeleteFixedDeposit?: (fdId: string) => boolean;
  cycleStatus?: CycleStatus;
  openCycles?: string[];
  onOpenCycle?: (month: string) => void;
  allowOpenAction?: boolean;
}

const PRESET_EXPENSE_CATEGORIES = [
  'Water Tankers',
  'Security & Watchman',
  'Staff Salary (Laxman)',
  'Staff Loan / Advance',
  'Electricity / Power',
  'Garbage Collection',
  'Lift AMC',
  'Borewell & Motor',
  'Plumbing',
  'Electrical',
  'Cleaning & Housekeeping',
  'Maintenance & Repairs',
  'Miscellaneous'
];

const PRESET_INFLOW_CATEGORIES = [
  'Staff Loan Repayment',
  'Vendor Ad Rent (Lift / Gate Displays)',
  'Bank Savings Interest',
  'Scrap & Recyclable Sales',
  'Festival & Event Contributions',
  'Move-in / Move-out Charges',
  'Clubhouse / Terrace Booking',
  'Donation & Sponsorship',
  'Miscellaneous Society Inflow'
];

function getFirstOfMonth(monthLabel: string): string {
  const d = new Date(`${monthLabel} 1 UTC`);
  if (isNaN(d.getTime())) return new Date().toISOString().split('T')[0];
  const y = d.getUTCFullYear();
  const m = String(d.getUTCMonth() + 1).padStart(2, '0');
  return `${y}-${m}-01`;
}

function getLastOfMonth(monthLabel: string): string {
  const d = new Date(`${monthLabel} 1 UTC`);
  if (isNaN(d.getTime())) return new Date().toISOString().split('T')[0];
  const y = d.getUTCFullYear();
  const m = d.getUTCMonth() + 1;
  const lastDay = new Date(Date.UTC(y, m, 0)).getUTCDate();
  return `${y}-${String(m).padStart(2, '0')}-${String(lastDay).padStart(2, '0')}`;
}

export const ExpensesModule: React.FC<ExpensesModuleProps> = ({
  currentRole,
  selectedMonth,
  data,
  allMaintenanceStatements,
  staffLoans = [],
  onAddExpense,
  onUpdateExpense,
  onDeleteExpense,
  onAddInflow,
  onAddLoanRepaymentInflow,
  onLinkLoanRepaymentInflow,
  onUpdateInflow,
  onDeleteInflow,
  onAddTransfer,
  onUpdateTransfer,
  onDeleteTransfer,
  onAdjustBalance,
  onAddStaffLoan,
  onAddLoanRepayment,
  onDeleteLoanRepayment,
  onDeleteStaffLoan,
  onAddFixedDeposit,
  onRecordFdInterest,
  onRedeemFixedDeposit,
  onDeleteFdMovement,
  onDeleteFixedDeposit,
  cycleStatus = 'legacy-closed',
  openCycles,
  onOpenCycle,
  allowOpenAction = false
}) => {
  const matchingStatements = allMaintenanceStatements.filter(m => sameCalendarMonth(m.sheet_name, selectedMonth));
  const currentStatement = matchingStatements.length === 1 ? matchingStatements[0] : undefined;
  const canEdit = currentRole === 'admin' && cycleStatus === 'open' && matchingStatements.length === 1;

  const [activeTab, setActiveTab] = useState<'all' | 'Cash' | 'Bank' | 'loans' | 'fd'>('all');
  const [selectedCategory, setSelectedCategory] = useState<string>('all');
  const [searchQuery, setSearchQuery] = useState('');

  // FD movements are shown read-only here; they are managed from the FD panel.
  const fdViewRows = currentStatement ? fdRowsForStatement(currentStatement, data.fixed_deposits) : { outflows: [] as FdRow[], inflows: [] as FdRow[] };
  const fdRowsVisible = activeTab === 'all' || activeTab === 'Bank';
  const matchesFdSearch = (row: FdRow) =>
    !searchQuery.trim() || `${row.label} ${row.institution} ${row.fd_number || ''}`.toLowerCase().includes(searchQuery.trim().toLowerCase());
  const fdOutflowRows = fdRowsVisible ? fdViewRows.outflows.filter(matchesFdSearch) : [];
  const fdInflowRows = fdRowsVisible ? fdViewRows.inflows.filter(matchesFdSearch) : [];

  // Modal State
  const [showAddModal, setShowAddModal] = useState(false);
  const [targetCycle, setTargetCycle] = useState<string>(selectedMonth);
  const [entryDate, setEntryDate] = useState<string>(() => entryDateForCycle(selectedMonth).date);
  const [desc, setDesc] = useState('');
  const [amt, setAmt] = useState<number>(0);
  const [category, setCategory] = useState('');
  const [inflowCategory, setInflowCategory] = useState('');
  const [inflowBorrower, setInflowBorrower] = useState('');
  const [linkingInflow, setLinkingInflow] = useState<InflowItem | null>(null);
  const [linkingInflowId, setLinkingInflowId] = useState<string | null>(null);
  const [linkingBorrower, setLinkingBorrower] = useState('');
  const [expenseType, setExpenseType] = useState<'Cash' | 'Bank'>('Cash');
  const [entryKind, setEntryKind] = useState<'expense' | 'inflow' | 'transfer'>('expense');
  const [expenseStatus, setExpenseStatus] = useState<'Paid' | 'Billed'>('Paid');
  const [salaryRecoveryEnabled, setSalaryRecoveryEnabled] = useState(false);
  const [salaryLoanBorrower, setSalaryLoanBorrower] = useState('');
  const [salaryLoanDeduction, setSalaryLoanDeduction] = useState<number>(0);
  const [editingExpense, setEditingExpense] = useState<ExpenseItem | null>(null);
  const [editingExpenseId, setEditingExpenseId] = useState<string | null>(null);
  const [inflowDescription, setInflowDescription] = useState('');
  const [inflowAmount, setInflowAmount] = useState<number>(0);
  const [inflowType, setInflowType] = useState<'Cash' | 'Bank'>('Cash');
  const [transferDescription, setTransferDescription] = useState('');
  const [transferAmount, setTransferAmount] = useState<number>(0);
  const [transferFrom, setTransferFrom] = useState<'Cash' | 'Bank'>('Cash');
  const [editingInflowId, setEditingInflowId] = useState<string | null>(null);
  const [editingTransferId, setEditingTransferId] = useState<string | null>(null);

  // Balance Adjustment Modal State
  const [showAdjustModal, setShowAdjustModal] = useState(false);
  const [adjustChannel, setAdjustChannel] = useState<'Cash' | 'Bank'>('Bank');
  const [adjustType, setAdjustType] = useState<'exact' | 'delta'>('exact');
  const [adjustAmount, setAdjustAmount] = useState<string>('');
  const [adjustReason, setAdjustReason] = useState<string>('');
  const [adjustError, setAdjustError] = useState<string | null>(null);

  // Settlement (Mark as Paid) Modal State
  const [settlingExpense, setSettlingExpense] = useState<ExpenseItem | null>(null);
  const [settleChannel, setSettleChannel] = useState<'Cash' | 'Bank'>('Bank');
  const [settleDate, setSettleDate] = useState<string>(() => new Date().toISOString().slice(0, 10));

  // Staff Loan Modals State
  const [showLoanModal, setShowLoanModal] = useState(false);
  const [loanBorrower, setLoanBorrower] = useState('Laxman (Watchman)');
  const [loanDesignation, setLoanDesignation] = useState('Building Watchman');
  const [loanPrincipal, setLoanPrincipal] = useState<number>(5000);
  const [loanChannel, setLoanChannel] = useState<'Cash' | 'Bank'>('Cash');
  const [loanDate, setLoanDate] = useState<string>(() => getFirstOfMonth(selectedMonth));
  const [loanCycle, setLoanCycle] = useState<string>(selectedMonth);
  const [loanNotes, setLoanNotes] = useState('');

  // Repayment Modal State
  const [repaymentLoan, setRepaymentLoan] = useState<StaffLoan | null>(null);
  const [repaymentAmount, setRepaymentAmount] = useState<number>(1000);
  const [repaymentChannel, setRepaymentChannel] = useState<'Cash' | 'Bank'>('Cash');
  const [repaymentDate, setRepaymentDate] = useState<string>(() => getFirstOfMonth(selectedMonth));
  const [repaymentCycle, setRepaymentCycle] = useState<string>(selectedMonth);
  const [repaymentNotes, setRepaymentNotes] = useState('');

  if (!currentStatement) {
    return (
      <div className="p-8 text-center bg-white rounded-2xl border border-slate-200">
        <AlertCircle size={32} className="mx-auto text-amber-500 mb-2" />
        <h3 className="text-lg font-bold text-slate-800">{matchingStatements.length > 1 ? 'Duplicate Statements Found' : 'No Statement Available'}</h3>
        <p className="text-sm text-slate-500">{matchingStatements.length > 1 ? 'Editing is disabled until the duplicate month data is reconciled.' : 'Please choose another month from the top bar.'}</p>
      </div>
    );
  }

  const dynamicBalances = computeDynamicStatementBalances(currentStatement);
  const normalizeBorrower = (name: string) => name.trim().replace(/\s+/g, ' ').toLocaleLowerCase();
  const borrowerOptions = Array.from(new Map(
    staffLoans
      .filter(loan => Math.max(0, loan.principal_amount - (loan.repayments || []).reduce((sum, repayment) => sum + repayment.amount, 0)) > 0)
      .map(loan => [normalizeBorrower(loan.borrower_name), loan.borrower_name.trim()])
  ).values()).map(name => ({
    name,
    outstanding: staffLoans
      .filter(loan => normalizeBorrower(loan.borrower_name) === normalizeBorrower(name))
      .reduce((sum, loan) => sum + Math.max(0, loan.principal_amount - (loan.repayments || []).reduce((total, repayment) => total + repayment.amount, 0)), 0)
  }));
  const selectedBorrowerBalance = borrowerOptions.find(option => normalizeBorrower(option.name) === normalizeBorrower(inflowBorrower))?.outstanding || 0;
  const salaryBorrowerNames = Array.from(new Map(staffLoans.map(loan => [normalizeBorrower(loan.borrower_name), loan.borrower_name.trim()])).values());
  const salaryBorrowerOptions = salaryBorrowerNames.map(name => {
    const borrowerKey = normalizeBorrower(name);
    const outstanding = staffLoans
      .filter(loan => normalizeBorrower(loan.borrower_name) === borrowerKey)
      .reduce((sum, loan) => {
        const repaid = (loan.repayments || []).reduce((total, repayment) => total + repayment.amount, 0);
        const beingEdited = editingExpense?.id
          ? (loan.repayments || []).filter(repayment => repayment.salary_expense_id === editingExpense.id).reduce((total, repayment) => total + repayment.amount, 0)
          : 0;
        return sum + Math.max(0, loan.principal_amount - repaid + beingEdited);
      }, 0);
    return { name, outstanding };
  }).filter(option => option.outstanding > 0);
  const selectedSalaryBorrowerBalance = salaryBorrowerOptions.find(option => normalizeBorrower(option.name) === normalizeBorrower(salaryLoanBorrower))?.outstanding || 0;
  const inflowIsLinkedToLoan = (inflow: InflowItem) => Boolean(inflow.id && staffLoans.some(loan => (loan.repayments || []).some(repayment => repayment.inflow_id === inflow.id)));
  const loanAllocationsForInflow = (inflow: InflowItem) => inflow.id
    ? staffLoans.flatMap(loan => (loan.repayments || [])
      .filter(repayment => repayment.inflow_id === inflow.id)
      .map(repayment => ({ loan, repayment })))
    : [];
  const isUnlinkedLoanReceipt = (inflow: InflowItem) => inflow.category === 'Staff Loan Repayment' && !inflowIsLinkedToLoan(inflow);
  // A single receipt may be split across several loans; reverting any share reverses the whole receipt.
  const repaymentSharesFor = (repayment: LoanRepayment) => repayment.inflow_id
    ? staffLoans.flatMap(loan => (loan.repayments || [])
      .filter(item => item.inflow_id === repayment.inflow_id)
      .map(item => ({ loan, repayment: item })))
    : repayment.salary_expense_id
      ? staffLoans.flatMap(loan => (loan.repayments || [])
        .filter(item => item.salary_expense_id === repayment.salary_expense_id)
        .map(item => ({ loan, repayment: item })))
      : [];

  // Filter expenses
  const filteredExpenses = currentStatement.expenses.filter(e => {
    if (activeTab !== 'all' && (e.type || 'Cash') !== activeTab) return false;
    if (selectedCategory !== 'all' && e.category !== selectedCategory) return false;
    if (searchQuery && !e.description.toLowerCase().includes(searchQuery.toLowerCase())) return false;
    return true;
  });

  const paidExpenses = currentStatement.expenses.filter(e => e.status !== 'Billed');
  const billedExpenses = currentStatement.expenses.filter(e => e.status === 'Billed');
  const totalPaidExpenseAmount = dynamicBalances.totalPaidExpenses;
  const totalBilledExpenseAmount = billedExpenses.reduce((acc, e) => acc + (e.amount || 0), 0);

  // Category aggregations
  const categoryTotals: { [key: string]: number } = {};
  currentStatement.expenses.forEach(e => {
    const cat = e.category || 'Miscellaneous';
    categoryTotals[cat] = (categoryTotals[cat] || 0) + (e.amount || 0);
  });

  // Inflow category aggregations
  const inflowCategoryTotals: { [key: string]: number } = {};
  currentStatement.inflows.forEach(i => {
    const cat = i.category || 'Miscellaneous Society Inflow';
    inflowCategoryTotals[cat] = (inflowCategoryTotals[cat] || 0) + (i.amount || 0);
  });

  const handleTargetCycleChange = (newCycle: string) => {
    setTargetCycle(newCycle);
    setEntryDate(entryDateForCycle(newCycle).date);
  };

  const openNewEntry = (kind: 'expense' | 'inflow' | 'transfer') => {
    const initialCycle = (openCycles && openCycles.includes(selectedMonth)) ? selectedMonth : (openCycles?.[0] || selectedMonth);
    setTargetCycle(initialCycle);
    setEntryDate(entryDateForCycle(initialCycle).date);
    setEntryKind(kind);
    setEditingExpense(null);
    setEditingExpenseId(null);
    setEditingInflowId(null);
    setEditingTransferId(null);
    setDesc('');
    setAmt(0);
    setCategory('');
    setInflowCategory('');
    setInflowBorrower('');
    setExpenseType('Cash');
    setExpenseStatus('Paid');
    setSalaryRecoveryEnabled(false);
    setSalaryLoanBorrower('');
    setSalaryLoanDeduction(0);
    setInflowDescription('');
    setInflowAmount(0);
    setInflowType('Cash');
    setTransferDescription('');
    setTransferAmount(0);
    setTransferFrom('Cash');
    setShowAddModal(true);
  };

  const openEditExpense = (expense: ExpenseItem, index: number) => {
    if (!canEdit) return;
    setEntryKind('expense');
    setTargetCycle(currentStatement.sheet_name);
    setEntryDate(expense.date || getFirstOfMonth(currentStatement.sheet_name));
    setEditingExpense({ ...expense });
    setEditingExpenseId(expense.id || `legacy-exp-${currentStatement.expenses.indexOf(expense)}` || `legacy-exp-${index}`);
    setEditingInflowId(null);
    setEditingTransferId(null);
    setDesc(expense.description);
    setAmt(expense.amount);
    setCategory(expense.category || 'Miscellaneous');
    setExpenseType(expense.type || 'Cash');
    setExpenseStatus(expense.status || 'Paid');
    setSalaryRecoveryEnabled((expense.salary_loan_deduction || 0) > 0);
    setSalaryLoanBorrower(expense.salary_loan_borrower || '');
    setSalaryLoanDeduction(expense.salary_loan_deduction || 0);
    setShowAddModal(true);
  };

  const openEditInflow = (inflow: InflowItem, index: number) => {
    if (!canEdit) return;
    setEntryKind('inflow');
    setTargetCycle(currentStatement.sheet_name);
    setEntryDate(inflow.date || getFirstOfMonth(currentStatement.sheet_name));
    setEditingExpense(null);
    setEditingExpenseId(null);
    setEditingTransferId(null);
    setEditingInflowId(inflow.id || `legacy-in-${index}`);
    setInflowDescription(inflow.description);
    setInflowAmount(inflow.amount);
    setInflowType(inflow.type || 'Cash');
    setInflowCategory(inflow.category || 'Miscellaneous Society Inflow');
    setInflowBorrower(inflow.loan_borrower || '');
    setShowAddModal(true);
  };

  const openEditTransfer = (transfer: BalanceTransfer, index: number) => {
    if (!canEdit) return;
    setEntryKind('transfer');
    setTargetCycle(currentStatement.sheet_name);
    setEntryDate(transfer.date || getFirstOfMonth(currentStatement.sheet_name));
    setEditingExpense(null);
    setEditingExpenseId(null);
    setEditingInflowId(null);
    setEditingTransferId(transfer.id || `legacy-transfer-${index}`);
    setTransferDescription(transfer.description);
    setTransferAmount(transfer.amount);
    setTransferFrom(transfer.from);
    setShowAddModal(true);
  };

  const handleSaveEntry = (e: React.FormEvent) => {
    e.preventDefault();
    if (!canEdit) return;
    let saved = false;
    const saveMonth = editingExpenseId || editingInflowId || editingTransferId ? currentStatement.sheet_name : targetCycle;

    if (editingInflowId && currentStatement.inflows.some(inflow => inflow.id === editingInflowId && (inflow.category === 'Staff Loan Repayment' || staffLoans.some(loan => (loan.repayments || []).some(r => r.inflow_id === editingInflowId))))) {
      alert('This receipt is linked to a staff loan. Revert it from the loan history, then enter it again to correct the amount or account.');
      return;
    }

    if (entryKind === 'expense') {
      if (!category) {
        alert('Please select an Expense Category.');
        return;
      }
      if (!desc.trim() || !Number.isFinite(amt) || amt <= 0) return;
      const deduction = salaryRecoveryEnabled ? salaryLoanDeduction : 0;
      if (salaryRecoveryEnabled && !category.toLowerCase().includes('salary')) {
        alert('Loan recovery from salary is available only for salary expenses.');
        return;
      }
      if (salaryRecoveryEnabled && expenseStatus !== 'Paid') {
        alert('Record salary loan recovery when the net salary is paid.');
        return;
      }
      if (salaryRecoveryEnabled && !salaryLoanBorrower) {
        alert('Please select the borrower whose loan is being recovered from salary.');
        return;
      }
      if (deduction > amt) {
        alert('The loan deduction cannot be greater than the gross salary.');
        return;
      }
      if (deduction > selectedSalaryBorrowerBalance) {
        alert(`The deduction exceeds this borrower’s outstanding loan balance (${formatINR(selectedSalaryBorrowerBalance)}).`);
        return;
      }
      const next: ExpenseItem = {
        ...(editingExpense || {}),
        description: desc.trim(),
        amount: amt,
        category,
        type: expenseType,
        status: expenseStatus,
        date: entryDate,
        salary_loan_deduction: deduction || undefined,
        salary_loan_borrower: deduction ? salaryLoanBorrower : undefined
      };
      saved = editingExpenseId ? onUpdateExpense(saveMonth, editingExpenseId, next) : onAddExpense(saveMonth, next);
    } else if (entryKind === 'inflow') {
      if (!inflowCategory) {
        alert('Please select an Inflow Category.');
        return;
      }
      if (!inflowDescription.trim() || !Number.isFinite(inflowAmount) || inflowAmount <= 0) return;
      const next: InflowItem = {
        description: inflowDescription.trim(),
        amount: inflowAmount,
        type: inflowType,
        category: inflowCategory,
        date: entryDate
      };
      if (!editingInflowId && inflowCategory === 'Staff Loan Repayment') {
        if (!inflowBorrower) {
          alert('Please select the borrower whose loan is being repaid.');
          return;
        }
        saved = onAddLoanRepaymentInflow
          ? onAddLoanRepaymentInflow(saveMonth, next, inflowBorrower)
          : false;
      } else {
        saved = editingInflowId ? onUpdateInflow(saveMonth, editingInflowId, next) : onAddInflow(saveMonth, next);
      }
    } else {
      if (!Number.isFinite(transferAmount) || transferAmount <= 0) return;
      const destination: 'Cash' | 'Bank' = transferFrom === 'Cash' ? 'Bank' : 'Cash';
      const next = {
        description: transferDescription.trim() || `Transfer ${transferFrom} to ${destination}`,
        amount: transferAmount,
        from: transferFrom,
        to: destination,
        date: entryDate
      };
      saved = editingTransferId ? onUpdateTransfer(saveMonth, editingTransferId, next) : onAddTransfer(saveMonth, next);
    }

    if (!saved) return;
    setDesc('');
    setAmt(0);
    setShowAddModal(false);
    setEditingExpense(null);
    setEditingExpenseId(null);
    setEditingInflowId(null);
    setEditingTransferId(null);
    setInflowDescription('');
    setInflowAmount(0);
    setInflowBorrower('');
    setTransferDescription('');
    setTransferAmount(0);
  };

  const handleSaveLoan = (e: React.FormEvent) => {
    e.preventDefault();
    if (!loanBorrower.trim()) {
      alert('Please enter borrower name.');
      return;
    }
    if (loanPrincipal <= 0) {
      alert('Please enter a positive principal amount.');
      return;
    }
    if (onAddStaffLoan) {
      const ok = onAddStaffLoan({
        borrower_name: loanBorrower.trim(),
        designation: loanDesignation.trim(),
        principal_amount: loanPrincipal,
        disbursed_channel: loanChannel,
        disbursed_date: loanDate,
        disbursed_month_sheet: loanCycle,
        notes: loanNotes.trim()
      });
      if (ok) {
        setShowLoanModal(false);
        setLoanNotes('');
      }
    }
  };

  const handleSaveRepayment = (e: React.FormEvent) => {
    e.preventDefault();
    if (!repaymentLoan) return;
    if (repaymentAmount <= 0) {
      alert('Please enter a positive repayment amount.');
      return;
    }
    const ok = onAddLoanRepaymentInflow
      ? onAddLoanRepaymentInflow(repaymentCycle, {
          description: repaymentNotes.trim() || `Staff Loan Repayment - ${repaymentLoan.borrower_name}`,
          amount: repaymentAmount,
          type: repaymentChannel,
          category: 'Staff Loan Repayment',
          date: repaymentDate
        }, repaymentLoan.borrower_name)
      : onAddLoanRepayment?.(repaymentLoan.id, {
          amount: repaymentAmount,
          channel: repaymentChannel,
          date: repaymentDate,
          monthSheet: repaymentCycle,
          notes: repaymentNotes.trim()
        }) || false;
    if (ok) {
      setRepaymentLoan(null);
      setRepaymentNotes('');
    }
  };

  return (
    <div className="space-y-6">
      {cycleStatus !== 'open' && (
        allowOpenAction && onOpenCycle && currentRole === 'admin' ? (
          <div role="status" className="rounded-2xl border border-amber-300 bg-amber-50/90 p-4 shadow-xs flex flex-col sm:flex-row sm:items-center justify-between gap-3 text-sm text-amber-900">
            <div>
              <span className="font-bold block">
                This cycle is currently awaiting activation.
              </span>
              <span className="text-xs text-amber-800">
                Click the button on the right to open this cycle and enable adding expenses and inflows.
              </span>
            </div>

            <button
              onClick={() => onOpenCycle(selectedMonth)}
              className="px-4 py-2 rounded-xl bg-amber-600 hover:bg-amber-700 text-white text-xs font-bold shadow-sm whitespace-nowrap active:scale-95 transition-all"
            >
              🚀 Open Cycle & Enable Editing
            </button>
          </div>
        ) : (
          <div className="rounded-2xl border border-slate-200 bg-slate-50/90 p-4 shadow-2xs flex items-center space-x-3 text-slate-700">
            <span className="p-2 bg-slate-200/70 rounded-xl text-slate-700 text-sm">🔒</span>
            <div>
              <p className="text-xs font-bold text-slate-900">
                {selectedMonth} is Finalized & Closed
              </p>
              <p className="text-[11px] text-slate-500 mt-0.5">
                All financial records, receipts, and inflows for this period are safely locked and archived.
              </p>
            </div>
          </div>
        )
      )}
      {matchingStatements.length > 1 && <div role="alert" className="rounded-xl border border-rose-200 bg-rose-50 px-4 py-3 text-sm text-rose-800">Duplicate statements exist for this calendar month. Financial edits are disabled.</div>}
      {/* Liquidity & Balance Overview */}
      <div className="grid grid-cols-2 sm:grid-cols-4 gap-4">
        {/* Cash in Hand */}
        <div className="bg-white p-5 rounded-2xl border border-slate-200 shadow-sm relative group">
          <div className="flex items-center justify-between">
            <span className="text-xs font-semibold text-slate-500 uppercase">Cash in Hand</span>
            <div className="flex items-center space-x-1.5">
              {canEdit && onAdjustBalance && (
                <button
                  type="button"
                  onClick={() => {
                    setAdjustChannel('Cash');
                    setAdjustType('exact');
                    setAdjustAmount(String(dynamicBalances.closingCash));
                    setAdjustReason('');
                    setAdjustError(null);
                    setShowAdjustModal(true);
                  }}
                  className="px-2 py-0.5 rounded-lg bg-emerald-50 hover:bg-emerald-100 text-emerald-800 text-[10px] font-bold border border-emerald-200 transition-all shadow-2xs"
                  title="Directly adjust cash balance (positive or negative)"
                >
                  ⚡ Adjust
                </button>
              )}
              <span className="p-2 bg-emerald-50 text-emerald-600 rounded-xl">
                <Wallet size={18} />
              </span>
            </div>
          </div>
          <p className={`text-2xl font-black mt-2 ${dynamicBalances.closingCash < 0 ? 'text-rose-600' : 'text-emerald-600'}`}>
            {formatINR(dynamicBalances.closingCash)}
          </p>
          <p className="text-xs text-slate-400 mt-1">Available gate/petty cash</p>
        </div>

        {/* Bank Balance */}
        <div className="bg-white p-5 rounded-2xl border border-slate-200 shadow-sm relative group">
          <div className="flex items-center justify-between">
            <span className="text-xs font-semibold text-slate-500 uppercase">Bank Balance</span>
            <div className="flex items-center space-x-1.5">
              {canEdit && onAdjustBalance && (
                <button
                  type="button"
                  onClick={() => {
                    setAdjustChannel('Bank');
                    setAdjustType('exact');
                    setAdjustAmount(String(dynamicBalances.closingBank));
                    setAdjustReason('');
                    setAdjustError(null);
                    setShowAdjustModal(true);
                  }}
                  className="px-2 py-0.5 rounded-lg bg-blue-50 hover:bg-blue-100 text-blue-800 text-[10px] font-bold border border-blue-200 transition-all shadow-2xs"
                  title="Directly adjust bank balance (positive or negative)"
                >
                  ⚡ Adjust
                </button>
              )}
              <span className="p-2 bg-blue-50 text-blue-600 rounded-xl">
                <CreditCard size={18} />
              </span>
            </div>
          </div>
          <p className="text-2xl font-black text-blue-600 mt-2">
            {formatINR(dynamicBalances.closingBank)}
          </p>
          <p className="text-xs text-slate-400 mt-1">Society savings account</p>
        </div>

        {/* Total Liquid Funds */}
        <div className="bg-white p-5 rounded-2xl border border-slate-200 shadow-sm">
          <div className="flex items-center justify-between">
            <span className="text-xs font-semibold text-purple-600 uppercase">Total Liquid Funds</span>
            <span className="p-2 bg-purple-50 text-purple-600 rounded-xl">
              <DollarSign size={18} />
            </span>
          </div>
          <p className="text-2xl font-black text-purple-700 mt-2">
            {formatINR(dynamicBalances.totalLiquidFunds)}
          </p>
          <p className="text-xs text-slate-400 mt-1">Cash + Bank combined</p>
        </div>

        {/* Total Expenses / Paid Outflows */}
        <div className="bg-white p-5 rounded-2xl border border-slate-200 shadow-sm">
          <div className="flex items-center justify-between">
            <span className="text-xs font-semibold text-rose-600 uppercase">Paid Outflows</span>
            <span className="p-2 bg-rose-50 text-rose-600 rounded-xl">
              <TrendingUp size={18} />
            </span>
          </div>
          <p className="text-2xl font-black text-rose-600 mt-2">
            {formatINR(totalPaidExpenseAmount)}
          </p>
          <p className="text-xs text-slate-400 mt-1">{paidExpenses.length} paid disbursements</p>
        </div>

        {/* Billed & Unpaid Liabilities */}
        {totalBilledExpenseAmount > 0 && (
          <div className="bg-amber-50/70 p-5 rounded-2xl border border-amber-300 shadow-sm col-span-2 sm:col-span-4 flex flex-col sm:flex-row sm:items-center justify-between gap-3">
            <div className="flex items-center space-x-3">
              <span className="p-2.5 rounded-xl bg-amber-100 text-amber-800 text-lg font-bold">📄</span>
              <div>
                <span className="text-xs font-black uppercase text-amber-900 tracking-wider">
                  Billed Liabilities (Payable Later)
                </span>
                <p className="text-xs text-amber-800 mt-0.5">
                  Invoices received for this cycle but not yet paid out of Cash/Bank balances ({billedExpenses.length} items).
                </p>
              </div>
            </div>

            <div className="text-right">
              <span className="text-xl font-black font-mono text-amber-900 block">
                {formatINR(totalBilledExpenseAmount)}
              </span>
              <span className="text-[10px] text-amber-700 font-bold">
                Does not deduct from cash/bank yet
              </span>
            </div>
          </div>
        )}
      </div>

      {/* Top Expense Categories Breakdown */}
      {activeTab !== 'fd' && (<div className="bg-white p-5 rounded-2xl border border-slate-200 shadow-sm">
        <h3 className="text-xs font-bold text-slate-900 uppercase tracking-wider mb-3">
          Spending by Category • {currentStatement.title || currentStatement.sheet_name}
        </h3>
        <div className="grid grid-cols-2 sm:grid-cols-4 lg:grid-cols-6 gap-2">
          {Object.entries(categoryTotals)
            .sort((a, b) => b[1] - a[1])
            .map(([cat, amount]) => (
              <button
                key={cat}
                onClick={() => setSelectedCategory(selectedCategory === cat ? 'all' : cat)}
                className={`p-3 rounded-xl border text-left transition-all ${
                  selectedCategory === cat
                    ? 'border-blue-500 bg-blue-50 ring-1 ring-blue-500'
                    : 'border-slate-100 bg-slate-50 hover:bg-slate-100'
                }`}
              >
                <p className="text-[11px] font-medium text-slate-500 truncate">{cat}</p>
                <p className="text-sm font-bold text-slate-900 mt-0.5">{formatINR(amount)}</p>
              </button>
            ))}
        </div>
      </div>)}

      {/* Filter and Add Expense Bar */}
      <div className="bg-white p-3 sm:p-4 rounded-2xl border border-slate-200 shadow-sm space-y-3 no-print">
        {/* Row 1: filters + search */}
        <div className="flex flex-col sm:flex-row sm:items-center gap-2 justify-between">
          <div className="flex items-center space-x-1 w-full sm:w-auto overflow-x-auto pb-1 sm:pb-0 scrollbar-none">
            {(['all', 'Cash', 'Bank', 'loans'] as const).map(tab => (
              <button
                key={tab}
                onClick={() => setActiveTab(tab)}
                className={`px-3.5 py-1.5 rounded-xl text-xs font-bold transition-all whitespace-nowrap ${
                  activeTab === tab
                    ? 'bg-blue-600 text-white shadow-sm'
                    : 'bg-slate-100 text-slate-600 hover:bg-slate-200'
                }`}
              >
                {tab === 'all' ? 'All Expenses' : tab === 'Cash' ? 'Cash Expenses' : tab === 'Bank' ? 'Bank Expenses' : '🤝 Staff Loans & Advances'}
              </button>
            ))}
          </div>

          <div className="relative w-full sm:w-44 shrink-0">
            <input
              type="text"
              placeholder="Search expenses..."
              value={searchQuery}
              onChange={(e) => setSearchQuery(e.target.value)}
              className="pl-8 pr-3 py-1.5 bg-slate-100 text-xs rounded-xl focus:outline-none focus:ring-2 focus:ring-blue-500 w-full"
            />
            <Search size={14} className="absolute left-2.5 top-2.5 text-slate-400" />
          </div>
        </div>

        {/* Row 2: action buttons — 3 + 2 grid, two rows on every screen */}
        <div className="grid grid-cols-3 gap-2">
          {canEdit && (
            <>
              <button onClick={() => openNewEntry('expense')} className="flex items-center justify-center space-x-1.5 px-2 py-2 bg-blue-600 hover:bg-blue-700 text-white text-[11px] sm:text-xs font-bold rounded-xl shadow-sm"><Plus size={15} /><span className="truncate">Add Expense</span></button>
              <button onClick={() => openNewEntry('inflow')} className="flex items-center justify-center space-x-1.5 px-2 py-2 bg-emerald-600 hover:bg-emerald-700 text-white text-[11px] sm:text-xs font-bold rounded-xl shadow-sm"><Plus size={15} /><span className="truncate">Add Inflow</span></button>
              <button onClick={() => openNewEntry('transfer')} className="flex items-center justify-center space-x-1.5 px-2 py-2 bg-violet-600 hover:bg-violet-700 text-white text-[11px] sm:text-xs font-bold rounded-xl shadow-sm"><span>⇄</span><span className="truncate">Transfer</span></button>
              <button onClick={() => { setLoanCycle(selectedMonth); setShowLoanModal(true); }} className="flex items-center justify-center space-x-1.5 px-2 py-2 bg-amber-600 hover:bg-amber-700 text-white text-[11px] sm:text-xs font-bold rounded-xl shadow-sm"><span>🤝</span><span className="truncate">Staff Loan</span></button>
            </>
          )}
          <button
            onClick={() => setActiveTab(activeTab === 'fd' ? 'all' : 'fd')}
            className={`flex items-center justify-center space-x-1.5 px-2 py-2 text-[11px] sm:text-xs font-bold rounded-xl shadow-sm ${activeTab === 'fd' ? 'bg-indigo-700 text-white' : 'bg-indigo-600 hover:bg-indigo-700 text-white'}`}
          >
            <span>🏦</span><span className="truncate">FD & Investments</span>
          </button>
        </div>
      </div>

      {activeTab === 'fd' && onAddFixedDeposit && onRecordFdInterest && onRedeemFixedDeposit && (
        <FixedDepositsPanel
          data={data}
          month={selectedMonth}
          canEdit={canEdit}
          onAddFixedDeposit={onAddFixedDeposit}
          onRecordFdInterest={onRecordFdInterest}
          onRedeemFixedDeposit={onRedeemFixedDeposit}
          onDeleteFdMovement={onDeleteFdMovement}
          onDeleteFixedDeposit={onDeleteFixedDeposit}
        />
      )}

      {/* Itemized Expenses Table */}
      {activeTab !== 'fd' && (<div className="bg-white rounded-2xl border border-slate-200 shadow-sm overflow-hidden">
        <div className="px-6 py-4 border-b border-slate-200 flex justify-between items-center bg-slate-50">
          <div>
            <h3 className="font-bold text-slate-900 text-sm">Itemized Outflows & Bills</h3>
            <p className="text-xs text-slate-500">Verified cash payments and bank transfers for society operations</p>
          </div>
          <span className="text-xs font-bold bg-slate-200 text-slate-700 px-2.5 py-1 rounded-full">
            {filteredExpenses.length + fdOutflowRows.length} Records
          </span>
        </div>

        <div className="overflow-x-auto">
          <table className="w-full text-left text-xs border-collapse">
            <thead>
              <tr className="bg-slate-100 text-slate-600 uppercase font-semibold text-[11px] tracking-wider border-b border-slate-200">
                <th className="py-3 px-4">#</th>
                <th className="py-3 px-4">Expense Description</th>
                <th className="py-3 px-4">Category</th>
                <th className="py-3 px-4 text-center">Status</th>
                <th className="py-3 px-4 text-center">Payment Channel</th>
                <th className="py-3 px-4 text-right">Amount</th>
                {canEdit && <th className="py-3 px-4 text-right">Actions</th>}
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-100">
              {filteredExpenses.length === 0 && fdOutflowRows.length === 0 ? (
                <tr>
                  <td colSpan={canEdit ? 7 : 6} className="py-8 text-center text-slate-400">
                    No expense records found matching current filters.
                  </td>
                </tr>
              ) : (
                filteredExpenses.map((exp, idx) => {
                  const isBilled = exp.status === 'Billed';
                  return (
                    <tr key={exp.id || `legacy-exp-${currentStatement.expenses.indexOf(exp)}`} className="hover:bg-slate-50 transition-colors">
                      <td className="py-3 px-4 text-slate-400 font-mono">{idx + 1}</td>
                      <td className="py-3 px-4 font-semibold text-slate-900">{exp.description}
                        {exp.carried_from && (
                          <span className="block text-[10px] font-semibold text-amber-700">
                            Brought forward from {exp.carried_from} — not included in this month's water billing
                          </span>
                        )}
                      </td>
                      <td className="py-3 px-4">
                        <span className="px-2.5 py-0.5 rounded-full text-[10px] font-bold bg-slate-100 text-slate-700 border border-slate-200">
                          {exp.category || 'General'}
                        </span>
                      </td>
                      <td className="py-3 px-4 text-center">
                        <span className={`px-2.5 py-0.5 rounded-full text-[10px] font-bold ${
                          isBilled
                            ? 'bg-amber-100 text-amber-800 border border-amber-300'
                            : 'bg-emerald-100 text-emerald-800 border border-emerald-300'
                        }`}>
                          {isBilled ? '📄 Billed' : '✓ Paid'}
                        </span>
                      </td>
                      <td className="py-3 px-4 text-center">
                        <span
                          className={`inline-flex items-center space-x-1 px-2.5 py-0.5 rounded-full text-[10px] font-bold ${
                            (exp.type || 'Cash') === 'Cash'
                              ? 'bg-emerald-50 text-emerald-700 border border-emerald-200'
                              : 'bg-blue-50 text-blue-700 border border-blue-200'
                          }`}
                        >
                          {(exp.type || 'Cash') === 'Cash' ? <Wallet size={12} /> : <CreditCard size={12} />}
                          <span>{exp.type || 'Cash'}</span>
                        </span>
                      </td>
                      <td className="py-3 px-4 text-right font-black font-mono text-slate-900 text-sm">
                        <div>{formatINR(exp.amount)}</div>
                        {(exp.salary_loan_deduction || 0) > 0 && <div className="mt-1 text-[9px] font-semibold leading-tight text-indigo-700">{exp.salary_loan_borrower || 'Staff'}: ₹{formatINR(exp.salary_loan_deduction)} recovered via payroll — shown under inflows</div>}
                      </td>
                      {canEdit && (
                        <td className="py-3 px-4 text-right whitespace-nowrap">
                          {isBilled && (
                            <button
                              type="button"
                              onClick={() => {
                                setSettlingExpense(exp);
                                setSettleChannel(exp.type || 'Bank');
                                setSettleDate(new Date().toISOString().slice(0, 10));
                              }}
                              className="px-2.5 py-1 bg-emerald-600 hover:bg-emerald-700 text-white rounded-lg text-[10px] font-bold mr-2 shadow-2xs transition-all active:scale-95"
                            >
                              Mark as Paid
                            </button>
                          )}
                          <button onClick={() => openEditExpense(exp, currentStatement.expenses.indexOf(exp))} className="text-blue-700 font-semibold mr-3">Edit</button>
                          <button onClick={() => {
                            const linkedLoan = staffLoans.find(loan => loan.expense_id === exp.id);
                            const confirmation = linkedLoan
                              ? `Delete this loan disbursement expense and the linked loan for ${linkedLoan.borrower_name}? Repayment history must be reverted first.`
                              : (exp.salary_loan_deduction || 0) > 0
                                ? `Delete salary expense “${exp.description}” and reverse its ${formatINR(exp.salary_loan_deduction)} loan deduction? The loan balance and Cash/Bank payout will be recalculated.`
                                : `Delete expense “${exp.description}”?`;
                            if (window.confirm(confirmation)) {
                              onDeleteExpense(currentStatement.sheet_name, exp.id || `legacy-exp-${currentStatement.expenses.indexOf(exp)}`);
                            }
                          }} className="text-rose-700 font-semibold">Delete</button>
                        </td>
                      )}
                    </tr>
                  );
                })
              )}
              {fdOutflowRows.map(row => (
                <tr key={`fd-out-${row.id}`} className="bg-indigo-50/30">
                  <td className="py-3 px-4 text-slate-400 font-mono">•</td>
                  <td className="py-3 px-4 font-semibold text-indigo-900">
                    {row.label}
                    <span className="block text-[10px] font-medium text-indigo-600">{row.date} • movement recorded in the FD panel</span>
                  </td>
                  <td className="py-3 px-4">
                    <span className="px-2.5 py-0.5 rounded-full text-[10px] font-bold bg-indigo-100 text-indigo-800 border border-indigo-200">Fixed Deposit</span>
                  </td>
                  <td className="py-3 px-4 text-center">
                    <span className="px-2.5 py-0.5 rounded-full text-[10px] font-bold bg-indigo-100 text-indigo-800 border border-indigo-200">Posted</span>
                  </td>
                  <td className="py-3 px-4 text-center">
                    <span className="inline-flex items-center space-x-1 px-2.5 py-0.5 rounded-full text-[10px] font-bold bg-blue-50 text-blue-700 border border-blue-200">
                      <CreditCard size={12} /><span>Bank</span>
                    </span>
                  </td>
                  <td className="py-3 px-4 text-right font-black font-mono text-indigo-800 text-sm">{formatINR(row.amount)}</td>
                  {canEdit && <td className="py-3 px-4 text-right text-[10px] font-semibold text-slate-400">via FD panel</td>}
                </tr>
              ))}
            </tbody>
            {(filteredExpenses.length > 0 || fdOutflowRows.length > 0) && (
              <tfoot>
                <tr className="bg-slate-50 font-black border-t-2 border-slate-300">
                  <td colSpan={4} className="py-3 px-4 text-slate-800 uppercase text-[11px]">
                    Total Filtered Outflows
                  </td>
                  <td className="py-3 px-4 text-right font-black font-mono text-rose-600 text-base">
                    {formatINR(filteredExpenses.reduce((acc, e) => acc + (e.amount || 0), 0))}
                  </td>
                </tr>
                {fdOutflowRows.length > 0 && (
                  <tr className="bg-indigo-50/60">
                    <td colSpan={canEdit ? 6 : 5} className="py-2 px-4 text-[11px] font-semibold text-indigo-800">
                      FD investment this cycle (bank transfer, not an operating expense): {formatINR(fdOutflowRows.reduce((acc, row) => acc + row.amount, 0))}
                    </td>
                  </tr>
                )}
              </tfoot>
            )}
          </table>
        </div>
      </div>)}

      {/* Itemized Inflows */}
      {activeTab !== 'fd' && (<div className="bg-white rounded-2xl border border-slate-200 shadow-sm overflow-hidden">
        <div className="px-6 py-4 border-b border-slate-200 flex justify-between items-center bg-slate-50">
          <div><h3 className="font-bold text-slate-900 text-sm">Itemized Inflows & Receipts</h3><p className="text-xs text-slate-500">Cash and bank income recorded for this cycle</p></div>
          <span className="text-xs font-bold bg-emerald-100 text-emerald-800 px-2.5 py-1 rounded-full">{currentStatement.inflows.length + fdInflowRows.length + dynamicBalances.salaryRecoveryRows.length} Records</span>
        </div>

        {/* Top Inflow Categories Breakdown */}
        {Object.keys(inflowCategoryTotals).length > 0 && (
          <div className="p-4 bg-slate-50/50 border-b border-slate-100">
            <p className="text-[10px] font-bold text-slate-500 uppercase tracking-wider mb-2">Inflows by Category</p>
            <div className="grid grid-cols-2 sm:grid-cols-4 gap-2">
              {Object.entries(inflowCategoryTotals).map(([cat, amount]) => (
                <div key={cat} className="p-2.5 rounded-xl border border-slate-200 bg-white shadow-xs">
                  <p className="text-[10px] font-medium text-slate-500 truncate">{cat}</p>
                  <p className="text-xs font-bold text-emerald-700 mt-0.5">{formatINR(amount)}</p>
                </div>
              ))}
            </div>
          </div>
        )}

        <div className="overflow-x-auto"><table className="w-full text-left text-xs border-collapse">
          <thead><tr className="bg-slate-100 text-slate-600 uppercase font-semibold text-[11px] tracking-wider border-b border-slate-200"><th className="py-3 px-4">Date</th><th className="py-3 px-4">Inflow Description</th><th className="py-3 px-4">Category / Loan Allocation</th><th className="py-3 px-4">Account</th><th className="py-3 px-4 text-right">Amount</th>{canEdit && <th className="py-3 px-4 text-right">Actions</th>}</tr></thead>
          <tbody className="divide-y divide-slate-100">{currentStatement.inflows.length === 0 && fdInflowRows.length === 0 && dynamicBalances.salaryRecoveryRows.length === 0 ? <tr><td colSpan={canEdit ? 6 : 5} className="py-6 text-center text-slate-400">No inflows recorded.</td></tr> : currentStatement.inflows.map((inflow, index) => {
            const allocations = loanAllocationsForInflow(inflow);
            const linked = inflowIsLinkedToLoan(inflow);
            return <tr key={inflow.id || `legacy-in-${index}`} className="hover:bg-slate-50"><td className="py-3 px-4 font-mono text-slate-500">{inflow.date || '—'}</td><td className="py-3 px-4 font-semibold text-slate-900">{inflow.description}</td><td className="py-3 px-4"><span className="px-2 py-0.5 rounded-full text-[10px] font-bold bg-emerald-50 text-emerald-800 border border-emerald-200">{inflow.category || 'Miscellaneous'}</span>{(inflow.loan_borrower || allocations.length > 0) && <div className="mt-1 text-[10px] font-semibold text-slate-700">Borrower: {inflow.loan_borrower || allocations[0]?.loan.borrower_name}</div>}{allocations.map(({ loan, repayment }) => <div key={repayment.id} className="text-[10px] text-slate-500">Loan {loan.disbursed_date}: {formatINR(repayment.amount)}</div>)}{!allocations.length && inflow.category === 'Staff Loan Repayment' && <div className="text-[10px] text-amber-700">Not linked to a loan</div>}</td><td className="py-3 px-4">{inflow.type || 'Cash'}</td><td className="py-3 px-4 text-right font-bold text-emerald-700">{formatINR(inflow.amount)}</td>{canEdit && <td className="py-3 px-4 text-right whitespace-nowrap">{isUnlinkedLoanReceipt(inflow) && <button onClick={() => { setLinkingInflow(inflow); setLinkingInflowId(inflow.id || `legacy-in-${index}`); setLinkingBorrower(''); }} className="text-emerald-700 font-semibold mr-3">Link to loan</button>}{linked ? <span className="text-[10px] text-slate-500 mr-3">Revert via loan history</span> : <><button onClick={() => openEditInflow(inflow, index)} className="text-blue-700 font-semibold mr-3">Edit</button><button onClick={() => { if (window.confirm(`Delete inflow “${inflow.description}”?`)) onDeleteInflow(currentStatement.sheet_name, inflow.id || `legacy-in-${index}`); }} className="text-rose-700 font-semibold">Delete</button></>}</td>}</tr>;
          })}
            {fdInflowRows.map(row => (
              <tr key={`fd-in-${row.id}`} className="bg-indigo-50/30">
                <td className="py-3 px-4 font-mono text-slate-500">{row.date}</td>
                <td className="py-3 px-4 font-semibold text-indigo-900">
                  {row.label}
                  <span className="block text-[10px] font-medium text-indigo-600">{row.kind === 'redemption' ? 'Principal returned — not a collection' : 'Interest income — not a collection'} • recorded in the FD panel</span>
                </td>
                <td className="py-3 px-4">
                  <span className="px-2 py-0.5 rounded-full text-[10px] font-bold bg-indigo-100 text-indigo-800 border border-indigo-200">
                    {row.kind === 'redemption' ? 'FD Principal Returned' : 'FD Interest'}
                  </span>
                </td>
                <td className="py-3 px-4">Bank</td>
                <td className="py-3 px-4 text-right font-bold text-indigo-700">{formatINR(row.amount)}</td>
                {canEdit && <td className="py-3 px-4 text-right text-[10px] font-semibold text-slate-400">via FD panel</td>}
              </tr>
            ))}
            {dynamicBalances.salaryRecoveryRows.map(row => (
              <tr key={row.id} className="bg-indigo-50/30">
                <td className="py-3 px-4 font-mono text-slate-500">{row.date || '—'}</td>
                <td className="py-3 px-4 font-semibold text-indigo-900">
                  {row.description}
                  <span className="block text-[10px] font-medium text-indigo-600">Payroll recovery — offsets the salary paid, not a collection</span>
                </td>
                <td className="py-3 px-4">
                  <span className="px-2 py-0.5 rounded-full text-[10px] font-bold bg-indigo-100 text-indigo-800 border border-indigo-200">Payroll Recovery</span>
                </td>
                <td className="py-3 px-4">{row.channel}</td>
                <td className="py-3 px-4 text-right font-bold text-indigo-700">{formatINR(row.amount)}</td>
                {canEdit && <td className="py-3 px-4 text-right text-[10px] font-semibold text-slate-400">via payroll</td>}
              </tr>
            ))}
          </tbody>
        </table></div>
      </div>)}

      {/* Itemized Cash/Bank Transfers */}
      {activeTab !== 'fd' && (<div className="bg-white rounded-2xl border border-slate-200 shadow-sm overflow-hidden">
        <div className="px-6 py-4 border-b border-slate-200 flex justify-between items-center bg-slate-50">
          <div><h3 className="font-bold text-slate-900 text-sm">Cash/Bank Transfers</h3><p className="text-xs text-slate-500">Internal transfers between society accounts</p></div>
          <span className="text-xs font-bold bg-violet-100 text-violet-800 px-2.5 py-1 rounded-full">{(currentStatement.transfers || []).length} Records</span>
        </div>
        <div className="overflow-x-auto"><table className="w-full text-left text-xs border-collapse">
          <thead><tr className="bg-slate-100 text-slate-600 uppercase font-semibold text-[11px] tracking-wider border-b border-slate-200"><th className="py-3 px-4">Transfer Description</th><th className="py-3 px-4">From → To</th><th className="py-3 px-4">Date</th><th className="py-3 px-4 text-right">Amount</th>{canEdit && <th className="py-3 px-4 text-right">Actions</th>}</tr></thead>
          <tbody className="divide-y divide-slate-100">{!(currentStatement.transfers || []).length ? <tr><td colSpan={canEdit ? 5 : 4} className="py-6 text-center text-slate-400">No transfers recorded.</td></tr> : currentStatement.transfers!.map((transfer, index) => <tr key={transfer.id || `legacy-transfer-${index}`} className="hover:bg-slate-50"><td className="py-3 px-4 font-semibold text-slate-900">{transfer.description}</td><td className="py-3 px-4">{transfer.from} → {transfer.to}</td><td className="py-3 px-4">{transfer.date}</td><td className="py-3 px-4 text-right font-bold text-violet-700">{formatINR(transfer.amount)}</td>{canEdit && <td className="py-3 px-4 text-right whitespace-nowrap"><button onClick={() => openEditTransfer(transfer, index)} className="text-blue-700 font-semibold mr-3">Edit</button><button onClick={() => { if (window.confirm(`Delete transfer “${transfer.description}”?`)) onDeleteTransfer(currentStatement.sheet_name, transfer.id || `legacy-transfer-${index}`); }} className="text-rose-700 font-semibold">Delete</button></td>}</tr>)}</tbody>
        </table></div>
      </div>)}

      {/* 🤝 Staff Loans & Advances Ledger Section */}
      {(activeTab === 'all' || activeTab === 'loans') && (
        <div className="bg-white rounded-2xl border border-slate-200 shadow-sm overflow-hidden">
          <div className="px-6 py-4 border-b border-slate-200 flex flex-col sm:flex-row sm:items-center justify-between gap-3 bg-amber-50/50">
            <div>
              <div className="flex items-center space-x-2">
                <span className="p-1.5 bg-amber-100 text-amber-800 rounded-lg text-sm font-bold">🤝</span>
                <h3 className="font-bold text-slate-900 text-sm">Staff Loans & Advances</h3>
              </div>
              <p className="text-xs text-slate-500 mt-0.5">
                Flexible non-EMI advances disbursed from Cash/Bank with ad-hoc repayments
              </p>
            </div>
            <div className="flex items-center space-x-2">
              <span className="text-xs font-bold bg-amber-100 text-amber-800 px-2.5 py-1 rounded-full">
                {staffLoans.length} Record{staffLoans.length !== 1 ? 's' : ''}
              </span>
              {canEdit && (
                <button
                  type="button"
                  onClick={() => {
                    setLoanCycle(selectedMonth);
                    // Keep the disbursal date inside the target cycle so a valid default never fails validation.
                    setLoanDate(prev => (prev >= getFirstOfMonth(selectedMonth) && prev <= getLastOfMonth(selectedMonth)) ? prev : getFirstOfMonth(selectedMonth));
                    setShowLoanModal(true);
                  }}
                  className="px-3 py-1.5 bg-amber-600 hover:bg-amber-700 text-white text-xs font-bold rounded-xl shadow-xs transition-all flex items-center space-x-1"
                >
                  <Plus size={14} />
                  <span>New Loan</span>
                </button>
              )}
            </div>
          </div>

          {staffLoans.length === 0 ? (
            <div className="p-8 text-center text-slate-400 text-xs">
              No staff loans or advances recorded yet. Click "+ New Loan" to disburse an advance.
            </div>
          ) : (
            <div className="p-5 grid grid-cols-1 md:grid-cols-2 gap-4">
              {staffLoans.map((loan) => {
                const totalRepaid = (loan.repayments || []).reduce((sum, r) => sum + r.amount, 0);
                const remainingBal = Math.max(0, loan.principal_amount - totalRepaid);
                const pct = Math.min(100, Math.round((totalRepaid / Math.max(1, loan.principal_amount)) * 100));

                return (
                  <div key={loan.id} className="p-4 rounded-2xl border border-slate-200 bg-slate-50/50 space-y-3">
                    <div className="flex items-start justify-between">
                      <div>
                        <span className="text-sm font-black text-slate-900 block">{loan.borrower_name}</span>
                        <span className="text-[11px] font-bold text-slate-400 block">
                          {loan.designation || 'Staff'} • Disbursed {loan.disbursed_date} via {loan.disbursed_channel}
                        </span>
                        {loan.notes && (
                          <span className="text-[10px] text-slate-500 italic block mt-0.5">
                            Note: {loan.notes}
                          </span>
                        )}
                      </div>
                      <span className={`px-2.5 py-1 rounded-full text-[10px] font-black uppercase ${
                        remainingBal === 0 ? 'bg-emerald-100 text-emerald-800 border border-emerald-200' : 'bg-amber-100 text-amber-800 border border-amber-200'
                      }`}>
                        {remainingBal === 0 ? '✓ Settled' : 'Active Loan'}
                      </span>
                    </div>

                    <div className="grid grid-cols-3 gap-2 p-2.5 bg-white rounded-xl text-center border border-slate-200">
                      <div>
                        <span className="text-[9px] uppercase font-bold text-slate-400 block">Total Loan</span>
                        <span className="text-xs font-black font-mono text-slate-800">{formatINR(loan.principal_amount)}</span>
                      </div>
                      <div>
                        <span className="text-[9px] uppercase font-bold text-slate-400 block">Total Repaid</span>
                        <span className="text-xs font-black font-mono text-emerald-700">{formatINR(totalRepaid)}</span>
                      </div>
                      <div>
                        <span className="text-[9px] uppercase font-bold text-rose-600 block">Remaining</span>
                        <span className={`text-xs font-black font-mono ${remainingBal > 0 ? 'text-rose-600' : 'text-slate-400'}`}>
                          {formatINR(remainingBal)}
                        </span>
                      </div>
                    </div>

                    {/* Progress Bar */}
                    <div>
                      <div className="flex justify-between text-[10px] font-bold text-slate-500 mb-1">
                        <span>Recovery Progress</span>
                        <span>{pct}% ({formatINR(totalRepaid)} / {formatINR(loan.principal_amount)})</span>
                      </div>
                      <div className="w-full bg-slate-200 h-2 rounded-full overflow-hidden">
                        <div className="bg-emerald-500 h-full rounded-full transition-all" style={{ width: `${pct}%` }}></div>
                      </div>
                    </div>

                    {/* Actions */}
                    <div className="pt-2 border-t border-slate-200 flex items-center justify-between">
                      {canEdit && remainingBal > 0 ? (
                        <button
                          type="button"
                          onClick={() => {
                            setRepaymentLoan(loan);
                            setRepaymentAmount(Math.min(1000, remainingBal));
                            setRepaymentCycle(selectedMonth);
                            // Keep the date inside the chosen cycle so the repayment is never rejected as out of range.
                            setRepaymentDate(prev => (prev >= getFirstOfMonth(selectedMonth) && prev <= getLastOfMonth(selectedMonth)) ? prev : getFirstOfMonth(selectedMonth));
                          }}
                          className="px-3 py-1.5 bg-emerald-600 hover:bg-emerald-700 text-white text-xs font-bold rounded-xl shadow-xs transition-all flex items-center space-x-1"
                        >
                          <span>+</span>
                          <span>Record Repayment</span>
                        </button>
                      ) : <span className="text-xs font-bold text-emerald-700">✓ Loan Settled</span>}

                      {canEdit && (
                        <button
                          type="button"
                          onClick={() => {
                            if (window.confirm(`Delete loan for ${loan.borrower_name}?`)) {
                              onDeleteStaffLoan?.(loan.id);
                            }
                          }}
                          className="text-xs font-bold text-slate-400 hover:text-rose-600"
                        >
                          Delete
                        </button>
                      )}
                    </div>

                    {/* Repayments History */}
                    {(loan.repayments || []).length > 0 && (
                      <div className="mt-2 pt-2 border-t border-slate-200 space-y-1.5">
                        <span className="text-[10px] font-bold text-slate-400 uppercase tracking-wider block">
                          Repayment History ({loan.repayments.length}):
                        </span>
                        <div className="space-y-1 max-h-36 overflow-y-auto pr-1">
                          {loan.repayments.map((r) => {
                            const shares = repaymentSharesFor(r);
                            const shareTotal = shares.reduce((sum, item) => sum + item.repayment.amount, 0);
                            const isSplit = shares.length > 1;
                            const salaryDeduction = r.method === 'salary_deduction' || Boolean(r.salary_expense_id);
                            const repaymentChannel = r.channel || 'Cash';
                            const revertWarning = salaryDeduction
                              ? `Revert the ${formatINR(shareTotal || r.amount)} salary deduction on ${r.date}? This will remove the loan repayment and increase the recorded salary payout by ${formatINR(shareTotal || r.amount)} in ${repaymentChannel}.`
                              : isSplit
                                ? `This receipt of ${formatINR(shareTotal)} on ${r.date} was split across ${shares.length} loans (${shares.map(item => `${item.loan.borrower_name}: ${formatINR(item.repayment.amount)}`).join(', ')}).\n\nReverting it will reverse the whole receipt, remove all ${shares.length} loan allocations, and remove ${formatINR(shareTotal)} from the ${repaymentChannel} balance.`
                                : `Revert repayment of ${formatINR(r.amount)} on ${r.date}? This removes it from the ${repaymentChannel} balance.`;
                            return (
                            <div key={r.id} className="flex items-center justify-between p-1.5 bg-white rounded-lg border border-slate-100 text-[11px]">
                              <div>
                                <span className="font-bold text-slate-800">{r.date}</span>
                                <span className="text-[10px] text-slate-400 ml-1.5">via {salaryDeduction ? 'Salary deduction' : repaymentChannel} ({r.monthSheet})</span>
                                {isSplit && <span className="ml-1.5 text-[10px] font-bold text-violet-700" title={salaryDeduction ? 'This salary deduction is allocated across several loans' : 'This repayment shares one receipt with other loan records'}>{salaryDeduction ? 'split recovery' : 'split receipt'}</span>}
                                {r.notes && <span className="text-[10px] text-slate-500 italic block">{r.notes}</span>}
                              </div>
                              <div className="flex items-center space-x-2">
                                <span className="font-mono font-bold text-emerald-700">+{formatINR(r.amount)}</span>
                                {canEdit && (
                                  <button
                                    type="button"
                                    onClick={() => {
                                      if (window.confirm(revertWarning)) {
                                        onDeleteLoanRepayment?.(loan.id, r.id);
                                      }
                                    }}
                                    className="text-rose-500 hover:text-rose-700 font-bold text-xs"
                                    title="Delete repayment"
                                  >
                                    ✕
                                  </button>
                                )}
                              </div>
                            </div>
                            );
                          })}
                        </div>
                      </div>
                    )}
                  </div>
                );
              })}
            </div>
          )}
        </div>
      )}

      {/* Add Expense Modal */}
      {showAddModal && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 backdrop-blur-sm p-4">
          <div className="bg-white rounded-2xl max-w-md w-full p-6 shadow-2xl border border-slate-200">
            <h3 className="text-lg font-bold text-slate-900">{editingExpense ? 'Edit' : 'Add'} {entryKind === 'expense' ? 'Expense' : entryKind === 'inflow' ? 'Inflow' : 'Cash/Bank Transfer'}</h3>
            <p className="text-xs text-slate-500 mt-0.5">
              Update the {entryKind} ledger for {currentStatement.sheet_name}
            </p>

            <form onSubmit={handleSaveEntry} className="mt-4 space-y-4">
              {openCycles && openCycles.length > 1 && !editingExpenseId && !editingInflowId && !editingTransferId && (
                <div>
                  <label className="block text-xs font-semibold text-slate-700 mb-1">Target Billing Cycle</label>
                  <select
                    value={targetCycle}
                    onChange={(e) => handleTargetCycleChange(e.target.value)}
                    className="w-full px-3 py-2 border border-slate-300 rounded-xl text-xs font-bold text-slate-900 focus:ring-2 focus:ring-blue-500 bg-slate-50"
                  >
                    {openCycles.map(c => <option key={c} value={c}>{c}</option>)}
                  </select>
                </div>
              )}

              {/* 1. CATEGORY FIRST (Mandatory with no default value) */}
              {entryKind === 'expense' && (
                <div>
                  <label className="block text-xs font-bold text-slate-800 uppercase tracking-wider mb-1">
                    Expense Category <span className="text-rose-500">*</span>
                  </label>
                  <select
                    value={category}
                    onChange={(e) => {
                      const selected = e.target.value;
                      setCategory(selected);
                      if (!selected.toLowerCase().includes('salary')) {
                        setSalaryRecoveryEnabled(false);
                        setSalaryLoanBorrower('');
                        setSalaryLoanDeduction(0);
                      }
                      // Auto-populate description if empty or previous category
                      if (!desc || PRESET_EXPENSE_CATEGORIES.includes(desc)) {
                        setDesc(selected);
                      }
                    }}
                    required
                    className="w-full px-3 py-2.5 border border-slate-300 rounded-xl text-xs font-bold text-slate-900 focus:ring-2 focus:ring-blue-500 focus:outline-none bg-white"
                  >
                    <option value="" disabled>-- Select Expense Category --</option>
                    {PRESET_EXPENSE_CATEGORIES.map(c => (
                      <option key={c} value={c}>{c}</option>
                    ))}
                  </select>
                </div>
              )}

              {entryKind === 'inflow' && (
                <div>
                  <label className="block text-xs font-bold text-slate-800 uppercase tracking-wider mb-1">
                    Inflow Category <span className="text-rose-500">*</span>
                  </label>
                  <select
                    value={inflowCategory}
                    onChange={(e) => {
                      const selected = e.target.value;
                      setInflowCategory(selected);
                      // Auto-populate description
                      if (!inflowDescription || PRESET_INFLOW_CATEGORIES.includes(inflowDescription)) {
                        setInflowDescription(selected);
                      }
                      if (selected !== 'Staff Loan Repayment') setInflowBorrower('');
                    }}
                    required
                    className="w-full px-3 py-2.5 border border-slate-300 rounded-xl text-xs font-bold text-slate-900 focus:ring-2 focus:ring-blue-500 focus:outline-none bg-white"
                  >
                    <option value="" disabled>-- Select Inflow Category --</option>
                    {PRESET_INFLOW_CATEGORIES.map(c => (
                      <option key={c} value={c}>{c}</option>
                    ))}
                  </select>
                </div>
              )}

              {entryKind === 'inflow' && inflowCategory === 'Staff Loan Repayment' && !editingInflowId && (
                <div className="space-y-2">
                  <label className="block text-xs font-semibold text-slate-700 mb-1">Borrower <span className="text-rose-500">*</span></label>
                  <select
                    value={inflowBorrower}
                    onChange={(e) => setInflowBorrower(e.target.value)}
                    required
                    className="w-full px-3 py-2.5 border border-slate-300 rounded-xl text-xs font-bold text-slate-900 focus:ring-2 focus:ring-emerald-500 bg-white"
                  >
                    <option value="">-- Select Borrower --</option>
                    {borrowerOptions.map(option => <option key={normalizeBorrower(option.name)} value={option.name}>{option.name} — due {formatINR(option.outstanding)}</option>)}
                  </select>
                  {inflowBorrower && (
                    <p className="text-[10px] text-slate-500">Outstanding: <strong>{formatINR(selectedBorrowerBalance)}</strong>. Receipt will be applied to this borrower’s oldest outstanding loan first.</p>
                  )}
                  {!borrowerOptions.length && <p className="text-[10px] text-rose-600">There are no loans with an outstanding balance.</p>}
                </div>
              )}

              {/* 2. DESCRIPTION (Auto-populated from category, editable) */}
              {entryKind !== 'transfer' && (
                <div>
                  <label className="block text-xs font-semibold text-slate-700 mb-1">
                    {entryKind === 'expense' ? 'Expense Description' : 'Inflow Description'} <span className="text-rose-500">*</span>
                  </label>
                  <input
                    type="text"
                    placeholder="Enter description..."
                    value={entryKind === 'expense' ? desc : inflowDescription}
                    onChange={(e) => entryKind === 'expense' ? setDesc(e.target.value) : setInflowDescription(e.target.value)}
                    required
                    className="w-full px-3 py-2 border border-slate-300 rounded-xl text-xs text-slate-900 focus:ring-2 focus:ring-blue-500 focus:outline-none"
                  />
                </div>
              )}

              <div>
                <label className="block text-xs font-semibold text-slate-700 mb-1">Transaction Date</label>
                <input
                  type="date"
                  min={getFirstOfMonth(targetCycle)}
                  max={getLastOfMonth(targetCycle)}
                  value={entryDate}
                  onChange={(e) => setEntryDate(e.target.value)}
                  required
                  className="w-full px-3 py-2 border border-slate-300 rounded-xl text-xs font-mono font-bold text-slate-900 focus:ring-2 focus:ring-blue-500 focus:outline-none"
                />
                <span className="block text-[10px] text-slate-400 mt-1">
                  Today: {new Date(`${todayISODate()}T00:00:00`).toLocaleDateString('en-IN', { day: '2-digit', month: 'short', year: 'numeric' })}
                </span>
                {entryDateForCycle(targetCycle).clamped && (
                  <span className="block text-[10px] font-semibold text-amber-700 mt-0.5">
                    Today falls outside {targetCycle}; using {entryDateForCycle(targetCycle).date} so the entry stays in the open cycle.
                  </span>
                )}
              </div>

              <div>
                <label className="block text-xs font-semibold text-slate-700 mb-1">{entryKind === 'expense' && category.toLowerCase().includes('salary') ? 'Gross Salary (₹)' : 'Amount (₹)'}</label>
                <input
                  type="number"
                  step="any"
                  placeholder="e.g. 2500"
                  value={entryKind === 'expense' ? (amt || '') : entryKind === 'inflow' ? (inflowAmount || '') : (transferAmount || '')}
                  onChange={(e) => { const value = Number(e.target.value); if (entryKind === 'expense') setAmt(value); else if (entryKind === 'inflow') setInflowAmount(value); else setTransferAmount(value); }}
                  required
                  className="w-full px-3 py-2 border border-slate-300 rounded-xl text-sm font-bold text-slate-900 focus:ring-2 focus:ring-blue-500 focus:outline-none"
                />
              </div>

              {entryKind === 'expense' && category.toLowerCase().includes('salary') && (
                <div className="rounded-xl border border-indigo-200 bg-indigo-50/70 p-3 space-y-3">
                  <label className="flex items-start gap-2 text-xs font-semibold text-indigo-950">
                    <input
                      type="checkbox"
                      checked={salaryRecoveryEnabled}
                      disabled={expenseStatus === 'Billed'}
                      onChange={(e) => {
                        setSalaryRecoveryEnabled(e.target.checked);
                        if (!e.target.checked) {
                          setSalaryLoanBorrower('');
                          setSalaryLoanDeduction(0);
                        }
                      }}
                      className="mt-0.5"
                    />
                    <span>Recover part of this salary against a staff loan</span>
                  </label>
                  {salaryRecoveryEnabled && (
                    <>
                      <div>
                        <label className="block text-[10px] font-bold uppercase tracking-wide text-indigo-900 mb-1">Borrower</label>
                        <select
                          value={salaryLoanBorrower}
                          onChange={(e) => setSalaryLoanBorrower(e.target.value)}
                          required
                          className="w-full px-3 py-2 border border-indigo-200 rounded-lg text-xs font-bold bg-white"
                        >
                          <option value="">-- Select Borrower --</option>
                          {salaryBorrowerOptions.map(option => <option key={normalizeBorrower(option.name)} value={option.name}>{option.name} — due {formatINR(option.outstanding)}</option>)}
                        </select>
                      </div>
                      <div>
                        <label className="block text-[10px] font-bold uppercase tracking-wide text-indigo-900 mb-1">Loan Deduction (₹)</label>
                        <input
                          type="number"
                          min="0"
                          step="any"
                          value={salaryLoanDeduction || ''}
                          onChange={(e) => setSalaryLoanDeduction(Number(e.target.value))}
                          required
                          className="w-full px-3 py-2 border border-indigo-200 rounded-lg text-sm font-bold bg-white"
                        />
                        {salaryLoanBorrower && <p className="mt-1 text-[10px] text-indigo-800">Outstanding loan: {formatINR(selectedSalaryBorrowerBalance)}</p>}
                      </div>
                      <div className="rounded-lg bg-white/80 border border-indigo-100 p-2 text-[11px] text-slate-700">
                        <div className="flex justify-between"><span>Gross salary</span><strong>{formatINR(amt)}</strong></div>
                        <div className="flex justify-between"><span>Loan recovered (not Cash/Bank received)</span><strong>−{formatINR(salaryLoanDeduction)}</strong></div>
                        <div className="flex justify-between border-t border-indigo-100 mt-1 pt-1 text-indigo-950"><span>Net salary paid via {expenseType}</span><strong>{formatINR(Math.max(0, amt - salaryLoanDeduction))}</strong></div>
                      </div>
                      {!salaryBorrowerOptions.length && <p className="text-[10px] text-rose-700">No outstanding staff loans are available for recovery.</p>}
                      {(salaryLoanDeduction > amt || salaryLoanDeduction > selectedSalaryBorrowerBalance) && <p className="text-[10px] font-semibold text-rose-700">Deduction must not exceed gross salary or the borrower’s outstanding loan.</p>}
                    </>
                  )}
                  {expenseStatus === 'Billed' && <p className="text-[10px] text-amber-800">Salary loan recovery can be recorded only when salary is paid.</p>}
                </div>
              )}

              {entryKind === 'inflow' && inflowCategory === 'Staff Loan Repayment' && inflowBorrower && inflowAmount > selectedBorrowerBalance && (
                <p className="text-xs font-semibold text-rose-600">Amount exceeds this borrower’s outstanding balance ({formatINR(selectedBorrowerBalance)}).</p>
              )}

              {entryKind === 'expense' && (
                <div>
                  <label className="block text-xs font-semibold text-slate-700 mb-1">Payment Status</label>
                  <div className="grid grid-cols-2 gap-2">
                    <button
                      type="button"
                      onClick={() => setExpenseStatus('Paid')}
                      className={`py-2 px-3 rounded-xl border text-xs font-bold transition-all ${
                        expenseStatus === 'Paid'
                          ? 'border-emerald-600 bg-emerald-50 text-emerald-700 shadow-2xs'
                          : 'border-slate-200 text-slate-600 hover:bg-slate-50'
                      }`}
                    >
                      ✓ Paid (Disbursed)
                    </button>
                    <button
                      type="button"
                      onClick={() => {
                        setExpenseStatus('Billed');
                        setSalaryRecoveryEnabled(false);
                        setSalaryLoanBorrower('');
                        setSalaryLoanDeduction(0);
                      }}
                      className={`py-2 px-3 rounded-xl border text-xs font-bold transition-all ${
                        expenseStatus === 'Billed'
                          ? 'border-amber-600 bg-amber-50 text-amber-800 shadow-2xs'
                          : 'border-slate-200 text-slate-600 hover:bg-slate-50'
                      }`}
                    >
                      📄 Billed (Pay Later)
                    </button>
                  </div>
                  <span className="text-[10px] text-slate-400 mt-1 block">
                    {expenseStatus === 'Billed'
                      ? 'Invoice will be recognized as liability; cash/bank balance is NOT deducted until marked paid.'
                      : 'Amount is immediately deducted from the selected cash/bank balance.'}
                  </span>
                </div>
              )}

              {/* Payment Channel: HIDDEN when Billed (Pay Later) is chosen! */}
              {entryKind === 'expense' ? (
                expenseStatus === 'Paid' && (
                  <div>
                    <label className="block text-xs font-semibold text-slate-700 mb-1">Paid Via</label>
                    <div className="grid grid-cols-2 gap-2">
                      <button
                        type="button"
                        onClick={() => setExpenseType('Cash')}
                        className={`py-2 px-3 rounded-xl border text-xs font-bold flex items-center justify-center space-x-1.5 ${
                          expenseType === 'Cash'
                            ? 'border-emerald-600 bg-emerald-50 text-emerald-700'
                            : 'border-slate-200 text-slate-600'
                        }`}
                      >
                        <Wallet size={15} />
                        <span>Cash</span>
                      </button>
                      <button
                        type="button"
                        onClick={() => setExpenseType('Bank')}
                        className={`py-2 px-3 rounded-xl border text-xs font-bold flex items-center justify-center space-x-1.5 ${
                          expenseType === 'Bank'
                            ? 'border-blue-600 bg-blue-50 text-blue-700'
                            : 'border-slate-200 text-slate-600'
                        }`}
                      >
                        <CreditCard size={15} />
                        <span>Bank</span>
                      </button>
                    </div>
                  </div>
                )
              ) : entryKind === 'inflow' ? (
                <div>
                  <label className="block text-xs font-semibold text-slate-700 mb-1">Received Into</label>
                  <div className="grid grid-cols-2 gap-2">
                    {(['Cash', 'Bank'] as const).map(channel => (
                      <button
                        key={channel}
                        type="button"
                        onClick={() => setInflowType(channel)}
                        className={`py-2 px-3 rounded-xl border text-xs font-bold ${
                          inflowType === channel ? 'border-emerald-600 bg-emerald-50 text-emerald-700' : 'border-slate-200 text-slate-600'
                        }`}
                      >
                        {channel}
                      </button>
                    ))}
                  </div>
                </div>
              ) : (
                <div>
                  <label className="block text-xs font-semibold text-slate-700 mb-1">Transfer From</label>
                  <div className="grid grid-cols-2 gap-2">
                    {(['Cash', 'Bank'] as const).map(channel => (
                      <button
                        key={channel}
                        type="button"
                        onClick={() => setTransferFrom(channel)}
                        className={`py-2 px-3 rounded-xl border text-xs font-bold ${
                          transferFrom === channel ? 'border-violet-600 bg-violet-50 text-violet-700' : 'border-slate-200 text-slate-600'
                        }`}
                      >
                        {channel} → {channel === 'Cash' ? 'Bank' : 'Cash'}
                      </button>
                    ))}
                  </div>
                </div>
              )}

              <div className="pt-2 flex items-center justify-end space-x-2">
                <button
                  type="button"
                  onClick={() => setShowAddModal(false)}
                  className="px-4 py-2 bg-slate-100 hover:bg-slate-200 text-slate-700 text-xs font-semibold rounded-xl"
                >
                  Cancel
                </button>
                <button
                  type="submit"
                  className="px-5 py-2 bg-blue-600 hover:bg-blue-700 text-white text-xs font-bold rounded-xl shadow-sm"
                >
                  {editingExpense ? 'Save Changes' : entryKind === 'inflow' ? 'Save Inflow' : entryKind === 'transfer' ? 'Save Transfer' : 'Save Expense'}
                </button>
              </div>
            </form>
          </div>
        </div>
      )}

      {linkingInflow && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 backdrop-blur-sm p-4">
          <div className="bg-white rounded-2xl max-w-md w-full p-6 shadow-2xl border border-slate-200">
            <h3 className="text-lg font-bold text-slate-900">Link repayment to loan</h3>
            <p className="text-xs text-slate-500 mt-1">This will only link the existing receipt. Cash/Bank balances will not change.</p>
            <div className="mt-3 rounded-xl bg-slate-50 p-3 text-xs">
              <div><strong>Receipt:</strong> {linkingInflow.description}</div>
              <div><strong>Amount:</strong> {formatINR(linkingInflow.amount)} · {linkingInflow.type || 'Cash'} · {linkingInflow.date || currentStatement.sheet_name}</div>
            </div>
            <label className="block text-xs font-semibold text-slate-700 mt-4 mb-1">Borrower <span className="text-rose-500">*</span></label>
            <select
              value={linkingBorrower}
              onChange={e => setLinkingBorrower(e.target.value)}
              className="w-full px-3 py-2.5 border border-slate-300 rounded-xl text-xs font-bold text-slate-900 bg-white"
            >
              <option value="">-- Select Borrower --</option>
              {borrowerOptions.map(option => <option key={normalizeBorrower(option.name)} value={option.name}>{option.name} — due {formatINR(option.outstanding)}</option>)}
            </select>
            <p className="text-[10px] text-slate-500 mt-2">Amount will be applied to this borrower’s oldest outstanding loan first.</p>
            <div className="pt-4 flex justify-end space-x-2">
              <button type="button" onClick={() => { setLinkingInflow(null); setLinkingInflowId(null); }} className="px-4 py-2 bg-slate-100 hover:bg-slate-200 text-slate-700 text-xs font-semibold rounded-xl">Cancel</button>
              <button
                type="button"
                disabled={!linkingBorrower || !linkingInflowId || !onLinkLoanRepaymentInflow}
                onClick={() => {
                  if (linkingInflowId && onLinkLoanRepaymentInflow?.(currentStatement.sheet_name, linkingInflowId, linkingBorrower)) {
                    setLinkingInflow(null);
                    setLinkingInflowId(null);
                    setLinkingBorrower('');
                  }
                }}
                className="px-5 py-2 bg-emerald-600 hover:bg-emerald-700 disabled:opacity-50 text-white text-xs font-bold rounded-xl"
              >Link receipt</button>
            </div>
          </div>
        </div>
      )}

      {/* Balance Adjustment Modal (Direct Positive / Negative Calibration) */}
      {showAdjustModal && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 backdrop-blur-xs p-4 overflow-y-auto">
          <div className="bg-white rounded-3xl max-w-md w-full p-6 shadow-2xl border border-slate-200">
            <div className="flex items-center justify-between pb-3 border-b border-slate-100">
              <div className="flex items-center space-x-2">
                <span className="p-2 rounded-xl bg-purple-100 text-purple-700 font-bold text-sm">⚡</span>
                <div>
                  <h3 className="text-base font-black text-slate-900">Adjust {adjustChannel} Balance</h3>
                  <p className="text-[11px] text-slate-500">Cycle: {selectedMonth} (Open)</p>
                </div>
              </div>
              <button
                type="button"
                onClick={() => setShowAdjustModal(false)}
                className="text-slate-400 hover:text-slate-600 text-lg font-bold"
              >
                ✕
              </button>
            </div>

            <form
              onSubmit={(e) => {
                e.preventDefault();
                setAdjustError(null);
                const numVal = parseFloat(adjustAmount);
                if (Number.isNaN(numVal)) {
                  setAdjustError('Please enter a valid numeric amount (positive or negative).');
                  return;
                }
                if (onAdjustBalance) {
                  const success = onAdjustBalance(selectedMonth, adjustChannel, {
                    type: adjustType,
                    amount: numVal,
                    reason: adjustReason
                  });
                  if (success) {
                    setShowAdjustModal(false);
                  }
                }
              }}
              className="mt-4 space-y-4"
            >
              {/* Channel Selector */}
              <div>
                <label className="block text-xs font-bold text-slate-700 uppercase tracking-wider mb-1">
                  Account Channel
                </label>
                <div className="grid grid-cols-2 gap-2">
                  <button
                    type="button"
                    onClick={() => {
                      setAdjustChannel('Bank');
                      setAdjustAmount(String(dynamicBalances.closingBank));
                    }}
                    className={`py-2 px-3 rounded-xl border text-xs font-bold transition-all ${
                      adjustChannel === 'Bank' ? 'bg-blue-600 text-white border-blue-600 shadow-xs' : 'bg-slate-50 text-slate-700 border-slate-200'
                    }`}
                  >
                    Bank Balance
                  </button>
                  <button
                    type="button"
                    onClick={() => {
                      setAdjustChannel('Cash');
                      setAdjustAmount(String(dynamicBalances.closingCash));
                    }}
                    className={`py-2 px-3 rounded-xl border text-xs font-bold transition-all ${
                      adjustChannel === 'Cash' ? 'bg-emerald-600 text-white border-emerald-600 shadow-xs' : 'bg-slate-50 text-slate-700 border-slate-200'
                    }`}
                  >
                    Cash in Hand
                  </button>
                </div>
              </div>

              {/* Adjustment Mode */}
              <div>
                <label className="block text-xs font-bold text-slate-700 uppercase tracking-wider mb-1">
                  Adjustment Mode
                </label>
                <div className="grid grid-cols-2 gap-2">
                  <button
                    type="button"
                    onClick={() => setAdjustType('exact')}
                    className={`py-1.5 px-3 rounded-xl border text-xs font-bold transition-all ${
                      adjustType === 'exact' ? 'bg-purple-100 text-purple-900 border-purple-300' : 'bg-slate-50 text-slate-600 border-slate-200'
                    }`}
                  >
                    Set Exact Balance
                  </button>
                  <button
                    type="button"
                    onClick={() => {
                      setAdjustType('delta');
                      setAdjustAmount('');
                    }}
                    className={`py-1.5 px-3 rounded-xl border text-xs font-bold transition-all ${
                      adjustType === 'delta' ? 'bg-purple-100 text-purple-900 border-purple-300' : 'bg-slate-50 text-slate-600 border-slate-200'
                    }`}
                  >
                    Add / Deduct (+/-)
                  </button>
                </div>
              </div>

              {/* Amount Input */}
              <div>
                <label className="block text-xs font-bold text-slate-700 uppercase tracking-wider mb-1">
                  {adjustType === 'exact' ? `New Target ${adjustChannel} Balance (₹)` : `Delta Amount to Add or Subtract (₹)`}
                </label>
                <input
                  type="text"
                  value={adjustAmount}
                  onChange={(e) => setAdjustAmount(e.target.value)}
                  placeholder={adjustType === 'exact' ? 'e.g. 78156.04 or -156.04' : 'e.g. +500 or -250'}
                  className="w-full px-4 py-2.5 rounded-xl border border-slate-300 text-base font-black font-mono bg-slate-50 focus:bg-white focus:outline-none focus:ring-2 focus:ring-purple-500"
                />
                <span className="text-[10px] text-slate-400 mt-1 block">
                  Positive or negative numbers are fully supported.
                </span>
              </div>

              {/* Reason / Audit Note */}
              <div>
                <label className="block text-xs font-bold text-slate-700 uppercase tracking-wider mb-1">
                  Audit Reason / Description (Optional)
                </label>
                <input
                  type="text"
                  value={adjustReason}
                  onChange={(e) => setAdjustReason(e.target.value)}
                  placeholder="e.g. Passbook calibration, opening balance correction"
                  className="w-full px-3 py-2 rounded-xl border border-slate-300 text-xs bg-slate-50 focus:bg-white focus:outline-none"
                />
              </div>

              {/* Live Preview Box */}
              {(() => {
                const num = parseFloat(adjustAmount) || 0;
                const currentChannelBal = adjustChannel === 'Cash' ? dynamicBalances.closingCash : dynamicBalances.closingBank;
                const otherChannelBal = adjustChannel === 'Cash' ? dynamicBalances.closingBank : dynamicBalances.closingCash;
                const targetChannelBal = adjustType === 'exact' ? num : currentChannelBal + num;
                const targetTotalLiquid = targetChannelBal + otherChannelBal;

                return (
                  <div className="p-3 bg-purple-50/70 border border-purple-200 rounded-xl text-xs space-y-1">
                    <div className="flex justify-between text-slate-600">
                      <span>Current {adjustChannel}:</span>
                      <span className="font-mono font-bold">{formatINR(currentChannelBal)}</span>
                    </div>
                    <div className="flex justify-between text-purple-900 font-bold">
                      <span>New {adjustChannel}:</span>
                      <span className="font-mono">{formatINR(targetChannelBal)}</span>
                    </div>
                    <div className="flex justify-between text-slate-800 font-black pt-1 border-t border-purple-200">
                      <span>New Total Liquid Funds:</span>
                      <span className="font-mono text-purple-700">{formatINR(targetTotalLiquid)}</span>
                    </div>
                  </div>
                );
              })()}

              {adjustError && (
                <div className="p-3 bg-rose-50 border border-rose-200 rounded-xl text-xs text-rose-700 font-semibold">
                  {adjustError}
                </div>
              )}

              {/* Action Buttons */}
              <div className="pt-2 flex items-center justify-end space-x-2">
                <button
                  type="button"
                  onClick={() => setShowAdjustModal(false)}
                  className="px-4 py-2 bg-slate-100 hover:bg-slate-200 text-slate-700 text-xs font-semibold rounded-xl"
                >
                  Cancel
                </button>
                <button
                  type="submit"
                  className="px-5 py-2 bg-purple-600 hover:bg-purple-700 text-white text-xs font-bold rounded-xl shadow-md active:scale-95 transition-all"
                >
                  Apply Balance Adjustment
                </button>
              </div>
            </form>
          </div>
        </div>
      )}

      {/* Settlement Modal (Mark as Paid - asks Cash or Bank) */}
      {settlingExpense && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 backdrop-blur-xs p-4 overflow-y-auto">
          <div className="bg-white rounded-3xl max-w-sm w-full p-6 shadow-2xl border border-slate-200">
            <div className="flex items-center justify-between pb-3 border-b border-slate-100">
              <div className="flex items-center space-x-2">
                <span className="p-2 rounded-xl bg-emerald-100 text-emerald-800 font-bold text-sm">✓</span>
                <div>
                  <h3 className="text-base font-black text-slate-900">Mark Expense as Paid</h3>
                  <p className="text-[11px] text-slate-500">Settle invoice & deduct balance</p>
                </div>
              </div>
              <button
                type="button"
                onClick={() => setSettlingExpense(null)}
                className="text-slate-400 hover:text-slate-600 text-lg font-bold"
              >
                ✕
              </button>
            </div>

            <form
              onSubmit={(e) => {
                e.preventDefault();
                onUpdateExpense(currentStatement.sheet_name, settlingExpense.id || `legacy-exp-${currentStatement.expenses.indexOf(settlingExpense)}`, {
                  ...settlingExpense,
                  status: 'Paid',
                  type: settleChannel,
                  paid_date: settleDate,
                  date: settleDate
                });
                setSettlingExpense(null);
              }}
              className="mt-4 space-y-4"
            >
              <div className="p-3 bg-slate-50 border border-slate-200 rounded-xl">
                <span className="text-[10px] text-slate-400 uppercase font-bold block">Invoice / Description</span>
                <span className="text-sm font-bold text-slate-900 block mt-0.5">{settlingExpense.description}</span>
                <div className="flex justify-between items-center mt-2 pt-2 border-t border-slate-200">
                  <span className="text-xs text-slate-500">Amount Due:</span>
                  <span className="text-base font-black font-mono text-emerald-700">{formatINR(settlingExpense.amount)}</span>
                </div>
              </div>

              {/* Account Channel Prompt (Cash vs Bank) */}
              <div>
                <label className="block text-xs font-bold text-slate-800 uppercase tracking-wider mb-1.5">
                  Disburse Payment From: <span className="text-rose-500">*</span>
                </label>
                <div className="grid grid-cols-2 gap-2">
                  <button
                    type="button"
                    onClick={() => setSettleChannel('Bank')}
                    className={`py-2 px-3 rounded-xl border text-xs font-bold flex items-center justify-center space-x-1.5 transition-all ${
                      settleChannel === 'Bank'
                        ? 'border-blue-600 bg-blue-50 text-blue-700 shadow-2xs'
                        : 'border-slate-200 text-slate-600 hover:bg-slate-50'
                    }`}
                  >
                    <CreditCard size={15} />
                    <span>Bank</span>
                  </button>
                  <button
                    type="button"
                    onClick={() => setSettleChannel('Cash')}
                    className={`py-2 px-3 rounded-xl border text-xs font-bold flex items-center justify-center space-x-1.5 transition-all ${
                      settleChannel === 'Cash'
                        ? 'border-emerald-600 bg-emerald-50 text-emerald-700 shadow-2xs'
                        : 'border-slate-200 text-slate-600 hover:bg-slate-50'
                    }`}
                  >
                    <Wallet size={15} />
                    <span>Cash</span>
                  </button>
                </div>
                <span className="text-[10px] text-slate-400 mt-1 block">
                  Deducts {formatINR(settlingExpense.amount)} from your society {settleChannel} balance.
                </span>
              </div>

              {/* Payment Date */}
              <div>
                <label className="block text-xs font-semibold text-slate-700 mb-1">
                  Payment Settlement Date
                </label>
                <input
                  type="date"
                  value={settleDate}
                  onChange={(e) => setSettleDate(e.target.value)}
                  required
                  className="w-full px-3 py-2 border border-slate-300 rounded-xl text-xs font-mono font-bold text-slate-900 focus:outline-none focus:ring-2 focus:ring-emerald-500"
                />
              </div>

              <div className="pt-2 flex items-center justify-end space-x-2">
                <button
                  type="button"
                  onClick={() => setSettlingExpense(null)}
                  className="px-4 py-2 bg-slate-100 hover:bg-slate-200 text-slate-700 text-xs font-semibold rounded-xl"
                >
                  Cancel
                </button>
                <button
                  type="submit"
                  className="px-5 py-2 bg-emerald-600 hover:bg-emerald-700 text-white text-xs font-bold rounded-xl shadow-md active:scale-95 transition-all"
                >
                  Confirm Payment
                </button>
              </div>
            </form>
          </div>
        </div>
      )}

      {/* Disburse Staff Loan Modal */}
      {showLoanModal && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 backdrop-blur-sm p-4">
          <div className="bg-white rounded-3xl max-w-md w-full p-6 shadow-2xl border border-slate-200 animate-in fade-in zoom-in-95">
            <div className="flex items-center justify-between pb-3 border-b border-slate-100">
              <div className="flex items-center space-x-2">
                <span className="p-2 bg-amber-100 text-amber-800 rounded-xl font-bold">🤝</span>
                <div>
                  <h3 className="text-base font-bold text-slate-900">Disburse Staff Loan / Advance</h3>
                  <p className="text-xs text-slate-500">Non-EMI staff advance disbursed from society funds</p>
                </div>
              </div>
              <button
                type="button"
                onClick={() => setShowLoanModal(false)}
                className="text-slate-400 hover:text-slate-600 font-bold text-lg p-1"
              >
                ✕
              </button>
            </div>

            <form onSubmit={handleSaveLoan} className="mt-4 space-y-4">
              <div>
                <label className="block text-xs font-bold text-slate-800 uppercase tracking-wider mb-1">
                  Borrower Staff Name <span className="text-rose-500">*</span>
                </label>
                <input
                  type="text"
                  value={loanBorrower}
                  onChange={(e) => setLoanBorrower(e.target.value)}
                  placeholder="e.g. Laxman (Watchman)"
                  required
                  className="w-full px-3 py-2 border border-slate-300 rounded-xl text-xs font-bold text-slate-900 focus:outline-none focus:ring-2 focus:ring-amber-500"
                />
              </div>

              <div>
                <label className="block text-xs font-semibold text-slate-700 mb-1">
                  Role / Designation
                </label>
                <input
                  type="text"
                  value={loanDesignation}
                  onChange={(e) => setLoanDesignation(e.target.value)}
                  placeholder="e.g. Building Watchman"
                  className="w-full px-3 py-2 border border-slate-300 rounded-xl text-xs text-slate-900 focus:outline-none focus:ring-2 focus:ring-amber-500"
                />
              </div>

              <div className="grid grid-cols-2 gap-3">
                <div>
                  <label className="block text-xs font-bold text-slate-800 uppercase tracking-wider mb-1">
                    Loan Amount (₹) <span className="text-rose-500">*</span>
                  </label>
                  <input
                    type="number"
                    min="1"
                    step="1"
                    value={loanPrincipal || ''}
                    onChange={(e) => setLoanPrincipal(Number(e.target.value))}
                    required
                    className="w-full px-3 py-2 border border-slate-300 rounded-xl text-xs font-mono font-bold text-slate-900 focus:outline-none focus:ring-2 focus:ring-amber-500"
                  />
                </div>

                <div>
                  <label className="block text-xs font-semibold text-slate-700 mb-1">
                    Disbursal Date
                  </label>
                  <input
                    type="date"
                    value={loanDate}
                    onChange={(e) => setLoanDate(e.target.value)}
                    required
                    className="w-full px-3 py-2 border border-slate-300 rounded-xl text-xs font-mono font-bold text-slate-900 focus:outline-none focus:ring-2 focus:ring-amber-500"
                  />
                </div>
              </div>

              {/* Payment Channel: Cash vs Bank */}
              <div>
                <label className="block text-xs font-bold text-slate-800 uppercase tracking-wider mb-1.5">
                  Disburse From Account: <span className="text-rose-500">*</span>
                </label>
                <div className="grid grid-cols-2 gap-2">
                  <button
                    type="button"
                    onClick={() => setLoanChannel('Cash')}
                    className={`py-2 px-3 rounded-xl border text-xs font-bold flex items-center justify-center space-x-1.5 transition-all ${
                      loanChannel === 'Cash'
                        ? 'border-emerald-600 bg-emerald-50 text-emerald-700 shadow-2xs'
                        : 'border-slate-200 text-slate-600 hover:bg-slate-50'
                    }`}
                  >
                    <Wallet size={15} />
                    <span>Cash in Hand</span>
                  </button>
                  <button
                    type="button"
                    onClick={() => setLoanChannel('Bank')}
                    className={`py-2 px-3 rounded-xl border text-xs font-bold flex items-center justify-center space-x-1.5 transition-all ${
                      loanChannel === 'Bank'
                        ? 'border-blue-600 bg-blue-50 text-blue-700 shadow-2xs'
                        : 'border-slate-200 text-slate-600 hover:bg-slate-50'
                    }`}
                  >
                    <CreditCard size={15} />
                    <span>Bank Balance</span>
                  </button>
                </div>
                <span className="text-[10px] text-slate-400 mt-1 block">
                  Deducts {formatINR(loanPrincipal)} immediately from {loanChannel}.
                </span>
              </div>

              {openCycles && openCycles.length > 1 && (
                <div>
                  <label className="block text-xs font-semibold text-slate-700 mb-1">
                    Disbursal Billing Month
                  </label>
                  <select
                    value={loanCycle}
                    onChange={(e) => {
                      const next = e.target.value;
                      setLoanCycle(next);
                      setLoanDate(prev => (prev >= getFirstOfMonth(next) && prev <= getLastOfMonth(next)) ? prev : getFirstOfMonth(next));
                    }}
                    className="w-full px-3 py-2 border border-slate-300 rounded-xl text-xs font-bold text-slate-900 focus:ring-2 focus:ring-amber-500 bg-slate-50"
                  >
                    {openCycles.map(c => <option key={c} value={c}>{c}</option>)}
                  </select>
                </div>
              )}

              <div>
                <label className="block text-xs font-semibold text-slate-700 mb-1">
                  Purpose / Notes
                </label>
                <input
                  type="text"
                  value={loanNotes}
                  onChange={(e) => setLoanNotes(e.target.value)}
                  placeholder="e.g. Emergency family medical advance"
                  className="w-full px-3 py-2 border border-slate-300 rounded-xl text-xs text-slate-900 focus:outline-none focus:ring-2 focus:ring-amber-500"
                />
              </div>

              <div className="pt-2 flex items-center justify-end space-x-2">
                <button
                  type="button"
                  onClick={() => setShowLoanModal(false)}
                  className="px-4 py-2 bg-slate-100 hover:bg-slate-200 text-slate-700 text-xs font-semibold rounded-xl"
                >
                  Cancel
                </button>
                <button
                  type="submit"
                  className="px-5 py-2 bg-amber-600 hover:bg-amber-700 text-white text-xs font-bold rounded-xl shadow-md active:scale-95 transition-all"
                >
                  Disburse Loan
                </button>
              </div>
            </form>
          </div>
        </div>
      )}

      {/* Record Loan Repayment Modal */}
      {repaymentLoan && (() => {
        const totalRepaid = (repaymentLoan.repayments || []).reduce((sum, r) => sum + r.amount, 0);
        const remainingBal = Math.max(0, repaymentLoan.principal_amount - totalRepaid);

        return (
          <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 backdrop-blur-sm p-4">
            <div className="bg-white rounded-3xl max-w-md w-full p-6 shadow-2xl border border-slate-200 animate-in fade-in zoom-in-95">
              <div className="flex items-center justify-between pb-3 border-b border-slate-100">
                <div className="flex items-center space-x-2">
                  <span className="p-2 bg-emerald-100 text-emerald-800 rounded-xl font-bold">📥</span>
                  <div>
                    <h3 className="text-base font-bold text-slate-900">Record Loan Repayment</h3>
                    <p className="text-xs text-slate-500">Use for money actually received. Record salary deductions on the salary expense instead.</p>
                  </div>
                </div>
                <button
                  type="button"
                  onClick={() => setRepaymentLoan(null)}
                  className="text-slate-400 hover:text-slate-600 font-bold text-lg p-1"
                >
                  ✕
                </button>
              </div>

              <form onSubmit={handleSaveRepayment} className="mt-4 space-y-4">
                <div className="p-3 bg-slate-50 border border-slate-200 rounded-xl">
                  <div className="flex justify-between items-center">
                    <div>
                      <span className="text-[10px] text-slate-400 uppercase font-bold block">Borrower</span>
                      <span className="text-sm font-black text-slate-900 block">{repaymentLoan.borrower_name}</span>
                    </div>
                    <div className="text-right">
                      <span className="text-[10px] text-rose-600 uppercase font-bold block">Remaining Balance</span>
                      <span className="text-sm font-black font-mono text-rose-600 block">{formatINR(remainingBal)}</span>
                    </div>
                  </div>
                </div>

                <div className="grid grid-cols-2 gap-3">
                  <div>
                    <label className="block text-xs font-bold text-slate-800 uppercase tracking-wider mb-1">
                      Repay Amount (₹) <span className="text-rose-500">*</span>
                    </label>
                    <input
                      type="number"
                      min="1"
                      step="1"
                      value={repaymentAmount || ''}
                      onChange={(e) => setRepaymentAmount(Number(e.target.value))}
                      required
                      className="w-full px-3 py-2 border border-slate-300 rounded-xl text-xs font-mono font-bold text-slate-900 focus:outline-none focus:ring-2 focus:ring-emerald-500"
                    />
                  </div>

                  <div>
                    <label className="block text-xs font-semibold text-slate-700 mb-1">
                      Repayment Date
                    </label>
                    <input
                      type="date"
                      value={repaymentDate}
                      min={getFirstOfMonth(repaymentCycle)}
                      max={getLastOfMonth(repaymentCycle)}
                      onChange={(e) => setRepaymentDate(e.target.value)}
                      required
                      className="w-full px-3 py-2 border border-slate-300 rounded-xl text-xs font-mono font-bold text-slate-900 focus:outline-none focus:ring-2 focus:ring-emerald-500"
                    />
                  </div>
                </div>

                {/* Repayment Channel: Cash vs Bank */}
                <div>
                  <label className="block text-xs font-bold text-slate-800 uppercase tracking-wider mb-1.5">
                    Deposit Inflow Into: <span className="text-rose-500">*</span>
                  </label>
                  <div className="grid grid-cols-2 gap-2">
                    <button
                      type="button"
                      onClick={() => setRepaymentChannel('Cash')}
                      className={`py-2 px-3 rounded-xl border text-xs font-bold flex items-center justify-center space-x-1.5 transition-all ${
                        repaymentChannel === 'Cash'
                          ? 'border-emerald-600 bg-emerald-50 text-emerald-700 shadow-2xs'
                          : 'border-slate-200 text-slate-600 hover:bg-slate-50'
                      }`}
                    >
                      <Wallet size={15} />
                      <span>Cash in Hand</span>
                    </button>
                    <button
                      type="button"
                      onClick={() => setRepaymentChannel('Bank')}
                      className={`py-2 px-3 rounded-xl border text-xs font-bold flex items-center justify-center space-x-1.5 transition-all ${
                        repaymentChannel === 'Bank'
                          ? 'border-blue-600 bg-blue-50 text-blue-700 shadow-2xs'
                          : 'border-slate-200 text-slate-600 hover:bg-slate-50'
                      }`}
                    >
                      <CreditCard size={15} />
                      <span>Bank Inflows</span>
                    </button>
                  </div>
                  <span className="text-[10px] text-slate-400 mt-1 block">
                    Adds {formatINR(repaymentAmount)} directly into society {repaymentChannel} balance.
                  </span>
                </div>

                {openCycles && openCycles.length > 1 && (
                  <div>
                    <label className="block text-xs font-semibold text-slate-700 mb-1">
                      Target Billing Cycle
                    </label>
                    <select
                      value={repaymentCycle}
                      onChange={(e) => {
                        const next = e.target.value;
                        setRepaymentCycle(next);
                        setRepaymentDate(prev => (prev >= getFirstOfMonth(next) && prev <= getLastOfMonth(next)) ? prev : getFirstOfMonth(next));
                      }}
                      className="w-full px-3 py-2 border border-slate-300 rounded-xl text-xs font-bold text-slate-900 focus:ring-2 focus:ring-emerald-500 bg-slate-50"
                    >
                      {openCycles.map(c => <option key={c} value={c}>{c}</option>)}
                    </select>
                  </div>
                )}

                <div>
                  <label className="block text-xs font-semibold text-slate-700 mb-1">
                    Notes / Description
                  </label>
                  <input
                    type="text"
                    value={repaymentNotes}
                    onChange={(e) => setRepaymentNotes(e.target.value)}
                    placeholder="e.g. Monthly salary deduction / cash repayment"
                    className="w-full px-3 py-2 border border-slate-300 rounded-xl text-xs text-slate-900 focus:outline-none focus:ring-2 focus:ring-emerald-500"
                  />
                </div>

                <div className="pt-2 flex items-center justify-end space-x-2">
                  <button
                    type="button"
                    onClick={() => setRepaymentLoan(null)}
                    className="px-4 py-2 bg-slate-100 hover:bg-slate-200 text-slate-700 text-xs font-semibold rounded-xl"
                  >
                    Cancel
                  </button>
                  <button
                    type="submit"
                    className="px-5 py-2 bg-emerald-600 hover:bg-emerald-700 text-white text-xs font-bold rounded-xl shadow-md active:scale-95 transition-all"
                  >
                    Record Repayment
                  </button>
                </div>
              </form>
            </div>
          </div>
        );
      })()}
    </div>
  );
};
