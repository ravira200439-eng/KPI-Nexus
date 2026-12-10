import React, { useEffect, useMemo, useRef, useState } from 'react';
import { AlertCircle, CheckCircle2, Lock, Target, Users } from 'lucide-react';
import { useAuth } from '../context/AuthContext';
import { useData } from '../context/DataContext';
import { createKpiRecord, updateKpiRecord } from '../lib/firestoreService';
import {
  classifyKpiStatus,
  getStatusColor,
  MONTH_NAMES,
  QUARTER_NAMES,
} from '../lib/kpiMath';
import type { KpiDefinition, KpiRecord, ReportingPeriodType } from '../types/kpi';

interface KpiEntryViewProps {
  preselectedDepartmentId?: string;
  editingRecord?: KpiRecord | null;
  onFinished?: () => void;
}

function extractErrorMessage(err: unknown, fallback: string, role?: string | null): string {
  if (!(err instanceof Error)) return fallback;
  try {
    const parsed = JSON.parse(err.message);
    if (parsed && typeof parsed.error === 'string') {
      const ctxParts: string[] = [];
      if (parsed.operationType) ctxParts.push(String(parsed.operationType));
      if (parsed.path) ctxParts.push(String(parsed.path));
      if (role) ctxParts.push(`role:${role}`);
      const ctxSuffix = ctxParts.length > 0 ? ` [${ctxParts.join(' · ')}]` : '';
      return `${parsed.error}${ctxSuffix}`;
    }
  } catch {
    // Plain error message
  }
  return err.message || fallback;
}

export function KpiEntryView({
  preselectedDepartmentId,
  editingRecord,
  onFinished,
}: KpiEntryViewProps) {
  const { user, permission, isSuperAdmin, isDeptEmployeeEditor, isDeptEmployeeScoped } = useAuth();
  const { activeDepartments, definitions, records, reportingPeriods, settings } = useData();

  const rawPermissionEmployees = useMemo(() => {
    if (!isDeptEmployeeEditor && !isDeptEmployeeScoped) return [];
    return (permission?.editableEmployeeNames || []).filter(
      (n): n is string => typeof n === 'string' && n.trim().length > 0
    );
  }, [isDeptEmployeeEditor, isDeptEmployeeScoped, permission]);

  const permissionEditableSet = useMemo(
    () => new Set(rawPermissionEmployees),
    [rawPermissionEmployees]
  );

  const editableEmployees = useMemo(
    () => rawPermissionEmployees.map((n) => n.trim()),
    [rawPermissionEmployees]
  );

  // Maps lowercased trimmed employee name -> exact string stored in permission.editableEmployeeNames
  const editableEmployeesLowerMap = useMemo(() => {
    const map = new Map<string, string>();
    rawPermissionEmployees.forEach((rawName) => {
      const key = rawName.trim().toLowerCase();
      if (!map.has(key)) map.set(key, rawName);
    });
    return map;
  }, [rawPermissionEmployees]);

  const editableDepartments = useMemo(() => {
    if (isSuperAdmin) return activeDepartments;
    const ids = permission?.departmentIds || [];
    return activeDepartments.filter((d) => ids.includes(d.id));
  }, [activeDepartments, isSuperAdmin, permission]);

  const [departmentId, setDepartmentId] = useState(
    editingRecord?.departmentId || preselectedDepartmentId || editableDepartments[0]?.id || ''
  );
  const [reportingPeriod, setReportingPeriod] = useState<ReportingPeriodType>(
    editingRecord?.reportingPeriod || 'Monthly'
  );
  const [reportingMonth, setReportingMonth] = useState<number>(
    editingRecord?.reportingMonth || new Date().getMonth() + 1
  );
  const [reportingQuarter, setReportingQuarter] = useState<number>(
    editingRecord?.reportingQuarter || Math.ceil((new Date().getMonth() + 1) / 3)
  );
  const [reportingYear, setReportingYear] = useState<number>(
    editingRecord?.reportingYear || settings.defaultReportingYear || new Date().getFullYear()
  );

  // Scope filter: 'all' | 'general' | 'emp:<employeeName>'
  const [selectedScope, setSelectedScope] = useState<string>(
    editingRecord?.isEmployeeSpecific && editingRecord?.employeeName
      ? `emp:${editingRecord.employeeName.trim()}`
      : 'all'
  );

  // Map of definitionId -> { pct: string, remarks: string }
  const [formDataMap, setFormDataMap] = useState<Record<string, { pct: string; remarks: string }>>({});
  const dirtyDefIdsRef = useRef<Set<string>>(new Set());
  const [dirtyCountVersion, setDirtyCountVersion] = useState(0);
  const [syncVersion, setSyncVersion] = useState(0);
  const submittingRef = useRef(false);
  const finishTimerRef = useRef<number | null>(null);

  const [submitting, setSubmitting] = useState(false);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [successMsg, setSuccessMsg] = useState<string | null>(null);

  useEffect(() => {
    return () => {
      if (finishTimerRef.current !== null) {
        window.clearTimeout(finishTimerRef.current);
      }
    };
  }, []);

  useEffect(() => {
    if (editingRecord) {
      setDepartmentId(editingRecord.departmentId);
      setReportingPeriod(editingRecord.reportingPeriod);
      if (editingRecord.reportingMonth) setReportingMonth(editingRecord.reportingMonth);
      if (editingRecord.reportingQuarter) setReportingQuarter(editingRecord.reportingQuarter);
      setReportingYear(editingRecord.reportingYear);
      if (editingRecord.isEmployeeSpecific && editingRecord.employeeName) {
        setSelectedScope(`emp:${editingRecord.employeeName.trim()}`);
      } else {
        setSelectedScope('all');
      }
    } else if (preselectedDepartmentId) {
      setDepartmentId(preselectedDepartmentId);
    }
  }, [editingRecord, preselectedDepartmentId]);

  useEffect(() => {
    if (editingRecord) return;
    if (
      editableDepartments.length > 0 &&
      (!departmentId || !editableDepartments.some((d) => d.id === departmentId))
    ) {
      setDepartmentId(editableDepartments[0].id);
    }
  }, [departmentId, editableDepartments, editingRecord]);

  const deptDefinitions = useMemo(() => {
    const base = definitions.filter((d) => d.departmentId === departmentId && d.isActive);
    const filtered =
      isDeptEmployeeScoped || (isDeptEmployeeEditor && editableEmployees.length > 0)
        ? base.filter((d) => {
            if (!d.isEmployeeSpecific || !d.employeeName) return false;
            const trimmed = d.employeeName.trim();
            return (
              editableEmployees.includes(trimmed) ||
              editableEmployeesLowerMap.has(trimmed.toLowerCase())
            );
          })
        : base;

    // Group Department General KPIs first, then Employee-Specific KPIs grouped alphabetically by employee
    return [...filtered].sort((a, b) => {
      const aEmp = a.isEmployeeSpecific ? (a.employeeName || '').trim() : '';
      const bEmp = b.isEmployeeSpecific ? (b.employeeName || '').trim() : '';
      if (!aEmp && bEmp) return -1;
      if (aEmp && !bEmp) return 1;
      if (aEmp && bEmp) {
        const empCmp = aEmp.localeCompare(bEmp);
        if (empCmp !== 0) return empCmp;
      }
      return a.title.localeCompare(b.title);
    });
  }, [
    definitions,
    departmentId,
    isDeptEmployeeEditor,
    isDeptEmployeeScoped,
    editableEmployees,
    editableEmployeesLowerMap,
  ]);

  const departmentEmployees = useMemo(() => {
    const map = new Map<string, number>();
    deptDefinitions.forEach((d) => {
      if (d.isEmployeeSpecific && d.employeeName?.trim()) {
        const name = d.employeeName.trim();
        map.set(name, (map.get(name) || 0) + 1);
      }
    });
    return Array.from(map.entries())
      .map(([name, count]) => ({ name, count }))
      .sort((a, b) => a.name.localeCompare(b.name));
  }, [deptDefinitions]);

  const generalKpiCount = useMemo(
    () => deptDefinitions.filter((d) => !d.isEmployeeSpecific || !d.employeeName?.trim()).length,
    [deptDefinitions]
  );

  // Reset scope if department changes or single assigned employee is available
  useEffect(() => {
    const isRestrictedEmployeeRole = isDeptEmployeeScoped || editableEmployees.length > 0;
    if (selectedScope.startsWith('emp:')) {
      const empName = selectedScope.slice(4);
      const exists = departmentEmployees.some((e) => e.name === empName);
      if (!exists) {
        setSelectedScope(
          isRestrictedEmployeeRole && departmentEmployees.length === 1
            ? `emp:${departmentEmployees[0].name}`
            : 'all'
        );
      }
    } else if (isRestrictedEmployeeRole && departmentEmployees.length === 1) {
      setSelectedScope(`emp:${departmentEmployees[0].name}`);
    }
  }, [departmentId, departmentEmployees, selectedScope, editableEmployees, isDeptEmployeeScoped]);

  const visibleDefinitions = useMemo(() => {
    if (selectedScope === 'all') return deptDefinitions;
    if (selectedScope === 'general') {
      return deptDefinitions.filter((d) => !d.isEmployeeSpecific || !d.employeeName?.trim());
    }
    if (selectedScope.startsWith('emp:')) {
      const targetEmp = selectedScope.slice(4).toLowerCase();
      return deptDefinitions.filter(
        (d) => d.isEmployeeSpecific && (d.employeeName || '').trim().toLowerCase() === targetEmp
      );
    }
    return deptDefinitions;
  }, [deptDefinitions, selectedScope]);

  const selectedEmployeeName = selectedScope.startsWith('emp:') ? selectedScope.slice(4) : null;

  const normalizedPeriodKeys = useMemo(() => {
    const monthInt = reportingPeriod === 'Monthly' ? Math.round(reportingMonth) : 0;
    const quarterInt =
      reportingPeriod === 'Annual'
        ? 0
        : reportingPeriod === 'Quarterly'
          ? Math.round(reportingQuarter)
          : Math.ceil(Math.max(1, monthInt) / 3);
    const yearInt = Math.round(reportingYear);
    return { monthInt, quarterInt, yearInt };
  }, [reportingPeriod, reportingMonth, reportingQuarter, reportingYear]);

  // Clear dirty input markers when switching department or reporting period context
  useEffect(() => {
    dirtyDefIdsRef.current = new Set();
    setDirtyCountVersion((v) => v + 1);
  }, [
    departmentId,
    reportingPeriod,
    normalizedPeriodKeys.monthInt,
    normalizedPeriodKeys.quarterInt,
    normalizedPeriodKeys.yearInt,
    editingRecord,
  ]);

  const existingRecordsByDefId = useMemo(() => {
    const defById = new Map<string, KpiDefinition>();
    deptDefinitions.forEach((d) => defById.set(d.id, d));

    const map = new Map<string, KpiRecord>();
    records.forEach((r) => {
      if (
        r.departmentId === departmentId &&
        r.reportingPeriod === reportingPeriod &&
        r.reportingMonth === normalizedPeriodKeys.monthInt &&
        r.reportingQuarter === normalizedPeriodKeys.quarterInt &&
        r.reportingYear === normalizedPeriodKeys.yearInt
      ) {
        let def = r.definitionId ? defById.get(r.definitionId) : undefined;
        if (!def) {
          const recTitle = (r.kpiTitle || '').trim().toLowerCase();
          const recEmp = (r.employeeName || '').trim().toLowerCase();
          def = deptDefinitions.find(
            (candidate) =>
              candidate.title.trim().toLowerCase() === recTitle &&
              Boolean(candidate.isEmployeeSpecific) === Boolean(r.isEmployeeSpecific) &&
              (candidate.isEmployeeSpecific
                ? (candidate.employeeName || '').trim().toLowerCase() === recEmp
                : true)
          );
        }
        if (!def) return;

        // Only treat an existing record as updatable when required immutable rule fields exist
        if (!r.id || !r.createdAt) {
          return;
        }

        // For employee-specific KPIs, ensure the existing record belongs to the same employee
        // and satisfies Firestore rule permissions before treating it as updatable.
        if (def.isEmployeeSpecific) {
          const defEmp = (def.employeeName || '').trim().toLowerCase();
          const recEmp = (r.employeeName || '').trim().toLowerCase();
          if (!r.isEmployeeSpecific || recEmp !== defEmp) {
            return;
          }
          if (
            !isSuperAdmin &&
            (isDeptEmployeeScoped || (isDeptEmployeeEditor && editableEmployees.length > 0)) &&
            !permissionEditableSet.has(r.employeeName || '')
          ) {
            return;
          }
        }

        if (!map.has(def.id)) {
          map.set(def.id, r);
        }
      }
    });
    return map;
  }, [
    records,
    deptDefinitions,
    departmentId,
    reportingPeriod,
    normalizedPeriodKeys,
    isSuperAdmin,
    isDeptEmployeeScoped,
    isDeptEmployeeEditor,
    editableEmployees.length,
    permissionEditableSet,
  ]);

  // Sync form inputs without overwriting in-flight edits or user-modified fields
  useEffect(() => {
    if (submittingRef.current) return;
    setFormDataMap((prev) => {
      const map: Record<string, { pct: string; remarks: string }> = {};
      deptDefinitions.forEach((def) => {
        if (dirtyDefIdsRef.current.has(def.id) && prev[def.id]) {
          map[def.id] = prev[def.id];
          return;
        }
        if (editingRecord && editingRecord.definitionId === def.id) {
          map[def.id] = {
            pct: String(editingRecord.achievementPct),
            remarks: editingRecord.remarks || '',
          };
        } else {
          const existing = existingRecordsByDefId.get(def.id);
          map[def.id] = existing
            ? {
                pct: String(existing.achievementPct),
                remarks: existing.remarks || '',
              }
            : { pct: '100', remarks: '' };
        }
      });
      return map;
    });
  }, [deptDefinitions, existingRecordsByDefId, editingRecord, syncVersion]);

  const hiddenDirtyDefs = useMemo(() => {
    void dirtyCountVersion;
    const visibleIds = new Set(visibleDefinitions.map((d) => d.id));
    return deptDefinitions.filter((d) => dirtyDefIdsRef.current.has(d.id) && !visibleIds.has(d.id));
  }, [deptDefinitions, visibleDefinitions, dirtyCountVersion]);

  const employeeStatusSummary = useMemo(() => {
    void dirtyCountVersion;
    return departmentEmployees.map((emp) => {
      const defs = deptDefinitions.filter(
        (d) => d.isEmployeeSpecific && (d.employeeName || '').trim() === emp.name
      );
      const savedCount = defs.filter((d) => existingRecordsByDefId.has(d.id)).length;
      const dirtyCount = defs.filter((d) => dirtyDefIdsRef.current.has(d.id)).length;
      return {
        name: emp.name,
        totalCount: defs.length,
        savedCount,
        dirtyCount,
      };
    });
  }, [departmentEmployees, deptDefinitions, existingRecordsByDefId, dirtyCountVersion]);

  const isPeriodLocked = useMemo(() => {
    return reportingPeriods.some(
      (p) =>
        p.isLocked &&
        p.periodType === reportingPeriod &&
        p.year === reportingYear &&
        (reportingPeriod === 'Monthly'
          ? p.month === reportingMonth
          : reportingPeriod === 'Quarterly'
            ? p.quarter === reportingQuarter
            : true)
    );
  }, [reportingPeriods, reportingPeriod, reportingYear, reportingMonth, reportingQuarter]);

  const handleInputChange = (defId: string, field: 'pct' | 'remarks', val: string) => {
    dirtyDefIdsRef.current.add(defId);
    setDirtyCountVersion((v) => v + 1);
    setFormDataMap((prev) => ({
      ...prev,
      [defId]: {
        pct: field === 'pct' ? val : prev[defId]?.pct ?? '100',
        remarks: field === 'remarks' ? val : prev[defId]?.remarks ?? '',
      },
    }));
  };

  const submitDefinitionsList = async (defsToSubmit: KpiDefinition[], scopeDesc: string) => {
    setErrorMsg(null);
    setSuccessMsg(null);

    if (!user) return;
    if (!departmentId || !editableDepartments.some((d) => d.id === departmentId)) {
      setErrorMsg('Please select a valid editable department.');
      return;
    }
    if (
      !Number.isInteger(normalizedPeriodKeys.yearInt) ||
      normalizedPeriodKeys.yearInt < 2000 ||
      normalizedPeriodKeys.yearInt > 2100
    ) {
      setErrorMsg('Please enter a valid reporting year between 2000 and 2100.');
      return;
    }
    if (isPeriodLocked && !isSuperAdmin) {
      setErrorMsg('This reporting period has been locked by an Administrator.');
      return;
    }
    if (defsToSubmit.length === 0) {
      setErrorMsg(
        deptDefinitions.length === 0
          ? 'No master KPIs have been configured for this department by Administration. Please configure them in Admin Portal -> KPI Configuration.'
          : 'No KPIs match the selected employee or scope filter.'
      );
      return;
    }

    // Validate all entries before starting writes
    for (const def of defsToSubmit) {
      const entry = formDataMap[def.id];
      const rawPct = entry?.pct ?? '100';
      const trimmedPct = rawPct.trim();
      const pctNum = trimmedPct === '' ? Number.NaN : Number(trimmedPct);
      if (!Number.isFinite(pctNum) || pctNum < 0 || pctNum > 10000) {
        setErrorMsg(
          `Invalid percentage (${rawPct || 'empty'}) for KPI "${def.title}"${
            def.isEmployeeSpecific && def.employeeName ? ` (${def.employeeName})` : ''
          }. Value must be between 0 and 10000.`
        );
        return;
      }
    }

    const deptObj = editableDepartments.find((d) => d.id === departmentId);
    const resolvedDeptName =
      deptObj?.name && deptObj.name.trim().length >= 2
        ? deptObj.name.trim()
        : defsToSubmit[0]?.departmentName?.trim() || 'Department';

    const actor = {
      uid: user.uid,
      email: user.email || '',
      displayName: user.displayName || user.email || 'User',
    };

    if (finishTimerRef.current !== null) {
      window.clearTimeout(finishTimerRef.current);
      finishTimerRef.current = null;
    }

    submittingRef.current = true;
    setSubmitting(true);
    try {
      let createdCount = 0;
      let updatedCount = 0;
      const succeededIds: string[] = [];
      const savedEmpNames = new Set<string>();
      const failures: { label: string; reason: string }[] = [];

      const saveSingleDef = async (def: KpiDefinition) => {
        const entry = formDataMap[def.id];
        const rawPct = (entry?.pct ?? '100').trim();
        const pctNum = Number(rawPct === '' ? '100' : rawPct);

        let resolvedEmployeeName = (def.employeeName || '').trim();
        if (
          def.isEmployeeSpecific &&
          !isSuperAdmin &&
          (isDeptEmployeeScoped || (isDeptEmployeeEditor && editableEmployees.length > 0))
        ) {
          const canonical = editableEmployeesLowerMap.get(resolvedEmployeeName.toLowerCase());
          if (canonical) {
            resolvedEmployeeName = canonical;
          }
        }

        const payload = {
          departmentId,
          departmentName: resolvedDeptName,
          definitionId: def.id,
          kpiTitle: def.title,
          kpiDescription: def.description || def.title,
          categoryId: def.categoryId || 'general',
          categoryName: def.categoryName || 'General',
          reportingPeriod,
          reportingMonth: normalizedPeriodKeys.monthInt,
          reportingQuarter: normalizedPeriodKeys.quarterInt,
          reportingYear: normalizedPeriodKeys.yearInt,
          measurementType: 'percentage' as const,
          calculationMethod: 'higher_is_better' as const,
          unit: '%',
          targetValue: 100,
          actualValue: pctNum,
          remarks: (entry?.remarks || '').trim(),
          evidenceUrl: '',
          evidenceName: '',
          isEmployeeSpecific: Boolean(def.isEmployeeSpecific),
          employeeName: def.isEmployeeSpecific ? resolvedEmployeeName : '',
        };

        const matchedEditingRecord =
          editingRecord &&
          editingRecord.definitionId === def.id &&
          (!def.isEmployeeSpecific ||
            (editingRecord.isEmployeeSpecific &&
              (editingRecord.employeeName || '').trim().toLowerCase() ===
                resolvedEmployeeName.toLowerCase())) &&
          (isSuperAdmin ||
            !(isDeptEmployeeScoped || (isDeptEmployeeEditor && editableEmployees.length > 0)) ||
            permissionEditableSet.has(editingRecord.employeeName || ''))
            ? editingRecord
            : null;

        const targetRecordId =
          matchedEditingRecord?.id || existingRecordsByDefId.get(def.id)?.id;

        if (targetRecordId) {
          await updateKpiRecord(actor, targetRecordId, payload, settings);
          updatedCount += 1;
        } else {
          await createKpiRecord(actor, payload, settings);
          createdCount += 1;
        }
        succeededIds.push(def.id);
        if (def.isEmployeeSpecific && resolvedEmployeeName) {
          savedEmpNames.add(resolvedEmployeeName.trim());
        }
      };

      const batchSize = 5;
      for (let i = 0; i < defsToSubmit.length; i += batchSize) {
        const batch = defsToSubmit.slice(i, i + batchSize);
        await Promise.all(
          batch.map(async (def) => {
            try {
              await saveSingleDef(def);
            } catch (err) {
              const empLabel =
                def.isEmployeeSpecific && def.employeeName ? ` (${def.employeeName.trim()})` : '';
              failures.push({
                label: `${def.title}${empLabel}`,
                reason: extractErrorMessage(err, 'Unable to save KPI record.', permission?.role),
              });
            }
          })
        );
      }

      if (succeededIds.length > 0) {
        succeededIds.forEach((id) => dirtyDefIdsRef.current.delete(id));
        setDirtyCountVersion((v) => v + 1);
      }

      const summaryParts: string[] = [];
      if (createdCount > 0) summaryParts.push(`${createdCount} created`);
      if (updatedCount > 0) summaryParts.push(`${updatedCount} updated`);
      const empSummary =
        savedEmpNames.size > 0
          ? ` [Employees: ${Array.from(savedEmpNames).join(', ')}]`
          : '';

      if (failures.length === 0) {
        setSuccessMsg(
          `Successfully saved ${succeededIds.length} KPI record(s) ${scopeDesc} (${summaryParts.join(', ')}) for ${reportingPeriod} (${reportingYear})${empSummary}.`
        );
        // Only auto-navigate back when finishing an explicit single-record edit modal/route
        if (editingRecord && onFinished) {
          finishTimerRef.current = window.setTimeout(onFinished, 1200);
        }
      } else {
        if (succeededIds.length > 0) {
          setSuccessMsg(
            `Saved ${succeededIds.length} of ${defsToSubmit.length} KPI record(s) (${summaryParts.join(', ')})${empSummary}.`
          );
        }
        const failurePreview = failures
          .slice(0, 3)
          .map((f) => `${f.label}: ${f.reason}`)
          .join(' | ');
        const extra = failures.length > 3 ? ` (+${failures.length - 3} more)` : '';
        setErrorMsg(
          `Failed to save ${failures.length} KPI record(s): ${failurePreview}${extra}`
        );
      }
    } finally {
      submittingRef.current = false;
      setSubmitting(false);
      setSyncVersion((v) => v + 1);
    }
  };

  // Primary submit saves visible KPIs PLUS any modified KPIs from other employee/scope tabs so no edits are lost
  const handleSubmitAll = async (e: React.FormEvent) => {
    e.preventDefault();
    if (hiddenDirtyDefs.length > 0) {
      const mergedMap = new Map<string, KpiDefinition>();
      hiddenDirtyDefs.forEach((d) => mergedMap.set(d.id, d));
      visibleDefinitions.forEach((d) => mergedMap.set(d.id, d));
      await submitDefinitionsList(
        Array.from(mergedMap.values()),
        'across edited & current KPIs'
      );
      return;
    }
    const scopeLabel = selectedEmployeeName
      ? `for ${selectedEmployeeName}`
      : selectedScope === 'general'
        ? '(Department General KPIs)'
        : 'department KPIs';
    await submitDefinitionsList(visibleDefinitions, scopeLabel);
  };

  const handleSubmitOnlyCurrentScope = async () => {
    const scopeLabel = selectedEmployeeName
      ? `for ${selectedEmployeeName}`
      : selectedScope === 'general'
        ? '(Department General KPIs)'
        : 'department KPIs';
    await submitDefinitionsList(visibleDefinitions, scopeLabel);
  };

  if (editableDepartments.length === 0) {
    return (
      <div className="bg-[#EEF2F7] border border-slate-300/80 rounded-xl p-10 text-center space-y-3 shadow-xs">
        <h2 className="text-xl font-bold text-slate-900 font-display">No Editable Departments Available</h2>
        <p className="text-sm text-slate-600 max-w-md mx-auto">
          There are no active departments assigned to your account for KPI submission. Contact a Super Administrator.
        </p>
      </div>
    );
  }

  const totalPendingSubmitCount =
    hiddenDirtyDefs.length > 0
      ? new Set([...visibleDefinitions.map((d) => d.id), ...hiddenDirtyDefs.map((d) => d.id)]).size
      : visibleDefinitions.length;

  const renderStatusBanners = () => (
    <>
      {errorMsg && (
        <div className="p-4 rounded-xl bg-rose-50 border border-rose-200 text-sm text-rose-700 flex items-start gap-2.5">
          <AlertCircle className="w-4 h-4 shrink-0 mt-0.5" />
          <span>{errorMsg}</span>
        </div>
      )}

      {successMsg && (
        <div className="p-4 rounded-xl bg-emerald-50 border border-emerald-200 text-sm text-emerald-700 flex flex-col sm:flex-row sm:items-center justify-between gap-2.5">
          <div className="flex items-start gap-2.5">
            <CheckCircle2 className="w-4 h-4 shrink-0 mt-0.5" />
            <span>{successMsg}</span>
          </div>
          {onFinished && !editingRecord && (
            <button
              type="button"
              onClick={onFinished}
              className="px-3 py-1.5 rounded-lg bg-emerald-700 hover:bg-emerald-800 text-white text-xs font-semibold shrink-0 cursor-pointer transition-colors"
            >
              View Overview
            </button>
          )}
        </div>
      )}
    </>
  );

  return (
    <div className="max-w-4xl space-y-6">
      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-4">
        <div>
          <h1 className="text-2xl sm:text-3xl font-bold text-slate-900 font-display">
            KPI Achievement Data Entry
          </h1>
          <p className="text-sm text-slate-500 mt-1">
            Enter the monthly achievement percentage for each pre-configured departmental KPI
          </p>
        </div>
      </div>

      {renderStatusBanners()}

      {isPeriodLocked && (
        <div className="p-4 rounded-xl bg-amber-50 border border-amber-200 text-sm text-amber-800 flex items-center gap-2.5">
          <Lock className="w-4 h-4 shrink-0 text-amber-600" />
          <span>
            This reporting period is marked as locked by Administration.
            {isSuperAdmin ? ' As Super Administrator, you may still override.' : ' Submissions are disabled.'}
          </span>
        </div>
      )}

      <form onSubmit={handleSubmitAll} noValidate className="space-y-6">
        {/* Department, Scope/Employee & Period Selector Header */}
        <div className="bg-[#EEF2F7] border border-slate-300/80 rounded-xl p-6 grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-4 shadow-xs">
          <div>
            <label className="block text-xs font-semibold text-slate-700 mb-1.5">Department *</label>
            <select
              value={departmentId}
              onChange={(e) => setDepartmentId(e.target.value)}
              className="w-full bg-[#F5F7FA] border border-slate-300 rounded-lg px-3.5 py-2.5 text-sm text-slate-900 focus:outline-none focus:border-amber-500 focus:ring-2 focus:ring-amber-400/20"
            >
              {editableDepartments.map((d) => (
                <option key={d.id} value={d.id}>
                  {d.name} ({d.code})
                </option>
              ))}
            </select>
          </div>

          <div>
            <label className="block text-xs font-semibold text-slate-700 mb-1.5">
              Employee / KPI Scope
            </label>
            <select
              value={selectedScope}
              onChange={(e) => setSelectedScope(e.target.value)}
              className="w-full bg-[#F5F7FA] border border-slate-300 rounded-lg px-3.5 py-2.5 text-sm text-slate-900 focus:outline-none focus:border-amber-500 focus:ring-2 focus:ring-amber-400/20"
            >
              {isDeptEmployeeScoped || editableEmployees.length > 0 ? (
                <>
                  {departmentEmployees.length > 1 && (
                    <option value="all">All Assigned Employee KPIs ({deptDefinitions.length})</option>
                  )}
                  {departmentEmployees.map((emp) => (
                    <option key={emp.name} value={`emp:${emp.name}`}>
                      {emp.name} ({emp.count})
                    </option>
                  ))}
                  {departmentEmployees.length === 0 && (
                    <option value="all">No Assigned Employee KPIs</option>
                  )}
                </>
              ) : (
                <>
                  <option value="all">All Department KPIs ({deptDefinitions.length})</option>
                  {generalKpiCount > 0 && departmentEmployees.length > 0 && (
                    <option value="general">Department General KPIs ({generalKpiCount})</option>
                  )}
                  {departmentEmployees.length > 0 && (
                    <optgroup label="Employee-Specific KPIs">
                      {departmentEmployees.map((emp) => (
                        <option key={emp.name} value={`emp:${emp.name}`}>
                          {emp.name} ({emp.count})
                        </option>
                      ))}
                    </optgroup>
                  )}
                </>
              )}
            </select>
          </div>

          <div>
            <label className="block text-xs font-semibold text-slate-700 mb-1.5">Reporting Cadence *</label>
            <select
              value={reportingPeriod}
              onChange={(e) => setReportingPeriod(e.target.value as ReportingPeriodType)}
              className="w-full bg-[#F5F7FA] border border-slate-300 rounded-lg px-3.5 py-2.5 text-sm text-slate-900 focus:outline-none focus:border-amber-500 focus:ring-2 focus:ring-amber-400/20"
            >
              <option value="Monthly">Monthly</option>
              <option value="Quarterly">Quarterly</option>
              <option value="Annual">Annual</option>
            </select>
          </div>

          <div className="flex gap-2">
            {reportingPeriod === 'Monthly' && (
              <div className="flex-1">
                <label className="block text-xs font-semibold text-slate-700 mb-1.5">Month</label>
                <select
                  value={reportingMonth}
                  onChange={(e) => setReportingMonth(Number(e.target.value))}
                  className="w-full bg-[#F5F7FA] border border-slate-300 rounded-lg px-3.5 py-2.5 text-xs text-slate-900 focus:outline-none focus:border-amber-500 focus:ring-2 focus:ring-amber-400/20"
                >
                  {MONTH_NAMES.map((m, idx) => (
                    <option key={m} value={idx + 1}>
                      {m}
                    </option>
                  ))}
                </select>
              </div>
            )}

            {reportingPeriod === 'Quarterly' && (
              <div className="flex-1">
                <label className="block text-xs font-semibold text-slate-700 mb-1.5">Quarter</label>
                <select
                  value={reportingQuarter}
                  onChange={(e) => setReportingQuarter(Number(e.target.value))}
                  className="w-full bg-[#F5F7FA] border border-slate-300 rounded-lg px-3.5 py-2.5 text-xs text-slate-900 focus:outline-none focus:border-amber-500 focus:ring-2 focus:ring-amber-400/20"
                >
                  {QUARTER_NAMES.map((q, idx) => (
                    <option key={q} value={idx + 1}>
                      {q}
                    </option>
                  ))}
                </select>
              </div>
            )}

            <div className="flex-1">
              <label className="block text-xs font-semibold text-slate-700 mb-1.5">Year</label>
              <input
                type="number"
                min={2020}
                max={2050}
                value={reportingYear}
                onChange={(e) => setReportingYear(Number(e.target.value))}
                className="w-full bg-[#F5F7FA] border border-slate-300 rounded-lg px-3.5 py-2.5 text-xs text-slate-900 font-mono-tabular focus:outline-none focus:border-amber-500 focus:ring-2 focus:ring-amber-400/20"
              />
            </div>
          </div>
        </div>

        {/* Employee Quick-Switch & Save Status Strip */}
        {departmentEmployees.length > 1 && (
          <div className="bg-[#EEF2F7] border border-slate-300/80 rounded-xl px-4 py-3 shadow-xs space-y-2">
            <div className="flex items-center justify-between gap-2 text-xs font-semibold text-slate-700">
              <div className="flex items-center gap-1.5">
                <Users className="w-3.5 h-3.5 text-indigo-700" />
                <span>Employees in Selected Period ({departmentEmployees.length})</span>
              </div>
              <span className="text-[11px] font-normal text-slate-500">
                Click any employee to focus, or select &quot;All&quot; to submit together
              </span>
            </div>
            <div className="flex flex-wrap gap-1.5">
              <button
                type="button"
                onClick={() => setSelectedScope('all')}
                className={`px-2.5 py-1 rounded-lg text-xs font-semibold border transition-colors cursor-pointer ${
                  selectedScope === 'all'
                    ? 'bg-slate-900 text-[#FACC15] border-slate-900'
                    : 'bg-[#F5F7FA] text-slate-700 border-slate-300 hover:border-amber-500'
                }`}
              >
                All ({deptDefinitions.length})
              </button>
              {employeeStatusSummary.map((emp) => {
                const isSelected = selectedScope === `emp:${emp.name}`;
                const allSaved = emp.savedCount === emp.totalCount && emp.totalCount > 0;
                return (
                  <button
                    key={emp.name}
                    type="button"
                    onClick={() => setSelectedScope(`emp:${emp.name}`)}
                    className={`px-2.5 py-1 rounded-lg text-xs font-medium border transition-colors cursor-pointer flex items-center gap-1.5 ${
                      isSelected
                        ? 'bg-[#FACC15] text-slate-950 border-amber-500 font-semibold'
                        : 'bg-[#F5F7FA] text-slate-800 border-slate-300 hover:border-amber-500'
                    }`}
                  >
                    <span>{emp.name}</span>
                    <span
                      className={`text-[10px] font-mono-tabular px-1.5 py-0.2 rounded ${
                        allSaved
                          ? 'bg-emerald-500/15 text-emerald-800'
                          : 'bg-slate-200 text-slate-700'
                      }`}
                    >
                      {emp.savedCount}/{emp.totalCount}
                    </span>
                    {emp.dirtyCount > 0 && (
                      <span
                        title={`${emp.dirtyCount} unsaved edit(s)`}
                        className="w-1.5 h-1.5 rounded-full bg-amber-600 inline-block"
                      />
                    )}
                  </button>
                );
              })}
            </div>
          </div>
        )}

        {/* Master KPIs List for Achievement Entry */}
        <div className="bg-[#EEF2F7] border border-slate-300/80 rounded-xl overflow-hidden shadow-xs">
          <div className="px-6 py-4 border-b border-slate-300/80 flex flex-col sm:flex-row sm:items-center justify-between gap-2 bg-[#E2E8F1]">
            <div className="flex items-center gap-2 flex-wrap">
              <span className="w-7 h-7 rounded-md bg-amber-500/15 border border-amber-500/30 flex items-center justify-center text-amber-700">
                <Target className="w-4 h-4" />
              </span>
              <h2 className="text-base font-bold text-slate-900 font-display">
                {selectedEmployeeName
                  ? `KPIs for ${selectedEmployeeName}`
                  : selectedScope === 'general'
                    ? 'Department General KPIs'
                    : 'Master KPIs for Department'}{' '}
                ({visibleDefinitions.length})
              </h2>
            </div>
            <span className="text-xs text-slate-500">
              {selectedEmployeeName
                ? `Showing KPIs assigned to ${selectedEmployeeName}`
                : 'Enter percentage achieved for each KPI'}
            </span>
          </div>

          <div className="divide-y divide-slate-200/80">
            {visibleDefinitions.map((def, idx) => {
              const currentPct = formDataMap[def.id]?.pct ?? '100';
              const numVal = Number(currentPct);
              const status = classifyKpiStatus(Number.isNaN(numVal) ? 0 : numVal, settings);
              const stPalette = getStatusColor(status);
              const existingRec = existingRecordsByDefId.get(def.id);
              const currentGroupKey = def.isEmployeeSpecific && def.employeeName?.trim()
                ? `emp:${def.employeeName.trim()}`
                : 'general';
              const prevDef = idx > 0 ? visibleDefinitions[idx - 1] : null;
              const prevGroupKey = prevDef
                ? prevDef.isEmployeeSpecific && prevDef.employeeName?.trim()
                  ? `emp:${prevDef.employeeName.trim()}`
                  : 'general'
                : null;
              const showGroupHeader =
                selectedScope === 'all' &&
                currentGroupKey !== prevGroupKey &&
                (departmentEmployees.length > 0 || generalKpiCount > 0);

              return (
                <React.Fragment key={def.id}>
                  {showGroupHeader && (
                    <div className="px-6 py-2.5 bg-[#E7EDF5] border-y border-slate-300/70 flex items-center justify-between">
                      <span className="text-xs font-bold text-slate-800 font-display">
                        {currentGroupKey === 'general'
                          ? 'Department General KPIs'
                          : `Employee: ${currentGroupKey.slice(4)}`}
                      </span>
                      <span className="text-[11px] font-medium text-slate-500">
                        {
                          visibleDefinitions.filter((cand) => {
                            const candKey =
                              cand.isEmployeeSpecific && cand.employeeName?.trim()
                                ? `emp:${cand.employeeName.trim()}`
                                : 'general';
                            return candKey === currentGroupKey;
                          }).length
                        }{' '}
                        KPI(s)
                      </span>
                    </div>
                  )}

                  <div className="p-6 flex flex-col md:flex-row md:items-center justify-between gap-6 hover:bg-[#E5EBF3] transition-colors">
                    <div className="space-y-1.5 max-w-md">
                      <div className="flex items-center gap-2 flex-wrap">
                        <span className="text-sm font-bold text-slate-900 font-display">{def.title}</span>
                        <span className="text-[11px] px-2 py-0.5 rounded-md bg-[#E2E8F1] border border-slate-300 text-slate-700 font-medium">
                          {def.categoryName}
                        </span>
                        {def.isEmployeeSpecific && def.employeeName && (
                          <span className="text-[10px] px-2 py-0.5 rounded-md bg-indigo-500/15 border border-indigo-500/30 text-indigo-800 font-semibold">
                            Employee: {def.employeeName}
                          </span>
                        )}
                        {existingRec && (
                          <span className="text-[10px] px-2 py-0.5 rounded-md bg-emerald-500/15 border border-emerald-500/30 text-emerald-800 font-semibold">
                            Saved ({existingRec.achievementPct}%)
                          </span>
                        )}
                      </div>
                      <p className="text-xs text-slate-600 leading-relaxed">
                        {def.description || 'Standard departmental performance target.'}
                      </p>
                    </div>

                    <div className="flex items-center gap-4 shrink-0">
                      <div className="w-36">
                        <label className="block text-[11px] font-medium text-slate-600 mb-1">Achievement (%)</label>
                        <div className="relative">
                          <input
                            type="number"
                            step="any"
                            min="0"
                            max="10000"
                            value={currentPct}
                            onChange={(e) => handleInputChange(def.id, 'pct', e.target.value)}
                            className="w-full bg-[#F5F7FA] border border-slate-300 rounded-lg pl-3 pr-8 py-2 text-sm text-slate-900 font-mono-tabular focus:outline-none focus:border-amber-500 focus:ring-2 focus:ring-amber-400/20"
                          />
                          <span className="absolute right-3 top-1/2 -translate-y-1/2 text-xs text-slate-500 font-mono-tabular">
                            %
                          </span>
                        </div>
                      </div>

                      <div className="w-32 hidden sm:block">
                        <label className="block text-[11px] font-medium text-slate-600 mb-1">Classification</label>
                        <div className={`text-xs font-semibold px-2.5 py-2 rounded-lg border ${stPalette.text} ${stPalette.bg} ${stPalette.border}`}>
                          {status}
                        </div>
                      </div>
                    </div>
                  </div>
                </React.Fragment>
              );
            })}

            {visibleDefinitions.length === 0 && (
              <div className="p-12 text-center space-y-3">
                <p className="text-sm text-slate-600">
                  {deptDefinitions.length === 0
                    ? 'No master KPIs are configured for this department yet.'
                    : 'No KPIs found for the selected employee or scope.'}
                </p>
                {isSuperAdmin && deptDefinitions.length === 0 && (
                  <p className="text-xs font-medium text-amber-800">
                    As Administrator, you can add master KPIs for all departments in Admin Portal &rarr; KPI Configuration.
                  </p>
                )}
              </div>
            )}
          </div>

          {visibleDefinitions.length > 0 && (
            <div className="px-6 py-4 bg-[#E2E8F1] border-t border-slate-300/80 space-y-3">
              {(errorMsg || successMsg) && renderStatusBanners()}

              <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
                {hiddenDirtyDefs.length > 0 ? (
                  <div className="text-xs text-amber-800 font-medium">
                    Including {hiddenDirtyDefs.length} edited KPI(s) from other employee/scope tabs so nothing is lost.
                  </div>
                ) : (
                  <div className="text-xs text-slate-600">
                    {selectedEmployeeName
                      ? `Submitting KPIs for ${selectedEmployeeName} (${visibleDefinitions.length})`
                      : `Ready to submit ${visibleDefinitions.length} KPI record(s)`}
                  </div>
                )}

                <div className="flex flex-wrap items-center justify-end gap-2.5">
                  {hiddenDirtyDefs.length > 0 && selectedEmployeeName && (
                    <button
                      type="button"
                      onClick={handleSubmitOnlyCurrentScope}
                      disabled={submitting || (isPeriodLocked && !isSuperAdmin)}
                      className="px-4 py-3 rounded-lg bg-[#F5F7FA] hover:bg-slate-200 border border-slate-300 text-slate-800 font-semibold text-xs sm:text-sm transition-colors disabled:opacity-50 cursor-pointer"
                    >
                      {`Only ${selectedEmployeeName} (${visibleDefinitions.length})`}
                    </button>
                  )}
                  <button
                    type="submit"
                    disabled={submitting || (isPeriodLocked && !isSuperAdmin)}
                    className="px-6 py-3 rounded-lg bg-[#FACC15] hover:bg-amber-400 text-slate-950 font-semibold text-sm transition-colors disabled:opacity-50 cursor-pointer shadow-sm"
                  >
                    {submitting
                      ? 'Submitting KPI Records...'
                      : hiddenDirtyDefs.length > 0
                        ? `Submit All Edited + Current KPIs (${totalPendingSubmitCount})`
                        : selectedEmployeeName
                          ? `Submit KPIs for ${selectedEmployeeName} (${visibleDefinitions.length})`
                          : selectedScope === 'general'
                            ? `Submit Department General KPIs (${visibleDefinitions.length})`
                            : `Submit All KPI Percentages (${visibleDefinitions.length})`}
                  </button>
                </div>
              </div>
            </div>
          )}
        </div>
      </form>
    </div>
  );
}
