import { useT } from "@thinkrail/locales/react";
import { useEffect, useState } from "react";

interface VirtuaiLlmChoice {
	id: string;
	label: string;
	provider: string;
}

interface LlmList {
	models: VirtuaiLlmChoice[];
	selectedId: string;
	canSwitch: boolean;
}

interface DesktopBridge {
	listLlmModels?: () => Promise<LlmList>;
	selectLlmModel?: (modelId: string) => Promise<void> | void;
}

/** Clears the Completions llm_model override (agent default). */
const AGENT_DEFAULT = "__virtuai_agent_default__";

function desktopBridge(): DesktopBridge | null {
	const value = Reflect.get(globalThis, "__VIRTUAI_DESKTOP__");
	if (typeof value !== "object" || value === null) return null;
	return value as DesktopBridge;
}

/** Admin-only LLM override for VirtuAI Completions Dev chat. */
export function VirtuaiModelPicker() {
	const t = useT();
	const bridge = desktopBridge();
	const [models, setModels] = useState<VirtuaiLlmChoice[]>([]);
	const [selected, setSelected] = useState("");
	const [canSwitch, setCanSwitch] = useState(false);
	useEffect(() => {
		if (!bridge?.listLlmModels) return;
		let cancelled = false;
		void bridge.listLlmModels().then((result) => {
			if (cancelled) return;
			setCanSwitch(result.canSwitch);
			setModels(result.models);
			const listed = result.models.some((model) => model.id === result.selectedId);
			setSelected(listed ? result.selectedId : "");
		});
		return () => {
			cancelled = true;
		};
	}, [bridge]);
	if (!bridge?.listLlmModels || !canSwitch || models.length === 0) return null;
	return (
		<select
			data-testid="virtuai-llm-model"
			aria-label={t("chat.model.label")}
			title={t("chat.model.switchTitle")}
			className="max-w-[220px] truncate bg-transparent text-text-default tr-text-metadata outline-none"
			value={selected || AGENT_DEFAULT}
			onChange={(event) => {
				const modelId = event.target.value;
				if (modelId === AGENT_DEFAULT) {
					setSelected("");
					void bridge.selectLlmModel?.("");
					return;
				}
				setSelected(modelId);
				void bridge.selectLlmModel?.(modelId);
			}}
		>
			<option value={AGENT_DEFAULT}>{t("chat.model.agentDefault")}</option>
			{models.map((model) => (
				<option key={model.id} value={model.id}>
					{model.label}
				</option>
			))}
		</select>
	);
}
