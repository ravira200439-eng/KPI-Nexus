import React, { createContext, useContext, useEffect, useMemo, useState } from 'react';
import {
  collection,
  doc,
  onSnapshot,
  orderBy,
  query,
  where,
  type Unsubscribe,
} from 'firebase/firestore';
import { db, handleFirestoreError, OperationType } from '../lib/firebase';
import { DEFAULT_SYSTEM_SETTINGS } from '../lib/kpiMath';
import { useAuth } from './AuthContext';
import type {
  ActivityLog,
  Department,
  KpiCategory,
  KpiDefinition,
  KpiRecord,
  NotificationItem,
  ReportingPeriod,
  SystemSettings,
  UserPermission,
  UserProfile,
} from '../types/kpi';

interface DataContextValue {
  departments: Department[];
  activeDepartments: Department[];
  categories: KpiCategory[];
  definitions: KpiDefinition[];
  records: KpiRecord[];
  reportingPeriods: ReportingPeriod[];
  notifications: NotificationItem[];
  unreadNotificationsCount: number;
  userPermissions: UserPermission[];
  userProfiles: UserProfile[];
  activityLogs: ActivityLog[];
  settings: SystemSettings;
  dataLoading: boolean;
}

const DataContext = createContext<DataContextValue | undefined>(undefined);

export function DataProvider({ children }: { children: React.ReactNode }) {
  const { user, permission, isAuthorized, isSuperAdmin, isDeptEmployeeScoped, canViewAll } = useAuth();

  const [departments, setDepartments] = useState<Department[]>([]);
  const [categories, setCategories] = useState<KpiCategory[]>([]);
  const [definitions, setDefinitions] = useState<KpiDefinition[]>([]);
  const [records, setRecords] = useState<KpiRecord[]>([]);
  const [reportingPeriods, setReportingPeriods] = useState<ReportingPeriod[]>([]);
  const [notifications, setNotifications] = useState<NotificationItem[]>([]);
  const [userPermissions, setUserPermissions] = useState<UserPermission[]>([]);
  const [userProfiles, setUserProfiles] = useState<UserProfile[]>([]);
  const [activityLogs, setActivityLogs] = useState<ActivityLog[]>([]);
  const [settings, setSettings] = useState<SystemSettings>({
    ...DEFAULT_SYSTEM_SETTINGS,
    updatedBy: '',
    updatedAt: null,
  });
  const [dataLoading, setDataLoading] = useState(true);
  const [dataError, setDataError] = useState<Error | null>(null);

  useEffect(() => {
    setDataError(null);
    if (!isAuthorized || !permission || !user) {
      setDepartments([]);
      setCategories([]);
      setDefinitions([]);
      setRecords([]);
      setReportingPeriods([]);
      setNotifications([]);
      setUserPermissions([]);
      setUserProfiles([]);
      setActivityLogs([]);
      setDataLoading(false);
      return;
    }

    setDataLoading(true);
    let active = true;
    const unsubs: Unsubscribe[] = [];
    const hasGlobalRead = canViewAll;
    const assignedDeptIds = Array.from(
      new Set((permission.departmentIds || []).map((id) => id.trim()).filter(Boolean))
    ).slice(0, 50);
    const assignedEmployees = Array.from(
      new Set((permission.editableEmployeeNames || []).map((n) => n.trim()).filter(Boolean))
    ).slice(0, 50);

    const captureSnapshotError = (err: unknown, op: OperationType, path: string) => {
      if (!active) return;
      try {
        handleFirestoreError(err, op, path);
      } catch (wrapped) {
        setDataError(wrapped instanceof Error ? wrapped : new Error(String(wrapped)));
        setDataLoading(false);
      }
    };

    // 1. System Settings
    unsubs.push(
      onSnapshot(
        doc(db, 'system_settings', 'global'),
        (snap) => {
          if (snap.exists()) {
            setSettings(snap.data() as SystemSettings);
          }
        },
        (err) => captureSnapshotError(err, OperationType.GET, 'system_settings/global')
      )
    );

    // 2. Reporting Periods
    unsubs.push(
      onSnapshot(
        collection(db, 'reporting_periods'),
        (snap) => {
          const list = snap.docs.map((d) => ({ id: d.id, ...(d.data() as Omit<ReportingPeriod, 'id'>) }));
          list.sort((a, b) => b.year - a.year || b.quarter - a.quarter || b.month - a.month);
          setReportingPeriods(list);
        },
        (err) => captureSnapshotError(err, OperationType.LIST, 'reporting_periods')
      )
    );

    // 3. Departments (use per-department equality queries for scoped users so Firestore rules evaluate reliably)
    if (hasGlobalRead) {
      unsubs.push(
        onSnapshot(
          collection(db, 'departments'),
          (snap) => {
            const list = snap.docs.map((d) => ({ id: d.id, ...(d.data() as Omit<Department, 'id'>) }));
            list.sort((a, b) => a.name.localeCompare(b.name));
            setDepartments(list);
            setDataLoading(false);
          },
          (err) => captureSnapshotError(err, OperationType.LIST, 'departments')
        )
      );
    } else if (assignedDeptIds.length > 0) {
      const deptsById = new Map<string, Department | null>();
      const mergeDepts = () => {
        const list = Array.from(deptsById.values()).filter((d): d is Department => Boolean(d));
        list.sort((a, b) => a.name.localeCompare(b.name));
        setDepartments(list);
        setDataLoading(false);
      };
      assignedDeptIds.forEach((deptId) => {
        unsubs.push(
          onSnapshot(
            query(collection(db, 'departments'), where('id', '==', deptId)),
            (snap) => {
              deptsById.set(
                deptId,
                snap.docs[0]
                  ? { id: snap.docs[0].id, ...(snap.docs[0].data() as Omit<Department, 'id'>) }
                  : null
              );
              mergeDepts();
            },
            (err) => captureSnapshotError(err, OperationType.LIST, `departments?id=${deptId}`)
          )
        );
      });
    } else {
      setDepartments([]);
      setDataLoading(false);
    }

    // 4. KPI Categories
    if (hasGlobalRead) {
      unsubs.push(
        onSnapshot(
          collection(db, 'kpi_categories'),
          (snap) => {
            const list = snap.docs.map((d) => ({ id: d.id, ...(d.data() as Omit<KpiCategory, 'id'>) }));
            list.sort((a, b) => a.name.localeCompare(b.name));
            setCategories(list);
          },
          (err) => captureSnapshotError(err, OperationType.LIST, 'kpi_categories')
        )
      );
    } else {
      let globalCats: KpiCategory[] = [];
      const deptCatsMap = new Map<string, KpiCategory[]>();
      const mergeCats = () => {
        const map = new Map<string, KpiCategory>();
        globalCats.forEach((c) => map.set(c.id, c));
        deptCatsMap.forEach((arr) => arr.forEach((c) => map.set(c.id, c)));
        setCategories(Array.from(map.values()).sort((a, b) => a.name.localeCompare(b.name)));
      };

      unsubs.push(
        onSnapshot(
          query(collection(db, 'kpi_categories'), where('scope', '==', 'global')),
          (snap) => {
            globalCats = snap.docs.map((d) => ({ id: d.id, ...(d.data() as Omit<KpiCategory, 'id'>) }));
            mergeCats();
          },
          (err) => captureSnapshotError(err, OperationType.LIST, 'kpi_categories?scope=global')
        )
      );

      assignedDeptIds.forEach((deptId) => {
        unsubs.push(
          onSnapshot(
            query(collection(db, 'kpi_categories'), where('departmentId', '==', deptId)),
            (snap) => {
              deptCatsMap.set(
                deptId,
                snap.docs.map((d) => ({ id: d.id, ...(d.data() as Omit<KpiCategory, 'id'>) }))
              );
              mergeCats();
            },
            (err) => captureSnapshotError(err, OperationType.LIST, `kpi_categories?departmentId=${deptId}`)
          )
        );
      });
    }

    // 5. KPI Definitions
    if (hasGlobalRead) {
      unsubs.push(
        onSnapshot(
          collection(db, 'kpi_definitions'),
          (snap) => {
            const list = snap.docs.map((d) => ({ id: d.id, ...(d.data() as Omit<KpiDefinition, 'id'>) }));
            list.sort((a, b) => a.title.localeCompare(b.title));
            setDefinitions(list);
          },
          (err) => captureSnapshotError(err, OperationType.LIST, 'kpi_definitions')
        )
      );
    } else if (isDeptEmployeeScoped) {
      if (assignedDeptIds.length > 0 && assignedEmployees.length > 0) {
        const defsByPair = new Map<string, KpiDefinition[]>();
        const mergeScopedDefs = () => {
          const merged = new Map<string, KpiDefinition>();
          defsByPair.forEach((arr) => arr.forEach((item) => merged.set(item.id, item)));
          const list = Array.from(merged.values());
          list.sort((a, b) => a.title.localeCompare(b.title));
          setDefinitions(list);
        };
        assignedDeptIds.forEach((deptId) => {
          assignedEmployees.forEach((empName) => {
            const pairKey = `${deptId}::${empName}`;
            unsubs.push(
              onSnapshot(
                query(
                  collection(db, 'kpi_definitions'),
                  where('departmentId', '==', deptId),
                  where('isEmployeeSpecific', '==', true),
                  where('employeeName', '==', empName)
                ),
                (snap) => {
                  defsByPair.set(
                    pairKey,
                    snap.docs.map((d) => ({ id: d.id, ...(d.data() as Omit<KpiDefinition, 'id'>) }))
                  );
                  mergeScopedDefs();
                },
                (err) => captureSnapshotError(err, OperationType.LIST, `kpi_definitions/${deptId}/${empName}`)
              )
            );
          });
        });
      } else {
        setDefinitions([]);
      }
    } else if (assignedDeptIds.length > 0) {
      const defsByDept = new Map<string, KpiDefinition[]>();
      const mergeDeptDefs = () => {
        const merged = new Map<string, KpiDefinition>();
        defsByDept.forEach((arr) => arr.forEach((item) => merged.set(item.id, item)));
        const list = Array.from(merged.values());
        list.sort((a, b) => a.title.localeCompare(b.title));
        setDefinitions(list);
      };
      assignedDeptIds.forEach((deptId) => {
        unsubs.push(
          onSnapshot(
            query(collection(db, 'kpi_definitions'), where('departmentId', '==', deptId)),
            (snap) => {
              defsByDept.set(
                deptId,
                snap.docs.map((d) => ({ id: d.id, ...(d.data() as Omit<KpiDefinition, 'id'>) }))
              );
              mergeDeptDefs();
            },
            (err) => captureSnapshotError(err, OperationType.LIST, `kpi_definitions?departmentId=${deptId}`)
          )
        );
      });
    } else {
      setDefinitions([]);
    }

    // 6. KPI Records
    if (hasGlobalRead) {
      unsubs.push(
        onSnapshot(
          collection(db, 'kpi_records'),
          (snap) => {
            const list = snap.docs.map((d) => ({ id: d.id, ...(d.data() as Omit<KpiRecord, 'id'>) }));
            list.sort((a, b) => {
              const ta = a.updatedAt?.toMillis?.() ?? 0;
              const tb = b.updatedAt?.toMillis?.() ?? 0;
              return tb - ta;
            });
            setRecords(list);
          },
          (err) => captureSnapshotError(err, OperationType.LIST, 'kpi_records')
        )
      );
    } else if (isDeptEmployeeScoped) {
      if (assignedDeptIds.length > 0 && assignedEmployees.length > 0) {
        const recsByPair = new Map<string, KpiRecord[]>();
        const mergeScopedRecs = () => {
          const merged = new Map<string, KpiRecord>();
          recsByPair.forEach((arr) => arr.forEach((item) => merged.set(item.id, item)));
          const list = Array.from(merged.values());
          list.sort((a, b) => {
            const ta = a.updatedAt?.toMillis?.() ?? 0;
            const tb = b.updatedAt?.toMillis?.() ?? 0;
            return tb - ta;
          });
          setRecords(list);
        };
        assignedDeptIds.forEach((deptId) => {
          assignedEmployees.forEach((empName) => {
            const pairKey = `${deptId}::${empName}`;
            unsubs.push(
              onSnapshot(
                query(
                  collection(db, 'kpi_records'),
                  where('departmentId', '==', deptId),
                  where('isEmployeeSpecific', '==', true),
                  where('employeeName', '==', empName)
                ),
                (snap) => {
                  recsByPair.set(
                    pairKey,
                    snap.docs.map((d) => ({ id: d.id, ...(d.data() as Omit<KpiRecord, 'id'>) }))
                  );
                  mergeScopedRecs();
                },
                (err) => captureSnapshotError(err, OperationType.LIST, `kpi_records/${deptId}/${empName}`)
              )
            );
          });
        });
      } else {
        setRecords([]);
      }
    } else if (assignedDeptIds.length > 0) {
      const recsByDept = new Map<string, KpiRecord[]>();
      const mergeDeptRecs = () => {
        const merged = new Map<string, KpiRecord>();
        recsByDept.forEach((arr) => arr.forEach((item) => merged.set(item.id, item)));
        const list = Array.from(merged.values());
        list.sort((a, b) => {
          const ta = a.updatedAt?.toMillis?.() ?? 0;
          const tb = b.updatedAt?.toMillis?.() ?? 0;
          return tb - ta;
        });
        setRecords(list);
      };
      assignedDeptIds.forEach((deptId) => {
        unsubs.push(
          onSnapshot(
            query(collection(db, 'kpi_records'), where('departmentId', '==', deptId)),
            (snap) => {
              recsByDept.set(
                deptId,
                snap.docs.map((d) => ({ id: d.id, ...(d.data() as Omit<KpiRecord, 'id'>) }))
              );
              mergeDeptRecs();
            },
            (err) => captureSnapshotError(err, OperationType.LIST, `kpi_records?departmentId=${deptId}`)
          )
        );
      });
    } else {
      setRecords([]);
    }

    // 7. Notifications
    if (hasGlobalRead) {
      unsubs.push(
        onSnapshot(
          collection(db, 'notifications'),
          (snap) => {
            const list = snap.docs.map((d) => ({ id: d.id, ...(d.data() as Omit<NotificationItem, 'id'>) }));
            list.sort((a, b) => (b.createdAt?.toMillis?.() ?? 0) - (a.createdAt?.toMillis?.() ?? 0));
            setNotifications(list);
          },
          (err) => captureSnapshotError(err, OperationType.LIST, 'notifications')
        )
      );
    } else {
      let globalNotifs: NotificationItem[] = [];
      const deptNotifsMap = new Map<string, NotificationItem[]>();
      const mergeNotifs = () => {
        const map = new Map<string, NotificationItem>();
        globalNotifs.forEach((n) => map.set(n.id, n));
        deptNotifsMap.forEach((arr) => arr.forEach((n) => map.set(n.id, n)));
        setNotifications(
          Array.from(map.values()).sort(
            (a, b) => (b.createdAt?.toMillis?.() ?? 0) - (a.createdAt?.toMillis?.() ?? 0)
          )
        );
      };
      unsubs.push(
        onSnapshot(
          query(collection(db, 'notifications'), where('departmentId', '==', '')),
          (snap) => {
            globalNotifs = snap.docs.map((d) => ({ id: d.id, ...(d.data() as Omit<NotificationItem, 'id'>) }));
            mergeNotifs();
          },
          (err) => captureSnapshotError(err, OperationType.LIST, 'notifications?departmentId=global')
        )
      );
      if (!isDeptEmployeeScoped && assignedDeptIds.length > 0) {
        assignedDeptIds.forEach((deptId) => {
          unsubs.push(
            onSnapshot(
              query(collection(db, 'notifications'), where('departmentId', '==', deptId)),
              (snap) => {
                deptNotifsMap.set(
                  deptId,
                  snap.docs.map((d) => ({ id: d.id, ...(d.data() as Omit<NotificationItem, 'id'>) }))
                );
                mergeNotifs();
              },
              (err) => captureSnapshotError(err, OperationType.LIST, `notifications?departmentId=${deptId}`)
            )
          );
        });
      }
    }

    // 8. Admin-only collections
    if (isSuperAdmin) {
      unsubs.push(
        onSnapshot(
          collection(db, 'user_permissions'),
          (snap) => {
            const list = snap.docs.map((d) => ({ id: d.id, ...(d.data() as Omit<UserPermission, 'id'>) }));
            list.sort((a, b) => a.email.localeCompare(b.email));
            setUserPermissions(list);
          },
          (err) => captureSnapshotError(err, OperationType.LIST, 'user_permissions')
        )
      );
      unsubs.push(
        onSnapshot(
          collection(db, 'users'),
          (snap) => {
            setUserProfiles(snap.docs.map((d) => d.data() as UserProfile));
          },
          (err) => captureSnapshotError(err, OperationType.LIST, 'users')
        )
      );
      unsubs.push(
        onSnapshot(
          query(collection(db, 'activity_logs'), orderBy('createdAt', 'desc')),
          (snap) => {
            setActivityLogs(
              snap.docs.map((d) => ({ id: d.id, ...(d.data() as Omit<ActivityLog, 'id'>) }))
            );
          },
          (err) => captureSnapshotError(err, OperationType.LIST, 'activity_logs')
        )
      );
    } else {
      setUserPermissions([]);
      setUserProfiles([]);
      setActivityLogs([]);
    }

    return () => {
      active = false;
      unsubs.forEach((u) => u());
    };
  }, [isAuthorized, permission, user, isSuperAdmin, isDeptEmployeeScoped, canViewAll]);

  const activeDepartments = useMemo(
    () => departments.filter((d) => d.isActive),
    [departments]
  );

  const unreadNotificationsCount = useMemo(() => {
    if (!user) return 0;
    return notifications.filter((n) => !n.readByUids.includes(user.uid)).length;
  }, [notifications, user]);

  if (dataError) {
    throw dataError;
  }

  return (
    <DataContext.Provider
      value={{
        departments,
        activeDepartments,
        categories,
        definitions,
        records,
        reportingPeriods,
        notifications,
        unreadNotificationsCount,
        userPermissions,
        userProfiles,
        activityLogs,
        settings,
        dataLoading,
      }}
    >
      {children}
    </DataContext.Provider>
  );
}

export function useData(): DataContextValue {
  const ctx = useContext(DataContext);
  if (!ctx) throw new Error('useData must be used inside DataProvider');
  return ctx;
}
