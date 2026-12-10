import React, { useMemo, useState } from 'react';
import { ApartmentData, FixedDeposit } from '../types/apartment';
import { computeDynamicStatementBalances, computeFdPortfolio, entryDateForCycle, todayISODate, formatINR } from '../services/calculations';

interface FixedDepositsPanelProps {
  data: ApartmentData;
  month: string;
  canEdit: boolean;
  onAddFixedDeposit: (
    month: string,
    input: { institution: string; fd_number?: string; principal_amount: number; interest_rate: number; start_date: string; maturity_date: string; payout_mode?: 'Cumulative' | 'Payout'; notes?: string }
  ) => boolean;
  onRecordFdInterest: (month: string, fdId: string, amount: number, date: string, notes?: string) => boolean;
  onRedeemFixedDeposit: (month: string, fdId: string, amount: number, date: string, kind: 'maturity' | 'premature', notes?: string) => boolean;
  onDeleteFdMovement?: (month: string, movementId: string) => boolean;
  onDeleteFixedDeposit?: (fdId: string) => boolean;
}

function addMonths(dateStr: string, months: number): string {
  const base = new Date(`${dateStr}T00:00:00Z`);
  if (isNaN(base.getTime())) return dateStr;
  base.setUTCMonth(base.getUTCMonth() + months);
  return base.toISOString().slice(0, 10);
}

export const FixedDepositsPanel: React.FC<FixedDepositsPanelProps> = ({
  data,
  month,
  canEdit,
  onAddFixedDeposit,
  onRecordFdInterest,
  onRedeemFixedDeposit,
  onDeleteFdMovement,
  onDeleteFixedDeposit
}) => {
  const portfolio = useMemo(() => computeFdPortfolio(data), [data]);
  const statement = data.maintenance_statements.find(item => item.sheet_name === month);
  const dynamic = computeDynamicStatementBalances(statement);
  const totalFunds = Math.round((dynamic.totalLiquidFunds + portfolio.fdHeld + Number.EPSILON) * 100) / 100;

  const [newOpen, setNewOpen] = useState(false);
  const [institution, setInstitution] = useState('');
  const [fdNumber, setFdNumber] = useState('');
  const [principal, setPrincipal] = useState<number>(0);
  const [rate, setRate] = useState<number>(0);
  const [startDate, setStartDate] = useState(() => entryDateForCycle(month).date);
  const [maturityDate, setMaturityDate] = useState(() => addMonths(entryDateForCycle(month).date, 12));
  const [payoutMode, setPayoutMode] = useState<'Cumulative' | 'Payout'>('Cumulative');
  const [newNotes, setNewNotes] = useState('');

  const [interestFd, setInterestFd] = useState<FixedDeposit | null>(null);
  const [interestAmount, setInterestAmount] = useState<number>(0);
  const [interestDate, setInterestDate] = useState(() => entryDateForCycle(month).date);
  const [interestNotes, setInterestNotes] = useState('');

  const [redeemFd, setRedeemFd] = useState<FixedDeposit | null>(null);
  const [redeemAmount, setRedeemAmount] = useState<number>(0);
  const [redeemDate, setRedeemDate] = useState(() => entryDateForCycle(month).date);
  const [redeemKind, setRedeemKind] = useState<'maturity' | 'premature'>('maturity');
  const [redeemNotes, setRedeemNotes] = useState('');

  const clampDate = entryDateForCycle(month).clamped;
  const clampDateLabel = entryDateForCycle(month).date;

  const openNew = () => {
    const today = entryDateForCycle(month).date;
    setInstitution('');
    setFdNumber('');
    setPrincipal(0);
    setRate(0);
    setStartDate(today);
    setMaturityDate(addMonths(today, 12));
    setPayoutMode('Cumulative');
    setNewNotes('');
    setNewOpen(true);
  };

  const submitNew = (event: React.FormEvent) => {
    event.preventDefault();
    if (!canEdit || !onAddFixedDeposit) return;
    if (onAddFixedDeposit(month, {
      institution: institution.trim(),
      fd_number: fdNumber.trim() || undefined,
      principal_amount: principal,
      interest_rate: rate,
      start_date: startDate,
      maturity_date: maturityDate,
      payout_mode: payoutMode,
      notes: newNotes.trim() || undefined
    })) {
      setNewOpen(false);
    }
  };

  const openInterest = (fd: FixedDeposit) => {
    setInterestFd(fd);
    setInterestAmount(0);
    setInterestDate(entryDateForCycle(month).date);
    setInterestNotes('');
  };

  const submitInterest = (event: React.FormEvent) => {
    event.preventDefault();
    if (!interestFd || !onRecordFdInterest) return;
    if (onRecordFdInterest(month, interestFd.id, interestAmount, interestDate, interestNotes.trim() || undefined)) {
      setInterestFd(null);
    }
  };

  const openRedeem = (fd: FixedDeposit) => {
    const held = portfolio.byFd[fd.id]?.held || 0;
    setRedeemFd(fd);
    setRedeemAmount(held);
    setRedeemDate(entryDateForCycle(month).date);
    setRedeemKind('maturity');
    setRedeemNotes('');
  };

  const submitRedeem = (event: React.FormEvent) => {
    event.preventDefault();
    if (!redeemFd || !onRedeemFixedDeposit) return;
    if (onRedeemFixedDeposit(month, redeemFd.id, redeemAmount, redeemDate, redeemKind, redeemNotes.trim() || undefined)) {
      setRedeemFd(null);
    }
  };

  return (
    <div className="space-y-5">
      {!canEdit && (
        <div role="status" className="rounded-xl border border-amber-200 bg-amber-50 px-4 py-3 text-sm text-amber-800">
          This cycle is not open; fixed deposits are view-only.
        </div>
      )}

      <div className="grid grid-cols-2 lg:grid-cols-4 gap-3">
        <div className="bg-white p-4 rounded-2xl border border-slate-200 shadow-xs">
          <p className="text-[10px] font-bold uppercase tracking-wider text-indigo-700">FD Held</p>
          <p className="text-xl font-black font-mono text-indigo-800 mt-1">{formatINR(portfolio.fdHeld)}</p>
          <p className="text-[10px] text-slate-400 mt-0.5">{portfolio.activeCount} active FD(s)</p>
        </div>
        <div className="bg-white p-4 rounded-2xl border border-slate-200 shadow-xs">
          <p className="text-[10px] font-bold uppercase tracking-wider text-emerald-700">FD Interest Earned</p>
          <p className="text-xl font-black font-mono text-emerald-700 mt-1">{formatINR(portfolio.interestEarned)}</p>
          <p className="text-[10px] text-slate-400 mt-0.5">Credited to bank</p>
        </div>
        <div className="bg-white p-4 rounded-2xl border border-slate-200 shadow-xs">
          <p className="text-[10px] font-bold uppercase tracking-wider text-slate-500">Bank Balance</p>
          <p className="text-xl font-black font-mono text-slate-900 mt-1">{formatINR(dynamic.closingBank)}</p>
          <p className="text-[10px] text-slate-400 mt-0.5">After FD movements</p>
        </div>
        <div className="bg-white p-4 rounded-2xl border border-slate-200 shadow-xs">
          <p className="text-[10px] font-bold uppercase tracking-wider text-purple-700">Total Funds</p>
          <p className="text-xl font-black font-mono text-purple-800 mt-1">{formatINR(totalFunds)}</p>
          <p className="text-[10px] text-slate-400 mt-0.5">Cash + Bank + FD</p>
        </div>
      </div>

      <div className="bg-white rounded-2xl border border-slate-200 shadow-sm overflow-hidden">
        <div className="px-6 py-4 border-b border-slate-200 flex flex-col sm:flex-row sm:items-center justify-between gap-3 bg-indigo-50/50">
          <div>
            <h3 className="font-bold text-slate-900 text-sm">🏦 Fixed Deposits</h3>
            <p className="text-xs text-slate-500">Society FDs funded from the bank account, with interest and redemptions tracked separately from expenses.</p>
          </div>
          {canEdit && (
            <button onClick={openNew} className="px-3 py-2 bg-indigo-600 hover:bg-indigo-700 text-white text-xs font-bold rounded-xl shadow-sm whitespace-nowrap">
              + New FD
            </button>
          )}
        </div>

        {(data.fixed_deposits || []).length === 0 ? (
          <p className="py-8 text-center text-sm text-slate-400">No fixed deposits recorded yet.</p>
        ) : (
          <div className="divide-y divide-slate-100">
            {(data.fixed_deposits || []).map(fd => {
              const entry = portfolio.byFd[fd.id] || { held: 0, interest: 0, redeemed: 0 };
              const indicative = Math.round((fd.principal_amount * (fd.interest_rate / 100) * (Math.max(1, Math.round((new Date(fd.maturity_date).getTime() - new Date(fd.start_date).getTime()) / 86400000)) / 365)) * 100) / 100;
              return (
                <div key={fd.id} className="px-5 py-4">
                  <div className="flex flex-wrap items-start justify-between gap-2">
                    <div>
                      <div className="flex items-center gap-2">
                        <span className="font-black text-slate-900 text-sm">{fd.institution}</span>
                        <span className={`px-2 py-0.5 rounded-full text-[10px] font-bold ${fd.status === 'Active' ? 'bg-emerald-100 text-emerald-800' : 'bg-slate-200 text-slate-600'}`}>{fd.status}</span>
                      </div>
                      <p className="text-[11px] text-slate-500 mt-0.5">
                        {fd.fd_number ? `FD ${fd.fd_number} • ` : ''}{fd.start_date} → {fd.maturity_date} • {fd.interest_rate}% p.a. {fd.payout_mode ? `• ${fd.payout_mode}` : ''}
                      </p>
                      {fd.notes && <p className="text-[11px] text-slate-400 italic mt-0.5">{fd.notes}</p>}
                    </div>
                    <div className="text-right">
                      <p className="text-[10px] uppercase font-bold text-slate-400">Held</p>
                      <p className="font-mono font-black text-slate-900">{formatINR(entry.held)}</p>
                      <p className="text-[10px] text-slate-400">of {formatINR(fd.principal_amount)}</p>
                    </div>
                  </div>

                  <div className="mt-2 flex flex-wrap items-center gap-x-4 gap-y-1 text-[11px] text-slate-500">
                    <span>Interest credited: <strong className="text-emerald-700 font-mono">{formatINR(entry.interest)}</strong></span>
                    <span>Redeemed: <strong className="font-mono">{formatINR(entry.redeemed)}</strong></span>
                    {fd.status === 'Active' && indicative > 0 && <span className="text-slate-400">Indicative interest to maturity ≈ {formatINR(indicative)}</span>}
                  </div>

                  {canEdit && (
                    <div className="mt-2 flex flex-wrap gap-2">
                      {fd.status === 'Active' && (
                        <>
                          <button onClick={() => openInterest(fd)} className="px-2.5 py-1.5 bg-emerald-50 hover:bg-emerald-100 text-emerald-800 text-[11px] font-bold rounded-lg border border-emerald-200">Add Interest</button>
                          <button onClick={() => openRedeem(fd)} className="px-2.5 py-1.5 bg-indigo-50 hover:bg-indigo-100 text-indigo-800 text-[11px] font-bold rounded-lg border border-indigo-200">Redeem</button>
                        </>
                      )}
                      {onDeleteFixedDeposit && entry.held === 0 && entry.interest === 0 && entry.redeemed === 0 && (
                        <button
                          onClick={() => { if (window.confirm(`Delete the FD record for ${fd.institution}?`)) onDeleteFixedDeposit(fd.id); }}
                          className="px-2.5 py-1.5 bg-rose-50 hover:bg-rose-100 text-rose-700 text-[11px] font-bold rounded-lg border border-rose-200"
                        >Delete</button>
                      )}
                    </div>
                  )}

                  {(() => {
                    const movements = (statement?.fd_movements || []).filter(item => item.fd_id === fd.id);
                    if (!movements.length) return null;
                    return (
                      <div className="mt-2 space-y-1">
                        {movements.map(item => (
                          <div key={item.id} className="flex items-center justify-between text-[11px] bg-slate-50 rounded-lg px-2 py-1">
                            <span className="text-slate-600">
                              {item.date} • {item.type === 'deposit' ? 'Deposit' : item.type === 'interest' ? 'Interest credited' : item.type === 'premature' ? 'Premature redemption' : 'Redemption'}
                              {item.notes ? ` — ${item.notes}` : ''}
                            </span>
                            <span className="flex items-center gap-2">
                              <span className={`font-mono font-bold ${item.type === 'deposit' ? 'text-rose-600' : 'text-emerald-700'}`}>
                                {item.type === 'deposit' ? `−${formatINR(item.amount)}` : `+${formatINR(item.amount)}`}
                              </span>
                              {canEdit && onDeleteFdMovement && (
                                <button
                                  onClick={() => { if (window.confirm(`Reverse this ${item.type} entry of ${formatINR(item.amount)}?`)) onDeleteFdMovement(month, item.id); }}
                                  className="text-rose-500 hover:text-rose-700 font-bold"
                                  title="Reverse entry"
                                >✕</button>
                              )}
                            </span>
                          </div>
                        ))}
                      </div>
                    );
                  })()}
                </div>
              );
            })}
          </div>
        )}
      </div>

      {newOpen && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 backdrop-blur-sm p-4">
          <div className="bg-white rounded-2xl max-w-md w-full p-6 shadow-2xl border border-slate-200">
            <h3 className="text-lg font-bold text-slate-900">New Fixed Deposit</h3>
            <p className="text-xs text-slate-500 mt-0.5">Money will move from Bank into the FD for {month}.</p>
            <form onSubmit={submitNew} className="mt-4 space-y-3">
              <div>
                <label className="block text-xs font-semibold text-slate-700 mb-1">Bank / Institution <span className="text-rose-500">*</span></label>
                <input type="text" value={institution} onChange={e => setInstitution(e.target.value)} required placeholder="e.g. ICICI Bank" className="w-full px-3 py-2 border border-slate-300 rounded-xl text-xs text-slate-900" />
              </div>
              <div>
                <label className="block text-xs font-semibold text-slate-700 mb-1">FD Number (optional)</label>
                <input type="text" value={fdNumber} onChange={e => setFdNumber(e.target.value)} className="w-full px-3 py-2 border border-slate-300 rounded-xl text-xs text-slate-900" />
              </div>
              <div className="grid grid-cols-2 gap-3">
                <div>
                  <label className="block text-xs font-semibold text-slate-700 mb-1">Principal (₹) <span className="text-rose-500">*</span></label>
                  <input type="number" step="any" min="0" value={principal || ''} onChange={e => setPrincipal(Number(e.target.value))} required className="w-full px-3 py-2 border border-slate-300 rounded-xl text-sm font-bold" />
                </div>
                <div>
                  <label className="block text-xs font-semibold text-slate-700 mb-1">Rate (% p.a.)</label>
                  <input type="number" step="any" min="0" value={rate || ''} onChange={e => setRate(Number(e.target.value))} className="w-full px-3 py-2 border border-slate-300 rounded-xl text-sm font-bold" />
                </div>
              </div>
              <div className="grid grid-cols-2 gap-3">
                <div>
                  <label className="block text-xs font-semibold text-slate-700 mb-1">Start Date</label>
                  <input type="date" min={entryDateForCycle(month).date} max={entryDateForCycle(month).date} value={startDate} onChange={e => setStartDate(e.target.value)} required className="w-full px-3 py-2 border border-slate-300 rounded-xl text-xs font-mono" />
                </div>
                <div>
                  <label className="block text-xs font-semibold text-slate-700 mb-1">Maturity Date</label>
                  <input type="date" value={maturityDate} onChange={e => setMaturityDate(e.target.value)} required className="w-full px-3 py-2 border border-slate-300 rounded-xl text-xs font-mono" />
                </div>
              </div>
              <div>
                <label className="block text-xs font-semibold text-slate-700 mb-1">Payout Mode</label>
                <div className="grid grid-cols-2 gap-2">
                  <button type="button" onClick={() => setPayoutMode('Cumulative')} className={`py-2 rounded-xl border text-xs font-bold ${payoutMode === 'Cumulative' ? 'border-indigo-600 bg-indigo-50 text-indigo-700' : 'border-slate-200 text-slate-600'}`}>Cumulative</button>
                  <button type="button" onClick={() => setPayoutMode('Payout')} className={`py-2 rounded-xl border text-xs font-bold ${payoutMode === 'Payout' ? 'border-indigo-600 bg-indigo-50 text-indigo-700' : 'border-slate-200 text-slate-600'}`}>Periodic Payout</button>
                </div>
              </div>
              <div>
                <label className="block text-xs font-semibold text-slate-700 mb-1">Notes (optional)</label>
                <input type="text" value={newNotes} onChange={e => setNewNotes(e.target.value)} className="w-full px-3 py-2 border border-slate-300 rounded-xl text-xs text-slate-800" />
              </div>
              <p className="text-[11px] text-slate-500">Today: {new Date(`${todayISODate()}T00:00:00`).toLocaleDateString('en-IN', { day: '2-digit', month: 'short', year: 'numeric' })}. Bank reduces by the principal; this is not an expense.</p>
              {clampDate && <p className="text-[10px] font-semibold text-amber-700">Today is outside {month}; the deposit date is fixed to {clampDateLabel}.</p>}
              <div className="pt-2 flex items-center justify-end space-x-2">
                <button type="button" onClick={() => setNewOpen(false)} className="px-4 py-2 bg-slate-100 hover:bg-slate-200 text-slate-700 text-xs font-semibold rounded-xl">Cancel</button>
                <button type="submit" className="px-5 py-2 bg-indigo-600 hover:bg-indigo-700 text-white text-xs font-bold rounded-xl">Create FD</button>
              </div>
            </form>
          </div>
        </div>
      )}

      {interestFd && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 backdrop-blur-sm p-4">
          <div className="bg-white rounded-2xl max-w-md w-full p-6 shadow-2xl border border-slate-200">
            <h3 className="text-lg font-bold text-slate-900">Record FD Interest</h3>
            <p className="text-xs text-slate-500 mt-0.5">{interestFd.institution} • {formatINR(interestFd.principal_amount)}</p>
            <form onSubmit={submitInterest} className="mt-4 space-y-3">
              <div className="grid grid-cols-2 gap-3">
                <div>
                  <label className="block text-xs font-semibold text-slate-700 mb-1">Interest (₹)</label>
                  <input type="number" step="any" min="0" value={interestAmount || ''} onChange={e => setInterestAmount(Number(e.target.value))} required className="w-full px-3 py-2 border border-slate-300 rounded-xl text-sm font-bold" />
                </div>
                <div>
                  <label className="block text-xs font-semibold text-slate-700 mb-1">Credit Date</label>
                  <input type="date" min={entryDateForCycle(month).date} max={entryDateForCycle(month).date} value={interestDate} onChange={e => setInterestDate(e.target.value)} required className="w-full px-3 py-2 border border-slate-300 rounded-xl text-xs font-mono" />
                </div>
              </div>
              <div>
                <label className="block text-xs font-semibold text-slate-700 mb-1">Notes (optional)</label>
                <input type="text" value={interestNotes} onChange={e => setInterestNotes(e.target.value)} className="w-full px-3 py-2 border border-slate-300 rounded-xl text-xs text-slate-800" />
              </div>
              <p className="text-[11px] text-slate-500">Bank increases by this amount. FD income is shown separately from collections.</p>
              <div className="pt-2 flex items-center justify-end space-x-2">
                <button type="button" onClick={() => setInterestFd(null)} className="px-4 py-2 bg-slate-100 hover:bg-slate-200 text-slate-700 text-xs font-semibold rounded-xl">Cancel</button>
                <button type="submit" className="px-5 py-2 bg-emerald-600 hover:bg-emerald-700 text-white text-xs font-bold rounded-xl">Credit Interest</button>
              </div>
            </form>
          </div>
        </div>
      )}

      {redeemFd && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 backdrop-blur-sm p-4">
          <div className="bg-white rounded-2xl max-w-md w-full p-6 shadow-2xl border border-slate-200">
            <h3 className="text-lg font-bold text-slate-900">Redeem Fixed Deposit</h3>
            <p className="text-xs text-slate-500 mt-0.5">{redeemFd.institution} • held {formatINR(portfolio.byFd[redeemFd.id]?.held || 0)}</p>
            <form onSubmit={submitRedeem} className="mt-4 space-y-3">
              <div className="grid grid-cols-2 gap-3">
                <div>
                  <label className="block text-xs font-semibold text-slate-700 mb-1">Amount (₹)</label>
                  <input type="number" step="any" min="0" value={redeemAmount || ''} onChange={e => setRedeemAmount(Number(e.target.value))} required className="w-full px-3 py-2 border border-slate-300 rounded-xl text-sm font-bold" />
                </div>
                <div>
                  <label className="block text-xs font-semibold text-slate-700 mb-1">Credit Date</label>
                  <input type="date" min={entryDateForCycle(month).date} max={entryDateForCycle(month).date} value={redeemDate} onChange={e => setRedeemDate(e.target.value)} required className="w-full px-3 py-2 border border-slate-300 rounded-xl text-xs font-mono" />
                </div>
              </div>
              <div>
                <label className="block text-xs font-semibold text-slate-700 mb-1">Redemption Type</label>
                <div className="grid grid-cols-2 gap-2">
                  <button type="button" onClick={() => setRedeemKind('maturity')} className={`py-2 rounded-xl border text-xs font-bold ${redeemKind === 'maturity' ? 'border-indigo-600 bg-indigo-50 text-indigo-700' : 'border-slate-200 text-slate-600'}`}>At Maturity</button>
                  <button type="button" onClick={() => setRedeemKind('premature')} className={`py-2 rounded-xl border text-xs font-bold ${redeemKind === 'premature' ? 'border-amber-600 bg-amber-50 text-amber-700' : 'border-slate-200 text-slate-600'}`}>Premature</button>
                </div>
              </div>
              <div>
                <label className="block text-xs font-semibold text-slate-700 mb-1">Notes (optional)</label>
                <input type="text" value={redeemNotes} onChange={e => setRedeemNotes(e.target.value)} className="w-full px-3 py-2 border border-slate-300 rounded-xl text-xs text-slate-800" />
              </div>
              <p className="text-[11px] text-slate-500">Bank increases by this amount. Fully redeeming closes the FD.</p>
              <div className="pt-2 flex items-center justify-end space-x-2">
                <button type="button" onClick={() => setRedeemFd(null)} className="px-4 py-2 bg-slate-100 hover:bg-slate-200 text-slate-700 text-xs font-semibold rounded-xl">Cancel</button>
                <button type="submit" className="px-5 py-2 bg-indigo-600 hover:bg-indigo-700 text-white text-xs font-bold rounded-xl">Record Redemption</button>
              </div>
            </form>
          </div>
        </div>
      )}
    </div>
  );
};
