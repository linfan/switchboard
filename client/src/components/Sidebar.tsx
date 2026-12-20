import { useEffect, useState, type DragEvent } from "react";

import * as editors from "../net/editors";
import { pool } from "../net/pool";
import { gitInfo, gitRemoveWorktree } from "../net/rest";
import { useStore } from "../store/store";
import {
  convKey,
  sortConversations,
  type Conversation,
  type Service,
  type Workspace,
} from "../store/types";
import { AddServiceDialog } from "./AddServiceDialog";
import { AddWorkspaceDialog } from "./AddWorkspaceDialog";
import { CreateWorktreeDialog } from "./CreateWorktreeDialog";
import { InlineEdit } from "./InlineEdit";
import { Menu } from "./Menu";
import { NewTaskDialog } from "./NewTaskDialog";
import { UpgradeHostDialog } from "./UpgradeHostDialog";

function Caret({ collapsed }: { collapsed: boolean }) {
  return (
    <svg
      width="10"
      height="10"
      viewBox="0 0 16 16"
      fill="none"
      aria-hidden="true"
      style={{
        transform: collapsed ? "rotate(-90deg)" : "none",
        transition: "transform 0.12s ease",
      }}
    >
      <path
        d="M4 6l4 4 4-4"
        stroke="currentColor"
        strokeWidth="1.6"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </svg>
  );
}

function FolderIcon() {
  return (
    <svg
      width="14"
      height="14"
      viewBox="0 0 16 16"
      fill="none"
      aria-hidden="true"
    >
      <path
        d="M1.75 4.25a1 1 0 0 1 1-1h3l1.25 1.5h6.25a1 1 0 0 1 1 1v6a1 1 0 0 1-1 1h-10.5a1 1 0 0 1-1-1v-7.5Z"
        stroke="currentColor"
        strokeWidth="1.2"
        strokeLinejoin="round"
      />
    </svg>
  );
}

function GearIcon() {
  return (
    <svg
      width="14"
      height="14"
      viewBox="0 0 16 16"
      fill="none"
      aria-hidden="true"
    >
      <circle cx="8" cy="8" r="2.25" stroke="currentColor" strokeWidth="1.2" />
      <path
        d="M8 1.5v1.6M8 12.9v1.6M1.5 8h1.6M12.9 8h1.6M3.4 3.4l1.13 1.13M11.47 11.47l1.13 1.13M12.6 3.4l-1.13 1.13M4.53 11.47L3.4 12.6"
        stroke="currentColor"
        strokeWidth="1.2"
        strokeLinecap="round"
      />
    </svg>
  );
}

/** A sidebar row taking part in a drag-to-reorder. */
interface DragRow {
  kind: "service" | "workspace" | "task";
  id: string;
  /**
   * Parent scope the row lives in. A drop only reorders within one scope, so a
   * workspace can't be dragged into another service and a task can't be dragged
   * into another workspace.
   */
  group: string;
}

/**
 * The row currently being dragged. Module-scoped because a drag is a single
 * interaction spanning components — each drop target has to ask whether what is
 * hovering over it is a sibling it may reorder with.
 */
let dragged: DragRow | null = null;

function isSibling(src: DragRow | null, row: DragRow): src is DragRow {
  return (
    src !== null &&
    src.kind === row.kind &&
    src.group === row.group &&
    src.id !== row.id
  );
}

/**
 * Drag-to-reorder wiring for one sidebar row, using the same HTML5 drag events as
 * the editor's tabs. `ids` lists the row's siblings in display order and
 * `onReorder` moves the dragged id into the dropped-on id's slot.
 */
function useReorderDrag(
  row: DragRow,
  ids: string[],
  onReorder: (fromId: string, toId: string) => void,
) {
  const [dragging, setDragging] = useState(false);
  const [edge, setEdge] = useState<"top" | "bottom" | null>(null);

  const reset = () => {
    dragged = null;
    setDragging(false);
    setEdge(null);
  };

  return {
    dragClass: `${dragging ? "is-dragging" : ""} ${
      edge ? `is-drop-${edge}` : ""
    }`.trim(),
    handlers: {
      draggable: true,
      onDragStart: (e: DragEvent<HTMLElement>) => {
        // A drag beginning inside the rename input belongs to the input: with a
        // draggable ancestor WebKit turns selecting its text into a row drag.
        if ((e.target as HTMLElement).closest("input")) {
          e.preventDefault();
          return;
        }
        dragged = row;
        setDragging(true);
        e.dataTransfer.effectAllowed = "move";
        // WebKit/Firefox only fire drop events once drag data is set.
        e.dataTransfer.setData("text/plain", row.id);
      },
      onDragOver: (e: DragEvent<HTMLElement>) => {
        const src = dragged;
        if (!isSibling(src, row)) return;
        e.preventDefault();
        e.dataTransfer.dropEffect = "move";
        // Marks where the move lands: dragging down slots in after the target,
        // dragging up slots in before it.
        const next =
          ids.indexOf(row.id) > ids.indexOf(src.id) ? "bottom" : "top";
        if (edge !== next) setEdge(next);
      },
      onDragLeave: (e: DragEvent<HTMLElement>) => {
        // Crossing the row's own children fires dragleave as well; only clear the
        // indicator once the pointer has really left the row.
        if (e.currentTarget.contains(e.relatedTarget as Node | null)) return;
        setEdge(null);
      },
      onDrop: (e: DragEvent<HTMLElement>) => {
        e.preventDefault();
        const src = dragged;
        if (isSibling(src, row)) onReorder(src.id, row.id);
        reset();
      },
      onDragEnd: reset,
    },
  };
}

export function Sidebar() {
  const services = useStore((s) => s.services);
  const toggleSidebar = useStore((s) => s.toggleSidebar);
  const setSettingsOpen = useStore((s) => s.setSettingsOpen);
  const [addServiceOpen, setAddServiceOpen] = useState(false);

  return (
    <aside className="sidebar">
      <header className="sidebar__header">
        <button
          className="icon-btn icon-btn--sm"
          title="Collapse panel"
          onClick={toggleSidebar}
        >
          «
        </button>
        <span className="sidebar__title">Switchboard</span>
        <div className="sidebar__actions">
          <button
            className="icon-btn"
            title="Add service"
            onClick={() => setAddServiceOpen(true)}
          >
            +svc
          </button>
          {/* The only route to settings on Windows and Linux, which get no menu bar. */}
          <button
            className="icon-btn"
            title="Settings"
            aria-label="Settings"
            onClick={() => setSettingsOpen(true)}
          >
            <GearIcon />
          </button>
        </div>
      </header>
      <div className="sidebar__body">
        {services.length === 0 ? (
          <p className="empty">
            No hosting services yet. Click <b>+svc</b> to add one.
          </p>
        ) : (
          services.map((svc) => <ServiceGroup key={svc.id} service={svc} />)
        )}
      </div>
      {addServiceOpen && (
        <AddServiceDialog onClose={() => setAddServiceOpen(false)} />
      )}
    </aside>
  );
}

function ServiceGroup({ service }: { service: Service }) {
  const services = useStore((s) => s.services);
  const moveService = useStore((s) => s.moveService);
  const rt = useStore((s) => s.runtime[service.id]);
  const workspaces = useStore((s) => s.workspaces);
  const conversations = useStore((s) => s.conversations);
  const taskWorkspace = useStore((s) => s.taskWorkspace);
  const taskOrder = useStore((s) => s.taskOrder);
  const removeService = useStore((s) => s.removeService);
  const selectService = useStore((s) => s.selectService);
  const serviceSelected = useStore((s) => s.selectedServiceId === service.id);
  const status = rt?.status ?? "offline";
  const disabled = service.disabled === true;
  const dotKind = disabled ? "disabled" : status;
  const [editing, setEditing] = useState(false);
  const [addingWorkspace, setAddingWorkspace] = useState(false);
  const [upgrading, setUpgrading] = useState(false);
  const [collapsed, setCollapsed] = useState(false);

  const drag = useReorderDrag(
    { kind: "service", id: service.id, group: "" },
    services.map((sv) => sv.id),
    moveService,
  );

  const serviceWorkspaces = workspaces.filter(
    (w) => w.serviceId === service.id,
  );
  const wsIds = new Set(serviceWorkspaces.map((w) => w.id));

  // Ordered once for the whole service: the workspace groups below each render a
  // slice of this list, so the drag-to-reorder order carries into every group.
  const convs = sortConversations(
    Object.values(conversations).filter((c) => c.serviceId === service.id),
    taskOrder?.[service.id],
  );
  // Tasks whose mapping is missing or points to a removed workspace.
  const ungrouped = convs.filter((c) => {
    const ws = taskWorkspace[convKey(service.id, c.task.id)];
    return !ws || !wsIds.has(ws);
  });

  return (
    <section className="service">
      <div
        className={`service__head ${
          serviceSelected ? "service__head--active" : ""
        } ${drag.dragClass}`}
        title="Show service status"
        onClick={() => selectService(service.id)}
        {...drag.handlers}
      >
        <button
          className="icon-btn icon-btn--sm caret-btn"
          title={collapsed ? "Expand" : "Collapse"}
          aria-expanded={!collapsed}
          onClick={(e) => {
            e.stopPropagation();
            setCollapsed((c) => !c);
          }}
        >
          <Caret collapsed={collapsed} />
        </button>
        <span className={`dot dot--${dotKind}`} title={dotKind} />
        <span className="service__name">{service.name}</span>
        <span className="service__spacer" />
        <Menu
          triggerClassName="icon-btn icon-btn--sm row-menu"
          title="Service actions"
          items={[
            {
              label: "Add workspace",
              onClick: () => setAddingWorkspace(true),
            },
            { label: "Edit service", onClick: () => setEditing(true) },
            {
              label: "Reconnect now",
              disabled,
              onClick: () => pool.reconnect(service.id),
            },
            {
              label: "Upgrade host…",
              disabled: status !== "online",
              onClick: () => setUpgrading(true),
            },
            {
              label: "Remove service",
              confirm: "Click again to remove",
              danger: true,
              onClick: () => {
                for (const w of serviceWorkspaces) editors.dispose(w.id);
                removeService(service.id);
              },
            },
          ]}
        />
      </div>
      {status !== "online" && (
        <div className="service__status">
          {disabled
            ? "disabled"
            : statusLine(status, rt?.lastError, rt?.nextRetryAt)}
        </div>
      )}

      {!collapsed && (
        <>
          {serviceWorkspaces.length === 0 && ungrouped.length === 0 ? (
            <p className="empty empty--sm">
              No workspaces. Add one from this service's <b>⋯</b> menu.
            </p>
          ) : (
            <>
              {serviceWorkspaces.map((ws) => (
                <WorkspaceGroup
                  key={ws.id}
                  workspace={ws}
                  online={status === "online"}
                  conversations={convs.filter(
                    (c) =>
                      taskWorkspace[convKey(service.id, c.task.id)] === ws.id,
                  )}
                />
              ))}
              {ungrouped.length > 0 && (
                <UngroupedGroup
                  serviceId={service.id}
                  conversations={ungrouped}
                />
              )}
            </>
          )}
        </>
      )}

      {editing && (
        <AddServiceDialog service={service} onClose={() => setEditing(false)} />
      )}
      {addingWorkspace && (
        <AddWorkspaceDialog
          service={service}
          onClose={() => setAddingWorkspace(false)}
        />
      )}
      {upgrading && (
        <UpgradeHostDialog
          service={service}
          onClose={() => setUpgrading(false)}
        />
      )}
    </section>
  );
}

function WorkspaceGroup({
  workspace,
  conversations,
  online,
}: {
  workspace: Workspace;
  conversations: Conversation[];
  online: boolean;
}) {
  const updateWorkspace = useStore((s) => s.updateWorkspace);
  const removeWorkspace = useStore((s) => s.removeWorkspace);
  const moveWorkspace = useStore((s) => s.moveWorkspace);
  const allWorkspaces = useStore((s) => s.workspaces);
  const selectWorkspace = useStore((s) => s.selectWorkspace);
  const selected = useStore((s) => s.selectedWorkspaceId === workspace.id);
  const service = useStore((s) =>
    s.services.find((sv) => sv.id === workspace.serviceId),
  );
  const [addingTask, setAddingTask] = useState(false);
  const [editingWorkspace, setEditingWorkspace] = useState(false);
  const [creatingWorktree, setCreatingWorktree] = useState(false);
  const [collapsed, setCollapsed] = useState(false);

  const drag = useReorderDrag(
    { kind: "workspace", id: workspace.id, group: workspace.serviceId },
    allWorkspaces
      .filter((w) => w.serviceId === workspace.serviceId)
      .map((w) => w.id),
    moveWorkspace,
  );
  // Whether this workspace folder is a git repo (drives the "Create git
  // worktree" menu item). Probed once the service is online; null while unknown.
  const [isRepo, setIsRepo] = useState<boolean | null>(null);
  // A worktree workspace (created via "Create git worktree") gets a single
  // "Remove worktree" action instead of "Create git worktree"/"Remove
  // workspace". The cwd fallback covers worktrees created before the flag existed.
  const isWorktree =
    workspace.worktree === true ||
    workspace.cwd.includes("/.switchboard/worktree/");

  useEffect(() => {
    // Worktrees never offer "Create git worktree", so skip the repo probe for them.
    if (!service || !online || isWorktree) {
      setIsRepo(null);
      return;
    }
    let cancelled = false;
    gitInfo(service, workspace.cwd)
      .then((info) => {
        if (!cancelled) setIsRepo(info.available && info.is_repo);
      })
      .catch(() => {
        if (!cancelled) setIsRepo(false);
      });
    return () => {
      cancelled = true;
    };
  }, [service, online, isWorktree, workspace.cwd, workspace.id]);

  const remove = () => {
    // "Delete its tasks" model: drop every task on the server first, then
    // forget the workspace (its mappings get cleaned as task_deleted arrives,
    // and removeWorkspace forgets any that didn't).
    for (const c of conversations) {
      pool.deleteTask(workspace.serviceId, c.task.id);
    }
    editors.dispose(workspace.id);
    removeWorkspace(workspace.id);
  };

  const removeWorktree = async () => {
    if (!service) return;
    // Delete the tasks over the live plane *before* touching git. `deleteTask`
    // is a silent no-op when the socket is closed (returns false), and the
    // connection can drop during the git round-trip below — so if we removed
    // the folder first, a dropped send would leave the task alive on the host
    // with its worktree gone, stranding it under "Ungrouped" with no worktree
    // left to clean it up. Bail on the first failed send so the "Remove
    // worktree" action stays visible to retry.
    for (const c of conversations) {
      if (!pool.deleteTask(workspace.serviceId, c.task.id)) return;
    }
    try {
      await gitRemoveWorktree(service, workspace.cwd);
    } catch (e) {
      console.error("Failed to remove worktree", e);
      return;
    }
    editors.dispose(workspace.id);
    removeWorkspace(workspace.id);
  };

  return (
    <section className="workspace">
      <div
        className={`workspace__head ${selected ? "workspace__head--active" : ""} ${drag.dragClass}`}
        onClick={() => selectWorkspace(workspace.id)}
        {...drag.handlers}
      >
        <button
          className="icon-btn icon-btn--sm caret-btn"
          title={collapsed ? "Expand" : "Collapse"}
          aria-expanded={!collapsed}
          onClick={(e) => {
            e.stopPropagation();
            setCollapsed((c) => !c);
          }}
        >
          <Caret collapsed={collapsed} />
        </button>
        <span className="workspace__icon">
          <FolderIcon />
        </span>
        <InlineEdit
          className="workspace__name"
          value={workspace.name}
          title={workspace.cwd}
          ariaLabel="Workspace name"
          onCommit={(name) => updateWorkspace(workspace.id, { name })}
        />
        <span className="service__spacer" />
        <Menu
          triggerClassName="icon-btn icon-btn--sm row-menu"
          title="Workspace actions"
          items={[
            {
              label: "New task",
              disabled: !online,
              onClick: () => setAddingTask(true),
            },
            {
              label: "Edit workspace",
              onClick: () => setEditingWorkspace(true),
            },
            ...(isWorktree
              ? [
                  {
                    label: "Remove worktree",
                    confirm:
                      "Click again to remove (deletes the worktree and its tasks)",
                    danger: true,
                    disabled: !online,
                    onClick: removeWorktree,
                  },
                ]
              : [
                  ...(isRepo
                    ? [
                        {
                          label: "Create git worktree",
                          disabled: !online,
                          onClick: () => setCreatingWorktree(true),
                        },
                      ]
                    : []),
                  {
                    label: "Remove workspace",
                    confirm: "Click again to remove (deletes its tasks)",
                    danger: true,
                    onClick: remove,
                  },
                ]),
          ]}
        />
      </div>
      {!collapsed && (
        <TaskList
          serviceId={workspace.serviceId}
          workspaceId={workspace.id}
          conversations={conversations}
        />
      )}
      {addingTask && (
        <NewTaskDialog
          serviceId={workspace.serviceId}
          workspaceId={workspace.id}
          cwd={workspace.cwd}
          onClose={() => setAddingTask(false)}
        />
      )}
      {editingWorkspace && service && (
        <AddWorkspaceDialog
          service={service}
          workspace={workspace}
          onClose={() => setEditingWorkspace(false)}
        />
      )}
      {creatingWorktree && service && (
        <CreateWorktreeDialog
          service={service}
          workspace={workspace}
          onClose={() => setCreatingWorktree(false)}
        />
      )}
    </section>
  );
}

function UngroupedGroup({
  serviceId,
  conversations,
}: {
  serviceId: string;
  conversations: Conversation[];
}) {
  return (
    <section className="workspace workspace--ungrouped">
      <div className="workspace__head">
        <span className="workspace__icon">🗂️</span>
        <span className="workspace__name">Ungrouped</span>
      </div>
      <TaskList serviceId={serviceId} conversations={conversations} />
    </section>
  );
}

function TaskList({
  serviceId,
  workspaceId,
  conversations,
}: {
  serviceId: string;
  /** Omitted for the "Ungrouped" pseudo-group. */
  workspaceId?: string;
  conversations: Conversation[];
}) {
  if (conversations.length === 0) {
    return <ul className="conv-list">{null}</ul>;
  }

  const ids = conversations.map((c) => c.task.id);
  return (
    <ul className="conv-list">
      {conversations.map((c) => (
        <TaskRow
          key={convKey(serviceId, c.task.id)}
          serviceId={serviceId}
          workspaceId={workspaceId}
          conversation={c}
          ids={ids}
        />
      ))}
    </ul>
  );
}

function TaskRow({
  serviceId,
  workspaceId,
  conversation,
  ids,
}: {
  serviceId: string;
  workspaceId?: string;
  conversation: Conversation;
  /** Sibling task ids in display order — the scope a drag may reorder within. */
  ids: string[];
}) {
  const key = convKey(serviceId, conversation.task.id);
  const selected = useStore((s) => s.selectedKey === key);
  const title = useStore((s) => s.titles[key]);
  const select = useStore((s) => s.select);
  const setTaskTitle = useStore((s) => s.setTaskTitle);
  const moveTask = useStore((s) => s.moveTask);
  const drag = useReorderDrag(
    {
      kind: "task",
      id: conversation.task.id,
      group: `${serviceId}::${workspaceId ?? ""}`,
    },
    ids,
    (from, to) => moveTask(serviceId, from, to),
  );

  return (
    <li
      className={`conv ${selected ? "conv--active" : ""} ${drag.dragClass}`}
      onClick={() => select(key)}
      {...drag.handlers}
    >
      <InlineEdit
        className="conv__title"
        value={title ?? conversation.task.title}
        ariaLabel="Task title"
        onCommit={(next) => setTaskTitle(serviceId, conversation.task.id, next)}
      />
      <span className="conv__meta">
        <span className={`badge badge--${conversation.task.status.state}`}>
          {conversation.task.status.state}
        </span>
        <Menu
          triggerClassName="icon-btn icon-btn--sm row-menu"
          title="Task actions"
          items={[
            {
              label: "Delete task",
              confirm: "Click again to delete",
              danger: true,
              onClick: () => pool.deleteTask(serviceId, conversation.task.id),
            },
          ]}
        />
      </span>
    </li>
  );
}

function statusLine(
  status: string,
  error?: string,
  nextRetryAt?: number,
): string {
  if (status === "reconnecting") {
    const secs = nextRetryAt
      ? Math.max(0, Math.round((nextRetryAt - Date.now()) / 1000))
      : undefined;
    return secs !== undefined ? `reconnecting in ${secs}s…` : "reconnecting…";
  }
  if (status === "connecting") return "connecting…";
  return error ? `offline — ${error}` : "offline";
}
