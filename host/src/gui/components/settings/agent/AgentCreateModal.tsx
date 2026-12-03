/**
 * AgentCreateModal - Tabbed modal for creating/editing an Agent
 *
 * Reuses the standalone Agent*EditorPanel components across all 5 tabs:
 * Model (required) / Prompt / Apps / Skills / MCP
 */
import React, { useEffect, useState } from 'react';
import { AgentEditorModal } from './AgentEditorModal.js';
import { AgentModelEditorPanel } from './AgentModelEditor.js';
import { AgentPromptEditorPanel } from './AgentPromptEditor.js';
import { AgentAppsEditorPanel } from './AgentAppsEditor.js';
import { AgentSkillsEditorPanel } from './AgentSkillsEditor.js';
import { AgentMcpEditorPanel } from './AgentMcpEditor.js';
import { IconBrain, IconPrompt, IconApps, IconSkills, IconPlug } from '../../Icons.js';
import type { AgentConfig } from './AgentTab.js';
import { hasInvalidMcpToolKeys, isMcpToolItemKey } from '../../../../shared/source-control-keys.js';

type TabKey = 'model' | 'prompt' | 'apps' | 'skills' | 'mcp';
const TABS: { key: TabKey; label: string; icon: React.ReactNode; required?: boolean }[] = [
    { key: 'model',  label: 'Model',  icon: <IconBrain className="w-3.5 h-3.5" />, required: true },
    { key: 'prompt', label: 'Prompt', icon: <IconPrompt className="w-3.5 h-3.5" /> },
    { key: 'apps',   label: 'Apps',   icon: <IconApps className="w-3.5 h-3.5" /> },
    { key: 'skills', label: 'Skills', icon: <IconSkills className="w-3.5 h-3.5" /> },
    { key: 'mcp',    label: 'MCP',    icon: <IconPlug className="w-3.5 h-3.5" /> },
];

export interface AgentCreateModalProps {
    isOpen: boolean;
    onClose: () => void;
    onSave: (agent: AgentConfig) => void;
    /** Pre-populated agent for editing; null = create new */
    initial: AgentConfig | null;
    projectPath?: string | null;
    /** Navigate to Settings Model tab */
    onSwitchToModelTab?: () => void;
    /** Navigate to Settings MCP tab */
    onOpenMcpSettings?: () => void;
}

export const AgentCreateModal: React.FC<AgentCreateModalProps> = ({
    isOpen, onClose, onSave, initial, projectPath, onSwitchToModelTab, onOpenMcpSettings,
}) => {
    const [activeTab, setActiveTab] = useState<TabKey>('model');

    const [name, setName] = useState('');
    const [modelId, setModelId] = useState('');
    const [prompt, setPrompt] = useState('');
    const [enabledApps, setEnabledApps] = useState<string[]>([]);
    const [enabledSkills, setEnabledSkills] = useState<Record<string, string[]>>({});
    const [enabledMCPs, setEnabledMCPs] = useState<string[]>([]);
    const [disabledMcpTools, setDisabledMcpTools] = useState<string[]>([]);

    useEffect(() => {
        if (!isOpen) return;
        setActiveTab('model');
        if (initial) {
            setName(initial.name);
            setModelId(initial.modelId);
            setPrompt(initial.prompt);
            setEnabledApps([...initial.enabledApps]);
            setEnabledSkills({ ...initial.enabledSkills });
            setEnabledMCPs(hasInvalidMcpToolKeys(initial.disabledMcpTools) ? [] : [...initial.enabledMCPs]);
            setDisabledMcpTools(Array.isArray(initial.disabledMcpTools) ? initial.disabledMcpTools.filter(isMcpToolItemKey) : []);
        } else {
            setName('New Agent');
            setModelId('');
            setPrompt('');
            setEnabledApps([]);
            setEnabledSkills({});
            setEnabledMCPs([]);
            setDisabledMcpTools([]);
        }
    }, [isOpen, initial]);

    const handleSave = () => {
        if (!modelId) return;
        const id = initial?.id || `agent_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;
        onSave({ id, name: name.trim() || 'Unnamed Agent', prompt, modelId, enabledApps, enabledSkills, enabledMCPs, disabledMcpTools });
        onClose();
    };

    const isCreating = !initial;

    return (
        <AgentEditorModal
            isOpen={isOpen}
            onClose={onClose}
            title={initial ? `Edit Agent — ${initial.name}` : 'Create Agent'}
            width="max-w-[720px]"
            footer={
                <>
                    <button onClick={onClose} className="lg-btn hover:bg-[var(--mat-content-card-hover-bg)] px-4 py-2 rounded-xl text-[13px]">
                        Cancel
                    </button>
                    <button
                        onClick={handleSave}
                        disabled={!modelId}
                        className={`lg-btn rounded-full px-6 py-2 text-[13px] transition-all
                            ${modelId ? 'bg-[var(--color-accent)] text-white hover:bg-[var(--color-accent)]/90' : 'bg-[var(--mat-content-card-hover-bg)] text-[var(--color-text-tertiary)] cursor-not-allowed'}`}
                    >
                        {initial ? 'Save Changes' : 'Create Agent'}
                    </button>
                </>
            }
        >
            <div className="flex flex-col gap-1">
                <label className="text-[14px] font-medium text-[var(--color-text-secondary)]">Name</label>
                <input
                    value={name}
                    onChange={e => setName(e.target.value)}
                    className="w-full px-3 py-2 rounded-xl bg-[var(--mat-input-bg)] border border-[var(--mat-border)] text-[13px] focus:outline-none focus:border-[var(--color-accent)]"
                    placeholder="Agent name"
                />
            </div>

            <div className="flex items-center gap-1 overflow-x-auto pb-1 -mx-1 px-1">
                {TABS.map(t => (
                    <button
                        key={t.key}
                        type="button"
                        onClick={() => setActiveTab(t.key)}
                        className={`inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-[13px] font-medium whitespace-nowrap transition-all
                            ${activeTab === t.key
                                ? 'bg-[var(--color-accent)]/15 text-[var(--color-accent)] border border-[var(--color-accent)]/25'
                                : 'text-[var(--color-text-secondary)] hover:bg-[var(--mat-content-card-hover-bg)] border border-transparent'
                            }`}
                    >
                        {t.icon}
                        {t.label}
                        {t.required && <span className="text-[10px] text-[var(--color-danger)]">*</span>}
                    </button>
                ))}
            </div>

            <div className="min-h-[320px]">
                <div hidden={activeTab !== 'model'}>
                    <AgentModelEditorPanel
                        active={isOpen}
                        value={modelId}
                        onChange={setModelId}
                        required
                        onSwitchToModelTab={onSwitchToModelTab ? () => { onClose(); onSwitchToModelTab(); } : undefined}
                    />
                </div>
                <div hidden={activeTab !== 'prompt'}>
                    <AgentPromptEditorPanel active={isOpen} value={prompt} onChange={setPrompt} />
                </div>
                <div hidden={activeTab !== 'apps'}>
                    <AgentAppsEditorPanel
                        active={isOpen}
                        value={enabledApps}
                        onChange={setEnabledApps}
                        autoSelectAllOnLoad={isCreating}
                    />
                </div>
                <div hidden={activeTab !== 'skills'}>
                    <AgentSkillsEditorPanel
                        active={isOpen}
                        value={enabledSkills}
                        onChange={setEnabledSkills}
                        currentProjectPath={projectPath}
                        autoSelectAllOnLoad={isCreating}
                    />
                </div>
                <div hidden={activeTab !== 'mcp'}>
                    <AgentMcpEditorPanel
                        active={isOpen}
                        value={enabledMCPs}
                        disabledTools={disabledMcpTools}
                        onChange={(nextServers, nextDisabledTools) => {
                            setEnabledMCPs(nextServers);
                            setDisabledMcpTools(nextDisabledTools);
                        }}
                        needsRepair={hasInvalidMcpToolKeys(initial?.disabledMcpTools)}
                        onOpenMcpSettings={onOpenMcpSettings ? () => { onClose(); onOpenMcpSettings(); } : undefined}
                        autoSelectConnectedOnLoad={isCreating}
                    />
                </div>
            </div>
        </AgentEditorModal>
    );
};
