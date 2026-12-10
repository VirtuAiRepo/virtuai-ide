import { useT } from "@thinkrail/locales/react";
import { useEffect, useState } from "react";

interface VirtuaiWorkspaceChoice {
	id: number;
	name: string;
	slug: string;
	role?: string;
}

interface WorkspaceList {
	workspaces: VirtuaiWorkspaceChoice[];
	selectedId: number;
}

interface DesktopBridge {
	listWorkspaces?: () => Promise<WorkspaceList>;
	selectWorkspace?: (workspace: {
		workspaceId: number;
		slug: string;
		name: string;
		role?: string;
	}) => Promise<{ ok: boolean }> | { ok: boolean };
}

function desktopBridge(): DesktopBridge | null {
	const value = Reflect.get(globalThis, "__VIRTUAI_DESKTOP__");
	if (typeof value !== "object" || value === null) return null;
	return value as DesktopBridge;
}

/**
 * VirtuAI SaaS tenant switcher for Dev chat (not the local folder "Workspace" menu).
 * Keeps Completions + the IDE Chat webview on the same org; external browsers need
 * a server preferred-workspace to follow.
 */
export function VirtuaiWorkspacePicker() {
	const t = useT();
	const bridge = desktopBridge();
	const [workspaces, setWorkspaces] = useState<VirtuaiWorkspaceChoice[]>([]);
	const [selected, setSelected] = useState(0);

	useEffect(() => {
		if (!bridge?.listWorkspaces) return;
		let cancelled = false;
		const load = () => {
			void bridge.listWorkspaces?.().then((result) => {
				if (cancelled) return;
				setWorkspaces(result.workspaces);
				const listed = result.workspaces.some((workspace) => workspace.id === result.selectedId);
				setSelected(listed ? result.selectedId : (result.workspaces[0]?.id ?? 0));
			});
		};
		load();
		const onFocus = () => load();
		window.addEventListener("focus", onFocus);
		return () => {
			cancelled = true;
			window.removeEventListener("focus", onFocus);
		};
	}, [bridge]);

	if (!bridge?.listWorkspaces || workspaces.length === 0) return null;

	return (
		<select
			data-testid="virtuai-saas-workspace"
			aria-label={t("chat.workspace.label")}
			title={t("chat.workspace.switchTitle")}
			className="max-w-[180px] truncate bg-transparent text-text-default tr-text-metadata outline-none"
			value={String(selected)}
			onChange={(event) => {
				const id = Number(event.target.value);
				const workspace = workspaces.find((row) => row.id === id);
				if (!workspace) return;
				setSelected(workspace.id);
				void bridge.selectWorkspace?.({
					workspaceId: workspace.id,
					slug: workspace.slug,
					name: workspace.name,
					...(workspace.role ? { role: workspace.role } : {}),
				});
			}}
		>
			{workspaces.map((workspace) => (
				<option key={workspace.id} value={workspace.id}>
					{workspace.name}
				</option>
			))}
		</select>
	);
}
