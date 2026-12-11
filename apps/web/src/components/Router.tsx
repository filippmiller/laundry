import { lazy, Suspense, useLayoutEffect, type ReactNode } from "react";
import { AnimatePresence } from "motion/react";
import { Notice, DemoConfig } from "../types";
import { WorkspaceTransition } from "./ui/Reveal";
import { Skeleton, SkeletonRows } from "./ui/Skeleton";
import type { WorkspaceKey } from "../workspaces/registry";

const CustomerWorkspace = lazy(() =>
  import("../workspaces/CustomerWorkspace").then(m => ({ default: m.CustomerWorkspace })),
);
const CourierWorkspace = lazy(() =>
  import("../workspaces/CourierWorkspace").then(m => ({ default: m.CourierWorkspace })),
);
const FieldOpsWorkspace = lazy(() =>
  import("../workspaces/FieldOpsWorkspace").then(m => ({ default: m.FieldOpsWorkspace })),
);
const PartnerWorkspace = lazy(() =>
  import("../workspaces/PartnerWorkspace").then(m => ({ default: m.PartnerWorkspace })),
);
const DispatcherWorkspace = lazy(() =>
  import("../workspaces/DispatcherWorkspace").then(m => ({ default: m.DispatcherWorkspace })),
);
const AdminWorkspace = lazy(() =>
  import("../workspaces/AdminWorkspace").then(m => ({ default: m.AdminWorkspace })),
);
const FinanceWorkspace = lazy(() =>
  import("../workspaces/FinanceWorkspace").then(m => ({ default: m.FinanceWorkspace })),
);
const SupportClaimsWorkspace = lazy(() =>
  import("../workspaces/SupportClaimsWorkspace").then(m => ({ default: m.SupportClaimsWorkspace })),
);

function WorkspaceSkeleton() {
  return (
    <div className="workspace-grid" role="status" aria-live="polite" aria-label="Загрузка раздела">
      <div className="panel stack">
        <Skeleton variant="title" />
        <SkeletonRows rows={3} />
      </div>
      <div className="panel stack">
        <Skeleton variant="block" />
      </div>
    </div>
  );
}

function WorkspaceMountGate({
  workspace,
  navGen,
  onMounted,
  children,
}: {
  workspace: WorkspaceKey;
  navGen: number;
  onMounted?: (key: WorkspaceKey | null, navGen: number) => void;
  children: ReactNode;
}) {
  useLayoutEffect(() => {
    onMounted?.(workspace, navGen);
    return () => {
      onMounted?.(null, navGen);
    };
  }, [workspace, navGen, onMounted]);

  return <div data-mounted-workspace={workspace}>{children}</div>;
}

/**
 * Renders exactly one role workspace at a time. An operator who holds three
 * roles used to see all three workspaces stacked on one page; the rail now
 * owns that choice and the router honours it.
 */
export function Router({
  me,
  demo,
  setNotice,
  activeWorkspace,
  navGen = 0,
  onWorkspaceMounted,
}: {
  me: { roles: string[]; organizationId?: string; userId?: string };
  demo: DemoConfig | null;
  setNotice: (notice: Notice) => void;
  activeWorkspace: WorkspaceKey | null;
  navGen?: number;
  onWorkspaceMounted?: (key: WorkspaceKey | null, navGen: number) => void;
}) {
  function workspaceFor(key: WorkspaceKey) {
    const actorScope = me.organizationId && me.userId ? `${me.organizationId}:${me.userId}` : undefined;
    switch (key) {
      case "customer":
        return <CustomerWorkspace demo={demo} notify={setNotice} actorScope={actorScope} />;
      case "courier":
        return <CourierWorkspace demo={demo} notify={setNotice} />;
      case "transport":
        return <FieldOpsWorkspace mode="driver" notify={setNotice} />;
      case "hub":
        return <FieldOpsWorkspace mode="hub" notify={setNotice} />;
      case "partner":
        return <PartnerWorkspace notify={setNotice} roles={me.roles} />;
      case "dispatcher":
        return <DispatcherWorkspace notify={setNotice} roles={me.roles} />;
      case "admin":
        return <AdminWorkspace notify={setNotice} roles={me.roles} currentUserId={me.userId} />;
      case "finance":
        return <FinanceWorkspace demo={demo} notify={setNotice} roles={me.roles} />;
      case "support":
        return (
          <SupportClaimsWorkspace
            notify={setNotice}
            roles={me.roles}
            actorScope={actorScope}
          />
        );
      default:
        return null;
    }
  }

  return (
    <AnimatePresence mode="wait" initial={false}>
      {activeWorkspace ? (
        <WorkspaceTransition key={`${activeWorkspace}:${navGen}`}>
          <Suspense fallback={<WorkspaceSkeleton />}>
            <WorkspaceMountGate
              workspace={activeWorkspace}
              navGen={navGen}
              onMounted={onWorkspaceMounted}
            >
              {workspaceFor(activeWorkspace)}
            </WorkspaceMountGate>
          </Suspense>
        </WorkspaceTransition>
      ) : null}
    </AnimatePresence>
  );
}
