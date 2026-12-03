/**
 * AgentSkillsEditor — Toggle-switch editor for Agent skills
 *
 * UI mirrors ChatArea Skills popover: group toggle, Global/Project sections, per-item toggles
 */
import React, { useEffect, useState } from 'react';
import { AgentEditorModal, AgentToggleSwitch } from './AgentEditorModal.js';
import { useChatBridge } from '../../../ChatBridge.js';

interface SkillEntry { name: string; description?: string; scope?: string; }

const GLOBAL_KEY = '__global__';

export interface AgentSkillsEditorPanelProps {
    active: boolean;
    value: Record<string, string[]>;
    onChange: (enabledSkills: Record<string, string[]>) => void;
    currentProjectPath?: string | null;
    autoSelectAllOnLoad?: boolean;
}

export const AgentSkillsEditorPanel: React.FC<AgentSkillsEditorPanelProps> = ({
    active, value, onChange, currentProjectPath, autoSelectAllOnLoad = false,
}) => {
    const bridge = useChatBridge();
    const [globalSkills, setGlobalSkills] = useState<SkillEntry[]>([]);
    const [projectSkills, setProjectSkills] = useState<SkillEntry[]>([]);
    const [loading, setLoading] = useState(true);

    useEffect(() => {
        if (!active) return;
        let cancelled = false;
        (async () => {
            setLoading(true);
            try {
                const globalRes = await bridge.getTrpcClient().skills.getRuntime.query({});
                const gs = ((globalRes as any)?.skills || []) as SkillEntry[];
                let ps: SkillEntry[] = [];
                if (currentProjectPath) {
                    const projRes = await bridge.getTrpcClient().skills.getRuntime.query({ projectPath: currentProjectPath });
                    ps = ((projRes as any)?.skills || []).filter((s: any) => s.scope === 'project');
                }
                if (cancelled) return;
                const filteredGlobal = gs.filter(s => s.scope !== 'project');
                setGlobalSkills(filteredGlobal);
                setProjectSkills(ps);
                if (autoSelectAllOnLoad) {
                    const defaults: Record<string, string[]> = {};
                    if (filteredGlobal.length > 0) defaults[GLOBAL_KEY] = filteredGlobal.map(s => s.name);
                    if (currentProjectPath && ps.length > 0) defaults[currentProjectPath] = ps.map(s => s.name);
                    onChange(defaults);
                }
            } catch { /* skip */ }
            finally { if (!cancelled) setLoading(false); }
        })();
        return () => { cancelled = true; };
    }, [active, bridge, currentProjectPath, autoSelectAllOnLoad]); // eslint-disable-line react-hooks/exhaustive-deps

    const toggle = (groupKey: string, skillName: string) => {
        const next: Record<string, string[]> = { ...value };
        const set = new Set(next[groupKey] || []);
        if (set.has(skillName)) set.delete(skillName);
        else set.add(skillName);
        if (set.size > 0) next[groupKey] = Array.from(set);
        else delete next[groupKey];
        onChange(next);
    };

    const anyEnabled = Object.values(value).some(names => names.length > 0);
    const toggleAll = (checked: boolean) => {
        if (!checked) {
            onChange({});
            return;
        }
        const next: Record<string, string[]> = {};
        if (globalSkills.length > 0) next[GLOBAL_KEY] = globalSkills.map(s => s.name);
        if (currentProjectPath && projectSkills.length > 0) next[currentProjectPath] = projectSkills.map(s => s.name);
        onChange(next);
    };

    const renderSkillList = (items: SkillEntry[], groupKey: string) => (
        <div className="rounded-xl bg-[var(--mat-content-card-hover-bg)] p-2 space-y-1">
            {items.map(s => (
                <label key={`skill-${s.name}`} className="flex items-center justify-between gap-2 text-[13px] text-[var(--color-text-secondary)]">
                    <span className="truncate">{s.name}</span>
                    <AgentToggleSwitch checked={(value[groupKey] || []).includes(s.name)} onChange={() => toggle(groupKey, s.name)} />
                </label>
            ))}
        </div>
    );

    return (
        <div className="flex flex-col gap-3">
            <div className="flex items-center justify-between">
                <div className="flex items-center gap-1.5 text-[13px] text-[var(--color-text-tertiary)]">
                    <span aria-hidden="true" className="inline-flex items-center justify-center w-4 h-4 rounded-full border border-[var(--mat-border)] text-[10px] leading-none">i</span>
                    <span>Enable Skills for this agent.</span>
                </div>
                <AgentToggleSwitch checked={anyEnabled} onChange={toggleAll} />
            </div>
            {loading ? (
                <div className="py-6 text-center text-[14px] text-[var(--color-text-tertiary)]">Loading skills...</div>
            ) : globalSkills.length === 0 && projectSkills.length === 0 ? (
                <div className="text-[13px] text-[var(--color-text-tertiary)]">No skills available</div>
            ) : (
                <div className="space-y-2 max-h-[380px] overflow-y-auto custom-scrollbar">
                    {globalSkills.length > 0 && (
                        <div>
                            <div className="text-[12px] uppercase tracking-wide text-[var(--color-text-tertiary)] mb-1">Global</div>
                            {renderSkillList(globalSkills, GLOBAL_KEY)}
                        </div>
                    )}
                    {projectSkills.length > 0 && currentProjectPath && (
                        <div>
                            <div className="text-[12px] uppercase tracking-wide text-[var(--color-text-tertiary)] mb-1">
                                Project <span className="normal-case">{currentProjectPath.split('/').pop()}</span>
                            </div>
                            {renderSkillList(projectSkills, currentProjectPath)}
                        </div>
                    )}
                </div>
            )}
        </div>
    );
};

export interface AgentSkillsEditorProps {
    isOpen: boolean;
    onClose: () => void;
    value: Record<string, string[]>;
    onSave: (enabledSkills: Record<string, string[]>) => void;
    currentProjectPath?: string | null;
}

export const AgentSkillsEditor: React.FC<AgentSkillsEditorProps> = ({
    isOpen, onClose, value, onSave, currentProjectPath,
}) => {
    const [draft, setDraft] = useState<Record<string, string[]>>(value);

    useEffect(() => {
        if (isOpen) {
            const copy: Record<string, string[]> = {};
            for (const [key, names] of Object.entries(value)) {
                if (names.length > 0) copy[key] = [...names];
            }
            setDraft(copy);
        }
    }, [isOpen, value]);

    const handleSave = () => {
        onSave(draft);
        onClose();
    };

    return (
        <AgentEditorModal
            isOpen={isOpen}
            onClose={onClose}
            title="Skills"
            width="max-w-[560px]"
            footer={
                <>
                    <button onClick={onClose} className="lg-btn hover:bg-[var(--mat-content-card-hover-bg)] px-4 py-2 rounded-xl text-[13px]">Cancel</button>
                    <button onClick={handleSave} className="lg-btn rounded-full bg-[var(--color-accent)] text-white border-transparent hover:bg-[var(--color-accent)]/90 px-6 py-2 text-[13px]">Save</button>
                </>
            }
        >
            <AgentSkillsEditorPanel active={isOpen} value={draft} onChange={setDraft} currentProjectPath={currentProjectPath} />
        </AgentEditorModal>
    );
};
